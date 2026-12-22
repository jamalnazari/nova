import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ChatGptAdapter } from '../src/adapters/chatgpt/chatgpt-adapter.js';
import { EitaaWebAdapter } from '../src/adapters/eitaa-web/eitaa-web-adapter.js';
import { RubikaWebAdapter } from '../src/adapters/rubika-web/rubika-web-adapter.js';
import { TelegramWebAdapter } from '../src/adapters/telegram-web/telegram-web-adapter.js';
import { MessengerAdapter } from '../src/adapters/common/messenger-adapter.js';
import {
  TargetLabelError,
  normalizeTargetLabel,
  targetEnvName,
  targetLabelFromEnv,
} from '../src/adapters/common/target-check.js';
import { CONTRACT_VERSION, type SiteAdapter } from '../src/core/contracts.js';
import { HumanInterventionRequiredError } from '../src/core/errors.js';
import { FIXTURE_CHAT_TITLE, FakeSitesBrowser, type FakeSite } from './fixtures/fake-sites.js';
import { approvalPort } from './helpers/send-approval.js';

/**
 * Safe Target Verification (Commit 11). Before a messenger types or clicks, the
 * open chat's title must equal the agreed label. Otherwise the adapter stops
 * with HumanInterventionRequired, and nothing reaches the editor. Fixture only.
 */

const FAST = { sendEnableMs: 100, sendVerifyMs: 60, recoverMs: 200, pollMs: 5 };
const LABEL = FIXTURE_CHAT_TITLE;

type MessengerCase = { site: FakeSite; make: (label: string | null) => MessengerAdapter; name: string };

const CASES: MessengerCase[] = [
  { site: 'telegram-web', make: (label) => new TelegramWebAdapter({ timeouts: FAST, targetLabel: label, sendApproval: approvalPort(true) }), name: 'Telegram Web' },
  { site: 'rubika-web', make: (label) => new RubikaWebAdapter({ timeouts: FAST, targetLabel: label, sendApproval: approvalPort(true) }), name: 'Rubika Web' },
  { site: 'eitaa-web', make: (label) => new EitaaWebAdapter({ timeouts: FAST, targetLabel: label, sendApproval: approvalPort(true) }), name: 'Eitaa Web' },
];

async function connected<T extends SiteAdapter>(adapter: T, browser: FakeSitesBrowser): Promise<T> {
  await adapter.connect({
    browser,
    locators: { adapterId: adapter.id, adapterVersion: adapter.version, domVersion: 'unknown', locators: {} },
    notify: () => undefined,
  });
  return adapter;
}

/** Counts every call that would type or press a key, so "nothing reached the editor" is checked directly. */
function countInputs(browser: FakeSitesBrowser): { typed: () => number; pressed: () => number } {
  let typed = 0;
  let pressed = 0;
  const insert = browser.insertText.bind(browser);
  const press = browser.press.bind(browser);
  browser.insertText = (tabId: string, text: string) => {
    typed += 1;
    return insert(tabId, text);
  };
  browser.press = (tabId: string, key: string) => {
    pressed += 1;
    return press(tabId, key);
  };
  return { typed: () => typed, pressed: () => pressed };
}

test('normalizeTargetLabel trims and collapses spaces, and refuses bad labels without echoing them', () => {
  assert.equal(normalizeTargetLabel('  NOVA   TEST  CHAT  '), 'NOVA TEST CHAT');
  assert.throws(() => normalizeTargetLabel('abc'), TargetLabelError);
  assert.throws(() => normalizeTargetLabel('x'.repeat(65)), TargetLabelError);
  assert.throws(() => normalizeTargetLabel('NOVA\u0007TEST'), TargetLabelError);
  try {
    normalizeTargetLabel('abc');
    assert.fail('expected a TargetLabelError');
  } catch (error) {
    assert.ok(error instanceof TargetLabelError);
    assert.equal(error.message.includes('abc'), false, 'the label is not echoed into the error');
  }
});

test('the environment variable name is derived from the site id, and blank means not configured', () => {
  assert.equal(targetEnvName('telegram-web'), 'NOVA_TARGET_TELEGRAM_WEB');
  assert.equal(targetEnvName('eitaa-web'), 'NOVA_TARGET_EITAA_WEB');
  assert.equal(targetLabelFromEnv('telegram-web', { NOVA_TARGET_TELEGRAM_WEB: '   ' }), null);
  assert.equal(targetLabelFromEnv('telegram-web', {}), null);
  assert.equal(targetLabelFromEnv('telegram-web', { NOVA_TARGET_TELEGRAM_WEB: LABEL }), LABEL);
});

