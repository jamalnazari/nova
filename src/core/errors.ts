/**
 * Standard errors shared by every adapter and the Orchestrator (Commit 2).
 *
 * Adapters must throw these instead of plain Errors so the Orchestrator can
 * decide, without guessing from message text, whether to retry, pause for the
 * manager, or stop the loop.
 */

export abstract class NovaError extends Error {
  abstract readonly code: string;

  constructor(message: string, readonly adapterId?: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The site changed or broke (DOM, page, connection). The loop stops; retrying blindly is pointless. */
export class AdapterDegradedError extends NovaError {
  readonly code = 'ADAPTER_DEGRADED';

  constructor(message: string, adapterId?: string, readonly domVersion?: string | null) {
    super(message, adapterId);
  }
}

/** The site asked us to slow down. Retried with backoff; if it keeps happening the task waits. */
export class RateLimitedError extends NovaError {
  readonly code = 'RATE_LIMITED';

  constructor(message: string, adapterId?: string, readonly retryAfterMs?: number) {
    super(message, adapterId);
  }
}

/** Only a person can continue (login, captcha, unexpected dialog). The task waits for the manager. */
export class HumanInterventionRequiredError extends NovaError {
  readonly code = 'HUMAN_INTERVENTION_REQUIRED';

  constructor(message: string, adapterId?: string) {
    super(message, adapterId);
  }
}

export function isNovaError(error: unknown): error is NovaError {
  return error instanceof NovaError;
}

/**
 * A failure that is expected to go away on its own (a timeout, a dropped
 * request). Adapters must wrap such failures in this class; a plain Error is
 * never retried, because nothing tells us whether a send already happened.
 */
export class TransientError extends NovaError {
  readonly code = 'TRANSIENT';
}

/**
 * A policy guard refused an action (non-local CDP endpoint, a script that
 * touches cookies or storage, a tab outside the allowlist). Never retried.
 */
export class SessionGuardError extends NovaError {
  readonly code = 'SESSION_GUARD';
}

/**
 * Explicit whitelist: only these errors are retried. Everything else, including
 * unknown errors, stops the current attempt at once.
 */
export function isRetryable(error: unknown): boolean {
  return error instanceof RateLimitedError || error instanceof TransientError;
}
