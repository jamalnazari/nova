import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { TargetLabelError } from '../adapters/common/target-check.js';
import type { BrowserController } from '../core/contracts.js';
import { PlaywrightBrowserController } from './playwright-browser-controller.js';
import { parseValidateArgs, VALIDATE_USAGE, type ValidateArgs } from './validate-args.js';
import { allClear, checkCdp, renderValidationLines, runValidation } from './validate-lib.js';
import { LiveCheckUsageError, liveCheckEndpoint } from './live-check-lib.js';
import { RegistrySnapshotError, readRegistrySnapshot } from './registry-snapshot.js';
import { SITE_HOSTS, createSiteTargets } from './site-set.js';

/**
 * Live validation on the manager's laptop (Commit 14). Read-only: nothing is
 * typed, clicked, sent or saved. It checks Chrome, the registries, the Safe
 * Target and the fingerprints, and prints one verdict per site.
 *
 *   NOVA_CDP_URL=http://127.0.0.1:9222 npm run validate
 *   NOVA_CDP_URL=... npm run validate -- --registry data/calibration/x.json
 *   NOVA_CDP_URL=... npm run validate -- --out data/calibration/validate.json
 *
 * Target labels come from NOVA_TARGET_<SITE_ID>, as for calibration. The JSON
 * report goes to stdout (or --out); the summary goes to stderr. Exit code: 0 when
 * Chrome answered and every site is ok, 1 otherwise, 2 for a usage error.
 */

async function main(): Promise<number> {
  let args: ValidateArgs;
  let endpoint: string;
  try {
    args = parseValidateArgs(process.argv.slice(2));
    endpoint = liveCheckEndpoint(process.env);
  } catch (error) {
    if (error instanceof LiveCheckUsageError) {
      console.error(error.message.includes('usage:') ? error.message : `${error.message}\n${VALIDATE_USAGE}`);
      return 2;
    }
    throw error;
  }

  let snapshots;
  try {
    snapshots = args.registries.map((path) => readRegistrySnapshot(resolve(path)));
  } catch (error) {
    if (error instanceof RegistrySnapshotError) {
      console.error(`${error.message}\n${VALIDATE_USAGE}`);
      return 2;
    }
    throw error;
  }

  let targets;
  try {
    targets = createSiteTargets(process.env, snapshots);
  } catch (error) {
    if (error instanceof TargetLabelError) {
      console.error(`NOVA_TARGET_*: ${error.message}`);
      return 2;
    }
    throw error;
  }

  const cdp = await checkCdp(endpoint);
  let controller: PlaywrightBrowserController | null = null;
  let browser: BrowserController | null = null;
  if (cdp.reachable) {
    controller = new PlaywrightBrowserController({ endpoint, allowedHosts: [...SITE_HOSTS] });
    await controller.connect();
    browser = controller;
  }
  try {
    const report = await runValidation(browser, targets, cdp, new Date());
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (args.out) {
      mkdirSync(dirname(resolve(args.out)), { recursive: true });
      writeFileSync(resolve(args.out), json);
    } else {
      process.stdout.write(json);
    }
    for (const line of renderValidationLines(report)) {
      console.error(line);
    }
    return allClear(report) ? 0 : 1;
  } finally {
    controller?.disconnect();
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
