import { createHash, randomUUID } from 'node:crypto';

import {
  CONTRACT_VERSION,
  type ApprovalPort,
  type BrowserController,
  type Capability,
  type CreateTaskOptions,
  type LocatorRegistry,
  type Message,
  type RelayHop,
  type RunResult,
  type SiteAdapter,
  type Task,
  type TaskState,
  type WorkflowEngine,
} from './contracts.js';
import type { AuditTrail } from './audit.js';
import {
  AdapterDegradedError,
  HumanInterventionRequiredError,
  NovaError,
  RateLimitedError,
  isRetryable,
} from './errors.js';
import type { NovaEventBus } from './events.js';
import { assertTransition, isTerminal } from './state-machine.js';
import type { Store } from './store.js';
import { redactText } from './redact.js';

export type { CreateTaskOptions, RelayHop, RunResult } from './contracts.js';

/**
 * Workflow Engine / Orchestrator.
 *
 * - event driven (ChatGPT pre-condition #2)
 * - idempotent: every hop is keyed by (correlationId, contentHash, toId), so a
 *   resume or a retry never sends the same message twice (pre-condition #3)
 * - human-in-the-loop: every send goes through the ApprovalPort
 * - a dropped connection never triggers an automatic re-send: the task pauses
 *   in WAITING_FOR_USER and asks the manager
 */

export interface OrchestratorOptions {
  store: Store;
  audit: AuditTrail;
  events?: NovaEventBus;
  adapters?: SiteAdapter[];
  approval?: ApprovalPort;
  notify?: (level: 'info' | 'warn' | 'error', message: string) => void;
  browser?: BrowserController;
  locators?: Record<string, LocatorRegistry>;
  readReplyTimeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
}

export interface HopOutcome {
  reply: string;
  sent: boolean;
  paused: boolean;
}

export function hashContent(body: string, toAdapterId: string): string {
  return createHash('sha256').update(`${toAdapterId}\n${body}`).digest('hex');
}

/** Browser placeholder: Commit 1 runs on mocks, real Chrome arrives in Commit 3. */
class UnsupportedBrowserController implements BrowserController {
  async listTabs() {
    return [];
  }
  async evaluate(): Promise<unknown> {
    throw new Error('No browser controller configured (mock mode)');
  }
  async press(): Promise<void> {
    throw new Error('No browser controller configured (mock mode)');
  }
  async readText(): Promise<string> {
    throw new Error('No browser controller configured (mock mode)');
  }
  async insertText(): Promise<void> {
    throw new Error('No browser controller configured (mock mode)');
  }
}

export class Orchestrator implements WorkflowEngine {
  private readonly store: Store;
  private readonly audit: AuditTrail;
  private readonly events?: NovaEventBus;
  private readonly approval: ApprovalPort;
  private readonly notify: (level: 'info' | 'warn' | 'error', message: string) => void;
  private readonly browser: BrowserController;
  private readonly locators: Record<string, LocatorRegistry>;
  private readonly readReplyTimeoutMs: number;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly adapters = new Map<string, SiteAdapter>();
  private readonly connected = new Set<string>();
  private readonly connecting = new Map<string, Promise<void>>();

  constructor(options: OrchestratorOptions) {
    this.store = options.store;
    this.audit = options.audit;
    this.events = options.events;
    this.approval = options.approval ?? { requestApproval: async () => true };
    this.notify = options.notify ?? (() => undefined);
    this.browser = options.browser ?? new UnsupportedBrowserController();
    this.locators = options.locators ?? {};
    this.readReplyTimeoutMs = options.readReplyTimeoutMs ?? 30_000;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 200;

    for (const adapter of options.adapters ?? []) {
      this.registerAdapter(adapter);
    }
  }

