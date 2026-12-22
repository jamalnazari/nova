/**
 * Provider for any API that speaks the OpenAI chat-completions format
 * (POST {base}/chat/completions, GET {base}/models, Bearer key). Groq's free
 * tier is one such API. Nothing else in Nova depends on this file: the core
 * sees only the Provider contract.
 *
 * Error mapping (the reason is in the message; the response body is never
 * copied into an error):
 *  - timeout or network failure ........ TransientError
 *  - 401 / 403 ......................... ProviderAuthError (never retried)
 *  - 429 ............................... RateLimitedError, with retry-after when sent
 *  - 5xx ............................... TransientError
 *  - other 4xx, or an unexpected reply . ProviderRejectedError (never retried)
 */

import {
  PROVIDER_CONTRACT_VERSION,
  type CompletionRequest,
  type CompletionResult,
  type Provider,
  type ProviderCapability,
  type ProviderHealth,
  type ProviderModel,
} from '../core/contracts.js';
import {
  NovaError,
  ProviderAuthError,
  ProviderNotConfiguredError,
  ProviderNotImplementedError,
  ProviderRejectedError,
  RateLimitedError,
  TransientError,
} from '../core/errors.js';
import type { ApiKey } from './api-key.js';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const DEFAULT_LIST_TIMEOUT_MS = 10_000;

export interface OpenAICompatibleOptions {
  id: string;
  baseUrl: string;
  model: string;
  apiKey: ApiKey;
  version?: string;
  /** Injected for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

/** https only; plain http is allowed only for a loopback address (a local test server). No credentials in the URL. */
export function validateBaseUrl(raw: string, providerId: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProviderNotConfiguredError(`base URL for '${providerId}' is not a valid URL`, providerId);
  }
  if (url.username || url.password) {
    throw new ProviderNotConfiguredError(`base URL for '${providerId}' must not contain credentials`, providerId);
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new ProviderNotConfiguredError(`base URL for '${providerId}' must use https (http only for localhost)`, providerId);
  }
  return raw.replace(/\/+$/, '');
}

function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null) {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const date = Date.parse(value);
  if (Number.isFinite(date)) {
    return Math.max(0, date - now);
  }
  return undefined;
}

