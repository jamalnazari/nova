import { StoreSendApprovalPort } from '../adapters/common/store-send-approval.js';
import { targetEnvName } from '../adapters/common/target-check.js';
import { LiveCheckUsageError } from '../browser/live-check-lib.js';
import { PlaywrightBrowserController } from '../browser/playwright-browser-controller.js';
import { readRegistrySnapshot } from '../browser/registry-snapshot.js';
import { SITE_HOSTS, createLiveSites, type LiveSiteStatus } from '../browser/site-set.js';
import { SessionGuardError } from '../core/errors.js';
import { ConsoleNoticeSink } from '../core/notifier.js';
import { Store } from '../core/store.js';
import { NovaRunner } from './nova-runner.js';
import { parseRunnerArgs, runnerLiveOptions } from './runner-args.js';

/**
 * The live runner process (Commit 15). Start it only on the manager's machine,
 * with the manager's explicit go-ahead:
 *
 *   NOVA_CDP_URL=http://127.0.0.1:9222 npm run runner -- --confirm-live \
 *     [--allow-new-chat] --registry data/calibration/<site>-<version>-<fp>.json ...
 *
 * What it does: it connects to your Chrome over the local debugging port and
 * runs the queue. It types drafts into the open chats. It sends nothing unless the
 * manager approves the draft (dashboard or CLI) and, for a messenger, approves the
 * send at the click too. Stop it with Ctrl+C.
 *
 * Environment: NOVA_DB_PATH (default data/nova.db), NOVA_CDP_URL (required),
 * NOVA_TARGET_<SITE> (the messenger's agreed chat title; a messenger without it
 * refuses every send).
 */

/** How long a stop waits for the step in progress. A send waiting for approval is not finished by then. */
export const SHUTDOWN_GRACE_MS = 15_000;

function fail(message: string, code: number): never {
  console.error(message);
  process.exit(code);
}

function describeSite(status: LiveSiteStatus): string {
  const target =
    status.targetLabel === null
      ? `${targetEnvName(status.siteId)} not set (chat sites do not need it; a messenger refuses every send)`
      : 'set';
  const calibration = status.calibrated
    ? 'calibrated'
    : 'NOT calibrated (refuses to act; pass its snapshot with --registry)';
  return `  ${status.siteId.padEnd(13)} registry: ${status.registrySource}, ${calibration}; target: ${target}`;
}

async function main(): Promise<void> {
  let args;
  try {
    args = parseRunnerArgs(process.argv.slice(2), process.env);
  } catch (error) {
    if (error instanceof LiveCheckUsageError) {
      fail(error.message, 2);
    }
    throw error;
  }

  let snapshots;
  try {
    snapshots = args.registries.map((path) => readRegistrySnapshot(path));
  } catch (error) {
    fail(`registry snapshot refused: ${error instanceof Error ? error.message : String(error)}`, 2);
  }

  // The endpoint is checked before anything is opened: a remote or malformed address
  // is a usage error, and it leaves no database file behind.
  let browser: PlaywrightBrowserController;
  try {
    browser = new PlaywrightBrowserController({ endpoint: args.endpoint, allowedHosts: SITE_HOSTS });
  } catch (error) {
    if (error instanceof SessionGuardError) {
      fail(`NOVA_CDP_URL refused: ${error.message}`, 2);
    }
    throw error;
  }

  const store = new Store(args.dbPath);
  const sendApproval = new StoreSendApprovalPort(store);
  const sites = createLiveSites(process.env, runnerLiveOptions(args, sendApproval), snapshots);

  try {
    await browser.connect();
  } catch (error) {
    store.close();
    fail(`Chrome is not reachable on NOVA_CDP_URL: ${error instanceof Error ? error.message : String(error)}`, 1);
  }
  const capability = await browser.capabilityCheck();
  console.log(`Nova runner: Chrome ${capability.browserVersion ?? 'unknown'}, ${capability.tabCount} tabs, controller ${capability.controllerVersion}`);
  console.log('Sites:');
  for (const status of sites.status) {
    console.log(describeSite(status));
  }
  console.log('Draft Mode is on: text is typed, and nothing is sent until you approve it.');
  console.log(
    args.allowNewChat
      ? 'New chat: ON for Arena (--allow-new-chat). Arena may start a new chat during recovery; the task then waits for you.'
      : 'New chat: OFF (default). Arena never starts a new chat; recovery that needs one waits for you.',
  );

  const runner = new NovaRunner({
    store,
    browser,
    sites,
    owner: `runner-${process.pid}`,
    sinks: [new ConsoleNoticeSink()],
  });

  let stopping = false;
  const stop = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    console.log('\nStopping after the current step. A send that waits for your approval will be cut off; nothing is clicked without it.');
    const forced = setTimeout(() => {
      console.log('Stopped before the step finished. Nothing was sent without an approval; requests still pending expire by themselves.');
      browser.disconnect();
      store.close();
      process.exit(0);
    }, SHUTDOWN_GRACE_MS);
    forced.unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    await runner.run({ shouldStop: () => stopping });
  } finally {
    browser.disconnect();
    store.close();
  }
  console.log('Nova runner stopped.');
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  console.error(message);
  process.exitCode = 1;
});
