import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import type { LocatorRegistry } from '../core/contracts.js';
import { TargetLabelError } from '../adapters/common/target-check.js';
import { PlaywrightBrowserController } from './playwright-browser-controller.js';
import { renderCalibrationLines, runCalibration } from './calibration.js';
import { CALIBRATE_USAGE, parseCalibrateArgs, type CalibrateArgs } from './calibrate-args.js';
import { LiveCheckUsageError, liveCheckEndpoint } from './live-check-lib.js';
import { RegistrySnapshotError, readRegistrySnapshot } from './registry-snapshot.js';
import { SITE_HOSTS, createSiteTargets } from './site-set.js';

/**
 * Calibration on the manager's laptop (Commit 11). Read-only: nothing is typed,
 * clicked or sent. Run it with the Nova Chrome profile open:
 *
 *   NOVA_CDP_URL=http://127.0.0.1:9222 npm run calibrate
 *   NOVA_CDP_URL=... npm run calibrate -- --save                 # write snapshots to data/calibration/
 *   NOVA_CDP_URL=... npm run calibrate -- --registry data/calibration/x.json
 *   NOVA_CDP_URL=... npm run calibrate -- --out data/calibration/report.json
 *
 * Target labels come from NOVA_TARGET_<SITE_ID> (for example NOVA_TARGET_TELEGRAM_WEB).
 * The JSON report goes to stdout (or --out). A short summary goes to stderr.
 * See docs/manager-live-check-guide.md.
 */

const SNAPSHOT_DIR = 'data/calibration';
async function main(): Promise<number> {
  let args: CalibrateArgs;
  let endpoint: string;
  let snapshots: LocatorRegistry[];
  try {
    args = parseCalibrateArgs(process.argv.slice(2));
    endpoint = liveCheckEndpoint(process.env);
    snapshots = args.registries.map((path) => readRegistrySnapshot(resolve(path)));
  } catch (error) {
    if (error instanceof LiveCheckUsageError || error instanceof RegistrySnapshotError) {
      console.error(error.message.includes('usage:') ? error.message : `${error.message}\n${CALIBRATE_USAGE}`);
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

  const controller = new PlaywrightBrowserController({ endpoint, allowedHosts: [...SITE_HOSTS] });
  await controller.connect();
  try {
    const report = await runCalibration(controller, targets, new Date(), {
      saveDir: args.save ? resolve(SNAPSHOT_DIR) : null,
    });
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (args.out) {
      mkdirSync(dirname(resolve(args.out)), { recursive: true });
      writeFileSync(resolve(args.out), json);
    } else {
      process.stdout.write(json);
    }
    for (const line of renderCalibrationLines(report)) {
      console.error(line);
    }
    for (const note of report.notes) {
      console.error(`note: ${note}`);
    }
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
