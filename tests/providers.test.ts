import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { test } from 'node:test';

import { PROVIDER_CONTRACT_VERSION, type CompletionRequest, type Provider } from '../src/core/contracts.js';
import {
  NovaError,
  ProviderAuthError,
  ProviderExhaustedError,
  ProviderNotConfiguredError,
  ProviderNotImplementedError,
  ProviderRejectedError,
  RateLimitedError,
  TransientError,
} from '../src/core/errors.js';
import { ProviderRegistry } from '../src/core/provider-registry.js';
import { MockProvider } from '../src/core/mock/mock-provider.js';
import { ApiKey, loadApiKey } from '../src/providers/api-key.js';
import { GROQ_PRESET, providerFromEnv } from '../src/providers/config.js';
import { OpenAICompatibleProvider, validateBaseUrl } from '../src/providers/openai-compatible.js';

// Test key only. It is not a real credential and is never sent anywhere.
const KEY = 'test-key-not-real-0001';
const BASE = 'https://provider.test/v1';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(here, '..', '..');

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | 'hang' | Error;

interface Call {
  url: string;
  init: RequestInit;
}

/** Fake fetch: plays the scripted replies in order and records every call. */
function fakeFetch(replies: Reply[]): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = replies.shift();
    if (next === undefined) {
      throw new Error('fake fetch ran out of replies');
    }
    if (next === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abort = new Error('aborted');
          abort.name = 'AbortError';
          reject(abort);
        });
      });
    }
    if (next instanceof Error) {
      throw next;
    }
    return new Response(next.body === undefined ? '' : JSON.stringify(next.body), {
      status: next.status,
      headers: { 'content-type': 'application/json', ...(next.headers ?? {}) },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const OK_REPLY: Reply = {
  status: 200,
  body: { model: 'openai/gpt-oss-20b', choices: [{ message: { role: 'assistant', content: 'drafted text' } }] },
};

function makeProvider(id: string, replies: Reply[]): { provider: OpenAICompatibleProvider; calls: Call[] } {
  const { fetchImpl, calls } = fakeFetch(replies);
  const provider = new OpenAICompatibleProvider({
    id,
    baseUrl: BASE,
    model: 'openai/gpt-oss-20b',
    apiKey: new ApiKey(KEY),
    fetchImpl,
  });
  return { provider, calls };
}

const REQUEST: CompletionRequest = { prompt: 'draft a reply', system: 'be brief', timeoutMs: 1000 };

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('expected the call to throw');
}

function assertNoKey(text: string): void {
  assert.equal(text.includes(KEY), false, 'the API key must never appear in a message');
}

// ---------- contract and registry ----------

test('provider contract: every provider has generate, stream, healthCheck and listModels', () => {
  const { provider } = makeProvider('groq', []);
  const mock = new MockProvider();
  for (const p of [provider, mock] as Provider[]) {
    assert.equal(typeof p.generate, 'function');
    assert.equal(typeof p.stream, 'function');
    assert.equal(typeof p.healthCheck, 'function');
    assert.equal(typeof p.listModels, 'function');
    assert.equal(p.contractVersion, PROVIDER_CONTRACT_VERSION);
  }
});

test('the registry refuses a duplicate id and a provider built for another contract version', () => {
  const registry = new ProviderRegistry();
  registry.register(new MockProvider({ id: 'a' }));
  assert.throws(() => registry.register(new MockProvider({ id: 'a' })), ProviderNotConfiguredError);
  assert.throws(
    () => registry.register(new MockProvider({ id: 'b', contractVersion: '0.9.0' })),
    /contract mismatch/,
  );
  assert.deepEqual(registry.ids(), ['a']);
});

test('select by name: a known name returns its provider; an unknown name is an error, never a default', () => {
  const registry = new ProviderRegistry();
  const mock = new MockProvider({ id: 'alpha' });
  registry.register(mock);
  assert.equal(registry.select('alpha'), mock);
  assert.throws(() => registry.select('beta'), (error: unknown) => error instanceof ProviderNotConfiguredError);
});

// ---------- API key ----------

test('api key: the environment variable is used first and is trimmed', () => {
  const key = loadApiKey({ env: { NOVA_PROVIDER_API_KEY: `  ${KEY}\n` } });
  assert.equal(key.reveal(), KEY);
});

test('api key: a key file is read when the environment is empty, and must be owner-only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-key-'));
  try {
    const file = join(dir, 'provider.key');
    writeFileSync(file, `${KEY}\n`);
    chmodSync(file, 0o644);
    assert.throws(
      () => loadApiKey({ env: {}, keyFile: file, repoRoot: join(dir, 'repo') }),
      (error: unknown) => error instanceof ProviderNotConfiguredError && /chmod 600/.test(error.message),
    );
    chmodSync(file, 0o600);
    assert.equal(loadApiKey({ env: {}, keyFile: file, repoRoot: join(dir, 'repo') }).reveal(), KEY);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('api key: a key file inside the repository is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-key-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    const file = join(repo, 'provider.key');
    writeFileSync(file, KEY);
    chmodSync(file, 0o600);
    assert.throws(
      () => loadApiKey({ env: {}, keyFile: file, repoRoot: repo }),
      (error: unknown) => error instanceof ProviderNotConfiguredError && /outside the repository/.test(error.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('api key: a missing key names the two variables and shows no value', () => {
  assert.throws(
    () => loadApiKey({ env: {}, repoRoot: '/nowhere' }),
    (error: unknown) =>
      error instanceof ProviderNotConfiguredError &&
      error.message.includes('NOVA_PROVIDER_API_KEY') &&
      error.message.includes('NOVA_PROVIDER_KEY_FILE'),
  );
});

test('api key: a malformed value is refused without echoing it', () => {
  for (const bad of ['Zq9', 'Zq9 Lmn Opqrs tuv']) {
    const error = (() => {
      try {
        loadApiKey({ env: { NOVA_PROVIDER_API_KEY: bad } });
      } catch (caught) {
        return caught;
      }
      return null;
    })();
    assert.ok(error instanceof ProviderNotConfiguredError, `refuses a value of ${bad.length} characters`);
    assertNoKey(error.message);
    assert.equal(error.message.includes(bad), false);
  }
});

test('api key: String, JSON and util.inspect all show [redacted]', () => {
  const key = new ApiKey(KEY);
  assert.equal(String(key), '[redacted]');
  assert.equal(`${key}`, '[redacted]');
  assert.equal(JSON.stringify({ key }), '{"key":"[redacted]"}');
  assert.equal(inspect(key).includes(KEY), false);
  assert.equal(key.reveal(), KEY);
});

// ---------- request shape and errors ----------

test('request shape: POST to /chat/completions with the Bearer key, model and messages; the reply text is returned', async () => {
  const { provider, calls } = makeProvider('groq', [OK_REPLY]);
  const result = await provider.generate(REQUEST);
  assert.equal(result.text, 'drafted text');
  assert.equal(result.model, 'openai/gpt-oss-20b');

  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.url, `${BASE}/chat/completions`);
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.redirect, 'error', 'a redirect must not carry the key elsewhere');
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, `Bearer ${KEY}`);
  const body = JSON.parse(String(call.init.body)) as { model: string; messages: Array<{ role: string; content: string }> };
  assert.equal(body.model, 'openai/gpt-oss-20b');
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'draft a reply' },
  ]);
});

