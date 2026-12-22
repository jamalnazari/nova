import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ArenaAdapter } from '../src/adapters/arena/arena-adapter.js';
import { GeminiAdapter } from '../src/adapters/gemini/gemini-adapter.js';
import { ChatGptAdapter } from '../src/adapters/chatgpt/chatgpt-adapter.js';
import type { Capability, SiteAdapter } from '../src/core/contracts.js';
import { buildHealthReport } from '../src/core/health.js';
import { buildMetrics } from '../src/core/metrics.js';
import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { FakeSitesBrowser, type FakeSite } from './fixtures/fake-sites.js';
import { closeQuietly, makeHarness } from './helpers/harness.js';

const FAST = { sendEnableMs: 100, sendVerifyMs: 60, recoverMs: 200, pollMs: 5 };
const SECRET = 'SECRET-HEALTH-5521';

function realAdapters(): SiteAdapter[] {
  return [new GeminiAdapter({ timeouts: FAST }), new ChatGptAdapter({ timeouts: FAST }), new ArenaAdapter({ timeouts: FAST })];
}

async function connectAll(adapters: SiteAdapter[], browser: FakeSitesBrowser): Promise<void> {
  for (const adapter of adapters) {
    await adapter.connect({
      browser,
      locators: { adapterId: adapter.id, adapterVersion: adapter.version, domVersion: 'unknown', locators: {} },
      notify: () => undefined,
    });
  }
}

test('health: three ready sites give ok; an open Arena panel is expected, not a failure', async () => {
  const browser = new FakeSitesBrowser({ arena: { feedbackPanel: true, replies: ['a'] } });
  const adapters = realAdapters();
  await connectAll(adapters, browser);
  const h = makeHarness({ adapters: [], browser });
  try {
    // Open the panel once: a relay through Arena leaves it open.
    const arena = adapters[2]!;
    await arena.write(`${SECRET} hello`);
    await arena.send();
    await arena.readLastReply({ timeoutMs: 500, sentText: `${SECRET} hello` });

    const report = await buildHealthReport(h.store, adapters);
    assert.equal(report.schema, 'nova.health/1');
    assert.equal(report.ok, true);
    assert.equal(report.emergencyStop, false);
    assert.equal(report.adaptersChecked, 3);
    const arenaHealth = report.adapters.find((item) => item.adapterId === 'arena');
    assert.equal(arenaHealth?.ready, true);
    assert.equal(arenaHealth?.panelOpen, true);
    assert.equal(JSON.stringify(report).includes(SECRET), false, 'no message text in the report');
  } finally {
    closeQuietly(h.store);
    h.cleanup();
  }
});

test('health: a changed page is named (missing locator), and the report is not ok', async () => {
  const browser = new FakeSitesBrowser({});
  const adapters = realAdapters();
  await connectAll(adapters, browser);
  (browser as unknown as { state(site: FakeSite): { editor: HTMLElement } }).state('gemini').editor.remove();
  const h = makeHarness({ adapters: [], browser });
  try {
    const report = await buildHealthReport(h.store, adapters);
    const gemini = report.adapters.find((item) => item.adapterId === 'gemini');
    assert.equal(gemini?.ready, false);
    assert.deepEqual(gemini?.missingLocators, ['editor']);
    assert.ok(gemini?.failedChecks.includes('required-locators'));
    assert.equal(report.ok, false);
  } finally {
    closeQuietly(h.store);
    h.cleanup();
  }
});

test('health: an adapter that cannot be checked is reported as unreachable, and the report still goes out', async () => {
  const broken: SiteAdapter = {
    ...new MockSiteAdapter({ id: 'arena', replies: ['x'] }),
    async capabilityCheck(): Promise<Capability> {
      throw new Error('browser disconnected');
    },
  } as unknown as SiteAdapter;
  const h = makeHarness({ adapters: [] });
  try {
    const report = await buildHealthReport(h.store, [broken]);
    assert.equal(report.adapters[0]?.reachable, false);
    assert.equal(report.adapters[0]?.error, 'Error');
    assert.equal(report.ok, false);
  } finally {
    closeQuietly(h.store);
    h.cleanup();
  }
});

test('health: an emergency stop makes the report not ok, with no adapters checked', async () => {
  const h = makeHarness({ adapters: [] });
  try {
    h.store.setEmergencyStop('manager', 'drill', new Date().toISOString());
    const report = await buildHealthReport(h.store, []);
    assert.equal(report.emergencyStop, true);
    assert.equal(report.ok, false);
    assert.equal(report.adaptersChecked, 0);
  } finally {
    closeQuietly(h.store);
    h.cleanup();
  }
});

test('metrics: counts per adapter and status, with no message text', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['plan'] });
  const arena = new MockSiteAdapter({ id: 'arena', replies: ['final'] });
  const h = makeHarness({ adapters: [gemini, arena] });
  try {
    await h.router.submit(
      [
        { toAdapterId: 'gemini', body: `${SECRET} one` },
        { toAdapterId: 'arena', body: 'two: {{prev}}' },
      ],
      { correlationId: 'metrics-1' },
    );
    await h.router.pumpOnce();

    const metrics = buildMetrics(h.store);
    assert.equal(metrics.schema, 'nova.metrics/1');
    assert.equal(metrics.events.MessageSent, 2);
    assert.equal(metrics.events.ReplyReceived, 2);
    assert.equal(metrics.events.TaskCompleted, 1);
    assert.deepEqual(metrics.tasks, { COMPLETED: 1 });
    assert.deepEqual(metrics.messages, [
      { toId: 'arena', status: 'received', count: 1 },
      { toId: 'gemini', status: 'received', count: 1 },
    ]);
    assert.equal(JSON.stringify(metrics).includes(SECRET), false);

    // A time in the future selects nothing.
    assert.deepEqual(buildMetrics(h.store, '2999-01-01T00:00:00.000Z').events, {});
  } finally {
    closeQuietly(h.store);
    h.cleanup();
  }
});
