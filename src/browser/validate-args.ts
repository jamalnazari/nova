import { LiveCheckUsageError } from './live-check-lib.js';

export const VALIDATE_USAGE =
  'usage: npm run validate -- [--registry <snapshot.json>]... [--out <report.json>]\n' +
  'set NOVA_CDP_URL=http://127.0.0.1:9222 first';

export interface ValidateArgs {
  registries: string[];
  out: string | null;
}

/**
 * Strict flag parsing. The validator reads and reports, so it has no save flag:
 * --save is an unknown argument here, on purpose.
 */
export function parseValidateArgs(argv: readonly string[]): ValidateArgs {
  const args: ValidateArgs = { registries: [], out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--registry' || flag === '--out') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new LiveCheckUsageError(`${flag} needs a file path\n${VALIDATE_USAGE}`);
      }
      i += 1;
      if (flag === '--registry') {
        args.registries.push(value);
      } else {
        args.out = value;
      }
    } else if (flag === '--save') {
      throw new LiveCheckUsageError(`validate never saves files; use npm run calibrate -- --save\n${VALIDATE_USAGE}`);
    } else {
      throw new LiveCheckUsageError(`unknown argument: ${flag}\n${VALIDATE_USAGE}`);
    }
  }
  return args;
}