  registerAdapter(adapter: SiteAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  getAdapter(id: string): SiteAdapter | undefined {
    return this.adapters.get(id);
  }

  /** Creates the task and persists the route, so it can be resumed later. */
  async createTask(
    hops: RelayHop[],
    options: CreateTaskOptions = {},
  ): Promise<Task> {
    const correlationId = options.correlationId ?? randomUUID();

    // The check, the attempt number and the inserts happen in one write
    // transaction, so two processes cannot create the same attempt twice.
    const { task, created } = this.store.transaction(() => {
      // Idempotent creation: an unfinished task with the same correlation id
      // is returned instead of starting a second run.
      const existing = this.store.getActiveTaskByCorrelationId(correlationId);
      if (existing) {
        return { task: existing, created: false };
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      const fresh: Task = {
        id,
        correlationId,
        attempt: this.store.nextAttempt(correlationId),
        state: 'CREATED',
        currentStep: 0,
        totalSteps: hops.length,
        error: null,
        createdAt: now,
        updatedAt: now,
      };

      this.store.createTask(fresh);
      hops.forEach((hop, index) => {
        this.store.insertRouteStep({
          taskId: id,
          index,
          fromId: hop.fromId ?? 'nova',
          toAdapterId: hop.toAdapterId,
          subject: hop.subject ?? options.subject ?? '',
          body: hop.body,
        });
      });

      this.audit.record('TaskCreated', { taskId: id, correlationId, hops: hops.length });
      this.store.appendEvent({ taskId: id, type: 'TaskCreated', payload: { hops: hops.length } });
      return { task: fresh, created: true };
    });

    // Events go out only after the commit, so a listener never sees a task
    // that could still be rolled back.
    if (created) {
      this.events?.emitEvent('TaskCreated', {
        taskId: task.id,
        correlationId,
        hops: hops.length,
      });
    }
    return task;
  }

  /**
   * Starts a new attempt of a finished task.
   * The route and the correlation id are kept, so hops that already succeeded
   * are skipped instead of being sent twice.
   */
  async retry(taskId: string): Promise<Task> {
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new Error(`Unknown task: ${taskId}`);
    }
    const steps = this.store.listRouteSteps(taskId);
    return this.createTask(
      steps.map((step) => ({
        toAdapterId: step.toAdapterId,
        body: step.body,
        subject: step.subject,
        fromId: step.fromId,
      })),
      { correlationId: task.correlationId },
    );
  }

  /** Runs (or resumes) a task. Never throws on adapter failures: the task ends in FAILED. */
  async run(taskId: string): Promise<RunResult> {
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new Error(`Unknown task: ${taskId}`);
    }
    if (isTerminal(task.state)) {
      return this.result(task, 0, 0, 0, task.error);
    }

    if (task.state === 'CREATED' || task.state === 'WAITING_FOR_USER') {
      this.transition(task, 'RUNNING');
    }

    const steps = this.store.listRouteSteps(taskId);
    let sent = 0;
    let skipped = 0;
    let previousReply = '';

    try {
      for (const step of steps) {
        const body = step.body.replaceAll('{{prev}}', previousReply);
        const outcome = await this.runHop(task, step, body);

        if (outcome.paused) {
          return this.result(task, steps.length, sent, skipped, null);
        }
        if (outcome.sent) {
          sent += 1;
        } else {
          skipped += 1;
        }
        previousReply = outcome.reply;
        this.store.setTaskProgress(task.id, step.index + 1);
      }

      this.transition(task, 'COMPLETED');
      this.audit.record('RouteCompleted', {
        taskId: task.id,
        correlationId: task.correlationId,
        hops: steps.length,
      });
      this.audit.record('TaskCompleted', { taskId: task.id, correlationId: task.correlationId });
      this.store.appendEvent({ taskId: task.id, type: 'RouteCompleted', payload: { hops: steps.length } });
      this.events?.emitEvent('RouteCompleted', { taskId: task.id, hops: steps.length });
      this.events?.emitEvent('TaskCompleted', { taskId: task.id });

      return this.result(task, steps.length, sent, skipped, null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof HumanInterventionRequiredError || error instanceof RateLimitedError) {
        // Not a bug: the task waits until the manager (or time) can unblock it.
        this.pause(task, `${error.name}: ${message}`);
        return this.result(task, steps.length, sent, skipped, null);
      }
      const label = error instanceof NovaError ? `${error.name}: ${message}` : message;
      this.fail(task, label);
      return this.result(task, steps.length, sent, skipped, label);
    }
  }

