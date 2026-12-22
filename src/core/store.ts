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
