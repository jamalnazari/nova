/**
 * Commit 15 addendum: Arena recovery and the operational status (fixture and jsdom only).
 *
 * The fixture models the two recovery screens after an outage or a limit:
 *  - "limit": a Continue button, the composer still there;
 *  - "reconnect": the composer is removed, with Reconnect (and New chat).
 * Nothing here touches the live site.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ArenaAdapter } from '../src/adapters/arena/arena-adapter.js';
import { TelegramWebAdapter } from '../src/adapters/telegram-web/telegram-web-adapter.js';
import type { SiteAdapter } from '../src/core/contracts.js';
import { HumanInterventionRequiredError } from '../src/core/errors.js';
import { FakeSitesBrowser, FIXTURE_CHAT_TITLE } from './fixtures/fake-sites.js';

const FAST = { sendEnableMs: 150, sendVerifyMs: 60, recoverMs: 200, pollMs: 5 };

async function connected<T extends SiteAdapter>(adapter: T, browser: FakeSitesBrowser): Promise<T> {
  await adapter.connect({
    browser,
    locators: { adapterId: adapter.id, adapterVersion: adapter.version, domVersion: 'unknown', locators: {} },
    notify: () => undefined,
  });
  return adapter;
}

/** Removes the Reconnect button, so only New chat is left on the screen. */
function removeReconnect(browser: FakeSitesBrowser): void {
  browser.mutate('arena', (doc) => {
    for (const button of Array.from(doc.querySelectorAll('button'))) {
      if (button.textContent === 'Reconnect') {
        button.remove();
      }
    }
  });
}

// ------------------------------------------------ operational status (read-only)

test('status: a normal Arena composer is READY', async () => {
  const fake = new FakeSitesBrowser();
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST }), fake);
  assert.equal(await adapter.operationalStatus(), 'READY');
});

test('status: a Continue button is LIMIT_REACHED, even though the composer is still on the page', async () => {
  const fake = new FakeSitesBrowser();
  fake.showRecovery('arena', 'limit');
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST }), fake);
  assert.equal(await adapter.operationalStatus(), 'LIMIT_REACHED');
});

test('status: a reconnect screen with no composer is NEEDS_NEW_CHAT', async () => {
  const fake = new FakeSitesBrowser();
  fake.showRecovery('arena', 'reconnect');
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST }), fake);
  assert.equal(await adapter.operationalStatus(), 'NEEDS_NEW_CHAT');
});

test('status: no composer and no known recovery control is DOM_CHANGED', async () => {
  const fake = new FakeSitesBrowser();
  fake.mutate('arena', (doc) => doc.getElementById('editor')?.remove());
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST }), fake);
  assert.equal(await adapter.operationalStatus(), 'DOM_CHANGED');
});

test('status: the site rate-limit notice is RATE_LIMITED', async () => {
  const fake = new FakeSitesBrowser();
  fake.mutate('arena', (doc) => {
    const notice = doc.createElement('div');
    notice.setAttribute('data-testid', 'rate-limit-notice');
    notice.textContent = 'Too many requests';
    doc.getElementById('panel-host')?.appendChild(notice);
  });
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST }), fake);
  assert.equal(await adapter.operationalStatus(), 'RATE_LIMITED');
});

test('status: an open Keep-working panel is left to write(), so it reports READY', async () => {
  const fake = new FakeSitesBrowser({ arena: { replies: ['done'], feedbackPanel: true } });
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST }), fake);
  await adapter.write('Finish the task.');
  await adapter.send();
  await adapter.readLastReply({ timeoutMs: 500, sentText: 'Finish the task.' });
  assert.equal(fake.panelOpen('arena'), true, 'the feedback panel is open');
  assert.equal(await adapter.operationalStatus(), 'READY');
});

