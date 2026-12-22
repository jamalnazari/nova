import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { TelegramWebAdapter } from '../src/adapters/telegram-web/telegram-web-adapter.js';
import { StoreSendApprovalPort, bindSentMessage } from '../src/adapters/common/store-send-approval.js';
import { HumanInterventionRequiredError } from '../src/core/errors.js';
import type { SendRequestRecord, Store } from '../src/core/store.js';
import { FIXTURE_CHAT_TITLE, FakeSitesBrowser } from './fixtures/fake-sites.js';
import { FakeClock, makeHarness, type Harness } from './helpers/harness.js';

/**
 * The live second condition (Commit 14): StoreSendApprovalPort, through the real
 * Router, Orchestrator and the Telegram fixture. The manager's approval is a
 * store row, decided from the test the same way the dashboard or the CLI does
 * it. Nothing touches a real site.
 */

const FAST = { sendEnableMs: 100, sendVerifyMs: 60, recoverMs: 200, pollMs: 5 };
const SECRET = 'Secret wording gamma, shown only in the pending preview';

async function until<T>(read: () => T | null | undefined, label: string, timeoutMs = 3_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value !== null && value !== undefined) {
      return value;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function pendingRequest(store: Store): SendRequestRecord | null {
  return store.listSendRequests(10).find((record) => record.status === 'pending') ?? null;
}

/**
 * The harness owns the store, and the port needs that same store, so the port is
 * made after the harness and the adapter reaches it through a late binding.
 */
function build(ttlMs: number, browser: FakeSitesBrowser): { h: Harness } {
  let port: StoreSendApprovalPort | null = null;
  const telegram = new TelegramWebAdapter({
    timeouts: FAST,
    targetLabel: FIXTURE_CHAT_TITLE,
    sendApproval: { requestSendApproval: (request) => (port as StoreSendApprovalPort).requestSendApproval(request) },
  });
  // The port uses the real clock (its waits are real), so the router uses the same clock.
  const h = makeHarness({ adapters: [telegram], browser, readReplyTimeoutMs: 300, clock: new FakeClock(Date.now()) });
  port = new StoreSendApprovalPort(h.store, { ttlMs, pollMs: 5 });
  return { h };
}

test('approve: the send goes out once, the request is consumed, and the events are on the timeline', async () => {
  const browser = new FakeSitesBrowser({ 'telegram-web': { replies: ['ok'] } });
  const { h } = build(5_000, browser);
  try {
    const task = await h.router.submit([{ toAdapterId: 'telegram-web', body: SECRET }], { correlationId: 'port-approve' });
    const run = h.router.pumpOnce();

    // The request exists only if bindSentMessage found the message in status 'sent'. The
    // orchestrator marks it 'sent' before adapter.send(), so this is the real order.
    const request = await until(() => pendingRequest(h.store), 'a pending request');
    assert.equal(request.adapterId, 'telegram-web');
    assert.equal(request.taskId, task.id);
    assert.equal(request.preview, SECRET, 'the approver reads the draft in the pending preview');

    h.router.approveSendRequest(request.id, 'manager');
    const result = await run;
    assert.equal(result?.state, 'COMPLETED');
    assert.equal(browser.accepted('telegram-web'), 1, 'sent exactly once');
    assert.equal(h.store.getSendRequest(request.id)?.status, 'consumed');
    assert.equal(h.store.getSendRequest(request.id)?.decidedBy, 'manager');

    const types = h.store.listEvents(task.id).map((event) => event.type).filter((type) => type.startsWith('SendRequest'));
    assert.deepEqual(types, ['SendRequested', 'SendRequestApproved', 'SendRequestConsumed']);
    assert.equal(JSON.stringify(h.store.listEvents(task.id)).includes(SECRET), false, 'no preview text in the timeline');
  } finally {
    h.cleanup();
  }
});

test('reject: nothing is sent, the draft stays in the editor, and the task waits for the manager', async () => {
  const browser = new FakeSitesBrowser({ 'telegram-web': { replies: ['ok'] } });
  const { h } = build(5_000, browser);
  try {
    const task = await h.router.submit([{ toAdapterId: 'telegram-web', body: 'hello' }], { correlationId: 'port-reject' });
    const run = h.router.pumpOnce();
    const request = await until(() => pendingRequest(h.store), 'a pending request');
    h.router.rejectSendRequest(request.id, 'manager');

    const result = await run;
    assert.equal(result?.pause?.kind, 'WAITING_FOR_USER');
    assert.equal(browser.accepted('telegram-web'), 0);
    assert.equal(browser.editorText('telegram-web'), 'hello', 'the draft stays in the editor');
    assert.equal(h.store.getSendRequest(request.id)?.status, 'rejected');
    assert.deepEqual(
      h.store.listMessagesByCorrelation('port-reject').map((row) => row.message.status),
      ['draft'],
      'the message is a draft, not failed',
    );
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
  } finally {
    h.cleanup();
  }
});

test('no decision: the request expires, nothing is sent, and the draft stays', async () => {
  const browser = new FakeSitesBrowser({ 'telegram-web': { replies: ['ok'] } });
  const { h } = build(120, browser);
  try {
    await h.router.submit([{ toAdapterId: 'telegram-web', body: 'hello' }], { correlationId: 'port-expire' });
    const started = Date.now();
    const result = await h.router.pumpOnce();
    assert.ok(Date.now() - started >= 100, 'the wait lasted about the time limit');
    assert.equal(result?.pause?.kind, 'WAITING_FOR_USER');
    assert.equal(browser.accepted('telegram-web'), 0);
    const request = h.store.listSendRequests(1)[0];
    assert.equal(request?.status, 'expired');
    assert.deepEqual(h.store.listMessagesByCorrelation('port-expire').map((row) => row.message.status), ['draft']);
  } finally {
    h.cleanup();
  }
});

test('one approval is for one send: a second send needs a second request and a second approval', async () => {
  const browser = new FakeSitesBrowser({ 'telegram-web': { replies: ['ok'] } });
  const { h } = build(5_000, browser);
  try {
    await h.router.submit([{ toAdapterId: 'telegram-web', body: 'first' }], { correlationId: 'port-once-a' });
    const runA = h.router.pumpOnce();
    const requestA = await until(() => pendingRequest(h.store), 'the first request');
    h.router.approveSendRequest(requestA.id, 'manager');
    await runA;
    assert.equal(browser.accepted('telegram-web'), 1);

    await h.router.submit([{ toAdapterId: 'telegram-web', body: 'second' }], { correlationId: 'port-once-b' });
    const runB = h.router.pumpOnce();
    const requestB = await until(() => pendingRequest(h.store), 'the second request');
    assert.notEqual(requestB.id, requestA.id, 'the second send has its own request');
    assert.throws(() => h.router.approveSendRequest(requestA.id, 'manager'), /is consumed/, 'the used approval cannot be reused');
    h.router.rejectSendRequest(requestB.id, 'manager');
    await runB;
    assert.equal(browser.accepted('telegram-web'), 1, 'the second send did not go out without its own approval');
  } finally {
    h.cleanup();
  }
});

test('emergency stop while the request is open: the request is closed by the system and nothing is sent', async () => {
  const browser = new FakeSitesBrowser({ 'telegram-web': { replies: ['ok'] } });
  const { h } = build(5_000, browser);
  try {
    await h.router.submit([{ toAdapterId: 'telegram-web', body: 'hello' }], { correlationId: 'port-stop' });
    const run = h.router.pumpOnce();
    const request = await until(() => pendingRequest(h.store), 'a pending request');
    h.router.emergencyStop('manager', 'test stop');
    await run;
    const after = h.store.getSendRequest(request.id);
    assert.equal(after?.status, 'rejected');
    assert.equal(after?.decidedBy, 'system:emergency-stop');
    assert.equal(browser.accepted('telegram-web'), 0);
    assert.deepEqual(h.store.listMessagesByCorrelation('port-stop').map((row) => row.message.status), ['draft']);
  } finally {
    h.cleanup();
  }
});

test('the port refuses while an emergency stop is active, before any request is made', async () => {
  const h = makeHarness({ adapters: [] });
  try {
    h.store.setEmergencyStop('manager', 'test', new Date().toISOString());
    const port = new StoreSendApprovalPort(h.store, { ttlMs: 1000, pollMs: 5 });
    await assert.rejects(
      port.requestSendApproval({ adapterId: 'telegram-web', preview: 'x', draftHash: 'y' }),
      HumanInterventionRequiredError,
    );
    assert.equal(h.store.listSendRequests(10).length, 0);
  } finally {
    h.cleanup();
  }
});

test('a send that cannot be bound to exactly one sent message is refused before any request is made', async () => {
  const h = makeHarness({ adapters: [] });
  try {
    const port = new StoreSendApprovalPort(h.store, { ttlMs: 1000, pollMs: 5 });
    const hash = createHash('sha256').update('nobody sent this').digest('hex');
    await assert.rejects(
      port.requestSendApproval({ adapterId: 'telegram-web', preview: 'x', draftHash: hash }),
      (error: unknown) => error instanceof HumanInterventionRequiredError && /exactly one message/.test(error.message),
    );
    assert.equal(h.store.listSendRequests(10).length, 0);
    assert.equal(bindSentMessage(h.store, 'telegram-web', hash), null);
  } finally {
    h.cleanup();
  }
});
