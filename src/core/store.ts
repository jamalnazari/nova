import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { redactObject } from './redact.js';
import type {
  AuditEvent,
  AuditEventType,
  Message,
  RouteStep,
  Task,
  TaskState,
} from './contracts.js';

/** Queue position of a task: queued (waiting its turn), running (holds leases), parked (waiting for the manager or a timer), done. */
export type QueueStatus = 'queued' | 'running' | 'parked' | 'done';

export interface QueueRow {
  seq: number;
  taskId: string;
  status: QueueStatus;
  runAfter: string | null;
  owner: string | null;
  leaseUntil: string | null;
  enqueuedAt: string;
  updatedAt: string;
}

export interface LeaseRow {
  adapterId: string;
  taskId: string;
  owner: string;
  leaseUntil: string;
}

/**
 * Local state store.
 *
 * SQLite in WAL mode, one file, one writer - enough for a single user
 * (see spec v0.1, section 5). The store is the "memory" of Nova: tasks, the
 * route they follow, messages, the event log and the audit trail.
 *
 * Nothing here is allowed to hold secrets: the audit writer redacts payloads
 * before they reach the database.
 */

export interface AuditInput {
  taskId?: string | null;
  correlationId?: string | null;
  type: AuditEventType;
  payload?: Record<string, unknown>;
}

export interface EventInput {
  taskId: string;
  type: AuditEventType;
  payload?: Record<string, unknown>;
}

export type SendRequestStatus = 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired';

/** One human approval request for one messenger send attempt (Commit 14). */
export interface SendRequestRecord {
  id: string;
  messageId: string;
  taskId: string;
  correlationId: string;
  adapterId: string;
  /** sha256 of the full draft text that will be clicked. */
  draftHash: string;
  /** Redacted, cut preview of the draft. Only for the approver to read. */
  preview: string;
  status: SendRequestStatus;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  consumedAt: string | null;
}

/**
 * The (correlation_id, attempt) index needs the attempt column, which older
 * databases only get during migrate(), so it is created after the migration.
 */
const ATTEMPT_INDEX = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_corr_attempt
  ON tasks (correlation_id, attempt);
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id             TEXT PRIMARY KEY,
  correlation_id TEXT NOT NULL,
  attempt        INTEGER NOT NULL DEFAULT 1,
  state          TEXT NOT NULL,
  current_step   INTEGER NOT NULL DEFAULT 0,
  total_steps    INTEGER NOT NULL DEFAULT 0,
  error          TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS route_steps (
  task_id       TEXT NOT NULL REFERENCES tasks (id),
  idx           INTEGER NOT NULL,
  from_id       TEXT NOT NULL DEFAULT 'nova',
  to_adapter_id TEXT NOT NULL,
  subject       TEXT NOT NULL DEFAULT '',
  body          TEXT NOT NULL,
  PRIMARY KEY (task_id, idx)
);

CREATE TABLE IF NOT EXISTS messages (
  id             TEXT PRIMARY KEY,
  task_id        TEXT NOT NULL REFERENCES tasks (id),
  correlation_id TEXT NOT NULL,
  from_id        TEXT NOT NULL,
  to_id          TEXT NOT NULL,
  subject        TEXT NOT NULL DEFAULT '',
  body           TEXT NOT NULL,
  reply          TEXT,
  content_hash   TEXT NOT NULL,
  status         TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  UNIQUE (correlation_id, content_hash, to_id)
);

CREATE TABLE IF NOT EXISTS task_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id    TEXT NOT NULL REFERENCES tasks (id),
  type       TEXT NOT NULL,
  payload    TEXT NOT NULL DEFAULT '{}',
  at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id        TEXT,
  correlation_id TEXT,
  type           TEXT NOT NULL,
  payload        TEXT NOT NULL DEFAULT '{}',
  at             TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_task ON audit_log (task_id);
CREATE INDEX IF NOT EXISTS idx_messages_task ON messages (task_id);