  private async runHop(
    task: Task,
    step: {
      taskId: string;
      index: number;
      fromId: string;
      toAdapterId: string;
      subject: string;
      body: string;
    },
    body: string,
  ): Promise<HopOutcome> {
    const adapter = this.adapters.get(step.toAdapterId);
    if (!adapter) {
      throw new Error(`No adapter registered for '${step.toAdapterId}'`);
    }

    await this.ensureConnected(adapter);

    const contentHash = hashContent(body, step.toAdapterId);
    const existing = this.store.findMessage(task.correlationId, contentHash, step.toAdapterId);

    // Already delivered and answered: never send twice.
    if (existing && existing.status === 'received') {
      this.audit.record('MessageSkipped', {
        taskId: task.id,
        correlationId: task.correlationId,
        toId: step.toAdapterId,
        contentHash,
        reason: 'already-received',
      });
      this.store.appendEvent({
        taskId: task.id,
        type: 'MessageSkipped',
        payload: { toId: step.toAdapterId, reason: 'already-received' },
      });
      this.events?.emitEvent('MessageSkipped', {
        taskId: task.id,
        toId: step.toAdapterId,
        contentHash,
        reason: 'already-received',
      });
      return { reply: existing.reply ?? '', sent: false, paused: false };
    }

    this.audit.record('MessageQueued', {
      taskId: task.id,
      correlationId: task.correlationId,
      toId: step.toAdapterId,
      contentHash,
    });
    this.store.appendEvent({
      taskId: task.id,
      type: 'MessageQueued',
      payload: { toId: step.toAdapterId, contentHash },
    });
    this.events?.emitEvent('MessageQueued', {
      taskId: task.id,
      correlationId: task.correlationId,
      toId: step.toAdapterId,
    });

    const capability = await adapter.capabilityCheck();
    this.assertCapability(adapter, capability);
    this.audit.record('AdapterReady', {
      taskId: task.id,
      correlationId: task.correlationId,
      adapterId: adapter.id,
      adapterVersion: adapter.version,
      contractVersion: adapter.contractVersion,
      domVersion: capability.domVersion,
    });
    this.store.appendEvent({
      taskId: task.id,
      type: 'AdapterReady',
      payload: {
        adapterId: adapter.id,
        adapterVersion: adapter.version,
        contractVersion: adapter.contractVersion,
      },
    });
    this.events?.emitEvent('AdapterReady', {
      taskId: task.id,
      adapterId: adapter.id,
      adapterVersion: adapter.version,
      contractVersion: adapter.contractVersion,
      domVersion: capability.domVersion,
    });

    // Sent before, but no reply yet: the connection probably dropped. We do
    // NOT re-send; we ask the manager instead.
    if (existing && existing.status === 'sent') {
      const reply = await this.tryReadReply(adapter, body);
      if (reply === null) {
        this.pause(task, 'message already sent but no reply received');
        return { reply: '', sent: false, paused: true };
      }
      this.store.updateMessage(existing.id, 'received', reply);
      this.audit.record('ReplyReceived', {
        taskId: task.id,
        correlationId: task.correlationId,
        fromId: step.toAdapterId,
        length: reply.length,
      });
      this.store.appendEvent({
        taskId: task.id,
        type: 'ReplyReceived',
        payload: { fromId: step.toAdapterId, length: reply.length },
      });
      this.events?.emitEvent('ReplyReceived', {
        taskId: task.id,
        fromId: step.toAdapterId,
        length: reply.length,
      });
      return { reply, sent: false, paused: false };
    }

    // An earlier send failed for good: do not send again without the manager.
    if (existing && existing.status === 'failed') {
      this.pause(task, `an earlier send to '${adapter.id}' failed; confirm before sending again`);
      return { reply: '', sent: false, paused: true };
    }

    const approved = await this.approval.requestApproval({
      adapterId: adapter.id,
      preview: redactText(body.slice(0, 200)),
    });
    if (!approved) {
      this.pause(task, `send to '${adapter.id}' was not approved`);
      return { reply: '', sent: false, paused: true };
    }

    const message: Message = {
      id: existing?.id ?? randomUUID(),
      taskId: task.id,
      correlationId: task.correlationId,
      fromId: step.fromId,
      toId: step.toAdapterId,
      subject: step.subject,
      body,
      reply: null,
      contentHash,
      status: 'draft',
      createdAt: new Date().toISOString(),
    };
    if (!existing) {
      this.store.insertMessage(message);
    }

    await this.withRetry(() => this.recoverOnError(adapter, () => adapter.write(body)));
    // Marked as sent before the actual send: if we crash mid-send we must not
    // resend on resume, we ask the manager.
    this.store.updateMessage(message.id, 'sent', null);
    try {
      await this.withRetry(() => this.recoverOnError(adapter, () => adapter.send()));
    } catch (error) {
      this.store.updateMessage(message.id, 'failed', null);
      throw error;
    }

    this.audit.record('MessageSent', {
      taskId: task.id,
      correlationId: task.correlationId,
      toId: step.toAdapterId,
      contentHash,
    });
    this.store.appendEvent({
      taskId: task.id,
      type: 'MessageSent',
      payload: { toId: step.toAdapterId, contentHash },
    });
    this.events?.emitEvent('MessageSent', {
      taskId: task.id,
      toId: step.toAdapterId,
      contentHash,
    });

    const reply = await this.tryReadReply(adapter, body);
    if (reply === null) {
      this.pause(task, `no reply from '${adapter.id}' within timeout`);
      return { reply: '', sent: true, paused: true };
    }

    this.store.updateMessage(message.id, 'received', reply);
    this.audit.record('ReplyReceived', {
      taskId: task.id,
      correlationId: task.correlationId,
      fromId: step.toAdapterId,
      length: reply.length,
    });
    this.store.appendEvent({
      taskId: task.id,
      type: 'ReplyReceived',
      payload: { fromId: step.toAdapterId, length: reply.length },
    });
    this.events?.emitEvent('ReplyReceived', {
      taskId: task.id,
      fromId: step.toAdapterId,
      length: reply.length,
    });

    return { reply, sent: true, paused: false };
  }

