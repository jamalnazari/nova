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

/** Masks phone-number shaped substrings inside free text. */
export function redactText(text: string): string {
  return text
    .replace(EMAIL_PATTERN, REDACTED)
    .replace(PHONE_PATTERN, (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 10 ? REDACTED : match;
    });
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
