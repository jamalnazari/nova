import type { SiteAdapter } from './contracts.js';
import type { Store } from './store.js';

/**
 * Health report (Commit 6, read-only). Shows what the manager needs to know
 * before a run: is an emergency stop on, how many tasks wait, and whether each
 * site is reachable and ready. It never sends, writes or changes state.
 *
 * Adapters are passed in by the running process. The ops CLI has none, so its
 * report lists no adapters and says so.
 */

export interface AdapterHealth {
  adapterId: string;
  version: string;
  reachable: boolean;
  ready: boolean;
  /** A panel is open on the page (expected panels are not failures). */
  panelOpen: boolean | null;
  domVersion: string | null;
  missingLocators: string[];
  failedChecks: string[];
  error: string | null;
}

export interface HealthReport {
  schema: 'nova.health/1';
  at: string;
  /** False when a stop is on or any checked adapter is not ready. */
  ok: boolean;
  emergencyStop: boolean;
  adaptersChecked: number;
  tasks: Record<string, number>;
  queue: Record<string, number>;
  leases: number;
  adapters: AdapterHealth[];
}

export async function buildHealthReport(
  store: Store,
  adapters: readonly SiteAdapter[],
  now: Date = new Date(),
): Promise<HealthReport> {
  const checked: AdapterHealth[] = [];
  for (const adapter of adapters) {
    checked.push(await checkAdapter(adapter));
  }
  return assemble(store, checked, now);
}

/**
 * Store-only report (Commit 7, open item 26). The ops CLI has no adapters and
 * never opens the browser, so it reports the database state only. Browser
 * checks are a separate, explicit, read-only step: `npm run live-check`.
 */
export function buildStoreHealth(store: Store, now: Date = new Date()): HealthReport {
  return assemble(store, [], now);
}

function assemble(store: Store, checked: AdapterHealth[], now: Date): HealthReport {
  const emergencyStop = store.emergencyStop() !== null;
  return {
    schema: 'nova.health/1',
    at: now.toISOString(),
    ok: !emergencyStop && checked.every((item) => item.reachable && item.ready),
    emergencyStop,
    adaptersChecked: checked.length,
    tasks: store.countTasksByState(),
    queue: store.countQueueByStatus(),
    leases: store.leaseList().length,
    adapters: checked,
  };
}

async function checkAdapter(adapter: SiteAdapter): Promise<AdapterHealth> {
  try {
    const capability = await adapter.capabilityCheck();
    const missing = (capability.metadata?.missingLocators ?? []).slice();
    return {
      adapterId: adapter.id,
      version: adapter.version,
      reachable: true,
      ready: capability.features.ready === true,
      panelOpen: typeof capability.features.panelOpen === 'boolean' ? capability.features.panelOpen : null,
      domVersion: capability.domVersion,
      missingLocators: missing,
      failedChecks: capability.checks.filter((check) => !check.ok).map((check) => check.name),
      error: null,
    };
  } catch (error) {
    // Unreachable is a result, not a crash: the report still goes out.
    return {
      adapterId: adapter.id,
      version: adapter.version,
      reachable: false,
      ready: false,
      panelOpen: null,
      domVersion: null,
      missingLocators: [],
      failedChecks: [],
      error: error instanceof Error ? error.name : 'unknown error',
    };
  }
}
