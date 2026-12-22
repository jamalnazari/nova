import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { CONTRACT_VERSION } from '../src/core/contracts.js';
import { AuditTrail } from '../src/core/audit.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { Store } from '../src/core/store.js';

function withStore(run: (store: Store) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'nova-capability-'));
  const store = new Store(join(dir, 'nova.db'));
  return run(store).finally(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
}

test('a ready adapter reports ok checks, its versions and nothing else', async () => {
  const adapter = new MockSiteAdapter({ id: 'gemini', version: '1.2.3', domVersion: 'dom-7' });
  const capability = await adapter.capabilityCheck();

  assert.equal(capability.adapterId, 'gemini');
  assert.equal(capability.adapterVersion, '1.2.3');
  assert.equal(capability.contractVersion, CONTRACT_VERSION);
  assert.equal(capability.domVersion, 'dom-7');
  assert.equal(capability.features.ready, true);
  assert.ok(capability.checks.every((check) => check.ok));
  // Read-only: the check must never write or send.
  assert.deepEqual(
    adapter.calls.map((call) => call.method),
    ['capabilityCheck'],
  );
});

test('a broken page reports the failed checks by name', async () => {
  const adapter = new MockSiteAdapter({ id: 'gemini', ready: false });
  const capability = await adapter.capabilityCheck();

  assert.equal(capability.features.ready, false);
  const failed = capability.checks.filter((check) => !check.ok).map((check) => check.name);
  assert.deepEqual(failed, ['send-button-found']);
});

test('an adapter built for another contract version is refused before any write', async () => {
  await withStore(async (store) => {
    const old = new MockSiteAdapter({ id: 'gemini', contractVersion: '0.9.0' });
    const orchestrator = new Orchestrator({
      store,
      audit: new AuditTrail(store),
      adapters: [old],
      readReplyTimeoutMs: 50,
      retryDelayMs: 0,
    });
    const task = await orchestrator.createTask([{ toAdapterId: 'gemini', body: 'hi' }]);
    const result = await orchestrator.run(task.id);

    assert.equal(result.state, 'FAILED');
    assert.ok(result.error?.includes('Contract version mismatch'));
    assert.ok(result.error?.startsWith('AdapterDegradedError'));
    assert.equal(old.countCalls('write'), 0);
    assert.equal(old.countCalls('send'), 0);
  });
});

test('the readiness event carries the contract version', async () => {
  await withStore(async (store) => {
    const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['ok'] });
    const orchestrator = new Orchestrator({
      store,
      audit: new AuditTrail(store),
      adapters: [gemini],
      readReplyTimeoutMs: 50,
      retryDelayMs: 0,
    });
    const task = await orchestrator.createTask([{ toAdapterId: 'gemini', body: 'hi' }]);
    await orchestrator.run(task.id);

    const ready = store.listEvents(task.id).find((event) => event.type === 'AdapterReady');
    assert.ok(ready);
    assert.equal(JSON.parse(ready.payload).contractVersion, CONTRACT_VERSION);
  });
});
