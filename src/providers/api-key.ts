/**
 * API key loading (Commit 9).
 *
 * Rules:
 *  - The key comes from an environment variable, or from a local file whose
 *    path is in an environment variable. Nothing else.
 *  - The key is never stored in the database, the audit trail, the timeline,
 *    or a log. ApiKey hides its value from String(), JSON and util.inspect.
 *  - A key file must sit outside the repository and must not be readable by
 *    other users (POSIX). Both are refused with a message that does not show
 *    the key.
 */

import { readFileSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';

import { ProviderNotConfiguredError } from '../core/errors.js';

export const KEY_ENV = 'NOVA_PROVIDER_API_KEY';
export const KEY_FILE_ENV = 'NOVA_PROVIDER_KEY_FILE';

const MIN_KEY_LENGTH = 8;

const REDACTED = '[redacted]';

export class ApiKey {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  /** Only the HTTP layer calls this, to build the Authorization header. Never log its result. */
  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return REDACTED;
  }
}

export interface LoadKeyOptions {
  env?: Record<string, string | undefined>;
  /** Overrides KEY_FILE_ENV when given. */
  keyFile?: string;
  /** Key files under this directory are refused. Defaults to the current working directory. */
  repoRoot?: string;
  platform?: NodeJS.Platform;
}

function validate(value: string, source: string): ApiKey {
  if (value.length < MIN_KEY_LENGTH || /\s/.test(value)) {
    throw new ProviderNotConfiguredError(`API key from ${source} looks malformed (empty, too short, or contains spaces)`);
  }
  return new ApiKey(value);
}

export function loadApiKey(options: LoadKeyOptions = {}): ApiKey {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  const fromEnv = env[KEY_ENV]?.trim();
  if (fromEnv) {
    return validate(fromEnv, KEY_ENV);
  }

  const keyFile = options.keyFile ?? env[KEY_FILE_ENV]?.trim();
  if (keyFile) {
    const absolute = resolve(keyFile);
    const root = resolve(options.repoRoot ?? process.cwd());
    if (absolute === root || absolute.startsWith(root + sep)) {
      throw new ProviderNotConfiguredError(`the key file must be outside the repository (${KEY_FILE_ENV})`);
    }
    let mode: number;
    try {
      mode = statSync(absolute).mode;
    } catch {
      throw new ProviderNotConfiguredError(`the key file at ${KEY_FILE_ENV} cannot be read`);
    }
    if (platform !== 'win32' && (mode & 0o077) !== 0) {
      throw new ProviderNotConfiguredError(`the key file is readable by other users; run chmod 600 on it (${KEY_FILE_ENV})`);
    }
    let text: string;
    try {
      text = readFileSync(absolute, 'utf8').trim();
    } catch {
      throw new ProviderNotConfiguredError(`the key file at ${KEY_FILE_ENV} cannot be read`);
    }
    return validate(text, KEY_FILE_ENV);
  }

  throw new ProviderNotConfiguredError(`no API key: set ${KEY_ENV} or ${KEY_FILE_ENV}`);
}
