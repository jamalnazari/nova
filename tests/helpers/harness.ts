import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AuditTrail } from '../../src/core/audit.js';
import type { ApprovalPort, BrowserController, SiteAdapter } from '../../src/core/contracts.js';
import { NovaEventBus } from '../../src/core/events.js';
import { Notifier, MemoryNoticeSink } from '../../src/core/notifier.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { Router } from '../../src/core/router.js';
import { Store } from '../../src/core/store.js';

/** A clock the test moves by hand, so retry times are exact. */
export class FakeClock {
  private time: number;

  /** Starts at 2026-12-22 10:00 UTC unless a start time (ms) is given. The time moves only by advance(). */
  constructor(start = Date.parse('2026-12-22T10:00:00.000Z')) {
    this.time = start;
  }

  now = (): Date => new Date(this.time);

  advance(ms: number): void {
    this.time += ms;
  }
}

/** Approval port the test can switch on and off. Counts every question it is asked. */
export class SwitchApproval implements ApprovalPort {
  asked = 0;
  allow: boolean;
  /** Adapters the manager refuses, even when `allow` is true. */
  readonly deny = new Set<string>();
  /** Runs when a question is asked (tests use it to act at an exact point). */
  onAsk?: (adapterId: string) => void;

  constructor(allow = true) {
    this.allow = allow;
  }

  async requestApproval(info: { adapterId: string }): Promise<boolean> {
    this.asked += 1;
    this.onAsk?.(info.adapterId);
    return this.allow && !this.deny.has(info.adapterId);
  }
}

export interface Harness {
  dir: string;
  dbPath: string;
  store: Store;
  audit: AuditTrail;
  events: NovaEventBus;
  clock: FakeClock;
  approval: SwitchApproval;
  sink: MemoryNoticeSink;
  orchestrator: Orchestrator;
  router: Router;
  /** Opens the same database with a fresh process-like set of objects (simulates a restart). */
  restart(adapters: SiteAdapter[], options?: { owner?: string }): Harness;
  cleanup(): void;
}

export interface HarnessOptions {
  adapters: SiteAdapter[];
  dir?: string;
  clock?: FakeClock;
  approval?: SwitchApproval;
  browser?: BrowserController;
  readReplyTimeoutMs?: number;
  draftMode?: boolean;
  rateLimitRetryMs?: number;
  leaseMs?: number;
  owner?: string;
}

/** A Router + Orchestrator on a file database, so restarts behave like the real app. */
export function makeHarness(options: HarnessOptions): Harness {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'nova-c5-'));
  const dbPath = join(dir, 'nova.db');
  const clock = options.clock ?? new FakeClock();
  const approval = options.approval ?? new SwitchApproval(true);
  const sink = new MemoryNoticeSink();

  const build = (store: Store, adapters: SiteAdapter[], owner?: string) => {
    const audit = new AuditTrail(store);
    const events = new NovaEventBus();
    const orchestrator = new Orchestrator({
      store,
      audit,
      events,
      adapters,
      approval,
      browser: options.browser,
      readReplyTimeoutMs: options.readReplyTimeoutMs ?? 50,
      retryDelayMs: 0,
      rateLimitRetryMs: options.rateLimitRetryMs,
      draftMode: options.draftMode,
      now: clock.now,
    });
    const notifier = new Notifier(store, [sink]);
    const router = new Router({
      store,
      orchestrator,
      notifier,
      knownAdapterIds: adapters.map((adapter) => adapter.id),
      owner,
      leaseMs: options.leaseMs,
      now: clock.now,
    });
    return { audit, events, orchestrator, router };
  };

  const store = new Store(dbPath);
  const built = build(store, options.adapters, options.owner);

  const make = (adapters: SiteAdapter[], owner?: string): Harness => {
    const fresh = new Store(dbPath);
    const parts = build(fresh, adapters, owner);
    return {
      dir,
      dbPath,
      store: fresh,
      clock,
      approval,
      sink,
      ...parts,
      restart: (next, opts) => make(next, opts?.owner),
      cleanup: () => {
        closeQuietly(fresh);
      },
    };
  };

  return {
    dir,
    dbPath,
    store,
    clock,
    approval,
    sink,
    ...built,
    restart: (next, opts) => make(next, opts?.owner),
    cleanup: () => {
      closeQuietly(store);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Closing twice (or after a simulated crash) must not fail a test. */
export function closeQuietly(store: Store): void {
  try {
    store.close();
  } catch {
    // already closed
  }
}
