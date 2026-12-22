import { randomUUID } from 'node:crypto';

import type {
  CreateTaskOptions,
  Message,
  PauseKind,
  RelayHop,
  RunResult,
  Task,
  TaskState,
} from './contracts.js';
import type { Orchestrator } from './orchestrator.js';
import type { Notifier } from './notifier.js';
import { TaskQueue } from './queue.js';
import type { QueueStatus, SendRequestRecord, Store } from './store.js';
import { SendRequests } from './send-requests.js';

/**
 * Router (Commit 5): the entry point for tasks.
 *
 *  - submit() validates the route (known adapters, non-empty bodies), creates
 *    the task and puts it in the queue.
 *  - pumpOnce() takes the next task that may run (queue + leases), runs it and
 *    decides what happens next: done, parked for the manager, or retried by the
 *    queue at a set time (rate limit). Every stop produces a notice.
 *  - resume() and approveResend() are the manager's two actions. Nothing else
 *    moves a parked task forward.
 *
 * The Router never sends a message itself: sending belongs to the Orchestrator
 * and its approval gate.
 */

export interface RouterOptions {
  store: Store;
  orchestrator: Orchestrator;
  notifier: Notifier;
  /** Adapter ids the route may use. A hop to any other id is refused at submit(). */
  knownAdapterIds: readonly string[];
  /** Lease owner name (one per process). */
  owner?: string;
  /** How long a lease lives before it is considered abandoned (default 10 min). */
  leaseMs?: number;
  now?: () => Date;
}

export const DEFAULT_LEASE_MS = 10 * 60_000;

export interface PumpResult {
  taskId: string;
  state: TaskState;
  pause: RunResult['pause'];
  queued: 'done' | 'parked' | 'retry-scheduled';
}

/** Exact status of one task, for the manager and for reports. Contains no message text. */
export interface TaskStatus {
  taskId: string;
  correlationId: string;
  attempt: number;
  state: TaskState;
  error: string | null;
  currentStep: number;
  totalSteps: number;
  queue: QueueStatus | null;
  runAfter: string | null;
  /** Reason of the last stop, only while the task is waiting. */
  stop: { kind: string; reason: string } | null;
  /** True while an emergency stop is active (applies to every task). */
  emergencyStop: boolean;
  messages: { messageId: string; toId: string; status: Message['status'] }[];
}

export class RouteValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RouteValidationError';
  }
}

export class Router {
  readonly queue: TaskQueue;
  /** Human approvals of messenger sends (Commit 14). The sending process reads them through the same store. */
  readonly sendRequests: SendRequests;
  private readonly store: Store;
  private readonly orchestrator: Orchestrator;
  private readonly notifier: Notifier;
  private readonly known: Set<string>;
  private readonly owner: string;
  private readonly leaseMs: number;
  private readonly now: () => Date;

  constructor(options: RouterOptions) {
    this.store = options.store;
    this.orchestrator = options.orchestrator;
    this.notifier = options.notifier;
    this.known = new Set(options.knownAdapterIds);
    this.owner = options.owner ?? `router-${randomUUID()}`;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.now = options.now ?? (() => new Date());
    this.queue = new TaskQueue(this.store);
    this.sendRequests = new SendRequests(this.store, { now: this.now });
  }

  /** Validates the route, creates the task and queues it. */
  async submit(hops: RelayHop[], options: CreateTaskOptions = {}): Promise<Task> {
    this.validate(hops);
    const task = await this.orchestrator.createTask(hops, options);
    this.enqueueTask(task);
    return task;
  }

  /** Runs the next task that may run now. Returns null when nothing is due or a stop is active. */
  async pumpOnce(): Promise<PumpResult | null> {
    if (this.store.emergencyStop()) {
      return null;
    }
    const now = this.now();
    this.queue.recoverExpired(now);

    const claim = this.queue.claimNext({
      now,
      owner: this.owner,
      leaseMs: this.leaseMs,
      resourcesOf: (taskId) => this.resourcesOf(taskId),
    });
    if (!claim) {
      return null;
    }

    const task = this.requireTask(claim.taskId);
    this.orchestrator.note(task, null, 'TaskLeased', { adapters: claim.resources, owner: this.owner });

    let result: RunResult;
    try {
      result = await this.orchestrator.run(task.id);
    } catch (error) {
      // run() reports adapter problems itself; anything reaching here is a bug
      // in Nova. The task is parked, not lost, and the manager is told.
      const reason = `internal error: ${error instanceof Error ? error.message : String(error)}`;
      this.queue.park(task.id, null, this.now());
      this.notifier.notify({ kind: 'WAITING_FOR_USER', taskId: task.id, correlationId: task.correlationId, reason, retryAt: null });
      return { taskId: task.id, state: this.requireTask(task.id).state, pause: null, queued: 'parked' };
    }

    return this.settle(task, result, now);
  }

