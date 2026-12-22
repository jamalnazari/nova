/**
 * Provider registry (Commit 9). Generic: it knows the Provider contract and
 * nothing about any concrete API, so the core never imports a provider
 * implementation. Concrete providers are registered from outside.
 *
 * Rules:
 *  - Only retryable errors are retried (RateLimitedError, TransientError).
 *    Anything else stops at once: a bad key or a bad request will not fix
 *    itself, and failing over would hide the problem.
 *  - Failover moves to the next provider only after the current one has used
 *    its attempts with a retryable error. The attempts log keeps provider id,
 *    try number and error code, never messages.
 *  - A 429 whose retry-after is longer than `maxRetryAfterMs` is not waited
 *    on: that provider is skipped for this call.
 */

import { PROVIDER_CONTRACT_VERSION, type CompletionRequest, type CompletionResult, type Provider, type ProviderCapability } from './contracts.js';
import {
  NovaError,
  ProviderExhaustedError,
  ProviderNotConfiguredError,
  RateLimitedError,
  TransientError,
  isRetryable,
  type ProviderAttempt,
} from './errors.js';

export interface RetryPolicy {
  /** Attempts per provider, including the first. At least 1. */
  maxAttempts: number;
  /** Backoff base for TransientError and for a 429 without retry-after: base * 2^(attempt-1). */
  baseDelayMs: number;
  /** Longest wait the registry accepts before it gives up on that provider for this call. */
  maxRetryAfterMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 500,
  maxRetryAfterMs: 10_000,
};

export interface GenerateOptions {
  /** Provider ids in the order to try. Defaults to registration order. */
  order?: string[];
  retry?: Partial<RetryPolicy>;
  /** Injected for tests; the default waits on a timer. */
  sleep?: (ms: number) => Promise<void>;
}

export interface GenerateOutcome {
  providerId: string;
  result: CompletionResult;
  attempts: ProviderAttempt[];
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class ProviderRegistry {
  readonly #providers = new Map<string, Provider>();

  /** Refuses a duplicate id and a provider built against another Provider contract version. */
  register(provider: Provider): void {
    if (this.#providers.has(provider.id)) {
      throw new ProviderNotConfiguredError(`provider '${provider.id}' is already registered`, provider.id);
    }
    if (provider.contractVersion !== PROVIDER_CONTRACT_VERSION) {
      throw new ProviderNotConfiguredError(
        `contract mismatch for '${provider.id}': provider ${provider.contractVersion}, Nova ${PROVIDER_CONTRACT_VERSION}`,
        provider.id,
      );
    }
    this.#providers.set(provider.id, provider);
  }

  ids(): string[] {
    return [...this.#providers.keys()];
  }

  /** Selects a provider by its name. Unknown names are an error, never a silent default. */
  select(providerId: string): Provider {
    const provider = this.#providers.get(providerId);
    if (!provider) {
      throw new ProviderNotConfiguredError(`unknown provider '${providerId}'`, providerId);
    }
    return provider;
  }

  /** Read-only capability check of every registered provider. No network call is required by the contract. */
  async capabilityChecks(): Promise<ProviderCapability[]> {
    return Promise.all([...this.#providers.values()].map((provider) => provider.capabilityCheck()));
  }

  async generate(request: CompletionRequest, options: GenerateOptions = {}): Promise<GenerateOutcome> {
    const order = options.order ?? this.ids();
    if (order.length === 0) {
      throw new ProviderNotConfiguredError('no provider is registered');
    }
    const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
    const maxAttempts = Math.max(1, Math.floor(policy.maxAttempts));
    const sleep = options.sleep ?? defaultSleep;
    const attempts: ProviderAttempt[] = [];

    for (const providerId of order) {
      const provider = this.select(providerId);
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const result = await provider.generate(request);
          return { providerId, result, attempts };
        } catch (error) {
          if (!(error instanceof NovaError)) {
            throw error;
          }
          attempts.push({ providerId, attempt, errorCode: error.code });
          if (!isRetryable(error)) {
            throw error;
          }
          if (attempt >= maxAttempts) {
            break;
          }
          const wait = waitBeforeRetry(error, attempt, policy);
          if (wait === null) {
            break;
          }
          await sleep(wait);
        }
      }
    }

    throw new ProviderExhaustedError(
      `every provider failed after ${attempts.length} attempt(s)`,
      attempts,
    );
  }
}

/** Milliseconds to wait before the next try, or null when the wait is too long to accept. */
function waitBeforeRetry(error: NovaError, attempt: number, policy: RetryPolicy): number | null {
  const backoff = policy.baseDelayMs * 2 ** (attempt - 1);
  const wanted = error instanceof RateLimitedError && error.retryAfterMs !== undefined
    ? error.retryAfterMs
    : error instanceof TransientError || error instanceof RateLimitedError
      ? backoff
      : 0;
  if (wanted > policy.maxRetryAfterMs) {
    return null;
  }
  return Math.max(0, wanted);
}
