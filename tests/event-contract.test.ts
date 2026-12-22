import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ChatGptAdapter } from '../src/adapters/chatgpt/chatgpt-adapter.js';
import { CHATGPT_LOCATORS } from '../src/adapters/chatgpt/locators.js';
import {
  AdapterDegradedError,
  ERROR_CODES,
  HumanInterventionRequiredError,
  RateLimitedError,
  SessionGuardError,
  TransientError,
} from '../src/core/errors.js';
import { EVENT_PAYLOAD_VERSION, NOVA_EVENT_NAMES } from '../src/core/events.js';
import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { FakeChatGptBrowser } from './fixtures/fake-chatgpt.js';
import { makeHarness } from './helpers/harness.js';

test('error codes are unique constants and every error class uses its own', () => {
  const values = Object.values(ERROR_CODES);
  assert.equal(new Set(values).size, values.length);
  assert.equal(new AdapterDegradedError('x').code, ERROR_CODES.ADAPTER_DEGRADED);
  assert.equal(new RateLimitedError('x').code, ERROR_CODES.RATE_LIMITED);
  assert.equal(new HumanInterventionRequiredError('x').code, ERROR_CODES.HUMAN_INTERVENTION_REQUIRED);
  assert.equal(new TransientError('x').code, ERROR_CODES.TRANSIENT);
  assert.equal(new SessionGuardError('x').code, ERROR_CODES.SESSION_GUARD);
});

test('every stored and live event carries the v1 envelope: version, taskId, correlationId, step', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['plan'] });
  const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['review'] });
  const h = makeHarness({ adapters: [gemini, chatgpt] });
  try {
    const live: { name: string; payload: Record<string, unknown> }[] = [];
    for (const name of NOVA_EVENT_NAMES) {
      h.events.on(name, (payload: Record<string, unknown>) => live.push({ name, payload }));
    }
    const task = await h.router.submit(
      [
        { toAdapterId: 'gemini', body: 'one' },
        { toAdapterId: 'chatgpt', body: 'two: {{prev}}' },
      ],
      { correlationId: 'env-1' },
    );
    await h.router.pumpOnce();

    assert.ok(live.length > 0);
    for (const event of live) {
      assert.equal(event.payload.v, EVENT_PAYLOAD_VERSION, `${event.name} has the version`);
      assert.equal(event.payload.taskId, task.id, `${event.name} has the task`);
      assert.equal(event.payload.correlationId, 'env-1', `${event.name} has the correlation`);
      assert.ok(event.payload.step === null || typeof event.payload.step === 'number');
    }

    const stored = h.store.listEvents(task.id).map((row) => ({ type: row.type, payload: JSON.parse(row.payload) as Record<string, unknown> }));
    for (const row of stored) {
      assert.equal(row.payload.v, EVENT_PAYLOAD_VERSION, `${row.type} stored with the version`);
      assert.equal(row.payload.taskId, task.id);
    }
    const sentSteps = stored.filter((row) => row.type === 'MessageSent').map((row) => row.payload.step);
    assert.deepEqual(sentSteps, [0, 1], 'hop events carry their route index');
    assert.equal(stored.find((row) => row.type === 'TaskCreated')?.payload.step, null);
  } finally {
    h.cleanup();
  }
});

test('capability metadata names the missing locator when the page drifts, and the check fails', async () => {
  const browser = new FakeChatGptBrowser();
  browser.dom.window.document.getElementById('prompt-textarea')?.remove();
  const adapter = new ChatGptAdapter({ timeouts: { sendEnableMs: 50, sendVerifyMs: 20, recoverMs: 50, pollMs: 5 } });
  await adapter.connect({ browser, locators: CHATGPT_LOCATORS, notify: () => undefined });

  const capability = await adapter.capabilityCheck();
  assert.equal(capability.features.ready, false);
  assert.deepEqual(capability.metadata?.missingLocators, ['editor']);
  assert.equal(capability.metadata?.locatorsVersion, CHATGPT_LOCATORS.domVersion);
  assert.ok(capability.checks.some((check) => check.name === 'required-locators' && check.ok === false));
});

test('diagnose() is a structured snapshot with flags and counts, never message text', async () => {
  const browser = new FakeChatGptBrowser({ history: [{ role: 'user', text: 'old text' }] });
  const adapter = new ChatGptAdapter({ timeouts: { sendEnableMs: 50, sendVerifyMs: 20, recoverMs: 50, pollMs: 5 } });
  await adapter.connect({ browser, locators: CHATGPT_LOCATORS, notify: () => undefined });
  await adapter.write('MARKER-DIAG-771');

  const report = await adapter.diagnose();
  assert.equal(report.schema, 'nova.diagnose/1');
  assert.deepEqual((report.adapter as { id: string }).id, 'chatgpt');
  const page = report.page as { userTurns: number; locatorsPresent: string[]; editor: boolean };
  assert.equal(page.userTurns, 1);
  assert.equal(page.editor, true);
  assert.ok(page.locatorsPresent.includes('editor'));
  assert.equal(JSON.stringify(report).includes('MARKER-DIAG-771'), false);
  assert.equal(JSON.stringify(report).includes('old text'), false);
});