  private assertCapability(adapter: SiteAdapter, capability: Capability): void {
    if (capability.contractVersion !== CONTRACT_VERSION) {
      throw new AdapterDegradedError(
        `Contract version mismatch for '${adapter.id}': adapter ${capability.contractVersion}, Nova ${CONTRACT_VERSION}`,
        adapter.id,
        capability.domVersion,
      );
    }
    const failed = capability.checks.filter((check) => !check.ok);
    const notReady = capability.features.ready !== true;
    if (failed.length > 0 || notReady) {
      const names = failed.map((check) => check.name).join(', ');
      throw new AdapterDegradedError(
        `Capability check failed for '${adapter.id}' (${capability.domVersion ?? 'unknown dom'})` +
          (names ? `: ${names}` : ''),
        adapter.id,
        capability.domVersion,
      );
    }
  }

  private async tryReadReply(adapter: SiteAdapter, sentText: string): Promise<string | null> {
    try {
      return await this.withRetry(() =>
        adapter.readLastReply({ timeoutMs: this.readReplyTimeoutMs, sentText }),
      );
    } catch (error) {
      // Standard errors (degraded page, rate limit, human needed) must reach run().
      if (error instanceof NovaError) {
        throw error;
      }
      return null;
    }
  }

  /** Runs an operation and, if it fails, lets the adapter put the page back in order. */
  private async recoverOnError(adapter: SiteAdapter, operation: () => Promise<void>): Promise<void> {
    try {
      await operation();
    } catch (error) {
      try {
        await adapter.recover();
      } catch {
        // Recovery is best effort; the retry loop decides what happens next.
      }
      throw error;
    }
  }

  /** Concurrent callers share one connect() per adapter. */
  private ensureConnected(adapter: SiteAdapter): Promise<void> {
    if (this.connected.has(adapter.id)) {
      return Promise.resolve();
    }
    let pending = this.connecting.get(adapter.id);
    if (!pending) {
      pending = this.connectAdapter(adapter).finally(() => {
        this.connecting.delete(adapter.id);
      });
      this.connecting.set(adapter.id, pending);
    }
    return pending;
  }

  private async connectAdapter(adapter: SiteAdapter): Promise<void> {
    const locators =
      this.locators[adapter.id] ??
      ({
        adapterId: adapter.id,
        adapterVersion: adapter.version,
        domVersion: 'unknown',
        locators: {},
      } satisfies LocatorRegistry);

    await adapter.connect({
      browser: this.browser,
      locators,
      notify: this.notify,
    });
    this.connected.add(adapter.id);
  }

  private async withRetry<T>(operation: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (!isRetryable(error)) {
          // Degraded page or human needed: another try would only repeat the problem.
          throw error;
        }
        if (attempt < this.maxAttempts) {
          // Exponential backoff: 1x, 2x, 4x... of the base delay, capped at 8x.
          const backoff = this.retryDelayMs * 2 ** Math.min(attempt - 1, 3);
          const delay =
            error instanceof RateLimitedError && error.retryAfterMs !== undefined
              ? error.retryAfterMs
              : backoff;
          if (delay > 0) {
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private transition(task: Task, to: TaskState): void {
    assertTransition(task.state, to);
    this.store.setTaskState(task.id, to);
    task.state = to;
  }

  private pause(task: Task, reason: string): void {
    this.transition(task, 'WAITING_FOR_USER');
    this.audit.record('TaskWaitingForUser', {
      taskId: task.id,
      correlationId: task.correlationId,
      reason,
    });
    this.store.appendEvent({
      taskId: task.id,
      type: 'TaskWaitingForUser',
      payload: { reason },
    });
    this.events?.emitEvent('TaskWaitingForUser', { taskId: task.id, reason });
    this.notify('warn', `Nova is waiting for you: ${reason}`);
  }

  private fail(task: Task, message: string): void {
    if (!isTerminal(task.state)) {
      this.transition(task, 'FAILED');
    }
    this.store.setTaskState(task.id, 'FAILED', message);
    this.audit.record('TaskFailed', {
      taskId: task.id,
      correlationId: task.correlationId,
      error: message,
    });
    this.store.appendEvent({
      taskId: task.id,
      type: 'TaskFailed',
      payload: { error: message },
    });
    this.events?.emitEvent('TaskFailed', { taskId: task.id, error: message });
    this.notify('error', `Nova task failed: ${message}`);
  }

  private result(
    task: Task,
    hops: number,
    sent: number,
    skipped: number,
    error: string | null,
  ): RunResult {
    return { taskId: task.id, state: task.state, hops, sent, skipped, error };
  }
}