  /** Runs due tasks one after another until nothing is due (or maxSteps is reached). */
  async drain(maxSteps = 100): Promise<PumpResult[]> {
    const results: PumpResult[] = [];
    while (results.length < maxSteps) {
      const next = await this.pumpOnce();
      if (!next) {
        break;
      }
      results.push(next);
    }
    return results;
  }

  /** New attempt of a finished task (same route and correlation id). Already-delivered hops are skipped. */
  async retry(taskId: string): Promise<Task> {
    const task = await this.orchestrator.retry(taskId);
    this.enqueueTask(task);
    return task;
  }

  /**
   * Emergency stop: no message is written or sent from now on, in any process,
   * until clearEmergencyStop(). Waiting tasks are parked without a retry time;
   * a task that is running stops at its next checkpoint. Returns false when a
   * stop is already active (the first record is kept).
   */
  emergencyStop(by: string, reason: string): boolean {
    const now = this.now();
    if (!this.store.setEmergencyStop(by, reason, now.toISOString())) {
      return false;
    }
    this.store.appendAudit({ type: 'EmergencyStop', payload: { by, reason } });
    for (const row of this.queue.list()) {
      if (row.status === 'done' || row.status === 'running') {
        continue;
      }
      this.queue.park(row.taskId, null, now);
      const task = this.store.getTask(row.taskId);
      if (task) {
        this.orchestrator.note(task, null, 'TaskParked', { kind: 'WAITING_FOR_USER', runAfter: null, emergencyStop: true });
      }
    }
    return true;
  }

  /** Manager action: lifts the emergency stop. Parked tasks still wait for resume(). */
  clearEmergencyStop(by: string): boolean {
    const cleared = this.store.clearEmergencyStop();
    if (cleared) {
      this.store.appendAudit({ type: 'EmergencyStopCleared', payload: { by } });
    }
    return cleared;
  }

  /** Exact status of one task. Read-only; works while a stop is active. */
  taskStatus(taskId: string): TaskStatus {
    const task = this.requireTask(taskId);
    const row = this.queue.get(taskId);
    const events = this.store.listEvents(taskId);
    let stop: TaskStatus['stop'] = null;
    if (task.state === 'WAITING_FOR_USER') {
      const last = [...events].reverse().find((event) => event.type === 'TaskWaitingForUser');
      if (last) {
        const payload = JSON.parse(last.payload) as { kind?: string; reason?: string };
        stop = { kind: payload.kind ?? 'WAITING_FOR_USER', reason: payload.reason ?? '' };
      }
    }
    const messages = this.store
      .listMessagesByCorrelation(task.correlationId)
      .map((entry) => entry.message)
      .filter((message) => message.taskId === task.id)
      .map((message) => ({ messageId: message.id, toId: message.toId, status: message.status }));
    return {
      taskId: task.id,
      correlationId: task.correlationId,
      attempt: task.attempt,
      state: task.state,
      error: task.error,
      currentStep: task.currentStep,
      totalSteps: task.totalSteps,
      queue: row?.status ?? null,
      runAfter: row?.runAfter ?? null,
      stop,
      emergencyStop: this.store.emergencyStop() !== null,
      messages,
    };
  }

  /** Manager action: the task continues from its last valid point. Refused while it runs elsewhere. */
  resume(taskId: string, by = 'manager'): void {
    const task = this.requireTask(taskId);
    if (this.store.emergencyStop()) {
      throw new Error('An emergency stop is active; clear it first');
    }
    if (task.state === 'COMPLETED' || task.state === 'FAILED') {
      throw new Error(`Task ${taskId} is already ${task.state}; start a new attempt with retry()`);
    }
    for (const step of this.store.listRouteSteps(taskId)) {
      if (!this.known.has(step.toAdapterId)) {
        throw new RouteValidationError(`Task ${taskId} uses unknown adapter '${step.toAdapterId}'`);
      }
    }
    const row = this.queue.get(taskId);
    if (row?.status === 'running') {
      throw new Error(`Task ${taskId} is running (lease owner ${row.owner ?? 'unknown'})`);
    }
    if (!row) {
      this.enqueueTask(task);
    } else {
      this.queue.requeue(taskId, this.now());
    }
    this.notifier.clear(taskId);
    this.orchestrator.note(task, null, 'TaskResumed', { by });
  }

