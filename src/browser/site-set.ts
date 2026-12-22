import { ArenaAdapter } from '../adapters/arena/arena-adapter.js';
import { ARENA_HOSTS, ARENA_LOCATORS } from '../adapters/arena/locators.js';
import { ChatGptAdapter } from '../adapters/chatgpt/chatgpt-adapter.js';
import { CHATGPT_HOSTS, CHATGPT_LOCATORS } from '../adapters/chatgpt/locators.js';
import { GeminiAdapter } from '../adapters/gemini/gemini-adapter.js';
import { GEMINI_HOSTS, GEMINI_LOCATORS } from '../adapters/gemini/locators.js';
import { EitaaWebAdapter } from '../adapters/eitaa-web/eitaa-web-adapter.js';
import { EITAA_WEB_HOSTS, EITAA_WEB_LOCATORS } from '../adapters/eitaa-web/locators.js';
import { RubikaWebAdapter } from '../adapters/rubika-web/rubika-web-adapter.js';
import { RUBIKA_WEB_HOSTS, RUBIKA_WEB_LOCATORS } from '../adapters/rubika-web/locators.js';
import { TelegramWebAdapter } from '../adapters/telegram-web/telegram-web-adapter.js';
import { TELEGRAM_WEB_HOSTS, TELEGRAM_WEB_LOCATORS } from '../adapters/telegram-web/locators.js';
import type { DomChatAdapter, DomChatAdapterOptions, DomChatTimeouts } from '../adapters/common/dom-chat-adapter.js';
import type { SendApprovalPort } from '../adapters/common/messenger-adapter.js';
import type { MessengerAdapterOptions } from '../adapters/common/messenger-adapter.js';
import { targetLabelFromEnv } from '../adapters/common/target-check.js';
import type { LocatorRegistry, SiteAdapter } from '../core/contracts.js';
import type { CalibrationTarget } from './calibration.js';

/**
 * The six sites and their hosts, in one place for the browser tools (Commit 11).
 * live-check and calibrate both use this list, so a site cannot be checked by
 * one tool and missing from the other. Core does not read this file.
 */

interface SiteDefinition {
  id: string;
  hosts: readonly string[];
  builtIn: LocatorRegistry;
  /** Messengers take the agreed target label from the environment; chat sites ignore it. */
  make: (targetLabel: string | null, live?: LiveSiteOptions) => DomChatAdapter;
}

/**
 * Settings for a live run (the runner, Commit 15). Calibration leaves this out, so
 * calibration keeps working on sites that are not calibrated yet.
 */
export interface LiveSiteOptions {
  /** The human approval of each messenger send. Chat sites never use it. */
  sendApproval: SendApprovalPort;
  /**
   * Arena may start a new chat during recovery (Commit 16). Only the Arena adapter
   * receives it; every other site ignores it. Off unless the manager types --allow-new-chat.
   */
  allowNewChat?: boolean;
  /** Waits of the DOM steps. Production leaves this out; tests shorten it. */
  timeouts?: Partial<DomChatTimeouts>;
}

/** A live adapter refuses to act unless its DOM fingerprint is calibrated and matches. */
function liveOptions(live: LiveSiteOptions | undefined): DomChatAdapterOptions {
  return live ? { requireFingerprint: true, timeouts: live.timeouts } : {};
}

function messengerOptions(targetLabel: string | null, live: LiveSiteOptions | undefined): MessengerAdapterOptions {
  return {
    ...liveOptions(live),
    targetLabel,
    sendApproval: live?.sendApproval ?? null,
  };
}

const SITES: readonly SiteDefinition[] = [
  { id: 'chatgpt', hosts: CHATGPT_HOSTS, builtIn: CHATGPT_LOCATORS, make: (_label, live) => new ChatGptAdapter(liveOptions(live)) },
  { id: 'gemini', hosts: GEMINI_HOSTS, builtIn: GEMINI_LOCATORS, make: (_label, live) => new GeminiAdapter(liveOptions(live)) },
  {
    id: 'arena',
    hosts: ARENA_HOSTS,
    builtIn: ARENA_LOCATORS,
    make: (_label, live) => new ArenaAdapter({ ...liveOptions(live), allowNewChat: live?.allowNewChat === true }),
  },
  {
    id: 'telegram-web',
    hosts: TELEGRAM_WEB_HOSTS,
    builtIn: TELEGRAM_WEB_LOCATORS,
    make: (targetLabel, live) => new TelegramWebAdapter(messengerOptions(targetLabel, live)),
  },
  {
    id: 'rubika-web',
    hosts: RUBIKA_WEB_HOSTS,
    builtIn: RUBIKA_WEB_LOCATORS,
    make: (targetLabel, live) => new RubikaWebAdapter(messengerOptions(targetLabel, live)),
  },
  {
    id: 'eitaa-web',
    hosts: EITAA_WEB_HOSTS,
    builtIn: EITAA_WEB_LOCATORS,
    make: (targetLabel, live) => new EitaaWebAdapter(messengerOptions(targetLabel, live)),
  },
];

/** Hosts the browser tools may read. Any other tab is refused by the session guard. */
export const SITE_HOSTS: readonly string[] = SITES.flatMap((site) => [...site.hosts]);

/**
 * One calibration target per site. A registry snapshot read from a file wins
 * over the built-in registry for the same adapter id. Throws TargetLabelError
 * when an NOVA_TARGET_* variable is malformed.
 */
export function createSiteTargets(
  env: NodeJS.ProcessEnv,
  snapshots: readonly LocatorRegistry[] = [],
): CalibrationTarget[] {
  return SITES.map((site) => {
    const fromFile = snapshots.find((registry) => registry.adapterId === site.id);
    return {
      adapter: site.make(targetLabelFromEnv(site.id, env)),
      registry: fromFile ?? site.builtIn,
      source: fromFile ? 'file' : 'built-in',
    };
  });
}

export interface LiveSiteStatus {
  siteId: string;
  /** Agreed chat title for a messenger (null for chat sites or when not configured). */
  targetLabel: string | null;
  registrySource: 'file' | 'built-in';
  /** True when the registry carries a DOM fingerprint. A site without one refuses to act. */
  calibrated: boolean;
}

export interface LiveSites {
  adapters: SiteAdapter[];
  locators: Record<string, LocatorRegistry>;
  status: LiveSiteStatus[];
}

/**
 * The six adapters for a live run: fingerprint required, messengers gated by
 * `sendApproval`. A registry snapshot read from a file wins over the built-in one
 * for the same adapter id; the built-in registries are never calibrated.
 */
export function createLiveSites(
  env: NodeJS.ProcessEnv,
  live: LiveSiteOptions,
  snapshots: readonly LocatorRegistry[] = [],
): LiveSites {
  const adapters: SiteAdapter[] = [];
  const locators: Record<string, LocatorRegistry> = {};
  const status: LiveSiteStatus[] = [];
  for (const site of SITES) {
    const fromFile = snapshots.find((registry) => registry.adapterId === site.id);
    const registry = fromFile ?? site.builtIn;
    const targetLabel = targetLabelFromEnv(site.id, env);
    adapters.push(site.make(targetLabel, live));
    locators[site.id] = registry;
    status.push({
      siteId: site.id,
      targetLabel,
      registrySource: fromFile ? 'file' : 'built-in',
      calibrated: typeof registry.fingerprint === 'string' && registry.fingerprint.length > 0,
    });
  }
  return { adapters, locators, status };
}
