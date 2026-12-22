import { ArenaAdapter } from '../adapters/arena/arena-adapter.js';
import { ARENA_HOSTS } from '../adapters/arena/locators.js';
import { ChatGptAdapter } from '../adapters/chatgpt/chatgpt-adapter.js';
import { CHATGPT_HOSTS } from '../adapters/chatgpt/locators.js';
import { GeminiAdapter } from '../adapters/gemini/gemini-adapter.js';
import { GEMINI_HOSTS } from '../adapters/gemini/locators.js';
import { EitaaWebAdapter } from '../adapters/eitaa-web/eitaa-web-adapter.js';
import { EITAA_WEB_HOSTS } from '../adapters/eitaa-web/locators.js';
import { RubikaWebAdapter } from '../adapters/rubika-web/rubika-web-adapter.js';
import { RUBIKA_WEB_HOSTS } from '../adapters/rubika-web/locators.js';
import { TelegramWebAdapter } from '../adapters/telegram-web/telegram-web-adapter.js';
import { TELEGRAM_WEB_HOSTS } from '../adapters/telegram-web/locators.js';
import { PlaywrightBrowserController } from './playwright-browser-controller.js';
import { LiveCheckUsageError, liveCheckEndpoint, runLiveCheck } from './live-check-lib.js';

/**
 * Read-only live check on the manager's Chrome (Commit 7). Run it on the
 * laptop, never in CI:
 *
 *   NOVA_CDP_URL=http://127.0.0.1:9222 npm run live-check
 *
 * It connects over CDP, observes each site's tab, prints a JSON report and
 * disconnects. The allowlist is the three sites' own hosts, so no other tab
 * can be read. See docs/manager-live-check-guide.md.
 */
async function main(): Promise<number> {
  let endpoint: string;
  try {
    endpoint = liveCheckEndpoint(process.env);
  } catch (error) {
    if (error instanceof LiveCheckUsageError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }

  const adapters = [
    new ChatGptAdapter(),
    new GeminiAdapter(),
    new ArenaAdapter(),
    new TelegramWebAdapter(),
    new RubikaWebAdapter(),
    new EitaaWebAdapter(),
  ];
  const allowedHosts = [
    ...CHATGPT_HOSTS,
    ...GEMINI_HOSTS,
    ...ARENA_HOSTS,
    ...TELEGRAM_WEB_HOSTS,
    ...RUBIKA_WEB_HOSTS,
    ...EITAA_WEB_HOSTS,
  ];
  const controller = new PlaywrightBrowserController({ endpoint, allowedHosts: [...allowedHosts] });
  await controller.connect();
  try {
    const report = await runLiveCheck(controller, adapters, new Date());
    console.log(JSON.stringify(report, null, 2));
    return 0;
  } finally {
    controller.disconnect();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    console.error(message);
    process.exitCode = 1;
  },
);
