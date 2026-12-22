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
import type { DomChatAdapter } from '../adapters/common/dom-chat-adapter.js';
import { targetLabelFromEnv } from '../adapters/common/target-check.js';
import type { LocatorRegistry } from '../core/contracts.js';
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
  make: (targetLabel: string | null) => DomChatAdapter;
}

const SITES: readonly SiteDefinition[] = [
  { id: 'chatgpt', hosts: CHATGPT_HOSTS, builtIn: CHATGPT_LOCATORS, make: () => new ChatGptAdapter() },
  { id: 'gemini', hosts: GEMINI_HOSTS, builtIn: GEMINI_LOCATORS, make: () => new GeminiAdapter() },
  { id: 'arena', hosts: ARENA_HOSTS, builtIn: ARENA_LOCATORS, make: () => new ArenaAdapter() },
  {
    id: 'telegram-web',
    hosts: TELEGRAM_WEB_HOSTS,
    builtIn: TELEGRAM_WEB_LOCATORS,
    make: (targetLabel) => new TelegramWebAdapter({ targetLabel }),
  },
  {
    id: 'rubika-web',
    hosts: RUBIKA_WEB_HOSTS,
    builtIn: RUBIKA_WEB_LOCATORS,
    make: (targetLabel) => new RubikaWebAdapter({ targetLabel }),
  },
  {
    id: 'eitaa-web',
    hosts: EITAA_WEB_HOSTS,
    builtIn: EITAA_WEB_LOCATORS,
    make: (targetLabel) => new EitaaWebAdapter({ targetLabel }),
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
