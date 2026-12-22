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
  /** Provider refused the API key (401/403). Never retried, never failed over: the key must be fixed. */
  PROVIDER_AUTH: 'PROVIDER_AUTH',
  /** Provider refused the request itself (400/404/422, or an unexpected reply). Not retried. */
  PROVIDER_REJECTED: 'PROVIDER_REJECTED',
  /** No usable key or config for a provider. Nothing is called. */
  PROVIDER_NOT_CONFIGURED: 'PROVIDER_NOT_CONFIGURED',
  /** A provider method that is declared but not built yet (for example stream). */
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
  /** Every provider in the failover chain failed with a retryable error. */
  PROVIDER_EXHAUSTED: 'PROVIDER_EXHAUSTED',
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

/**
 * The adapter refused to send, and it did so BEFORE the click (Commit 13, open
 * item 45): the target check failed, or the human did not approve. Nothing went
 * out, so the orchestrator keeps the message as a draft instead of failed.
 * A plain HumanInterventionRequiredError does not promise that, so it stays failed.
 */
export class SendNotSentError extends HumanInterventionRequiredError {
  constructor(message: string, adapterId?: string) {
    super(message, adapterId);
    this.name = 'SendNotSentError';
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

/**
 * Provider errors (Commit 9). `providerId` is passed in the adapterId slot of
 * NovaError, so logs and events name the provider the same way they name a
 * site adapter. Messages never contain the API key or the response body.
 */
export class ProviderAuthError extends NovaError {
  readonly code = ERROR_CODES.PROVIDER_AUTH;
}

export class ProviderRejectedError extends NovaError {
  readonly code = ERROR_CODES.PROVIDER_REJECTED;
}

export class ProviderNotConfiguredError extends NovaError {
  readonly code = ERROR_CODES.PROVIDER_NOT_CONFIGURED;
}

export class ProviderNotImplementedError extends NovaError {
  readonly code = ERROR_CODES.NOT_IMPLEMENTED;
}

/** One line per failed attempt: which provider, which try, which error code. No messages. */
export interface ProviderAttempt {
  providerId: string;
  attempt: number;
  errorCode: string;
}

export class ProviderExhaustedError extends NovaError {
  readonly code = ERROR_CODES.PROVIDER_EXHAUSTED;

  constructor(message: string, readonly attempts: ProviderAttempt[]) {
    super(message);
  }
}