-- Commit 5 (additive only: new tables, nothing existing is altered).
-- Turn order: seq is the FIFO position; a task appears once.
CREATE TABLE IF NOT EXISTS task_queue (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      TEXT NOT NULL UNIQUE REFERENCES tasks (id),
  status       TEXT NOT NULL,
  run_after    TEXT,
  owner        TEXT,
  lease_until  TEXT,
  enqueued_at  TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- One lease per adapter: two tasks never write to the same site at once.
CREATE TABLE IF NOT EXISTS adapter_leases (
  adapter_id   TEXT PRIMARY KEY,
  task_id      TEXT NOT NULL REFERENCES tasks (id),
  owner        TEXT NOT NULL,
  lease_until  TEXT NOT NULL
);

-- Draft Mode (Commit 7): the manager approves the send of a message that is
-- already in the editor. Single use; a new approval is possible after it is used.
-- A row with approved_at NULL is a draft written in Draft Mode that waits for the manager.
-- Any process that finds such a row must not treat the draft as approved.
CREATE TABLE IF NOT EXISTS send_approvals (
  message_id   TEXT PRIMARY KEY REFERENCES messages (id),
  approved_at  TEXT,
  approved_by  TEXT,
  used_at      TEXT
);

-- Process-wide switches. Only 'emergency_stop' is used (Commit 5): when set,
-- no message is written or sent until the manager clears it.
CREATE TABLE IF NOT EXISTS control (
  key          TEXT PRIMARY KEY,
  value        TEXT NOT NULL,
  set_at       TEXT NOT NULL
);

-- Explicit manager approval to send a failed message again. Used once.
CREATE TABLE IF NOT EXISTS resend_approvals (
  message_id   TEXT PRIMARY KEY REFERENCES messages (id),
  approved_at  TEXT NOT NULL,
  approved_by  TEXT NOT NULL,
  used_at      TEXT
);

-- Commit 14 (additive): the human gate of a messenger send (second condition).
-- The messenger adapter asks for one request per send attempt. The manager
-- approves or rejects it in the dashboard or the CLI. An approved request is
-- consumed once by the process that sends. Statuses: pending, approved,
-- rejected, consumed, expired. Message text (preview) is kept only while the
-- request is pending, so the approver can read it; it is cleared on every other
-- status. Events and audit rows never carry it.
CREATE TABLE IF NOT EXISTS send_requests (
  id             TEXT PRIMARY KEY,
  message_id     TEXT NOT NULL REFERENCES messages (id),
  task_id        TEXT NOT NULL REFERENCES tasks (id),
  correlation_id TEXT NOT NULL,
  adapter_id     TEXT NOT NULL,
  draft_hash     TEXT NOT NULL,
  preview        TEXT NOT NULL,
  status         TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  decided_at     TEXT,
  decided_by     TEXT,
  consumed_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_send_requests_status ON send_requests (status);
`;

export class Store {
  private readonly db: DatabaseSync;

  constructor(readonly path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    // Item 48: the draft text is kept only while a request is pending. Rows decided before
    // that rule are cleared once here (idempotent).
    this.db.exec("UPDATE send_requests SET preview = '' WHERE status <> 'pending' AND preview <> ''");
    this.migrate();
    this.db.exec(ATTEMPT_INDEX);
  }

  /** Small forward-only migrations for databases created by an earlier build. */
  private migrate(): void {
    const columns = this.db.prepare('PRAGMA table_info(route_steps)').all() as {
      name?: string;
    }[];
    const names = columns.map((column) => column.name);
    if (!names.includes('from_id')) {
      this.db.exec(
        "ALTER TABLE route_steps ADD COLUMN from_id TEXT NOT NULL DEFAULT 'nova'",
      );
    }

    // Older builds made correlation_id unique, which blocked a manual retry.
    // Rebuild the table with (correlation_id, attempt) instead.
    const indexes = this.db.prepare('PRAGMA index_list(tasks)').all() as {
      unique?: number;
      origin?: string;
    }[];
    const hasLegacyUnique = indexes.some(
      (index) => index.unique === 1 && index.origin === 'u',
    );
    if (hasLegacyUnique) {
      // Rebuilding a parent table needs foreign keys off; the rebuild itself
      // runs in one IMMEDIATE transaction so a crash leaves the old table intact.
      this.db.exec('PRAGMA foreign_keys = OFF;');
      try {
        this.transaction(() => this.rebuildLegacyTasks());
      } finally {
        this.db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  }

  private rebuildLegacyTasks(): void {
    this.db.exec(`
        CREATE TABLE tasks_migrated (
          id             TEXT PRIMARY KEY,
          correlation_id TEXT NOT NULL,
          attempt        INTEGER NOT NULL DEFAULT 1,
          state          TEXT NOT NULL,
          current_step   INTEGER NOT NULL DEFAULT 0,
          total_steps    INTEGER NOT NULL DEFAULT 0,
          error          TEXT,
          created_at     TEXT NOT NULL,
          updated_at     TEXT NOT NULL
        );
        INSERT OR IGNORE INTO tasks_migrated
          (id, correlation_id, attempt, state, current_step, total_steps, error, created_at, updated_at)
        SELECT id, correlation_id, 1, state, current_step, total_steps, error, created_at, updated_at
        FROM tasks;
        DROP TABLE tasks;
        ALTER TABLE tasks_migrated RENAME TO tasks;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_corr_attempt
          ON tasks (correlation_id, attempt);
    `);
  }

  /**
   * Runs `fn` inside one IMMEDIATE transaction: the write lock is taken up
   * front, so two processes cannot both read the same state and then write.
   * Rolls back if `fn` throws. Do not nest calls.
   */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  /** True when the database file is in WAL mode (spec requirement). */
  journalMode(): string {
    const row = this.db.prepare('PRAGMA journal_mode;').get() as
      | { journal_mode?: string }
      | undefined;
    return row?.journal_mode ?? 'unknown';
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- tasks

  createTask(task: Task): void {
    this.db
      .prepare(
        `INSERT INTO tasks (id, correlation_id, attempt, state, current_step, total_steps, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.correlationId,
        task.attempt,
        task.state,
        task.currentStep,
        task.totalSteps,
        task.error,
        task.createdAt,
        task.updatedAt,
      );
  }

  getTask(id: string): Task | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapTask(row) : null;
  }

  /** Newest tasks first, for the status report. */
  listTasks(limit: number): Task[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks ORDER BY updated_at DESC, rowid DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map(mapTask);
  }

  getTaskByCorrelationId(correlationId: string): Task | null {
    const row = this.db
      .prepare(
        'SELECT * FROM tasks WHERE correlation_id = ? ORDER BY attempt DESC LIMIT 1',
      )
      .get(correlationId) as Record<string, unknown> | undefined;
    return row ? mapTask(row) : null;
  }

  /** The newest task for this correlation id that has not finished yet. */
  getActiveTaskByCorrelationId(correlationId: string): Task | null {
    const row = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE correlation_id = ? AND state NOT IN ('COMPLETED', 'FAILED')
         ORDER BY attempt DESC LIMIT 1`,
      )
      .get(correlationId) as Record<string, unknown> | undefined;
    return row ? mapTask(row) : null;
  }

  /**
   * Next attempt number for a correlation id (MAX, not COUNT, so a gap or a
   * deleted row never produces a duplicate). Call it inside transaction().
   */
  nextAttempt(correlationId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(attempt), 0) + 1 AS n FROM tasks WHERE correlation_id = ?')
      .get(correlationId) as { n?: number } | undefined;
    return Number(row?.n ?? 1);
  }

  setTaskState(id: string, state: TaskState, error: string | null = null): void {
    this.db
      .prepare('UPDATE tasks SET state = ?, error = ?, updated_at = ? WHERE id = ?')
      .run(state, error, new Date().toISOString(), id);
  }

  // ------------------------------------------------------- counts (reports)

  /** Tasks per state. Counts only, for health and metrics reports. */
  countTasksByState(): Record<string, number> {
    const rows = this.db.prepare('SELECT state, COUNT(*) AS n FROM tasks GROUP BY state').all() as {
      state: string;
      n: number;
    }[];
    return Object.fromEntries(rows.map((row) => [row.state, Number(row.n)]));
  }

  /** Queue entries per status. */
  countQueueByStatus(): Record<string, number> {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM task_queue GROUP BY status').all() as {
      status: string;
      n: number;
    }[];
    return Object.fromEntries(rows.map((row) => [row.status, Number(row.n)]));
  }

  /** Events per type, optionally from a time on (ISO string). */
  countEventsByType(sinceIso: string | null): Record<string, number> {
    const rows = this.db
      .prepare('SELECT type, COUNT(*) AS n FROM task_events WHERE (? IS NULL OR at >= ?) GROUP BY type')
      .all(sinceIso, sinceIso) as { type: string; n: number }[];
    return Object.fromEntries(rows.map((row) => [row.type, Number(row.n)]));
  }

  /** Messages per target adapter and status. */
  countMessagesByAdapterAndStatus(): { toId: string; status: string; count: number }[] {
    const rows = this.db
      .prepare('SELECT to_id AS toId, status, COUNT(*) AS n FROM messages GROUP BY to_id, status ORDER BY to_id, status')
      .all() as { toId: string; status: string; n: number }[];
    return rows.map((row) => ({ toId: row.toId, status: row.status, count: Number(row.n) }));
  }

  /** The active emergency stop, or null. Read by every process before a send. */
  emergencyStop(): { by: string; reason: string; at: string } | null {
    const row = this.db.prepare("SELECT value, set_at FROM control WHERE key = 'emergency_stop'").get() as
      | { value: string; set_at: string }
      | undefined;
    if (!row) {
      return null;
    }
    const parsed = JSON.parse(row.value) as { by: string; reason: string };
    return { by: parsed.by, reason: parsed.reason, at: row.set_at };
  }

  /** Sets the stop flag. Returns false when it was already set (the first stop keeps its record). */
  setEmergencyStop(by: string, reason: string, now: string): boolean {
    const result = this.db
      .prepare("INSERT OR IGNORE INTO control (key, value, set_at) VALUES ('emergency_stop', ?, ?)")
      .run(JSON.stringify({ by, reason }), now);
    return Number(result.changes) === 1;
  }

  clearEmergencyStop(): boolean {
    const result = this.db.prepare("DELETE FROM control WHERE key = 'emergency_stop'").run();
    return Number(result.changes) === 1;
  }

  setTaskProgress(id: string, currentStep: number): void {
    this.db
      .prepare('UPDATE tasks SET current_step = ?, updated_at = ? WHERE id = ?')
      .run(currentStep, new Date().toISOString(), id);
  }

  // ----------------------------------------------------------- route steps

  insertRouteStep(step: RouteStep): void {
    this.db
      .prepare(
        `INSERT INTO route_steps (task_id, idx, from_id, to_adapter_id, subject, body)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        step.taskId,
        step.index,
        step.fromId,
        step.toAdapterId,
        step.subject,
        step.body,
      );
  }

  listRouteSteps(taskId: string): RouteStep[] {
    const rows = this.db
      .prepare('SELECT * FROM route_steps WHERE task_id = ? ORDER BY idx ASC')
      .all(taskId) as Record<string, unknown>[];
    return rows.map((row) => ({
      taskId: String(row.task_id),
      index: Number(row.idx),
      fromId: String(row.from_id),
      toAdapterId: String(row.to_adapter_id),
      subject: String(row.subject),
      body: String(row.body),
    }));
  }

  // -------------------------------------------------------------- messages

  /** Every message of a correlation id with the attempt it belongs to (for reports). */
  listMessagesByCorrelation(
    correlationId: string,
  ): { message: Message; attempt: number }[] {
    const rows = this.db
      .prepare(
        `SELECT m.*, t.attempt AS attempt
         FROM messages m JOIN tasks t ON t.id = m.task_id
         WHERE m.correlation_id = ?
         ORDER BY m.created_at ASC, m.rowid ASC`,
      )
      .all(correlationId) as Record<string, unknown>[];
    return rows.map((row) => ({
      message: mapMessage(row),
      attempt: Number(row.attempt ?? 1),
    }));
  }

  /** Returns the message with the same (correlationId, contentHash, toId) if it exists. */
  findMessage(
    correlationId: string,
    contentHash: string,
    toId: string,
  ): Message | null {
    const row = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE correlation_id = ? AND content_hash = ? AND to_id = ?`,
      )
      .get(correlationId, contentHash, toId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapMessage(row) : null;
  }

  insertMessage(message: Message): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO messages
           (id, task_id, correlation_id, from_id, to_id, subject, body, reply, content_hash, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
        message.taskId,
        message.correlationId,
        message.fromId,
        message.toId,
        message.subject,
        message.body,
        message.reply,
        message.contentHash,
        message.status,
        message.createdAt,
      );
    return Number(result.changes) > 0;
  }

  updateMessage(
    id: string,
    status: Message['status'],
    reply: string | null,
  ): void {
    this.db
      .prepare('UPDATE messages SET status = ?, reply = ? WHERE id = ?')
      .run(status, reply, id);
  }

  countMessages(taskId?: string): number {
    const row = (
      taskId
        ? this.db
            .prepare('SELECT COUNT(*) AS c FROM messages WHERE task_id = ?')
            .get(taskId)
        : this.db.prepare('SELECT COUNT(*) AS c FROM messages').get()
    ) as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  }

  // ---------------------------------------------------------------- events

  appendEvent(event: EventInput): void {
    this.db
      .prepare(
        'INSERT INTO task_events (task_id, type, payload, at) VALUES (?, ?, ?, ?)',
      )
      .run(
        event.taskId,
        event.type,
        JSON.stringify(redactObject(event.payload ?? {})),
        new Date().toISOString(),
      );
  }

  listEvents(taskId: string): { type: string; at: string; payload: string }[] {
    const rows = this.db
      .prepare(
        'SELECT type, payload, at FROM task_events WHERE task_id = ? ORDER BY id ASC',
      )
      .all(taskId) as Record<string, unknown>[];
    return rows.map((row) => ({
      type: String(row.type),
      at: String(row.at),
      payload: String(row.payload),
    }));
  }

  // ---------------------------------------------------------------- queue

  queueInsert(taskId: string, now: string): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO task_queue (task_id, status, run_after, owner, lease_until, enqueued_at, updated_at)
         VALUES (?, 'queued', NULL, NULL, NULL, ?, ?)`,
      )
      .run(taskId, now, now);
    return Number(result.changes) > 0;
  }

  queueGet(taskId: string): QueueRow | null {
    const row = this.db.prepare('SELECT * FROM task_queue WHERE task_id = ?').get(taskId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapQueue(row) : null;
  }

  queueList(status?: QueueStatus): QueueRow[] {
    const rows = (
      status
        ? this.db.prepare('SELECT * FROM task_queue WHERE status = ? ORDER BY seq ASC').all(status)
        : this.db.prepare('SELECT * FROM task_queue ORDER BY seq ASC').all()
    ) as Record<string, unknown>[];
    return rows.map(mapQueue);
  }

  queueUpdate(
    taskId: string,
    fields: { status: QueueStatus; runAfter: string | null; owner: string | null; leaseUntil: string | null },
    now: string,
  ): void {
    this.db
      .prepare(
        `UPDATE task_queue SET status = ?, run_after = ?, owner = ?, lease_until = ?, updated_at = ?
         WHERE task_id = ?`,
      )
      .run(fields.status, fields.runAfter, fields.owner, fields.leaseUntil, now, taskId);
  }

  leaseGet(adapterId: string): LeaseRow | null {
    const row = this.db.prepare('SELECT * FROM adapter_leases WHERE adapter_id = ?').get(adapterId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapLease(row) : null;
  }

  leaseInsert(lease: LeaseRow): void {
    this.db
      .prepare(
        `INSERT INTO adapter_leases (adapter_id, task_id, owner, lease_until) VALUES (?, ?, ?, ?)`,
      )
      .run(lease.adapterId, lease.taskId, lease.owner, lease.leaseUntil);
  }

  /** Removes every lease a task holds. Returns how many were removed. */
  leaseReleaseForTask(taskId: string): number {
    const result = this.db.prepare('DELETE FROM adapter_leases WHERE task_id = ?').run(taskId);
    return Number(result.changes);
  }

  /** Removes leases whose time ran out (the owner crashed or stalled). */
  leaseDeleteExpired(now: string): LeaseRow[] {
    const rows = this.db
      .prepare('SELECT * FROM adapter_leases WHERE lease_until <= ?')
      .all(now) as Record<string, unknown>[];
    this.db.prepare('DELETE FROM adapter_leases WHERE lease_until <= ?').run(now);
    return rows.map(mapLease);
  }

  leaseList(): LeaseRow[] {
    const rows = this.db.prepare('SELECT * FROM adapter_leases ORDER BY adapter_id').all() as Record<
      string,
      unknown
    >[];
    return rows.map(mapLease);
  }

  // ------------------------------------------------------ resend approvals

  /**
   * Records a manager's approval to send a failed message again. At most one
   * unused approval per message; an approval that was already used can be
   * renewed (the message may fail again later). Returns false when an unused
   * approval already exists.
   */
  resendApprove(messageId: string, approvedBy: string, now: string): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO resend_approvals (message_id, approved_at, approved_by, used_at)
         VALUES (?, ?, ?, NULL)
         ON CONFLICT (message_id) DO UPDATE SET
           approved_at = excluded.approved_at,
           approved_by = excluded.approved_by,
           used_at = NULL
         WHERE resend_approvals.used_at IS NOT NULL`,
      )
      .run(messageId, now, approvedBy);
    return Number(result.changes) > 0;
  }

  getMessage(id: string): Message | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapMessage(row) : null;
  }

  /** Every queue row, with its task's state, for status reports. */
  queueSnapshot(): { queue: QueueRow; state: TaskState }[] {
    const rows = this.db
      .prepare(
        `SELECT q.*, t.state AS task_state FROM task_queue q JOIN tasks t ON t.id = q.task_id
         ORDER BY q.seq ASC`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({ queue: mapQueue(row), state: String(row.task_state) as TaskState }));
  }

  /** Consumes an unused approval atomically. Returns true only for the first caller. */
  resendConsume(messageId: string, now: string): boolean {
    const result = this.db
      .prepare(
        'UPDATE resend_approvals SET used_at = ? WHERE message_id = ? AND used_at IS NULL',
      )
      .run(now, messageId);
    return Number(result.changes) > 0;
  }

  resendApprovalFor(messageId: string): { approvedAt: string; usedAt: string | null } | null {
    const row = this.db
      .prepare('SELECT approved_at, used_at FROM resend_approvals WHERE message_id = ?')
      .get(messageId) as { approved_at?: string; used_at?: string | null } | undefined;
    if (!row) {
      return null;
    }
    return { approvedAt: String(row.approved_at), usedAt: row.used_at ?? null };
  }

  // ------------------------------------------------------- send approvals (Draft Mode)

  /** Marks a Draft Mode draft as waiting for the manager. Keeps an existing row. */
  sendPending(messageId: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO send_approvals (message_id, approved_at, approved_by, used_at) VALUES (?, NULL, NULL, NULL)')
      .run(messageId);
  }

  /**
   * Records the manager's approval to send a draft. Allowed when the draft waits
   * for it, or when an earlier approval was used. False when an unused approval exists.
   */
  sendApprove(messageId: string, approvedBy: string, now: string): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO send_approvals (message_id, approved_at, approved_by, used_at)
         VALUES (?, ?, ?, NULL)
         ON CONFLICT (message_id) DO UPDATE SET
           approved_at = excluded.approved_at,
           approved_by = excluded.approved_by,
           used_at = NULL
         WHERE send_approvals.used_at IS NOT NULL OR send_approvals.approved_at IS NULL`,
      )
      .run(messageId, now, approvedBy);
    return Number(result.changes) > 0;
  }

  /** Uses the approval once. False when there is none, it is pending, or it was already used. */
  sendConsume(messageId: string, now: string): boolean {
    const result = this.db
      .prepare(
        'UPDATE send_approvals SET used_at = ? WHERE message_id = ? AND used_at IS NULL AND approved_at IS NOT NULL',
      )
      .run(now, messageId);
    return Number(result.changes) > 0;
  }

  /**
   * Spends the send approval of a message whose hop a recovery stopped (Commit 16).
   * The approval is marked used, so the resume needs a new one. Creates the row if
   * there was none, so a non-Draft message is also asked again on resume. Nothing
   * was sent when this runs, so no send is recorded.
   */
  spendSendApproval(messageId: string, now: string): void {
    this.db
      .prepare(
        `INSERT INTO send_approvals (message_id, approved_at, approved_by, used_at)
         VALUES (?, NULL, NULL, ?)
         ON CONFLICT (message_id) DO UPDATE SET used_at = excluded.used_at`,
      )
      .run(messageId, now);
  }

  sendApprovalFor(messageId: string): { approvedAt: string | null; approvedBy: string | null; usedAt: string | null } | null {
    const row = this.db
      .prepare('SELECT approved_at, approved_by, used_at FROM send_approvals WHERE message_id = ?')
      .get(messageId) as { approved_at?: string | null; approved_by?: string | null; used_at?: string | null } | undefined;
    if (!row) {
      return null;
    }
    return {
      approvedAt: row.approved_at ?? null,
      approvedBy: row.approved_by ?? null,
      usedAt: row.used_at ?? null,
    };
  }

  // ------------------------------------------------- send requests (Commit 14)

  insertSendRequest(row: SendRequestRecord): void {
    this.db
      .prepare(
        `INSERT INTO send_requests (id, message_id, task_id, correlation_id, adapter_id, draft_hash, preview,
           status, created_at, expires_at, decided_at, decided_by, consumed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.messageId,
        row.taskId,
        row.correlationId,
        row.adapterId,
        row.draftHash,
        row.preview,
        row.status,
        row.createdAt,
        row.expiresAt,
        row.decidedAt,
        row.decidedBy,
        row.consumedAt,
      );
  }

  getSendRequest(id: string): SendRequestRecord | null {
    const row = this.db.prepare('SELECT * FROM send_requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? toSendRequest(row) : null;
  }

  /** Newest first. Stored statuses: the caller applies expiry (see SendRequests.list). */
  listSendRequests(limit: number): SendRequestRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM send_requests ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map(toSendRequest);
  }

  /** Requests still open (pending or approved) whose time ran out. */
  dueSendRequestIds(now: string): string[] {
    const rows = this.db
      .prepare("SELECT id FROM send_requests WHERE status IN ('pending', 'approved') AND expires_at <= ?")
      .all(now) as { id: string }[];
    return rows.map((row) => row.id);
  }

  /** pending -> approved or rejected, only while the request is still in time. */
  decideSendRequest(id: string, status: 'approved' | 'rejected', by: string, now: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE send_requests SET status = ?, decided_at = ?, decided_by = ?, preview = '' WHERE id = ? AND status = 'pending' AND expires_at > ?",
      )
      .run(status, now, by, id, now);
    return Number(result.changes) > 0;
  }

  /** Open request (pending or approved) -> rejected, used by the emergency stop. */
  cancelSendRequest(id: string, by: string, now: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE send_requests SET status = 'rejected', decided_at = ?, decided_by = ?, preview = '' WHERE id = ? AND status IN ('pending', 'approved')",
      )
      .run(now, by, id);
    return Number(result.changes) > 0;
  }

  /** approved -> consumed, once. False for any other status or when the approval is out of time. */
  consumeSendRequest(id: string, now: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE send_requests SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'approved' AND expires_at > ?",
      )
      .run(now, id, now);
    return Number(result.changes) > 0;
  }

  /** pending or approved -> expired, only when the time ran out. */
  expireSendRequest(id: string, now: string): boolean {
    const result = this.db
      .prepare("UPDATE send_requests SET status = 'expired', preview = '' WHERE id = ? AND status IN ('pending', 'approved') AND expires_at <= ?")
      .run(id, now);
    return Number(result.changes) > 0;
  }

  /** Messages to this adapter that are in status 'sent' (newest first). The caller matches the body. */
  sentMessagesTo(toId: string): { id: string; taskId: string; correlationId: string; body: string }[] {
    const rows = this.db
      .prepare("SELECT id, task_id, correlation_id, body FROM messages WHERE to_id = ? AND status = 'sent' ORDER BY created_at DESC")
      .all(toId) as { id: string; task_id: string; correlation_id: string; body: string }[];
    return rows.map((row) => ({ id: row.id, taskId: row.task_id, correlationId: row.correlation_id, body: row.body }));
  }

  // ----------------------------------------------------------------- audit

  appendAudit(entry: AuditInput): void {
    this.db
      .prepare(
        `INSERT INTO audit_log (task_id, correlation_id, type, payload, at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        entry.taskId ?? null,
        entry.correlationId ?? null,
        entry.type,
        JSON.stringify(entry.payload ?? {}),
        new Date().toISOString(),
      );
  }

  listAudit(taskId?: string): AuditEvent[] {
    const rows = (
      taskId
        ? this.db
            .prepare('SELECT * FROM audit_log WHERE task_id = ? ORDER BY id ASC')
            .all(taskId)
        : this.db.prepare('SELECT * FROM audit_log ORDER BY id ASC').all()
    ) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: Number(row.id),
      taskId: row.task_id === null ? null : String(row.task_id),
      correlationId:
        row.correlation_id === null ? null : String(row.correlation_id),
      type: String(row.type) as AuditEventType,
      at: String(row.at),
      payload: parsePayload(row.payload),
    }));
  }
}

