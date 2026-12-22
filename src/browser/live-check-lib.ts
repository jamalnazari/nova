import type { AdapterContext, BrowserController, LocatorRegistry } from '../core/contracts.js';
import { DomChatAdapter, type SiteObservation } from '../adapters/common/dom-chat-adapter.js';

/**
 * Read-only live check (Commit 7). For each site adapter it finds the site's
 * tab and observes the page: which elements exist, whether the send button is
 * enabled, and the DOM fingerprint. It never types, clicks, focuses, sends or
 * changes anything. The manager runs it on the laptop with the real Chrome, and
 * copies the fingerprints it prints into the locator registries.
 *
 * This file is the only part that the tests run. It takes a BrowserController
 * so that a fixture can stand in for Chrome.
 */

export const LIVE_CHECK_SCHEMA = 'nova.live-check/1';

export interface LiveCheckReport {
  schema: typeof LIVE_CHECK_SCHEMA;
  at: string;
  readOnly: true;
  sites: SiteObservation[];
  notes: string[];
}

/** The endpoint must be set on purpose. The check never guesses a Chrome address. */
export function liveCheckEndpoint(env: NodeJS.ProcessEnv): string {
  const endpoint = (env.NOVA_CDP_URL ?? '').trim();
  if (endpoint.length === 0) {
    throw new LiveCheckUsageError(
      'NOVA_CDP_URL is not set. Start Chrome with remote debugging on this machine, then set NOVA_CDP_URL=http://127.0.0.1:9222',
    );
  }
  return endpoint;
}

export class LiveCheckUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveCheckUsageError';
  }
}

/** Connects each adapter to its tab (if any) and observes it. Read-only by construction. */
export async function runLiveCheck(
  browser: BrowserController,
  adapters: readonly DomChatAdapter[],
  at: Date,
): Promise<LiveCheckReport> {
  const sites: SiteObservation[] = [];
  const notes: string[] = [];
  for (const adapter of adapters) {
    // An empty registry keeps the adapter's own registry (see DomChatAdapter.connect).
    const context: AdapterContext = {
      browser,
      locators: emptyRegistry(adapter.id, adapter.version),
      notify: (_level, message) => notes.push(`${adapter.id}: ${message}`),
    };
    try {
      await adapter.connect(context);
    } catch {
      // No tab for this site: observe() reports it, nothing else is needed here.
    }
    const observation = await adapter.observe();
    if (!observation.tab.found) {
      notes.push(`${adapter.id}: no tab open; open the site in the Nova Chrome profile and run again`);
    }
    sites.push(observation);
  }
  return { schema: LIVE_CHECK_SCHEMA, at: at.toISOString(), readOnly: true, sites, notes };
}

export function emptyRegistry(adapterId: string, adapterVersion: string): LocatorRegistry {
  return { adapterId, adapterVersion, domVersion: '', locators: {} };
}