test('status: a messenger sign-in page is NEEDS_LOGIN', async () => {
  const fake = new FakeSitesBrowser({ 'telegram-web': { signedOut: true } });
  const adapter = await connected(
    new TelegramWebAdapter({ timeouts: FAST, targetLabel: FIXTURE_CHAT_TITLE }),
    fake,
  );
  assert.equal(await adapter.operationalStatus(), 'NEEDS_LOGIN');
});

test('status is read-only: classifying a limit screen types nothing and clicks nothing', async () => {
  const fake = new FakeSitesBrowser();
  fake.showRecovery('arena', 'limit');
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST }), fake);
  await adapter.operationalStatus();
  assert.equal(fake.editorText('arena'), '');
  assert.deepEqual(fake.recoveryClicks('arena'), { continue: 0, reconnect: 0, newChat: 0 });
});

// ------------------------------------------------------------ recover()

test('recover: on a limit screen it clicks Continue, and nothing else', async () => {
  const fake = new FakeSitesBrowser();
  fake.showRecovery('arena', 'limit');
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST }), fake);
  await adapter.recover();
  assert.deepEqual(fake.recoveryClicks('arena'), { continue: 1, reconnect: 0, newChat: 0 });
  assert.equal(await adapter.operationalStatus(), 'READY');
});

test('recover: on a reconnect screen it clicks Reconnect, not New chat, and the composer comes back', async () => {
  const fake = new FakeSitesBrowser();
  fake.showRecovery('arena', 'reconnect', { newChat: true });
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST, allowNewChat: true }), fake);
  await adapter.recover();
  assert.deepEqual(fake.recoveryClicks('arena'), { continue: 0, reconnect: 1, newChat: 0 });
  assert.equal(await adapter.operationalStatus(), 'READY');
});

test('recover: without permission a new chat is never started, and the adapter stops for the manager', async () => {
  const fake = new FakeSitesBrowser();
  fake.showRecovery('arena', 'reconnect', { newChat: true });
  removeReconnect(fake);
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST }), fake);
  await assert.rejects(adapter.recover(), HumanInterventionRequiredError);
  assert.equal(fake.recoveryClicks('arena').newChat, 0, 'New chat was not clicked');
  assert.equal(await adapter.operationalStatus(), 'NEEDS_NEW_CHAT', 'the screen is still there');
});

test('recover: with permission, New chat is used when the composer is missing and no Reconnect is shown', async () => {
  const fake = new FakeSitesBrowser();
  fake.showRecovery('arena', 'reconnect', { newChat: true });
  removeReconnect(fake);
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST, allowNewChat: true }), fake);
  await adapter.recover();
  assert.deepEqual(fake.recoveryClicks('arena'), { continue: 0, reconnect: 0, newChat: 1 });
  assert.equal(await adapter.operationalStatus(), 'READY');
});

test('recover: with no New chat button and no Reconnect, the adapter stops for the manager', async () => {
  const fake = new FakeSitesBrowser();
  fake.showRecovery('arena', 'reconnect', { newChat: false });
  removeReconnect(fake);
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST, allowNewChat: true }), fake);
  await assert.rejects(adapter.recover(), HumanInterventionRequiredError);
  assert.deepEqual(fake.recoveryClicks('arena'), { continue: 0, reconnect: 0, newChat: 0 });
});

test('recover: a new chat is never started while a send is underway in this chat', async () => {
  // mode 'silent': the message is sent, but its reply is held back, so the chat is mid-send.
  const fake = new FakeSitesBrowser({ arena: { mode: 'silent', replies: ['late reply'] } });
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST, allowNewChat: true }), fake);
  await adapter.write('Keep this message in its chat.');
  await adapter.send();

  fake.showRecovery('arena', 'reconnect', { newChat: true });
  removeReconnect(fake);
  await assert.rejects(adapter.recover(), HumanInterventionRequiredError);
  assert.equal(fake.recoveryClicks('arena').newChat, 0, 'the chat that holds the sent message is kept');
});
