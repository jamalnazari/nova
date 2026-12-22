/**
 * Safe Target Verification (Commit 11).
 *
 * A messenger message goes to real people, so before Nova types or clicks it
 * must know that the open chat is the one the manager agreed on. Nova cannot
 * ask the messenger "which chat is this?" in a safe way: a chat name is
 * personal data. So the check is an agreed label:
 *
 *  - The manager picks a label (for example a dedicated test chat named
 *    "NOVA-TEST-CHAT-1") and sets it in the environment, never in the code.
 *  - The page's chat title is compared with the label INSIDE the page. Only a
 *    yes or no leaves the page. The title itself is never read into Node,
 *    logged, stored or put in a report.
 *  - The comparison is exact after whitespace and Unicode normalization.
 *    Case and extra characters count, so "NOVA-TEST-CHAT-2" is not a match.
 *
 * Environment variable: NOVA_TARGET_<SITE_ID>, for example
 * NOVA_TARGET_TELEGRAM_WEB. Unset means "not configured", which refuses
 * writes (fail closed).
 */

export const TARGET_LABEL_MIN_LENGTH = 4;
export const TARGET_LABEL_MAX_LENGTH = 64;
export const TARGET_ENV_PREFIX = 'NOVA_TARGET_';

/** What the check found. `not-required` is for chat sites, where no label applies. */
export type TargetStatus = 'not-required' | 'not-configured' | 'no-title' | 'match' | 'mismatch';

export class TargetLabelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TargetLabelError';
  }
}

/** Whitespace collapsed, trimmed, Unicode NFC. The page script uses the same rule. */
export function normalizeTitle(text: string): string {
  return text.replace(/\s+/g, ' ').trim().normalize('NFC');
}

/** Validates an agreed label. Throws TargetLabelError with a message that never echoes the label. */
export function normalizeTargetLabel(label: string): string {
  const normalized = normalizeTitle(label);
  if (normalized.length < TARGET_LABEL_MIN_LENGTH || normalized.length > TARGET_LABEL_MAX_LENGTH) {
    throw new TargetLabelError(
      `the agreed target label must be ${TARGET_LABEL_MIN_LENGTH} to ${TARGET_LABEL_MAX_LENGTH} characters`,
    );
  }
  if (/[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new TargetLabelError('the agreed target label must not contain control characters');
  }
  return normalized;
}

/** NOVA_TARGET_<SITE_ID>, with every non-alphanumeric character turned into "_". */
export function targetEnvName(siteId: string): string {
  return `${TARGET_ENV_PREFIX}${siteId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

/** The agreed label for one site from the environment, or null when unset or blank. */
export function targetLabelFromEnv(siteId: string, env: NodeJS.ProcessEnv): string | null {
  const raw = env[targetEnvName(siteId)];
  if (raw === undefined || raw.trim().length === 0) {
    return null;
  }
  return normalizeTargetLabel(raw);
}
