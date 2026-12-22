import { LiveCheckUsageError } from './live-check-lib.js';

export const CALIBRATE_USAGE =
  'usage: npm run calibrate -- [--save] [--registry <snapshot.json>]... [--out <report.json>]\n' +
  'set NOVA_CDP_URL=http://127.0.0.1:9222 first';

export interface CalibrateArgs {
  save: boolean;
  registries: string[];
  out: string | null;
}

/** Strict flag parsing: unknown flags and missing values are usage errors, never ignored. */
export function parseCalibrateArgs(argv: readonly string[]): CalibrateArgs {
  const args: CalibrateArgs = { save: false, registries: [], out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--save') {
      args.save = true;
    } else if (flag === '--registry' || flag === '--out') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new LiveCheckUsageError(`${flag} needs a file path\n${CALIBRATE_USAGE}`);
      }
      i += 1;
      if (flag === '--registry') {
        args.registries.push(value);
      } else {
        args.out = value;
      }
    } else {
      throw new LiveCheckUsageError(`unknown argument: ${flag}\n${CALIBRATE_USAGE}`);
    }
  }
  return args;
}