/** A short, safe label for a thrown error: its code or class name. Never its message. */
function errorLabel(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const raw = typeof code === 'string' ? code : (error as { name?: unknown } | null)?.name;
  return typeof raw === 'string' && /^[A-Za-z_]{1,40}$/.test(raw) ? raw : 'unknown';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export class OpenAICompatibleProvider implements Provider {
  readonly id: string;
  readonly version: string;
  readonly contractVersion = PROVIDER_CONTRACT_VERSION;
  readonly #baseUrl: string;
  readonly #model: string;
  readonly #apiKey: ApiKey;
  readonly #fetch: typeof fetch;

  constructor(options: OpenAICompatibleOptions) {
    if (!options.model.trim()) {
      throw new ProviderNotConfiguredError(`no model configured for '${options.id}'`, options.id);
    }
    this.id = options.id;
    this.version = options.version ?? '0.1.0';
    this.#baseUrl = validateBaseUrl(options.baseUrl, options.id);
    this.#model = options.model.trim();
    this.#apiKey = options.apiKey;
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
  }

  /** Configuration only: no network call. Use healthCheck for a live check. */
  async capabilityCheck(): Promise<ProviderCapability> {
    return {
      providerId: this.id,
      providerVersion: this.version,
      contractVersion: this.contractVersion,
      ok: true,
      detail: `model ${this.#model}; configuration only, no network call`,
    };
  }

  async generate(request: CompletionRequest): Promise<CompletionResult> {
    const model = request.model?.trim() || this.#model;
    const messages: Array<{ role: string; content: string }> = [];
    if (request.system) {
      messages.push({ role: 'system', content: request.system });
    }
    messages.push({ role: 'user', content: request.prompt });

    const body: Record<string, unknown> = { model, messages };
    if (request.maxTokens !== undefined) {
      body.max_tokens = request.maxTokens;
    }

    const json = await this.#call('/chat/completions', 'POST', body, request.timeoutMs);
    const choice = isRecord(json) && Array.isArray(json.choices) ? json.choices[0] : undefined;
    const message = isRecord(choice) && isRecord(choice.message) ? choice.message : undefined;
    if (!message || typeof message.content !== 'string') {
      throw new ProviderRejectedError(`unexpected reply shape from '${this.id}'`, this.id);
    }
    const answeredBy = isRecord(json) && typeof json.model === 'string' ? json.model : model;
    return { text: message.content, model: answeredBy };
  }

  /** Not built yet. The method exists so the contract is complete; the first use throws. */
  async *stream(_request: CompletionRequest): AsyncGenerator<string> {
    throw new ProviderNotImplementedError(`stream is not implemented for '${this.id}' yet`, this.id);
  }

  async listModels(options: { timeoutMs?: number } = {}): Promise<ProviderModel[]> {
    const json = await this.#call('/models', 'GET', undefined, options.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS);
    if (!isRecord(json) || !Array.isArray(json.data)) {
      throw new ProviderRejectedError(`unexpected model list shape from '${this.id}'`, this.id);
    }
    return json.data
      .filter((item): item is { id: string } => isRecord(item) && typeof item.id === 'string')
      .map((item) => ({ id: item.id }));
  }

  async healthCheck(options: { timeoutMs?: number } = {}): Promise<ProviderHealth> {
    const started = Date.now();
    try {
      const models = await this.listModels({ timeoutMs: options.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS });
      const latencyMs = Date.now() - started;
      if (!models.some((model) => model.id === this.#model)) {
        return {
          providerId: this.id,
          ok: false,
          latencyMs,
          errorCode: 'PROVIDER_REJECTED',
          detail: `model ${this.#model} is not in the provider's list; check the model id`,
        };
      }
      return { providerId: this.id, ok: true, latencyMs, errorCode: null, detail: `model ${this.#model} is listed` };
    } catch (error) {
      const latencyMs = Date.now() - started;
      if (error instanceof NovaError) {
        return { providerId: this.id, ok: false, latencyMs, errorCode: error.code, detail: error.message };
      }
      return { providerId: this.id, ok: false, latencyMs, errorCode: 'UNKNOWN', detail: 'unexpected failure' };
    }
  }

  async #call(path: string, method: 'GET' | 'POST', body: unknown, timeoutMs: number): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.#fetch(`${this.#baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.#apiKey.reveal()}`,
            Accept: 'application/json',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
          redirect: 'error',
        });
      } catch (error) {
        if (controller.signal.aborted) {
          throw new TransientError(`provider timed out after ${timeoutMs} ms`, this.id);
        }
        throw new TransientError(`network error (${errorLabel(error)})`, this.id);
      }

      const status = response.status;
      if (!response.ok) {
        // Release the connection; the body is never read into an error message.
        await response.body?.cancel().catch(() => undefined);
      }
      if (status === 401 || status === 403) {
        throw new ProviderAuthError(`provider rejected the API key (HTTP ${status})`, this.id);
      }
      if (status === 429) {
        const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), Date.now());
        throw new RateLimitedError('provider rate limit reached (HTTP 429)', this.id, retryAfterMs);
      }
      if (status >= 500) {
        throw new TransientError(`provider unavailable (HTTP ${status})`, this.id);
      }
      if (!response.ok) {
        throw new ProviderRejectedError(`provider rejected the request (HTTP ${status})`, this.id);
      }
      try {
        return await response.json();
      } catch (error) {
        if (controller.signal.aborted) {
          throw new TransientError(`provider timed out after ${timeoutMs} ms`, this.id);
        }
        throw new ProviderRejectedError(`unreadable reply from '${this.id}' (${errorLabel(error)})`, this.id);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
