import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { ChatGptAdapter } from '../src/adapters/chatgpt/chatgpt-adapter.js';
import { EitaaWebAdapter } from '../src/adapters/eitaa-web/eitaa-web-adapter.js';
import { RubikaWebAdapter } from '../src/adapters/rubika-web/rubika-web-adapter.js';
import { SEND_PREVIEW_MAX, type MessengerAdapter, type SendApprovalPort } from '../src/adapters/common/messenger-adapter.js';
import { TelegramWebAdapter } from '../src/adapters/telegram-web/telegram-web-adapter.js';
import { HumanInterventionRequiredError } from '../src/core/errors.js';
import { FIXTURE_CHAT_TITLE, FakeSitesBrowser, type FakeSite } from './fixtures/fake-sites.js';
import { approvalPort } from './helpers/send-approval.js';

/**
 * Send gate (Commit 12). A messenger sends only when BOTH conditions hold, and
 * each one is checked on its own:
 *   1. the Safe Target Check passes (the open chat is the agreed chat), and
 *   2. the human approves this exact send (the send approval port says yes).
 * The approval is asked after the target check and again checked after it,
 * right before the click. Fixture only.
 */

const FAST = { sendEnableMs: 100, sendVerifyMs: 60, recoverMs: 200, pollMs: 5 };
const LABEL = FIXTURE_CHAT_TITLE;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

type MessengerCase = { site: FakeSite; make: (port: SendApprovalPort | null) => MessengerAdapter; name: string };

const CASES: MessengerCase[] = [
  {
    site: 'telegram-web',
    make: (port) => new TelegramWebAdapter({ timeouts: FAST, targetLabel: LABEL, sendApproval: port }),
    name: 'Telegram Web',
  },
  {
    site: 'rubika-web',
    make: (port) => new RubikaWebAdapter({ timeouts: FAST, targetLabel: LABEL, sendApproval: port }),
    name: 'Rubika Web',
  },
  {
    site: 'eitaa-web',
    make: (port) => new EitaaWebAdapter({ timeouts: FAST, targetLabel: LABEL, sendApproval: port }),
    name: 'Eitaa Web',
  },
];

async function connected(adapter: MessengerAdapter, browser: FakeSitesBrowser): Promise<MessengerAdapter> {
  await adapter.connect({
    browser,
    locators: { adapterId: adapter.id, adapterVersion: adapter.version, domVersion: 'unknown', locators: {} },
    notify: () => undefined,
  });
  return adapter;
}

for (const { site, make, name } of CASES) {
  test(`${name}: no approval port configured means nothing is sent, and the draft stays`, async () => {
    const browser = new FakeSitesBrowser({});
    const adapter = await connected(make(null), browser);
    await adapter.writeDraft('hello');
    await assert.rejects(adapter.send(), HumanInterventionRequiredError);
    assert.equal(browser.accepted(site), 0);
    assert.equal(browser.editorText(site), 'hello');
  });

  test(`${name}: the human says no, so nothing is sent and the draft stays; a later yes sends it`, async () => {
    const browser = new FakeSitesBrowser({});
    const port = approvalPort(false);
    const adapter = await connected(make(port), browser);
    await adapter.writeDraft('hello');
    await assert.rejects(adapter.send(), HumanInterventionRequiredError);
    assert.equal(browser.accepted(site), 0);
    assert.equal(browser.editorText(site), 'hello');
    assert.equal(port.asked.length, 1);

    port.answer = true;
    await adapter.send();
    assert.equal(browser.accepted(site), 1);
    assert.equal(port.asked.length, 2, 'every send attempt is asked again');
  });

  test(`${name}: both conditions hold, so the message is sent once, after one approval of this draft`, async () => {
    const browser = new FakeSitesBrowser({});
    const port = approvalPort(true);
    const adapter = await connected(make(port), browser);
    await adapter.writeDraft('hello');
    await adapter.send();
    assert.equal(browser.accepted(site), 1);
    assert.deepEqual(port.asked, [{ adapterId: adapter.id, preview: 'hello', draftHash: sha256('hello') }]);

    await adapter.send();
    assert.equal(browser.accepted(site), 1, 'a second send after success does not click again');
    assert.equal(port.asked.length, 1, 'and does not ask again');
  });

  test(`${name}: the target is wrong, so the human is not asked at all and nothing is sent`, async () => {
    const browser = new FakeSitesBrowser({});
    const port = approvalPort(true);
    const adapter = await connected(make(port), browser);
    await adapter.writeDraft('hello');
    browser.setChatTitle(site, 'Someone Else');
    await assert.rejects(adapter.send(), HumanInterventionRequiredError);
    assert.equal(port.asked.length, 0, 'no question about a send into the wrong chat');
    assert.equal(browser.accepted(site), 0);
  });

  test(`${name}: the chat is switched while the approval prompt is open, so the send is refused after the yes`, async () => {
    const browser = new FakeSitesBrowser({});
    const port: SendApprovalPort & { asked: unknown[] } = {
      asked: [],
      async requestSendApproval(request) {
        port.asked.push(request);
        // The human answers yes for the chat they see; meanwhile the open chat changes.
        browser.setChatTitle(site, 'Someone Else');
        return true;
      },
    };
    const adapter = await connected(make(port), browser);
    await adapter.writeDraft('hello');
    await assert.rejects(adapter.send(), HumanInterventionRequiredError);
    assert.equal(port.asked.length, 1);
    assert.equal(browser.accepted(site), 0, 'the approval was for another chat, so nothing is sent');
    assert.equal(browser.editorText(site), 'hello');
  });

  test(`${name}: the request holds only the adapter id and the draft preview, never the chat title`, async () => {
    // The open chat's title is the agreed label here. It must not reach the human's prompt.
    const browser = new FakeSitesBrowser({});
    const port = approvalPort(true);
    const adapter = await connected(make(port), browser);
    await adapter.writeDraft('hello there');
    await adapter.send();
    const [request] = port.asked;
    assert.deepEqual(Object.keys(request as object).sort(), ['adapterId', 'draftHash', 'preview']);
    assert.equal((request as { draftHash: string }).draftHash, sha256('hello there'), 'the hash is of the full draft');
    assert.equal(JSON.stringify(port.asked).includes(LABEL), false, 'the chat title is not in the prompt');
  });

  test(`${name}: a long draft is shown cut to the preview limit`, async () => {
    const browser = new FakeSitesBrowser({});
    const port = approvalPort(true);
    const adapter = await connected(make(port), browser);
    const long = 'a'.repeat(SEND_PREVIEW_MAX + 50);
    await adapter.writeDraft(long);
    await adapter.send();
    const preview = port.asked[0]?.preview ?? '';
    assert.equal(preview.length, SEND_PREVIEW_MAX);
    assert.equal(preview.endsWith('…'), true);
  });
}

test('chat sites are not gated by the messenger approval: ChatGPT sends without any port', async () => {
  const browser = new FakeSitesBrowser({});
  const adapter = new ChatGptAdapter({ timeouts: FAST });
  await adapter.connect({
    browser,
    locators: { adapterId: adapter.id, adapterVersion: adapter.version, domVersion: 'unknown', locators: {} },
    notify: () => undefined,
  });
  await adapter.write('hello');
  await adapter.send();
  assert.equal(browser.accepted('chatgpt'), 1);
});
