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

/** Errors that a retry can fix. Anything else stops the current attempt at once. */
export function isRetryable(error: unknown): boolean {
  return !(
    error instanceof AdapterDegradedError ||
    error instanceof HumanInterventionRequiredError
  );
}
