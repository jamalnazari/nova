import {
  CONTRACT_VERSION,
  type AdapterContext,
  type Capability,
  type OperationalStatus,
  type SiteAdapter,
} from '../contracts.js';
import {
  AdapterDegradedError,
  HumanInterventionRequiredError,
  RateLimitedError,
  TransientError,
} from '../errors.js';

/**
 * Mock site adapter.
 *
 * Pre-condition #8 (ChatGPT): every flow is proven against a mock before a
 * real browser is touched. Commit 1 ships mocks only - no Playwright, no
 * network, no real account.
 */
export interface MockAdapterOptions {
  id: string;
  version?: string;
  domVersion?: string;
  /** Scripted replies, returned one per readLastReply() call. */
  replies?: string[];
  /** Reply used when the script runs out. */
  fallbackReply?: string;
  /** When false the capability check fails, exactly like a broken DOM. */
  ready?: boolean;
  /** When true the adapter never answers - used to test a dropped connection. */
  noReply?: boolean;
  /** Contract version this mock claims to implement (tests use other values to check the gate). */
  contractVersion?: string;
  /** Operational status reported to the Orchestrator's gate (default READY). */
  operationalStatus?: OperationalStatus;
  /**
   * Injects a failure into one method. `kind` picks the standard error:
   * transient (plain Error, retried), degraded, rateLimited, humanIntervention.
   */
  failOn?: {
    method: 'write' | 'send' | 'readLastReply';
    times?: number;
    message?: string;
    kind?: 'transient' | 'degraded' | 'rateLimited' | 'humanIntervention';
  };
}

export interface AdapterCall {
  method: string;
  arg?: unknown;
}

export class MockSiteAdapter implements SiteAdapter {
  readonly id: string;
  readonly version: string;
  readonly contractVersion: string;
  readonly calls: AdapterCall[] = [];
  readonly drafts: string[] = [];

  private readonly domVersion: string;
  private readonly replies: string[];
  private readonly fallbackReply: string;
  private readonly ready: boolean;
  private status: OperationalStatus;
  private readonly noReply: boolean;
  private readonly failOn?: MockAdapterOptions['failOn'];
  private remainingFailures: number;
  private replyIndex = 0;

  constructor(options: MockAdapterOptions) {
    this.id = options.id;
    this.version = options.version ?? '0.1.0';
    this.contractVersion = options.contractVersion ?? CONTRACT_VERSION;
    this.domVersion = options.domVersion ?? 'mock-dom-1';
    this.replies = options.replies ?? [];
    this.fallbackReply = options.fallbackReply ?? 'ack';
    this.ready = options.ready ?? true;
    this.status = options.operationalStatus ?? 'READY';
    this.noReply = options.noReply ?? false;
    this.failOn = options.failOn;
    this.remainingFailures = options.failOn?.times ?? 1;
  }

  async connect(ctx: AdapterContext): Promise<void> {
    this.calls.push({ method: 'connect' });
    void ctx;
  }

  async capabilityCheck(): Promise<Capability> {
    this.calls.push({ method: 'capabilityCheck' });
    return {
      adapterId: this.id,
      adapterVersion: this.version,
      contractVersion: this.contractVersion,
      domVersion: this.domVersion,
      features: {
        ready: this.ready,
        editor: true,
        sendButton: this.ready,
      },
      checks: [
        { name: 'editor-found', ok: true },
        { name: 'send-button-found', ok: this.ready },
      ],
    };
  }

  /** Not recorded in `calls`: the gate runs before every write and send, and tests compare call lists. */
  async operationalStatus(): Promise<OperationalStatus> {
    return this.status;
  }

  /** Test hook: changes the status the gate sees (for example, after a recover). */
  setOperationalStatus(status: OperationalStatus): void {
    this.status = status;
  }

  async isReady(): Promise<boolean> {
    this.calls.push({ method: 'isReady' });
    return this.ready;
  }

  async write(text: string): Promise<void> {
    // The attempt is recorded before the failure, so retries are visible.
    this.calls.push({ method: 'write', arg: text });
    this.maybeFail('write');
    this.drafts.push(text);
  }

  async send(): Promise<void> {
    this.calls.push({ method: 'send' });
    this.maybeFail('send');
  }

  async readLastReply(opts: { timeoutMs: number }): Promise<string | null> {
    void opts;
    this.calls.push({ method: 'readLastReply' });
    this.maybeFail('readLastReply');
    if (this.noReply) {
      return null;
    }
    if (this.replyIndex < this.replies.length) {
      const reply = this.replies[this.replyIndex];
      this.replyIndex += 1;
      return reply ?? null;
    }
    return this.fallbackReply;
  }

  async recover(): Promise<void> {
    this.calls.push({ method: 'recover' });
  }

  async diagnose(): Promise<Record<string, unknown>> {
    this.calls.push({ method: 'diagnose' });
    return { adapterId: this.id, drafts: this.drafts.length, sends: this.countCalls('send') };
  }

  countCalls(method: string): number {
    return this.calls.filter((call) => call.method === method).length;
  }

  private maybeFail(method: 'write' | 'send' | 'readLastReply'): void {
    if (!this.failOn || this.failOn.method !== method || this.remainingFailures <= 0) {
      return;
    }
    this.remainingFailures -= 1;
    const message = this.failOn.message ?? `Failure in ${method} on '${this.id}'`;
    switch (this.failOn.kind ?? 'transient') {
      case 'degraded':
        throw new AdapterDegradedError(message, this.id, this.domVersion);
      case 'rateLimited':
        throw new RateLimitedError(message, this.id, 0);
      case 'humanIntervention':
        throw new HumanInterventionRequiredError(message, this.id);
      default:
        throw new TransientError(message, this.id);
    }
  }
}