for (const { site, make, name } of CASES) {
  test(`${name}: without an agreed label, nothing is typed and the manager is asked to set one`, async () => {
    const browser = new FakeSitesBrowser({});
    const inputs = countInputs(browser);
    const adapter = await connected(make(null), browser);
    assert.equal(adapter.requiresTarget, true);
    assert.equal(await adapter.targetStatus(), 'not-configured');
    await assert.rejects(adapter.capabilityCheck(), HumanInterventionRequiredError);
    await assert.rejects(adapter.writeDraft('hello'), HumanInterventionRequiredError);
    assert.equal(inputs.typed(), 0);
    assert.equal(browser.editorText(site), '');
  });

  test(`${name}: the open chat with the agreed title is ready and accepts a draft`, async () => {
    const browser = new FakeSitesBrowser({});
    const adapter = await connected(make(LABEL), browser);
    assert.equal(await adapter.targetStatus(), 'match');
    const capability = await adapter.capabilityCheck();
    assert.equal(capability.features.ready, true);
    const check = capability.checks.find((item) => item.name === 'safe-target');
    assert.equal(check?.ok, true);
    await adapter.writeDraft('hello');
    assert.equal(browser.editorText(site), 'hello');
  });

  test(`${name}: a different chat stops the write before the editor is touched`, async () => {
    const browser = new FakeSitesBrowser({});
    browser.setChatTitle(site, 'Someone Else');
    const inputs = countInputs(browser);
    const adapter = await connected(make(LABEL), browser);
    assert.equal(await adapter.targetStatus(), 'mismatch');
    await assert.rejects(adapter.writeDraft('hello'), HumanInterventionRequiredError);
    assert.equal(inputs.typed(), 0, 'no text typed into the wrong chat');
    assert.equal(inputs.pressed(), 0);
    assert.equal(browser.editorText(site), '');
    assert.equal(
      (await adapter.capabilityCheck().catch((error: unknown) => error)) instanceof HumanInterventionRequiredError,
      true,
      'capability reports the same human step',
    );
  });

  test(`${name}: lookalike titles are not a match (exact, case-sensitive, no extra suffix)`, async () => {
    const browser = new FakeSitesBrowser({});
    const adapter = await connected(make(LABEL), browser);
    for (const title of [`${LABEL}-2`, LABEL.toLowerCase(), `My ${LABEL}`]) {
      browser.setChatTitle(site, title);
      assert.equal(await adapter.targetStatus(), 'mismatch', `title "${title}" must not match`);
    }
  });

  test(`${name}: spacing differences in the title are the same chat`, async () => {
    const browser = new FakeSitesBrowser({});
    const adapter = await connected(make(LABEL), browser);
    browser.setChatTitle(site, `   ${LABEL}   `);
    assert.equal(await adapter.targetStatus(), 'match');
  });

  test(`${name}: a page with no title element is not guessed at: no-title, and nothing is typed`, async () => {
    const browser = new FakeSitesBrowser({});
    const inputs = countInputs(browser);
    const adapter = await connected(make(LABEL), browser);
    browser.mutate(site, (doc) => {
      doc.querySelectorAll('header').forEach((el) => el.remove());
    });
    assert.equal(await adapter.targetStatus(), 'no-title');
    await assert.rejects(adapter.writeDraft('hello'), HumanInterventionRequiredError);
    assert.equal(inputs.typed(), 0);
  });

  test(`${name}: the chat is switched after the draft, so send is refused and nothing is clicked`, async () => {
    const browser = new FakeSitesBrowser({});
    const adapter = await connected(make(LABEL), browser);
    await adapter.writeDraft('hello');
    browser.setChatTitle(site, 'Someone Else');
    await assert.rejects(adapter.send(), HumanInterventionRequiredError);
    assert.equal(browser.accepted(site), 0, 'the message was not sent to the wrong chat');
    assert.equal(browser.editorText(site), 'hello', 'the draft is kept, not cleared or moved');

    // The manager returns to the agreed chat: the same draft is sent, once.
    browser.setChatTitle(site, LABEL);
    await adapter.send();
    assert.equal(browser.accepted(site), 1);
    await adapter.send();
    assert.equal(browser.accepted(site), 1, 'a second send does not click again');
  });

  test(`${name}: the title text never leaves the page (the adapter returns only a status)`, async () => {
    const browser = new FakeSitesBrowser({});
    browser.setChatTitle(site, 'Private Contact Name');
    const adapter = await connected(make(LABEL), browser);
    const status = await adapter.targetStatus();
    assert.equal(status, 'mismatch');
    const message = await adapter
      .writeDraft('hello')
      .then(() => '', (error: unknown) => (error instanceof Error ? error.message : String(error)));
    assert.equal(message.includes('Private Contact Name'), false, 'the error does not repeat the title');
  });
}

test('chat sites need no target: the ChatGPT adapter writes without a label, as before', async () => {
  const browser = new FakeSitesBrowser({});
  const adapter = await connected(new ChatGptAdapter({ timeouts: FAST }), browser);
  assert.equal(adapter.requiresTarget, false);
  assert.equal(await adapter.targetStatus(), 'not-required');
  const capability = await adapter.capabilityCheck();
  assert.equal(capability.checks.some((check) => check.name === 'safe-target'), false);
  await adapter.write('hello');
  assert.equal(browser.editorText('chatgpt'), 'hello');
  assert.equal(CONTRACT_VERSION, '2.0.0');
});

test('an invalid label is refused when the adapter is built, so a bad setting never reaches a page', () => {
  assert.throws(() => new TelegramWebAdapter({ targetLabel: 'ab' }), TargetLabelError);
  assert.doesNotThrow(() => new TelegramWebAdapter({ targetLabel: '' }));
});
