import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TelegramWebAdapter } from '../src/adapters/telegram-web/telegram-web-adapter.js';
import { closeQuietly, makeHarness } from './helpers/harness.js';
import { FIXTURE_CHAT_TITLE, FakeSitesBrowser } from './fixtures/fake-sites.js';
import { approvalPort } from './helpers/send-approval.js';

/**
 * The send gate through the real Core (Commit 12). The Core's approval (the
 * ApprovalPort of the router) says yes; the messenger's own human approval
 * says no. The messenger refuses, nothing is sent, and the task waits for the
 * manager. This is a probe of the behaviour, and the assertions state it.
 */

const FAST = { sendEnableMs: 100, sendVerifyMs: 60, recoverMs: 200, pollMs: 5 };

test('Core approval yes, messenger approval no: the task waits for the manager and nothing is sent', async () => {
  const browser = new FakeSitesBrowser({ 'telegram-web': { replies: ['ok'] } });
  const port = approvalPort(false);
  const telegram = new TelegramWebAdapter({ timeouts: FAST, targetLabel: FIXTURE_CHAT_TITLE, sendApproval: port });
  const h = makeHarness({ adapters: [telegram], browser, readReplyTimeoutMs: 200 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'telegram-web', body: 'hello' }], { correlationId: 'gate-1' });
    const first = await h.router.pumpOnce();
    assert.equal(first?.pause?.kind, 'WAITING_FOR_USER');
    assert.match(first?.pause?.reason ?? '', /was not approved/);
    assert.equal(browser.accepted('telegram-web'), 0);
    assert.equal(browser.editorText('telegram-web'), 'hello', 'the draft stays in the editor');
    assert.equal(port.asked.length, 1);

    // Core records a send refused before the click as 'failed' (the send is marked
    // before it starts, and any error other than a rate limit counts as failed). Nothing
    // was sent, so it is safe, but a resume does not send: Core asks for a resend approval.
    assert.deepEqual(h.store.listMessagesByCorrelation('gate-1').map((row) => row.message.status), ['failed']);

    // The manager now says yes at the messenger's prompt and resumes. Core still asks first.
    port.answer = true;
    h.router.resume(task.id, 'manager');
    const second = await h.router.pumpOnce();
    assert.equal(second?.pause?.kind, 'HUMAN_APPROVAL_REQUIRED');
    assert.match(second?.pause?.reason ?? '', /approve the resend/);
    assert.equal(browser.accepted('telegram-web'), 0, 'no automatic send after a refusal');
  } finally {
    closeQuietly(h.store);
  }
});

test('no approval configured at all: the task waits, and the reason says approval is missing', async () => {
  const browser = new FakeSitesBrowser({ 'telegram-web': { replies: ['ok'] } });
  const telegram = new TelegramWebAdapter({ timeouts: FAST, targetLabel: FIXTURE_CHAT_TITLE, sendApproval: null });
  const h = makeHarness({ adapters: [telegram], browser, readReplyTimeoutMs: 200 });
  try {
    await h.router.submit([{ toAdapterId: 'telegram-web', body: 'hello' }], { correlationId: 'gate-2' });
    const first = await h.router.pumpOnce();
    assert.equal(first?.pause?.kind, 'WAITING_FOR_USER');
    assert.match(first?.pause?.reason ?? '', /needs a human approval/);
    assert.equal(browser.accepted('telegram-web'), 0);
  } finally {
    closeQuietly(h.store);
  }
});