/**
 * A single damaged row must not hide the whole audit trail: an unreadable
 * payload is reported as a marker instead of throwing.
 */
function parsePayload(raw: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(raw ?? '{}')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { unreadable: true };
  } catch {
    return { unreadable: true };
  }
}

function mapTask(row: Record<string, unknown>): Task {
  return {
    id: String(row.id),
    correlationId: String(row.correlation_id),
    attempt: Number(row.attempt ?? 1),
    state: String(row.state) as TaskState,
    currentStep: Number(row.current_step),
    totalSteps: Number(row.total_steps),
    error: row.error === null ? null : String(row.error),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapQueue(row: Record<string, unknown>): QueueRow {
  return {
    seq: Number(row.seq),
    taskId: String(row.task_id),
    status: String(row.status) as QueueStatus,
    runAfter: row.run_after === null ? null : String(row.run_after),
    owner: row.owner === null ? null : String(row.owner),
    leaseUntil: row.lease_until === null ? null : String(row.lease_until),
    enqueuedAt: String(row.enqueued_at),
    updatedAt: String(row.updated_at),
  };
}

function mapLease(row: Record<string, unknown>): LeaseRow {
  return {
    adapterId: String(row.adapter_id),
    taskId: String(row.task_id),
    owner: String(row.owner),
    leaseUntil: String(row.lease_until),
  };
}

function mapMessage(row: Record<string, unknown>): Message {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    correlationId: String(row.correlation_id),
    fromId: String(row.from_id),
    toId: String(row.to_id),
    subject: String(row.subject),
    body: String(row.body),
    reply: row.reply === null ? null : String(row.reply),
    contentHash: String(row.content_hash),
    status: String(row.status) as Message['status'],
    createdAt: String(row.created_at),
  };
}

function toSendRequest(row: Record<string, unknown>): SendRequestRecord {
  return {
    id: String(row.id),
    messageId: String(row.message_id),
    taskId: String(row.task_id),
    correlationId: String(row.correlation_id),
    adapterId: String(row.adapter_id),
    draftHash: String(row.draft_hash),
    preview: String(row.preview),
    status: String(row.status) as SendRequestStatus,
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    decidedAt: row.decided_at === null || row.decided_at === undefined ? null : String(row.decided_at),
    decidedBy: row.decided_by === null || row.decided_by === undefined ? null : String(row.decided_by),
    consumedAt: row.consumed_at === null || row.consumed_at === undefined ? null : String(row.consumed_at),
  };
}
