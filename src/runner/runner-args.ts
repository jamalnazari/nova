import { resolve } from 'node:path';

import { LiveCheckUsageError } from '../browser/live-check-lib.js';

export const RUNNER_USAGE =
  'usage: npm run runner -- --confirm-live [--registry <snapshot.json>]...\n' +
  'set NOVA_CDP_URL=http://127.0.0.1:9222 first';

/** The flag the manager types to start the live runner. It is never a default. */
export const CONFIRM_LIVE_FLAG = '--confirm-live';

export interface RunnerArgs {
  /** Explicitly confirmed: the runner may open Chrome and act on sites. */
  confirmLive: boolean;
  /** Calibrated registry snapshots (Commit 11). A site without a snapshot uses its built-in registry, which is never calibrated. */
  registries: string[];
  /** Local Chrome debugging endpoint. */
  endpoint: string;
  /** Database path (absolute). */
  dbPath: string;
}

/**
 * Strict parsing for the live runner (Commit 15). Without --confirm-live the
 * runner refuses to start: a live run is a deliberate act by the manager, never
 * an accident of a default or a leftover environment variable.
 */
export function parseRunnerArgs(argv: readonly string[], env: NodeJS.ProcessEnv): RunnerArgs {
  const args: RunnerArgs = {
    confirmLive: false,
    registries: [],
    endpoint: '',
    dbPath: resolve(env.NOVA_DB_PATH ?? 'data/nova.db'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === CONFIRM_LIVE_FLAG) {
      args.confirmLive = true;
    } else if (flag === '--registry') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new LiveCheckUsageError(`--registry needs a file path\n${RUNNER_USAGE}`);
      }
      i += 1;
      args.registries.push(value);
    } else if (flag === '--save' || flag === '--out') {
      throw new LiveCheckUsageError(`the runner does not take ${flag}; calibrate and validate are separate commands\n${RUNNER_USAGE}`);
    } else {
      throw new LiveCheckUsageError(`unknown argument: ${flag}\n${RUNNER_USAGE}`);
    }
  }
  if (!args.confirmLive) {
    throw new LiveCheckUsageError(
      `the live runner does not start without ${CONFIRM_LIVE_FLAG}. It opens your Chrome and can send messages once you approve them.\n${RUNNER_USAGE}`,
    );
  }
  const endpoint = env.NOVA_CDP_URL?.trim() ?? '';
  if (endpoint.length === 0) {
    throw new LiveCheckUsageError(`NOVA_CDP_URL is not set\n${RUNNER_USAGE}`);
  }
  args.endpoint = endpoint;
  return args;
}