test('timeout: a request that never answers fails as TransientError after timeoutMs', async () => {
  const { provider } = makeProvider('groq', ['hang']);
  const started = Date.now();
  const error = await captureError(provider.generate({ ...REQUEST, timeoutMs: 50 }));
  assert.ok(error instanceof TransientError, 'a timeout is transient, so it can be retried');
  assert.match(error.message, /timed out after 50 ms/);
  assert.ok(Date.now() - started < 2000);
});

test('rate limit: a 429 with retry-after becomes RateLimitedError with the wait in milliseconds', async () => {
  const { provider } = makeProvider('groq', [{ status: 429, headers: { 'retry-after': '2' } }]);
  const error = await captureError(provider.generate(REQUEST));
  assert.ok(error instanceof RateLimitedError);
  assert.equal(error.retryAfterMs, 2000);
});

test('invalid API key: 401 is ProviderAuthError, is not retried, and the key is not in the message', async () => {
  const { provider, calls } = makeProvider('groq', [{ status: 401, body: { error: `bad key ${KEY}` } }]);
  const error = await captureError(provider.generate(REQUEST));
  assert.ok(error instanceof ProviderAuthError);
  assert.equal(calls.length, 1, 'one call only');
  assertNoKey(error.message);
  assertNoKey(JSON.stringify(error));
});

