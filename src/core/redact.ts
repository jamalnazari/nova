/**
 * Redaction helpers.
 *
 * Pre-condition #7 (ChatGPT): no secret may reach the repo or a log.
 * Gemini's checklist: contact numbers and names must stay local and must never
 * enter a text log or the model. We enforce that mechanically for the audit
 * trail: secret-looking keys and phone/email shaped values are replaced before
 * anything is written to disk.
 */

export const REDACTED = '[redacted]';

const SECRET_KEY_PATTERN =
  /(api[_-]?key|secret|token|password|passwd|authorization|cookie|session|credential)/i;

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** 9+ digits with optional separators, not glued to letters (keeps hashes readable). */
const PHONE_PATTERN = /(?<![\w.])\+?\d[\d\s-]{7,}\d(?![\w.])/g;

/**
 * Ids such as correlation ids are UUIDs. Their hyphen-separated digit groups can
 * look like a phone number (about 1 in 90 random UUIDs), which would corrupt the
 * audit trail. Whole UUIDs are set aside before the phone pattern runs.
 */
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SHIELD = /\u0000ID(\d+)\u0000/g;

/** Masks phone-number shaped substrings and email addresses inside free text. UUIDs are kept. */
export function redactText(text: string): string {
  const ids: string[] = [];
  const shielded = text.replace(UUID_PATTERN, (match) => {
    ids.push(match);
    return `\u0000ID${ids.length - 1}\u0000`;
  });
  const redacted = shielded
    .replace(EMAIL_PATTERN, REDACTED)
    .replace(PHONE_PATTERN, (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 10 ? REDACTED : match;
    });
  return redacted.replace(SHIELD, (_match, index: string) => ids[Number(index)] ?? '');
}

export function redactValue(value: unknown, key?: string): unknown {
  if (key && SECRET_KEY_PATTERN.test(key)) {
    return REDACTED;
  }
  if (typeof value === 'string') {
    return redactText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, key));
  }
  if (value && typeof value === 'object') {
    return redactObject(value as Record<string, unknown>);
  }
  return value;
}

export function redactObject(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    out[key] = redactValue(value, key);
  }
  return out;
}
