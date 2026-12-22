import { PlaywrightBrowserController } from './playwright-browser-controller.js';
import { LiveCheckUsageError, liveCheckEndpoint, runLiveCheck } from './live-check-lib.js';
import { SITE_HOSTS, createSiteTargets } from './site-set.js';

/**
 * Read-only live check on the manager's Chrome (Commit 7). Run it on the
 * laptop, never in CI:
 *
 *   NOVA_CDP_URL=http://127.0.0.1:9222 npm run live-check
 *
 * It connects over CDP, observes each site's tab, prints a JSON report and
 * disconnects. The allowlist is the six sites' own hosts, so no other tab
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

  const adapters = createSiteTargets(process.env).map((target) => target.adapter);
  const controller = new PlaywrightBrowserController({ endpoint, allowedHosts: [...SITE_HOSTS] });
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