test('bad request: 400 is ProviderRejectedError and is not retried; the reply body is not copied', async () => {
  const { provider, calls } = makeProvider('groq', [{ status: 400, body: { error: 'model missing' } }]);
  const error = await captureError(provider.generate(REQUEST));
  assert.ok(error instanceof ProviderRejectedError);
  assert.equal(calls.length, 1);
  assert.equal(error.message.includes('model missing'), false);
});

test('an unexpected reply shape is ProviderRejectedError, never a guessed answer', async () => {
  const { provider } = makeProvider('groq', [{ status: 200, body: { choices: [] } }]);
  const error = await captureError(provider.generate(REQUEST));
  assert.ok(error instanceof ProviderRejectedError);
});

test('a network error is transient and never shows the key from the underlying error', async () => {
  const leaky = new Error(`connect failed with ${KEY}`);
  (leaky as Error & { code: string }).code = 'ECONNRESET';
  const { provider } = makeProvider('groq', [leaky]);
  const error = await captureError(provider.generate(REQUEST));
  assert.ok(error instanceof TransientError);
  assert.equal(error.message, 'network error (ECONNRESET)');
  assertNoKey(error.message);
});

// ---------- retry and failover ----------

test('retry: 503, 503, then 200 succeeds on the third attempt, with backoff 500 ms then 1000 ms', async () => {
  const { provider, calls } = makeProvider('groq', [{ status: 503 }, { status: 503 }, OK_REPLY]);
  const registry = new ProviderRegistry();
  registry.register(provider);
  const sleeps: number[] = [];
  const outcome = await registry.generate(REQUEST, {
    retry: { maxAttempts: 3, baseDelayMs: 500 },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(outcome.result.text, 'drafted text');
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [500, 1000]);
  assert.deepEqual(outcome.attempts.map((a) => a.errorCode), ['TRANSIENT', 'TRANSIENT']);
});

test('retry: a 429 with retry-after 2 waits 2000 ms, then succeeds on the next try', async () => {
  const { provider } = makeProvider('groq', [{ status: 429, headers: { 'retry-after': '2' } }, OK_REPLY]);
  const registry = new ProviderRegistry();
  registry.register(provider);
  const sleeps: number[] = [];
  const outcome = await registry.generate(REQUEST, {
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(outcome.result.text, 'drafted text');
  assert.deepEqual(sleeps, [2000]);
  assert.equal(outcome.attempts[0]?.errorCode, 'RATE_LIMITED');
});

test('rate limit too long: a retry-after above the cap is not waited on; the next provider answers', async () => {
  const primary = makeProvider('primary', [{ status: 429, headers: { 'retry-after': '3600' } }]);
  const secondary = makeProvider('secondary', [OK_REPLY]);
  const registry = new ProviderRegistry();
  registry.register(primary.provider);
  registry.register(secondary.provider);
  const sleeps: number[] = [];
  const outcome = await registry.generate(REQUEST, {
    retry: { maxRetryAfterMs: 10_000 },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.deepEqual(sleeps, [], 'nothing was waited for');
  assert.equal(outcome.providerId, 'secondary');
  assert.equal(primary.calls.length, 1, 'the primary was not retried');
});

test('failover: the primary keeps failing with 503 and the secondary answers; the log holds ids and codes only', async () => {
  const primary = makeProvider('primary', [{ status: 503 }, { status: 503 }, { status: 503 }]);
  const secondary = makeProvider('secondary', [OK_REPLY]);
  const registry = new ProviderRegistry();
  registry.register(primary.provider);
  registry.register(secondary.provider);
  const outcome = await registry.generate(REQUEST, { sleep: async () => {} });
  assert.equal(outcome.providerId, 'secondary');
  assert.deepEqual(outcome.attempts, [
    { providerId: 'primary', attempt: 1, errorCode: 'TRANSIENT' },
    { providerId: 'primary', attempt: 2, errorCode: 'TRANSIENT' },
    { providerId: 'primary', attempt: 3, errorCode: 'TRANSIENT' },
  ]);
  assertNoKey(JSON.stringify(outcome.attempts));
});

test('failover does not hide a bad key: an auth error stops the chain and the second provider is never called', async () => {
  const primary = makeProvider('primary', [{ status: 401 }]);
  const secondary = makeProvider('secondary', [OK_REPLY]);
  const registry = new ProviderRegistry();
  registry.register(primary.provider);
  registry.register(secondary.provider);
  const error = await captureError(registry.generate(REQUEST, { sleep: async () => {} }));
  assert.ok(error instanceof ProviderAuthError);
  assert.equal(secondary.calls.length, 0);
});

test('every provider failing: ProviderExhaustedError with the full attempt log, and nothing is faked', async () => {
  const primary = makeProvider('primary', [{ status: 500 }, { status: 500 }]);
  const secondary = makeProvider('secondary', [{ status: 502 }, { status: 502 }]);
  const registry = new ProviderRegistry();
  registry.register(primary.provider);
  registry.register(secondary.provider);
  const error = await captureError(
    registry.generate(REQUEST, { retry: { maxAttempts: 2, baseDelayMs: 1 }, sleep: async () => {} }),
  );
  assert.ok(error instanceof ProviderExhaustedError);
  assert.equal(error.attempts.length, 4);
  assert.equal(error.code, 'PROVIDER_EXHAUSTED');
});

test('the mock provider: failures from the script are thrown in order, and the registry retries them', async () => {
  const mock = new MockProvider({
    id: 'scripted',
    script: [new TransientError('first try fails', 'scripted'), 'second try works'],
  });
  const registry = new ProviderRegistry();
  registry.register(mock);
  const outcome = await registry.generate(REQUEST, { sleep: async () => {} });
  assert.equal(outcome.result.text, 'second try works');
  assert.equal(mock.requests.length, 2);
});

test('an error that is not a NovaError stops the call at once: it is not retried or failed over', async () => {
  const broken = new MockProvider({ id: 'broken', script: [new Error('boom')] });
  const backup = new MockProvider({ id: 'backup', reply: 'should not be used' });
  const registry = new ProviderRegistry();
  registry.register(broken);
  registry.register(backup);
  await assert.rejects(registry.generate(REQUEST, { sleep: async () => {} }), /boom/);
  assert.equal(backup.requests.length, 0);
});

// ---------- health and models ----------

test('healthCheck: ok when the model is listed; it makes one list call and no completion', async () => {
  const { provider, calls } = makeProvider('groq', [
    { status: 200, body: { data: [{ id: 'openai/gpt-oss-20b' }, { id: 'other' }] } },
  ]);
  const health = await provider.healthCheck({ timeoutMs: 1000 });
  assert.equal(health.ok, true);
  assert.equal(health.errorCode, null);
  assert.equal(typeof health.latencyMs, 'number');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `${BASE}/models`);
  assert.equal(calls[0]!.init.method, 'GET');
});

test('healthCheck: a rejected key is reported as ok false with PROVIDER_AUTH and does not throw', async () => {
  const { provider } = makeProvider('groq', [{ status: 403 }]);
  const health = await provider.healthCheck();
  assert.equal(health.ok, false);
  assert.equal(health.errorCode, 'PROVIDER_AUTH');
  assertNoKey(JSON.stringify(health));
});

test('healthCheck: a model missing from the list is reported as not ok', async () => {
  const { provider } = makeProvider('groq', [{ status: 200, body: { data: [{ id: 'something-else' }] } }]);
  const health = await provider.healthCheck();
  assert.equal(health.ok, false);
  assert.equal(health.errorCode, 'PROVIDER_REJECTED');
});

test('listModels: returns the ids; a malformed list is a rejected reply', async () => {
  const good = makeProvider('groq', [{ status: 200, body: { data: [{ id: 'a' }, { nope: true }, { id: 'b' }] } }]);
  assert.deepEqual(await good.provider.listModels(), [{ id: 'a' }, { id: 'b' }]);

  const bad = makeProvider('groq', [{ status: 200, body: { models: [] } }]);
  const error = await captureError(bad.provider.listModels());
  assert.ok(error instanceof ProviderRejectedError);
});

test('stream is part of the contract and reports NOT_IMPLEMENTED on first use', async () => {
  const { provider } = makeProvider('groq', []);
  const error = await captureError((async () => {
    for await (const _chunk of provider.stream(REQUEST)) {
      // never reached
    }
  })());
  assert.ok(error instanceof ProviderNotImplementedError);
  assert.equal(error.code, 'NOT_IMPLEMENTED');
});

test('the mock provider streams its reply in pieces', async () => {
  const mock = new MockProvider({ reply: 'one two three' });
  const pieces: string[] = [];
  for await (const piece of mock.stream(REQUEST)) {
    pieces.push(piece);
  }
  assert.equal(pieces.join('').trim(), 'one two three');
  assert.ok(pieces.length > 1);
});

// ---------- base URL and configuration ----------

test('base URL: https is required; http is allowed only for localhost; credentials are refused', () => {
  assert.equal(validateBaseUrl('https://api.example.test/v1/', 'x'), 'https://api.example.test/v1');
  assert.equal(validateBaseUrl('http://127.0.0.1:9000/v1', 'x'), 'http://127.0.0.1:9000/v1');
  assert.throws(() => validateBaseUrl('http://api.example.test/v1', 'x'), ProviderNotConfiguredError);
  assert.throws(() => validateBaseUrl('https://user:pass@api.example.test/v1', 'x'), /credentials/);
  assert.throws(() => validateBaseUrl('not a url', 'x'), /not a valid URL/);
});

test('config: the default is the Groq preset; environment variables override the base URL and model', () => {
  const preset = providerFromEnv({ env: { NOVA_PROVIDER_API_KEY: KEY }, repoRoot: '/nowhere' });
  assert.equal(preset.id, 'groq');

  const custom = providerFromEnv({
    env: { NOVA_PROVIDER_API_KEY: KEY, NOVA_PROVIDER_BASE_URL: 'https://other.test/v1', NOVA_PROVIDER_MODEL: 'm1' },
    repoRoot: '/nowhere',
  });
  assert.equal(custom.id, 'openai-compatible');
  assert.equal(GROQ_PRESET.baseUrl, 'https://api.groq.com/openai/v1');
});

test('config: without a key nothing is built and nothing is called', () => {
  assert.throws(
    () => providerFromEnv({ env: {}, repoRoot: '/nowhere' }),
    (error: unknown) => error instanceof ProviderNotConfiguredError,
  );
});

// ---------- real HTTP path against a local server (no internet) ----------

interface LocalServer {
  server: Server;
  base: string;
  seenAuth: string[];
}

async function startLocalServer(): Promise<LocalServer> {
  const seenAuth: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    seenAuth.push(String(req.headers.authorization));
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'openai/gpt-oss-20b' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (chunk: Buffer) => {
        raw += chunk.toString('utf8');
      });
      req.on('end', () => {
        const body = JSON.parse(raw) as { model: string };
        if (body.model === 'slow-model') {
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{}');
          }, 1500);
          return;
        }
        if (body.model === 'limited-model') {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' });
          res.end('{"error":"slow down"}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: 'over http' } }] }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('server did not bind');
  }
  return { server, base: `http://127.0.0.1:${address.port}/v1`, seenAuth };
}

test('local HTTP server: a real request carries the Bearer key and returns the reply; health and models work', async () => {
  const local = await startLocalServer();
  try {
    const provider = new OpenAICompatibleProvider({
      id: 'local',
      baseUrl: local.base,
      model: 'openai/gpt-oss-20b',
      apiKey: new ApiKey(KEY),
    });
    const result = await provider.generate(REQUEST);
    assert.equal(result.text, 'over http');
    assert.equal(local.seenAuth[0], `Bearer ${KEY}`);

    const health = await provider.healthCheck({ timeoutMs: 2000 });
    assert.equal(health.ok, true);
    assert.deepEqual(await provider.listModels(), [{ id: 'openai/gpt-oss-20b' }]);
  } finally {
    await new Promise<void>((resolve) => local.server.close(() => resolve()));
  }
});

test('local HTTP server: a 429 with retry-after is read from the real header; a slow server times out', async () => {
  const local = await startLocalServer();
  try {
    const provider = new OpenAICompatibleProvider({
      id: 'local',
      baseUrl: local.base,
      model: 'limited-model',
      apiKey: new ApiKey(KEY),
    });
    const limited = await captureError(provider.generate(REQUEST));
    assert.ok(limited instanceof RateLimitedError);
    assert.equal(limited.retryAfterMs, 7000);

    const slow = new OpenAICompatibleProvider({
      id: 'local',
      baseUrl: local.base,
      model: 'slow-model',
      apiKey: new ApiKey(KEY),
    });
    const timedOut = await captureError(slow.generate({ ...REQUEST, timeoutMs: 100 }));
    assert.ok(timedOut instanceof TransientError);
  } finally {
    local.server.closeAllConnections();
    await new Promise<void>((resolve) => local.server.close(() => resolve()));
  }
});

// ---------- boundaries ----------

test('site adapters and the core never import the provider layer or a model SDK', () => {
  const offenders: string[] = [];
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (entry.endsWith('.ts')) {
        out.push(full);
      } else if (!entry.includes('.')) {
        out.push(...walk(full));
      }
    }
    return out;
  };
  for (const file of [...walk(join(projectRoot, 'src', 'adapters')), ...walk(join(projectRoot, 'src', 'core'))]) {
    const content = readFileSync(file, 'utf8');
    if (/from\s+['"][^'"]*providers\//.test(content) || /from\s+['"](openai|@anthropic-ai|groq-sdk)[^'"]*['"]/.test(content)) {
      offenders.push(file);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the provider layer writes nothing: no store, audit, timeline, events or notifier import', () => {
  const forbidden = /from\s+['"][^'"]*\/(store|audit|timeline|events|notifier|orchestrator|router)\.js['"]/;
  const offenders: string[] = [];
  const files = [...readdirSync(join(projectRoot, 'src', 'providers')).map((f) => join(projectRoot, 'src', 'providers', f)),
    join(projectRoot, 'src', 'core', 'provider-registry.ts'),
    join(projectRoot, 'src', 'core', 'mock', 'mock-provider.ts')];
  for (const file of files) {
    if (forbidden.test(readFileSync(file, 'utf8'))) {
      offenders.push(file);
    }
  }
  assert.deepEqual(offenders, []);
});

test('no provider key literal is committed under src', () => {
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (entry.endsWith('.ts')) {
        const content = readFileSync(full, 'utf8');
        if (/sk-[A-Za-z0-9]{16,}|gsk_[A-Za-z0-9]{16,}/.test(content)) {
          offenders.push(full);
        }
      } else if (!entry.includes('.')) {
        walk(full);
      }
    }
  };
  walk(join(projectRoot, 'src'));
  assert.deepEqual(offenders, []);
});

test('the errors the providers throw are NovaErrors with stable codes', () => {
  for (const error of [new ProviderAuthError('x'), new ProviderRejectedError('x'), new ProviderNotConfiguredError('x')]) {
    assert.ok(error instanceof NovaError);
    assert.equal(typeof error.code, 'string');
  }
});
