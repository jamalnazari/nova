/**
 * Provider configuration from the environment (Commit 9).
 *
 * Defaults point at Groq's free tier. The model id is a setting, not a
 * constant: free model lists change, so the manager checks them with
 * `listModels` / `healthCheck` before relying on one.
 *
 *   NOVA_PROVIDER_BASE_URL   optional, defaults to the Groq preset
 *   NOVA_PROVIDER_MODEL      optional, defaults to the preset model
 *   NOVA_PROVIDER_API_KEY    the key, or
 *   NOVA_PROVIDER_KEY_FILE   a local file holding the key (outside the repo, chmod 600)
 */

import type { ApiKey } from './api-key.js';
import { loadApiKey } from './api-key.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';

export const GROQ_PRESET = {
  baseUrl: 'https://api.groq.com/openai/v1',
  model: 'openai/gpt-oss-20b',
} as const;

export interface ProviderFromEnvOptions {
  env?: Record<string, string | undefined>;
  repoRoot?: string;
  fetchImpl?: typeof fetch;
}

export function providerFromEnv(options: ProviderFromEnvOptions = {}): OpenAICompatibleProvider {
  const env = options.env ?? process.env;
  const baseUrl = env.NOVA_PROVIDER_BASE_URL?.trim() || GROQ_PRESET.baseUrl;
  const model = env.NOVA_PROVIDER_MODEL?.trim() || GROQ_PRESET.model;
  const apiKey: ApiKey = loadApiKey({ env, repoRoot: options.repoRoot });
  return new OpenAICompatibleProvider({
    id: baseUrl === GROQ_PRESET.baseUrl ? 'groq' : 'openai-compatible',
    baseUrl,
    model,
    apiKey,
    fetchImpl: options.fetchImpl,
  });
}
