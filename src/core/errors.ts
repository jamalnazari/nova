/**
 * Standard errors shared by every adapter and the Orchestrator (Commit 2).
 *
 * Adapters must throw these instead of plain Errors so the Orchestrator can
 * decide, without guessing from message text, whether to retry, pause for the
 * manager, or stop the loop.
 */

/**
 * Error code constants (open item 15). Stored in logs and events, so the
 * values never change once shipped; add new codes, do not rename old ones.
 */
export const ERROR_CODES = {
  ADAPTER_DEGRADED: 'ADAPTER_DEGRADED',
  RATE_LIMITED: 'RATE_LIMITED',
  HUMAN_INTERVENTION_REQUIRED: 'HUMAN_INTERVENTION_REQUIRED',
  /** A send needs the manager's explicit approval (send or resend). */
  HUMAN_APPROVAL_REQUIRED: 'HUMAN_APPROVAL_REQUIRED',
  /** A stop was requested: nothing is sent until the manager clears it. */
  EMERGENCY_STOP: 'EMERGENCY_STOP',
  TRANSIENT: 'TRANSIENT',
  SESSION_GUARD: 'SESSION_GUARD',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export abstract class NovaError extends Error {
  abstract readonly code: ErrorCode;

  constructor(message: string, readonly adapterId?: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The site changed or broke (DOM, page, connection). The loop stops; retrying blindly is pointless. */
export class AdapterDegradedError extends NovaError {
  readonly code = ERROR_CODES.ADAPTER_DEGRADED;

  constructor(message: string, adapterId?: string, readonly domVersion?: string | null) {
    super(message, adapterId);
  }
}

/** The site asked us to slow down. Retried with backoff; if it keeps happening the task waits. */
export class RateLimitedError extends NovaError {
  readonly code = ERROR_CODES.RATE_LIMITED;

  constructor(message: string, adapterId?: string, readonly retryAfterMs?: number) {
    super(message, adapterId);
  }
}

/** Only a person can continue (login, captcha, unexpected dialog). The task waits for the manager. */
export class HumanInterventionRequiredError extends NovaError {
  readonly code = ERROR_CODES.HUMAN_INTERVENTION_REQUIRED;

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
  readonly code = ERROR_CODES.TRANSIENT;
}

/**
 * A policy guard refused an action (non-local CDP endpoint, a script that
 * touches cookies or storage, a tab outside the allowlist). Never retried.
 */
export class SessionGuardError extends NovaError {
  readonly code = ERROR_CODES.SESSION_GUARD;
}

/**
 * Explicit whitelist: only these errors are retried. Everything else, including
 * unknown errors, stops the current attempt at once.
 */
export function isRetryable(error: unknown): boolean {
  return error instanceof RateLimitedError || error instanceof TransientError;
}
