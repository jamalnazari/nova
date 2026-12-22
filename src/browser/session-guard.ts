import { SessionGuardError } from '../core/errors.js';

/**
 * Session guard (Commit 3, Gemini's condition: no access to encrypted or
 * logged-in session data through the browser layer).
 *
 * Four rules, all enforced before anything reaches the browser:
 *  1. The CDP endpoint must be on this machine. Remote debugging over the
 *     network is refused.
 *  2. Content operations (read, evaluate, press) only work on tabs whose host
 *     is in the allowlist given by the manager.
 *  3. Scripts may not touch cookies, storage, credentials, or the network.
 *  4. URLs are logged without query and fragment, because tokens live there.
 */

const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function assertLocalEndpoint(endpoint: string): void {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new SessionGuardError('CDP endpoint is not a valid URL');
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
    throw new SessionGuardError(`CDP endpoint uses an unsupported scheme: ${url.protocol}`);
  }
  if (!LOCAL_HOSTNAMES.has(url.hostname)) {
    throw new SessionGuardError(
      'CDP endpoint must be on this machine (127.0.0.1, localhost or ::1); remote debugging is refused',
    );
  }
}

export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Allowlist match: `chatgpt.com` allows `chatgpt.com` and `www.chatgpt.com`, nothing else. */
export function isAllowedHost(url: string, allowedHosts: readonly string[]): boolean {
  const host = hostOf(url);
  if (!host) {
    return false;
  }
  return allowedHosts.some((allowed) => {
    const normalized = allowed.trim().toLowerCase();
    return normalized.length > 0 && (host === normalized || host.endsWith(`.${normalized}`));
  });
}

export function assertAllowedTab(url: string, allowedHosts: readonly string[], action: string): void {
  if (!isAllowedHost(url, allowedHosts)) {
    throw new SessionGuardError(
      `${action} refused: this tab's host is not on the allowlist (${redactUrl(url)})`,
    );
  }
}

/** Patterns that would expose or act with the logged-in session. */
const FORBIDDEN_SCRIPT = [
  /document\s*\.\s*cookie/,
  /\blocalStorage\b/,
  /\bsessionStorage\b/,
  /\bindexedDB\b/,
  /navigator\s*\.\s*credentials/,
  /\bfetch\s*\(/,
  /\bXMLHttpRequest\b/,
  /\bWebSocket\b/,
  /\bchrome\s*\./,
  /\bimport\s*\(/,
  // Indirect access: eval, Function, computed property names on global objects.
  /\beval\s*\(/,
  /\bFunction\s*\(/,
  /\b(window|globalThis|self|top|parent|frames)\s*\[/,
  /\bdocument\s*\[/,
  /\.constructor\b/,
  /\b(setTimeout|setInterval)\s*\(\s*['"`]/,
  /\batob\s*\(/,
];

/**
 * Regex is a first line, not a proof: it cannot see every computed access.
 * The next step is an AST check (open item in docs/open-items.md).
 */

export function assertSafeScript(script: string): void {
  if (script.length > 4_000) {
    throw new SessionGuardError('script is too long for a read-only check');
  }
  const hit = FORBIDDEN_SCRIPT.find((pattern) => pattern.test(script));
  if (hit) {
    throw new SessionGuardError(
      `script refused: it touches session data or the network (${hit.source})`,
    );
  }
}

/** Keeps origin and path only. Query strings and fragments often carry tokens. */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[unparsed url]';
  }
}
