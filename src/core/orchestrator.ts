import { createHash, randomUUID } from 'node:crypto';

import {
  CONTRACT_VERSION,
  type ApprovalPort,
  type AuditEventType,
  type BrowserController,
  type Capability,
  type CreateTaskOptions,
  type LocatorRegistry,
  type Message,
  type PauseInfo,
  type RelayHop,
  type RunResult,
  type SiteAdapter,
  type Task,
  type TaskState,
  type WorkflowEngine,
} from './contracts.js';
import type { AuditTrail } from './audit.js';
import { ERROR_CODES, SendNotSentError } from './errors.js';
import {
  AdapterDegradedError,
  HumanInterventionRequiredError,
  NovaError,
  RateLimitedError,
  TransientError,
  isRetryable,
} from './errors.js';
import {
  EVENT_PAYLOAD_VERSION,
  type EventEnvelope,
  type NovaEventBus,
  type NovaEventMap,
  type NovaEventName,
  type NovaEventPayload,
} from './events.js';
import { assertTransition, isTerminal } from './state-machine.js';
import type { Store } from './store.js';
import { redactText } from './redact.js';

export type { CreateTaskOptions, RelayHop, RunResult } from './contracts.js';

/**
 * Workflow Engine / Orchestrator.
 *
 * - event driven (ChatGPT pre-condition #2); every event carries the v1 envelope
 * - idempotent: every hop is keyed by (correlationId, contentHash, toId), so a
 *   resume or a retry never sends the same message twice (pre-condition #3)
 * - human-in-the-loop: every send goes through the ApprovalPort
 * - a dropped connection never triggers an automatic re-send: the task pauses
 *   in WAITING_FOR_USER and asks the manager
 * - a failed message is sent again only with an explicit, single-use approval
 *   (Store.resendApprove), never automatically
 *
 * Notifications and queueing are not done here: the Router reads RunResult.pause.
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
  /** Minimum wait after a rate limit before the queue retries (default 60 s). */
  rateLimitRetryMs?: number;
  /** Clock used for approval and event timestamps (tests inject one). */
  now?: () => Date;
  /**
   * Draft Mode (Commit 7). The text is typed into the editor, but nothing is
   * sent until the manager approves that exact message (Router.approveSend).
   * Typing is not sending, so the question before writing is skipped in this
   * mode. Off by default; live use switches it on.
   */
  draftMode?: boolean;
}

export const DEFAULT_RATE_LIMIT_RETRY_MS = 60_000;

export interface HopOutcome {
  reply: string;
  sent: boolean;
  paused: boolean;
  pause?: PauseInfo;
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

interface HopStep {
  taskId: string;
  index: number;
  fromId: string;
  toAdapterId: string;
  subject: string;
  body: string;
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
  private readonly rateLimitRetryMs: number;
  private readonly now: () => Date;
  private readonly draftMode: boolean;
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
    this.rateLimitRetryMs = options.rateLimitRetryMs ?? DEFAULT_RATE_LIMIT_RETRY_MS;
    this.now = options.now ?? (() => new Date());
    this.draftMode = options.draftMode ?? false;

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

  /** The stop flag lives in the database, so every process sees the same answer. */
  stopActive(): boolean {
    return this.store.emergencyStop() !== null;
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
      const now = this.now().toISOString();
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

      const payload = { taskId: id, correlationId, hops: hops.length };
      this.audit.record('TaskCreated', payload);
      this.store.appendEvent({
        taskId: id,
        type: 'TaskCreated',
        payload: { ...payload, ...this.envelope(fresh, null) },
      });
      return { task: fresh, created: true };
    });

