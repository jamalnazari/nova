import { KNOWN_ADAPTER_IDS } from '../adapters/known-adapters.js';
import type { LiveSites } from '../browser/site-set.js';
import { AuditTrail } from '../core/audit.js';
import type { BrowserController, LocatorRegistry } from '../core/contracts.js';
import { Notifier, type NoticeSink } from '../core/notifier.js';
import { Orchestrator } from '../core/orchestrator.js';
import { Router, type PumpResult } from '../core/router.js';
import type { Store } from '../core/store.js';

/**
 * The live runner (Commit 15): the one process that writes to and sends from the
 * sites. It runs the Router, which runs the Orchestrator, with three fixed rules:
 *
 *  1. Draft Mode is always on. Text is typed into the editor, and nothing is sent
 *     until the manager approves that exact message (Router.approveSend). The
 *     runner has no setting that turns it off.
 *  2. Messengers need a second, separate approval at the click (SendApprovalPort,
 *     Commit 12 and 14). The sites are built with it by createLiveSites.
 *  3. The approval port answers only from the store. Nothing in this process
 *     decides on the manager's behalf.
 *
 * The runner does not read or store cookies, tokens or passwords. It does not log
 * in, import contacts or upload files.
 */

/** The approval port the Orchestrator asks when Draft Mode is off. The runner never turns Draft Mode off, so it always refuses. */
const NEVER_APPROVES = {
  requestApproval: async (): Promise<boolean> => false,
};

export interface NovaRunnerOptions {
  store: Store;
  browser: BrowserController;
  sites: LiveSites;
  /** Lease owner name (one per process). */
  owner: string;
  sinks?: NoticeSink[];
  now?: () => Date;
  /** Retry wait after a rate limit (default: Orchestrator default). */
  rateLimitRetryMs?: number;
  readReplyTimeoutMs?: number;
  leaseMs?: number;
}

export interface RunOptions {
  /** Wait between checks when nothing is due (default 1000 ms). */
  pollMs?: number;
  /** Checked before each step. The loop ends once it returns true. */
  shouldStop: () => boolean;
  /** Waits between checks. Tests replace it so they do not really sleep. */
  sleep?: (ms: number) => Promise<void>;
}

export class NovaRunner {
  readonly router: Router;
  readonly orchestrator: Orchestrator;
  readonly locators: Record<string, LocatorRegistry>;

  constructor(options: NovaRunnerOptions) {
    this.locators = options.sites.locators;
    this.orchestrator = new Orchestrator({
      store: options.store,
      audit: new AuditTrail(options.store),
      adapters: options.sites.adapters,
      browser: options.browser,
      locators: options.sites.locators,
      approval: NEVER_APPROVES,
      draftMode: true,
      notify: (level, message) => console.log(`[nova:${level}] ${message}`),
      now: options.now,
      rateLimitRetryMs: options.rateLimitRetryMs,
      readReplyTimeoutMs: options.readReplyTimeoutMs,
    });
    this.router = new Router({
      store: options.store,
      orchestrator: this.orchestrator,
      notifier: new Notifier(options.store, options.sinks ?? []),
      knownAdapterIds: KNOWN_ADAPTER_IDS,
      owner: options.owner,
      leaseMs: options.leaseMs,
      now: options.now,
    });
  }

  /**
   * One step: expire overdue send requests, then run the next due task. Returns
   * null when nothing is due or an emergency stop is active. Nothing is sent by
   * this step unless the manager has already approved it.
   */
  async step(): Promise<PumpResult | null> {
    this.router.sendRequests.expireDue();
    return this.router.pumpOnce();
  }

  /**
   * Runs steps until shouldStop() returns true. Each step is awaited, so a stop
   * takes effect after the step in progress. A messenger send waiting for the
   * manager is part of that step: the loop does not skip past it.
   */
  async run(options: RunOptions): Promise<void> {
    const pollMs = options.pollMs ?? 1000;
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    while (!options.shouldStop()) {
      const result = await this.step();
      if (result === null) {
        await sleep(pollMs);
      }
    }
  }
}
