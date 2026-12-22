import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TelegramWebAdapter } from '../src/adapters/telegram-web/telegram-web-adapter.js';
import { HumanInterventionRequiredError } from '../src/core/errors.js';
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

test('Core approval yes, messenger approval no: the task waits, the message stays a draft, and a later yes sends it', async () => {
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
    // Item 45: a refusal before the click is a draft, not a failed send.
    assert.deepEqual(h.store.listMessagesByCorrelation('gate-1').map((row) => row.message.status), ['draft']);

    // The manager says yes at the messenger's prompt and resumes. Core does not ask for a resend.
    port.answer = true;
    h.router.resume(task.id, 'manager');
    const second = await h.router.pumpOnce();
    assert.equal(second?.pause?.kind, undefined, 'no pause: the send goes through');
    assert.equal(browser.accepted('telegram-web'), 1, 'sent exactly once');
    assert.equal(port.asked.length, 2, 'every attempt is asked again');
  } finally {
    closeQuietly(h.store);
  }
});

test('the target is wrong: the task waits before any message is created, and the manager is not asked to approve a send', async () => {
  const browser = new FakeSitesBrowser({ 'telegram-web': { replies: ['ok'] } });
  browser.setChatTitle('telegram-web', 'Someone Else');
  const port = approvalPort(true);
  const telegram = new TelegramWebAdapter({ timeouts: FAST, targetLabel: FIXTURE_CHAT_TITLE, sendApproval: port });
  const h = makeHarness({ adapters: [telegram], browser, readReplyTimeoutMs: 200 });
  try {
    await h.router.submit([{ toAdapterId: 'telegram-web', body: 'hello' }], { correlationId: 'gate-target' });
    const first = await h.router.pumpOnce();
    assert.equal(first?.pause?.kind, 'WAITING_FOR_USER');
    assert.equal(port.asked.length, 0);
    // The capability check (target included) runs before any message row exists, so there is no row to mark.
    assert.deepEqual(h.store.listMessagesByCorrelation('gate-target'), []);
    assert.equal(browser.accepted('telegram-web'), 0);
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

test('a plain human-intervention error from send() is NOT treated as a refusal: the message is failed, not draft', async () => {
  // Only SendNotSentError promises that nothing was clicked. Any other error stays "failed",
  // because the manager must check whether the message went out.
  class PlainHumanStop extends TelegramWebAdapter {
    override async send(): Promise<void> {
      throw new HumanInterventionRequiredError('plain stop, unknown whether it went out', this.id);
    }
  }
  const browser = new FakeSitesBrowser({ 'telegram-web': { replies: ['ok'] } });
  const telegram = new PlainHumanStop({ timeouts: FAST, targetLabel: FIXTURE_CHAT_TITLE, sendApproval: approvalPort(true) });
  const h = makeHarness({ adapters: [telegram], browser, readReplyTimeoutMs: 200 });
  try {
    await h.router.submit([{ toAdapterId: 'telegram-web', body: 'hello' }], { correlationId: 'gate-plain' });
    const first = await h.router.pumpOnce();
    assert.equal(first?.pause?.kind, 'WAITING_FOR_USER');
    assert.deepEqual(h.store.listMessagesByCorrelation('gate-plain').map((row) => row.message.status), ['failed']);
  } finally {
    closeQuietly(h.store);
  }
});