    // Events go out only after the commit, so a listener never sees a task
    // that could still be rolled back.
    if (created) {
      this.events?.emitEvent('TaskCreated', {
        ...this.envelope(task, null),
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

  /** Runs (or resumes) a task. Never throws on adapter failures: the task ends in FAILED or WAITING_FOR_USER. */
  async run(taskId: string): Promise<RunResult> {
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new Error(`Unknown task: ${taskId}`);
    }
    if (isTerminal(task.state)) {
      return this.result(task, 0, 0, 0, task.error, null);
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
        if (this.stopActive()) {
          return this.pauseAndReturn(task, steps.length, sent, skipped, {
            kind: 'WAITING_FOR_USER',
            reason: `${ERROR_CODES.EMERGENCY_STOP}: nothing is sent until the stop is cleared`,
          });
        }
        const body = step.body.replaceAll('{{prev}}', previousReply);
        const outcome = await this.runHop(task, step, body);

        if (outcome.paused) {
          return this.result(task, steps.length, sent, skipped, null, outcome.pause ?? null);
        }
        if (outcome.sent) {
          sent += 1;
        } else {
          skipped += 1;
        }
        previousReply = outcome.reply;
        this.store.setTaskProgress(task.id, step.index + 1);
      }

      this.emit(task, null, 'RouteCompleted', { taskId: task.id, hops: steps.length });
      this.transition(task, 'COMPLETED');
      this.emit(task, null, 'TaskCompleted', { taskId: task.id });

      return this.result(task, steps.length, sent, skipped, null, null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof HumanInterventionRequiredError) {
        // Not a bug: a person must unblock the page.
        return this.pauseAndReturn(task, steps.length, sent, skipped, {
          kind: 'WAITING_FOR_USER',
          reason: `${error.name}: ${message}`,
        });
      }
      if (error instanceof RateLimitedError) {
        // The site's hint is a minimum; our own floor applies on top of it.
        const retryAfterMs = Math.max(error.retryAfterMs ?? 0, this.rateLimitRetryMs);
        return this.pauseAndReturn(task, steps.length, sent, skipped, {
          kind: 'RATE_LIMITED',
          reason: `${error.name}: ${message}`,
          retryAfterMs,
        });
      }
      const label = error instanceof NovaError ? `${error.name}: ${message}` : message;
      this.fail(task, label);
      return this.result(task, steps.length, sent, skipped, label, null);
    }
  }

  private async runHop(task: Task, step: HopStep, body: string): Promise<HopOutcome> {
    const adapter = this.adapters.get(step.toAdapterId);
    if (!adapter) {
      // Not a bug and not a failure: this process cannot run the hop. The task
      // waits so that a process with the adapter can take it.
      return this.pauseHop(task, step.index, {
        kind: 'WAITING_FOR_USER',
        reason: `adapter '${step.toAdapterId}' is not registered in this process`,
      });
    }

    await this.ensureConnected(adapter);

    const contentHash = hashContent(body, step.toAdapterId);
    const existing = this.store.findMessage(task.correlationId, contentHash, step.toAdapterId);

    // Already delivered and answered: never send twice.
    if (existing && existing.status === 'received') {
      this.emit(task, step.index, 'MessageSkipped', {
        taskId: task.id,
        toId: step.toAdapterId,
        contentHash,
        reason: 'already-received',
      });
      return { reply: existing.reply ?? '', sent: false, paused: false };
    }

    this.emit(task, step.index, 'MessageQueued', {
      taskId: task.id,
      correlationId: task.correlationId,
      toId: step.toAdapterId,
    });

    // Before the capability check: a recovery screen removes the composer, which
    // the capability check would report as a degraded page. Recover first, then check.
    await this.checkOperational(adapter, 'write', existing?.id ?? null);
    const capability = await adapter.capabilityCheck();
    this.assertCapability(adapter, capability);
    this.emit(task, step.index, 'AdapterReady', {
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
        return this.pauseHop(task, step.index, {
          kind: 'WAITING_FOR_USER',
          reason: 'message already sent but no reply received',
        });
      }
      this.store.updateMessage(existing.id, 'received', reply);
      this.emit(task, step.index, 'ReplyReceived', {
        taskId: task.id,
        fromId: step.toAdapterId,
        length: reply.length,
      });
      return { reply, sent: false, paused: false };
    }

    // A stored draft was approved before it was written (the row is created
    // only after approval), so resuming it does not ask again.
    // A draft written in Draft Mode has a pending send row: it is not approved,
    // whatever the process setting is now.
    const alreadyApproved = existing?.status === 'draft' && this.store.sendApprovalFor(existing.id) === null;

    // An earlier send failed for good: only an explicit, unused approval
    // allows another send. Checked before anything is written.
    let resendApproved = false;
    if (existing && existing.status === 'failed') {
      const approval = this.store.resendApprovalFor(existing.id);
      if (!approval || approval.usedAt !== null) {
        return this.pauseHop(task, step.index, {
          kind: 'HUMAN_APPROVAL_REQUIRED',
          reason: `an earlier send to '${adapter.id}' failed; approve the resend of message ${existing.id} first`,
        });
      }
      resendApproved = true;
    }

    if (!alreadyApproved && !this.draftMode) {
      const preview = redactText(body.slice(0, 200));
      const approved = await this.approval.requestApproval({ adapterId: adapter.id, preview });
      if (!approved) {
        return this.pauseHop(task, step.index, {
          kind: 'HUMAN_APPROVAL_REQUIRED',
          reason: `send to '${adapter.id}' was not approved`,
        });
      }
    }

    // Last checkpoint before anything is written. No await follows until the
    // write below, so a stop requested during the approval is honoured here.
    if (this.stopActive()) {
      return this.pauseHop(task, step.index, {
        kind: 'WAITING_FOR_USER',
        reason: `${ERROR_CODES.EMERGENCY_STOP}: nothing is sent until the stop is cleared`,
      });
    }

    if (resendApproved && existing) {
      // Single use: consumed right before the resend starts.
      if (!this.store.resendConsume(existing.id, this.now().toISOString())) {
        return this.pauseHop(task, step.index, {
          kind: 'HUMAN_APPROVAL_REQUIRED',
          reason: `the resend approval for message ${existing.id} was already used`,
        });
      }
      this.store.updateMessage(existing.id, 'draft', null);
      this.audit.record('ResendUsed', { taskId: task.id, correlationId: task.correlationId, messageId: existing.id });
      this.note(task, step.index, 'ResendUsed', { messageId: existing.id });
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
      createdAt: this.now().toISOString(),
    };
    if (!existing) {
      this.store.insertMessage(message);
    }
    if (this.draftMode) {
      // Waits for the manager's approval (Router.approveSend). Survives restarts,
      // and makes a process without Draft Mode refuse to send it.
      this.store.sendPending(message.id);
    }

    await this.withRetry(() => this.recoverOnError(adapter, 'write', message.id, () => adapter.write(body)));
    if (this.stopActive()) {
      // Text is typed but not sent. The message stays a draft; resume writes the
      // same text again (idempotent) and only then sends.
      return this.pauseHop(task, step.index, {
        kind: 'WAITING_FOR_USER',
        reason: `${ERROR_CODES.EMERGENCY_STOP}: text typed, not sent`,
      });
    }
    // Before the approval is consumed and before the message is marked sent: a
    // blocked send leaves the draft and its approval exactly as they were.
    await this.checkOperational(adapter, 'send', message.id);
    if (this.draftMode) {
      // Draft Mode: the text is in the editor. Sending needs an unused approval
      // of this exact message, consumed here, right before the click.
      if (!this.store.sendConsume(message.id, this.now().toISOString())) {
        return this.pauseHop(task, step.index, {
          kind: 'HUMAN_APPROVAL_REQUIRED',
          reason: `draft for '${adapter.id}' is in the editor; approve the send of message ${message.id} first`,
        });
      }
      this.note(task, step.index, 'SendUsed', { messageId: message.id });
    }
    // Marked as sent before the actual send: if we crash mid-send we must not
    // resend on resume, we ask the manager.
    this.store.updateMessage(message.id, 'sent', null);
    try {
      await this.withRetry(() => this.recoverOnError(adapter, 'send', message.id, () => adapter.send()));
    } catch (error) {
      // A rate limit means the site refused the message: it is still a draft,
      // so the queue can retry it without a new approval. A refusal from the
      // adapter before the click (SendNotSentError) also means nothing was sent,
      // so it stays a draft (Commit 13, open item 45). Anything else is a send
      // that may or may not have gone out, so it needs the manager.
      const notSent = error instanceof RateLimitedError || error instanceof SendNotSentError;
      this.store.updateMessage(message.id, notSent ? 'draft' : 'failed', null);
      throw error;
    }

    this.emit(task, step.index, 'MessageSent', {
      taskId: task.id,
      toId: step.toAdapterId,
      contentHash,
    });

    const reply = await this.tryReadReply(adapter, body);
    if (reply === null) {
      return this.pauseHop(task, step.index, {
        kind: 'WAITING_FOR_USER',
        reason: `no reply from '${adapter.id}' within timeout`,
      });
    }

    this.store.updateMessage(message.id, 'received', reply);
    this.emit(task, step.index, 'ReplyReceived', {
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
      const missing = capability.metadata?.missingLocators ?? [];
      const drift = missing.length > 0 ? `; missing locators: ${missing.join(', ')}` : '';
      throw new AdapterDegradedError(
        `Capability check failed for '${adapter.id}' (${capability.domVersion ?? 'unknown dom'})` +
          (names ? `: ${names}` : '') +
          drift,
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
      // A transient failure after the send means "no reply yet": the task pauses
      // and the manager decides. It is never a reason to send again.
      if (error instanceof TransientError) {
        return null;
      }
      // Other standard errors (degraded page, rate limit, human needed) must reach run().
      if (error instanceof NovaError) {
        throw error;
      }
      return null;
    }
  }

  /**
   * Operational gate (Commit 15 addendum, rule changed in Commit 16). Runs before
   * every write and every send, so the page is classified before anything is
   * typed or clicked. It runs ahead of the approval question for a write, so a
   * recovery there asks the manager nothing.
   *  - RATE_LIMITED: RateLimitedError, so the queue retries later.
   *  - NEEDS_LOGIN, DOM_CHANGED: HumanInterventionRequired (WAITING_FOR_USER).
   *  - LIMIT_REACHED, NEEDS_NEW_CHAT: recover() once, then the status is read again.
   *
   * Commit 16: a recovery always ends the hop with WAITING_FOR_USER. Once recover()
   * has run and the page is READY, nothing is typed or clicked in this hop, and no
   * approval is asked. The resume starts the gate again. The approval already
   * given for this message (if any) is spent here, so the resume needs a new one.
   * That covers Draft Mode too: the draft approval is asked again.
   *
   * `approvalOf` is the message whose approval to spend, or null when the message
   * has no row yet (nothing to spend).
   */
  private async checkOperational(
    adapter: SiteAdapter,
    phase: 'write' | 'send',
    approvalOf: string | null,
  ): Promise<void> {
    const status = await adapter.operationalStatus();
    if (status === 'READY') {
      return;
    }
    if (status === 'RATE_LIMITED') {
      throw new RateLimitedError(`${adapter.id} is rate limited`, adapter.id);
    }
    if (status === 'NEEDS_LOGIN') {
      throw new HumanInterventionRequiredError(
        `${adapter.id}: the site shows its sign-in page. Log in yourself, then resume`,
        adapter.id,
      );
    }
    if (status === 'DOM_CHANGED') {
      throw new HumanInterventionRequiredError(
        `${adapter.id}: the page no longer matches the calibrated layout; recalibrate, then resume`,
        adapter.id,
      );
    }
    if (status !== 'LIMIT_REACHED' && status !== 'NEEDS_NEW_CHAT') {
      throw new HumanInterventionRequiredError(`${adapter.id}: unexpected status ${String(status)}`, adapter.id);
    }

    let failure: string | null = null;
    try {
      await adapter.recover();
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (approvalOf !== null) {
      // Spent even when recovery failed: the approval was given for the page as it was.
      this.store.spendSendApproval(approvalOf, this.now().toISOString());
    }
    if (failure !== null) {
      throw new HumanInterventionRequiredError(
        `${adapter.id}: recovery from ${status} failed (${failure}); continue the chat yourself, then resume`,
        adapter.id,
      );
    }
    const after = await adapter.operationalStatus();
    if (after !== 'READY') {
      throw new HumanInterventionRequiredError(
        `${adapter.id}: still ${after} after recovery; continue the chat yourself, then resume`,
        adapter.id,
      );
    }
    // Recovered. This hop stops here, whatever the phase: nothing is typed or clicked,
    // and no approval is asked. A new approval is needed on the resume.
    const nothing =
      phase === 'send'
        ? 'The draft is kept and nothing was clicked.'
        : 'Nothing was typed.';
    throw new HumanInterventionRequiredError(
      `${adapter.id}: recovered from ${status}. ${nothing} Resume to continue; a new approval is required.`,
      adapter.id,
    );
  }

  /**
   * Runs a write or a send and, when it fails, lets the adapter put the page back
   * in order (Commit 17, open item 52). A recovery never continues the hop by
   * itself: like the operational gate, it ends in WAITING_FOR_USER, so the
   * manager resumes (and approves again) after seeing the page.
   *  - RateLimitedError: a refusal, not a broken page. No recover() is called;
   *    the retry loop and the queue handle it as before (RATE_LIMITED pause).
   *  - HumanInterventionRequiredError (including SendNotSentError): recover() is
   *    tried, the approval is spent, and the original error is kept, so the message
   *    stays a draft only when the adapter promised nothing was sent.
   *  - TransientError: recover() is tried, the approval is spent, and the hop
   *    pauses as WAITING_FOR_USER. The retry loop does not try the operation again.
   *  - Any other error (for example AdapterDegradedError): recover() is tried, the
   *    approval is spent, and the error is rethrown unchanged (FAILED, as before).
   */
  private async recoverOnError(
    adapter: SiteAdapter,
    phase: 'write' | 'send',
    approvalOf: string | null,
    operation: () => Promise<void>,
  ): Promise<void> {
    try {
      await operation();
    } catch (error) {
      if (error instanceof RateLimitedError) {
        // No recover() here: a rate limit is the site refusing, and the retry loop
        // and the queue already know how to wait for it.
        throw error;
      }
      let failure: string | null = null;
      try {
        await adapter.recover();
      } catch (recoverError) {
        failure = recoverError instanceof Error ? recoverError.message : String(recoverError);
      }
      if (approvalOf !== null) {
        // Recovery may have changed the page: any approval given before it is spent,
        // the same rule as the operational gate (Commit 16).
        this.store.spendSendApproval(approvalOf, this.now().toISOString());
      }
      if (error instanceof HumanInterventionRequiredError) {
        // Already a stop for the manager (SendNotSentError included). Keep its type
        // and message: only SendNotSentError promises that nothing was clicked.
        throw error;
      }
      if (error instanceof TransientError) {
        const detail = failure === null ? '' : `; recovery failed: ${failure}`;
        const what = phase === 'write' ? 'Nothing was sent.' : 'The send may or may not have gone out.';
        throw new HumanInterventionRequiredError(
          `${adapter.id}: ${phase} failed (${error.message})${detail}. The page was recovered. ${what} Resume to try again; a new approval is required.`,
          adapter.id,
        );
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

  // ------------------------------------------------------ state and events

  /** Every envelope field, so no event can leave without its task and correlation. */
  private envelope(task: Pick<Task, 'id' | 'correlationId'>, step: number | null): EventEnvelope {
    return {
      v: EVENT_PAYLOAD_VERSION,
      taskId: task.id,
      correlationId: task.correlationId,
      step,
    };
  }

  /**
   * One relay event: audit trail, stored task event, then the live bus.
   * Same order as before (audit, store, bus), now with the v1 envelope.
   */
  private emit<K extends NovaEventName>(
    task: Task,
    step: number | null,
    name: K,
    payload: NovaEventMap[K],
  ): void {
    this.audit.record(name as AuditEventType, {
      taskId: task.id,
      correlationId: task.correlationId,
      ...(payload as Record<string, unknown>),
    });
    const full = { ...payload, ...this.envelope(task, step) } as NovaEventPayload<K>;
    this.store.appendEvent({ taskId: task.id, type: name, payload: full as unknown as Record<string, unknown> });
    this.events?.emitEvent(name, full);
  }

  /** Task events that are not part of the relay event set (state, queue, notices, approvals). Stored, not bus-emitted. */
  note(task: Task, step: number | null, type: AuditEventType, payload: Record<string, unknown>): void {
    this.store.appendEvent({
      taskId: task.id,
      type,
      payload: { ...payload, ...this.envelope(task, step) },
    });
  }

  private transition(task: Task, to: TaskState, error: string | null = null): void {
    const from = task.state;
    assertTransition(from, to);
    this.store.setTaskState(task.id, to, error);
    task.state = to;
    task.error = error;
    this.note(task, null, 'TaskStateChanged', { from, to });
  }

  private pauseHop(task: Task, step: number, info: PauseInfo): HopOutcome {
    this.pause(task, step, info);
    return { reply: '', sent: false, paused: true, pause: info };
  }

  private pauseAndReturn(
    task: Task,
    hops: number,
    sent: number,
    skipped: number,
    info: PauseInfo,
  ): RunResult {
    this.pause(task, null, info);
    return this.result(task, hops, sent, skipped, null, info);
  }

  private pause(task: Task, step: number | null, info: PauseInfo): void {
    this.transition(task, 'WAITING_FOR_USER');
    this.emit(task, step, 'TaskWaitingForUser', {
      taskId: task.id,
      reason: info.reason,
      kind: info.kind,
      ...(info.retryAfterMs !== undefined ? { retryAfterMs: info.retryAfterMs } : {}),
    });
  }

  private fail(task: Task, message: string): void {
    if (!isTerminal(task.state)) {
      this.transition(task, 'FAILED', message);
    } else {
      this.store.setTaskState(task.id, 'FAILED', message);
    }
    this.emit(task, null, 'TaskFailed', { taskId: task.id, error: message });
  }

  private result(
    task: Task,
    hops: number,
    sent: number,
    skipped: number,
    error: string | null,
    pause: PauseInfo | null,
  ): RunResult {
    return { taskId: task.id, state: task.state, hops, sent, skipped, error, pause };
  }
}