  /**
   * Manager action: allow one more send of a failed message. The approval is
   * single-use; the next run still asks the approval port before it sends.
   */
  approveResend(messageId: string, approvedBy: string): void {
    const message = this.store.getMessage(messageId);
    if (!message) {
      throw new Error(`Unknown message: ${messageId}`);
    }
    if (message.status !== 'failed') {
      throw new Error(`Message ${messageId} is '${message.status}', not 'failed'; nothing to approve`);
    }
    const now = this.now();
    if (!this.store.resendApprove(messageId, approvedBy, now.toISOString())) {
      throw new Error(`Message ${messageId} already has an unused resend approval`);
    }
    this.store.appendEvent({
      taskId: message.taskId,
      type: 'ResendApproved',
      payload: { messageId, approvedBy, v: 1, taskId: message.taskId, correlationId: message.correlationId, step: null },
    });
  }

  /**
   * Draft Mode: the manager approves the send of one draft (already in the
   * editor). Single use. The next run sends it; without this, nothing is sent.
   */
  approveSend(messageId: string, approvedBy: string): void {
    const message = this.store.getMessage(messageId);
    if (!message) {
      throw new Error(`Unknown message: ${messageId}`);
    }
    if (message.status !== 'draft') {
      throw new Error(`Message ${messageId} is '${message.status}', not a draft; nothing to approve`);
    }
    const now = this.now();
    if (!this.store.sendApprove(messageId, approvedBy, now.toISOString())) {
      throw new Error(`Message ${messageId} already has an unused send approval`);
    }
    this.store.appendEvent({
      taskId: message.taskId,
      type: 'SendApproved',
      payload: { messageId, approvedBy, v: 1, taskId: message.taskId, correlationId: message.correlationId, step: null },
    });
  }

  /**
   * Manager action: approve one messenger send request (Commit 14). Single use:
   * the sending process consumes it at the click, and a second send needs a new
   * request. Refused when the request is not pending or ran out of time.
   */
  approveSendRequest(requestId: string, approvedBy: string): SendRequestRecord {
    return this.sendRequests.approve(requestId, approvedBy);
  }

  /** Manager action: refuse one messenger send request. The draft stays in the editor. */
  rejectSendRequest(requestId: string, rejectedBy: string): SendRequestRecord {
    return this.sendRequests.reject(requestId, rejectedBy);
  }

  /** Test seam: the notifier this router uses (so tests can check announcement rules). */
  notifierForTests(): Notifier {
    return this.notifier;
  }

  // ------------------------------------------------------------ internals

  private settle(task: Task, result: RunResult, now: Date): PumpResult {
    if (result.state === 'COMPLETED' || result.state === 'FAILED') {
      this.queue.finish(task.id, now);
      this.notifier.clear(task.id);
      return { taskId: task.id, state: result.state, pause: null, queued: 'done' };
    }

    // WAITING_FOR_USER
    const pause = result.pause ?? { kind: 'WAITING_FOR_USER' as PauseKind, reason: 'paused' };
    const retryAt =
      pause.kind === 'RATE_LIMITED' && pause.retryAfterMs !== undefined
        ? new Date(now.getTime() + pause.retryAfterMs)
        : null;

    this.queue.park(task.id, retryAt, now);
    this.orchestrator.note(task, null, 'TaskParked', {
      kind: pause.kind,
      runAfter: retryAt ? retryAt.toISOString() : null,
    });
    this.notifier.notify({
      kind: pause.kind,
      taskId: task.id,
      correlationId: task.correlationId,
      reason: pause.reason,
      retryAt: retryAt ? retryAt.toISOString() : null,
    });
    return {
      taskId: task.id,
      state: result.state,
      pause,
      queued: retryAt ? 'retry-scheduled' : 'parked',
    };
  }

  private enqueueTask(task: Task): void {
    if (task.state === 'COMPLETED' || task.state === 'FAILED') {
      return;
    }
    if (this.queue.enqueue(task.id, this.now())) {
      this.orchestrator.note(task, null, 'TaskQueued', {});
    }
  }

  private validate(hops: RelayHop[]): void {
    if (hops.length === 0) {
      throw new RouteValidationError('A route needs at least one hop');
    }
    hops.forEach((hop, index) => {
      if (!this.known.has(hop.toAdapterId)) {
        throw new RouteValidationError(`Hop ${index}: unknown adapter '${hop.toAdapterId}'`);
      }
      if (typeof hop.body !== 'string' || hop.body.trim().length === 0) {
        throw new RouteValidationError(`Hop ${index}: empty body`);
      }
    });
  }

  private resourcesOf(taskId: string): string[] {
    const ids = this.store.listRouteSteps(taskId).map((step) => step.toAdapterId);
    return [...new Set(ids)].sort();
  }

  private requireTask(taskId: string): Task {
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new Error(`Unknown task: ${taskId}`);
    }
    return task;
  }
}
