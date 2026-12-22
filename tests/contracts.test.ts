import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CONTRACT_VERSION,
  PROVIDER_CONTRACT_VERSION,
  type ContactAdapter,
  type WorkflowEngine,
} from '../src/core/contracts.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { AuditTrail } from '../src/core/audit.js';
import { NOVA_EVENT_NAMES, NovaEventBus } from '../src/core/events.js';
import {
  AdapterDegradedError,
  HumanInterventionRequiredError,
  NovaError,
  RateLimitedError,
  SessionGuardError,
  TransientError,
  isRetryable,
} from '../src/core/errors.js';
import { MockProvider } from '../src/core/mock/mock-provider.js';
import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { Store } from '../src/core/store.js';
import { createSiteTargets } from '../src/browser/site-set.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('standard errors carry their names and codes', () => {
  const degraded = new AdapterDegradedError('dom changed', 'gemini', 'v2');
  const limited = new RateLimitedError('slow down', 'gemini', 1500);
  const human = new HumanInterventionRequiredError('captcha', 'gemini');

  for (const error of [degraded, limited, human]) {
    assert.ok(error instanceof NovaError);
    assert.ok(error instanceof Error);
  }
  assert.equal(degraded.name, 'AdapterDegradedError');
  assert.equal(degraded.code, 'ADAPTER_DEGRADED');
  assert.equal(degraded.domVersion, 'v2');
  assert.equal(limited.name, 'RateLimitedError');
  assert.equal(limited.code, 'RATE_LIMITED');
  assert.equal(limited.retryAfterMs, 1500);
  assert.equal(human.name, 'HumanInterventionRequiredError');
  assert.equal(human.code, 'HUMAN_INTERVENTION_REQUIRED');
});

test('only degraded pages and human-only blocks are never retried', () => {
  assert.equal(isRetryable(new AdapterDegradedError('x')), false);
  assert.equal(isRetryable(new HumanInterventionRequiredError('x')), false);
  assert.equal(isRetryable(new RateLimitedError('x')), true);
  assert.equal(isRetryable(new TransientError('timeout')), true);
  // Explicit whitelist: an unknown error is not retried.
  assert.equal(isRetryable(new Error('network blip')), false);
  assert.equal(isRetryable(new SessionGuardError('refused')), false);
  assert.equal(isRetryable('a string'), false);
});

test('the contract version is one shared constant and adapters report it', () => {
  assert.match(CONTRACT_VERSION, /^\d+\.\d+\.\d+$/);
  const gemini = new MockSiteAdapter({ id: 'gemini' });
  assert.equal(gemini.contractVersion, CONTRACT_VERSION);
});

test('SiteAdapter contract is 2.0.0 (Commit 16), and every in-repo adapter reports it', async () => {
  // 2.0.0: operationalStatus() and recover() are required. A 1.x adapter is refused at capability.
  assert.equal(CONTRACT_VERSION, '2.0.0');
  assert.equal(new MockSiteAdapter({ id: 'mock' }).contractVersion, '2.0.0');
  const targets = createSiteTargets({});
  assert.equal(targets.length, 6, 'six sites');
  for (const target of targets) {
    assert.equal(target.adapter.contractVersion, CONTRACT_VERSION, `${target.adapter.id} reports ${CONTRACT_VERSION}`);
  }
});

test('the provider contract is separate and stays at 1.0.0 (Commit 16 changes SiteAdapter only)', () => {
  assert.equal(PROVIDER_CONTRACT_VERSION, '1.0.0');
});

test('contacts are a separate contract: a chat adapter is not a contact adapter', () => {
  const chat = new MockSiteAdapter({ id: 'gemini' });
  // Compile-time check: a chat adapter must not satisfy the contact contract.
  // @ts-expect-error SiteAdapter has no addContact()
  const asContact: ContactAdapter = chat;
  assert.equal(typeof (asContact as unknown as { addContact?: unknown }).addContact, 'undefined');
});

test('the Orchestrator satisfies the WorkflowEngine contract', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-contract-'));
  const store = new Store(join(dir, 'nova.db'));
  try {
    const orchestrator = new Orchestrator({ store, audit: new AuditTrail(store) });
    const engine: WorkflowEngine = orchestrator;
    assert.equal(typeof engine.createTask, 'function');
    assert.equal(typeof engine.run, 'function');
    assert.equal(typeof engine.retry, 'function');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a provider answers only through the Provider contract', async () => {
  const provider = new MockProvider({ reply: 'drafted' });
  const capability = await provider.capabilityCheck();
  assert.equal(capability.ok, true);
  assert.equal(capability.contractVersion, PROVIDER_CONTRACT_VERSION);

  const result = await provider.generate({ prompt: 'summarise', timeoutMs: 1000 });
  assert.equal(result.text, 'drafted');
  assert.equal(provider.requests[0]?.prompt, 'summarise');
});

test('event names are one unique list', () => {
  assert.equal(new Set(NOVA_EVENT_NAMES).size, NOVA_EVENT_NAMES.length);
  assert.ok(NOVA_EVENT_NAMES.includes('AdapterReady'));
  assert.ok(!(NOVA_EVENT_NAMES as readonly string[]).includes('AdapterStarted'));
  assert.ok(new NovaEventBus());
});
