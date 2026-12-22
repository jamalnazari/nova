import { isAllowedHost } from './session-guard.js';
import { PlaywrightBrowserController } from './playwright-browser-controller.js';

/**
 * Commit 3 demo: list the tabs of your Chrome and print the last 20 lines of
 * one allowlisted tab. Read-only: nothing is typed, sent or saved.
 *
 *   NOVA_CDP_URL=http://127.0.0.1:9222 \
 *   NOVA_BROWSER_ALLOWED_HOSTS=example.com \
 *   npm run browser-demo
 */
async function main(): Promise<void> {
  const endpoint = process.env.NOVA_CDP_URL ?? 'http://127.0.0.1:9222';
  const allowedHosts = (process.env.NOVA_BROWSER_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim())
    .filter((host) => host.length > 0);

  const controller = new PlaywrightBrowserController({ endpoint, allowedHosts });
  await controller.connect();

  console.log('browser:', await controller.capabilityCheck());

  const tabs = await controller.listTabs();
  console.log(`\ntabs (${tabs.length}):`);
  for (const tab of tabs) {
    console.log(`  ${tab.id}  ${tab.title || '(no title)'}  ${tab.url}`);
  }

  const target = tabs.find((tab) => isAllowedHost(tab.url, allowedHosts));
  if (!target) {
    console.log('\nNo tab on the allowlist. Set NOVA_BROWSER_ALLOWED_HOSTS to read a tab.');
    controller.disconnect();
    return;
  }

  const text = await controller.readText(target.id);
  const lines = text.split('\n').map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
  console.log(`\nlast ${Math.min(20, lines.length)} lines of ${target.id}:`);
  for (const line of lines.slice(-20)) {
    console.log(`  ${line}`);
  }
  controller.disconnect();
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  console.error(message);
  process.exitCode = 1;
});
