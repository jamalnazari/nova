import assert from 'node:assert/strict';
import { test } from 'node:test';

import { EitaaWebAdapter } from '../src/adapters/eitaa-web/eitaa-web-adapter.js';
import { EITAA_WEB_LOCATORS } from '../src/adapters/eitaa-web/locators.js';
import { RubikaWebAdapter } from '../src/adapters/rubika-web/rubika-web-adapter.js';
import { RUBIKA_WEB_LOCATORS } from '../src/adapters/rubika-web/locators.js';
import { TelegramWebAdapter } from '../src/adapters/telegram-web/telegram-web-adapter.js';
import { TELEGRAM_WEB_LOCATORS } from '../src/adapters/telegram-web/locators.js';
import { MessengerAdapter } from '../src/adapters/common/messenger-adapter.js';
import { KNOWN_ADAPTER_IDS } from '../src/adapters/known-adapters.js';
import { CONTRACT_VERSION, type SiteAdapter } from '../src/core/contracts.js';
import { HumanInterventionRequiredError } from '../src/core/errors.js';
import { FIXTURE_CHAT_TITLE, FakeSitesBrowser, type FakeSite } from './fixtures/fake-sites.js';
import { approvalPort } from './helpers/send-approval.js';

/**
 * The three messenger adapters (Commit 10). Each one runs the same tests, so
 * the three are checked the same way. Everything runs on jsdom fixtures.
 * The selectors are candidates; these tests prove the adapter logic, not the
 * selectors on the live sites (open items 37 to 39).
 */

const FAST = { sendEnableMs: 100, sendVerifyMs: 60, recoverMs: 200, pollMs: 5 };

type MessengerCase = { site: FakeSite; make: () => MessengerAdapter; label: string };

const MESSENGER_HOST: Record<string, string> = {
  'telegram-web': 'web.telegram.org',
  'rubika-web': 'web.rubika.ir',
  'eitaa-web': 'web.eitaa.com',
};

const CASES: MessengerCase[] = [
  { site: 'telegram-web', make: () => new TelegramWebAdapter({ timeouts: FAST, targetLabel: FIXTURE_CHAT_TITLE, sendApproval: approvalPort(true) }), label: 'Telegram Web' },
  { site: 'rubika-web', make: () => new RubikaWebAdapter({ timeouts: FAST, targetLabel: FIXTURE_CHAT_TITLE, sendApproval: approvalPort(true) }), label: 'Rubika Web' },
  { site: 'eitaa-web', make: () => new EitaaWebAdapter({ timeouts: FAST, targetLabel: FIXTURE_CHAT_TITLE, sendApproval: approvalPort(true) }), label: 'Eitaa Web' },
];

async function connected<T extends SiteAdapter>(adapter: T, browser: FakeSitesBrowser): Promise<T> {
  await adapter.connect({
    browser,
    locators: { adapterId: adapter.id, adapterVersion: adapter.version, domVersion: 'unknown', locators: {} },
    notify: () => undefined,
  });
  return adapter;
}

/** The fixture's own page objects (the adapters never see them). */
type Internals = {
  state(site: FakeSite): { editor: HTMLElement; sendButton: HTMLElement; dom: { window: { document: Document } } };
};
function internals(browser: FakeSitesBrowser): Internals {
  return browser as unknown as Internals;
}

function tabOf(site: FakeSite): string {
  return `tab-${site}`;
}

for (const { site, make, label } of CASES) {
  // ------------------------------------------------------------ capability

  test(`${label}: capabilityCheck is ready on a chat, with the contract version and only the editor required`, async () => {
    const browser = new FakeSitesBrowser({});
    const adapter = await connected(make(), browser);
    const capability = await adapter.capabilityCheck();
    assert.equal(capability.features.ready, true);
    assert.equal(capability.features.editor, true);
    assert.equal(capability.contractVersion, CONTRACT_VERSION);
    assert.equal(capability.checks.every((check) => check.ok), true);
    assert.equal(adapter.contractVersion, CONTRACT_VERSION);
    assert.ok(adapter instanceof MessengerAdapter, 'messengers share the messenger framework');
  });

  test(`${label}: only the editor is required, so an empty chat with no send button is still ready`, async () => {
    const browser = new FakeSitesBrowser({});
    const adapter = await connected(make(), browser);
    // The send button is gone (for example, it appears only after typing).
    internals(browser).state(site).sendButton.remove();
    const capability = await adapter.capabilityCheck();
    assert.equal(capability.features.ready, true);
    assert.equal(capability.features.sendButton, false);
    assert.deepEqual(capability.metadata?.requiredLocators, ['editor']);
  });

  test(`${label}: a changed page is reported with the missing editor, before any action`, async () => {
    const browser = new FakeSitesBrowser({});
    const adapter = await connected(make(), browser);
    internals(browser).state(site).editor.remove();
    const capability = await adapter.capabilityCheck();
    assert.equal(capability.features.ready, false);
    assert.deepEqual(capability.metadata?.missingLocators, ['editor']);
  });

  test(`${label}: a sign-in page is a human step: capabilityCheck and write ask for a login, nothing is typed`, async () => {
    const browser = new FakeSitesBrowser({ [site]: { signedOut: true } });
    const adapter = await connected(make(), browser);
    await assert.rejects(adapter.capabilityCheck(), HumanInterventionRequiredError);
    await assert.rejects(adapter.write('hello'), HumanInterventionRequiredError);
    assert.deepEqual(browser.transcript(site), []);
    assert.equal(browser.editorText(site), '');
  });

  test(`${label}: after the manager logs in, the same adapter is ready again`, async () => {
    const browser = new FakeSitesBrowser({ [site]: { signedOut: true } });
    const adapter = await connected(make(), browser);
    await assert.rejects(adapter.capabilityCheck(), HumanInterventionRequiredError);
    browser.setSignedOut(site, false);
    const capability = await adapter.capabilityCheck();
    assert.equal(capability.features.ready, true);
  });

  test(`${label}: only the real host is accepted, not a look-alike`, async () => {
    const browser = new FakeSitesBrowser({});
    const lookalike = {
      ...browser,
      listTabs: async () => [{ id: tabOf(site), url: 'https://evil.example/' + MESSENGER_HOST[site], title: 'x' }],
    };
    const adapter = make();
    await assert.rejects(
      adapter.connect({
        browser: lookalike as never,
        locators: { adapterId: adapter.id, adapterVersion: adapter.version, domVersion: 'unknown', locators: {} },
        notify: () => undefined,
      }),
      HumanInterventionRequiredError,
    );
  });

  // ------------------------------------------------- write, send, read

  test(`${label}: writeDraft, send and readLastMessage on the fixture: the reply is the newest incoming message`, async () => {
    const browser = new FakeSitesBrowser({ [site]: { replies: ['first reply', 'second reply'], mode: 'silent' } });
    const adapter = await connected(make(), browser);

    assert.equal(await adapter.readLastMessage(), null, 'an empty chat has no incoming message');

    await adapter.writeDraft('hello there');
    await adapter.send();
    assert.deepEqual(browser.transcript(site), ['hello there']);
    assert.equal(await adapter.readLastMessage(), null, 'no reply yet');

    browser.answer(site);
    assert.equal(await adapter.readLastMessage(), 'first reply');

    // A later message of our own does not replace the newest incoming one.
    await adapter.writeDraft('second message');
    await adapter.send();
    assert.equal(await adapter.readLastMessage(), 'first reply', 'our own message is never returned');
  });

  test(`${label}: send refuses when nothing was written, so nothing is posted`, async () => {
    const browser = new FakeSitesBrowser({});
    const adapter = await connected(make(), browser);
    await assert.rejects(adapter.send(), /nothing was written/);
    assert.deepEqual(browser.transcript(site), []);
  });

  test(`${label}: a human draft in the editor is never overwritten`, async () => {
    const browser = new FakeSitesBrowser({});
    const adapter = await connected(make(), browser);
    await browser.insertText(tabOf(site), 'my own words');
    await assert.rejects(adapter.writeDraft('new text'), HumanInterventionRequiredError);
    assert.equal(browser.editorText(site), 'my own words');
    assert.deepEqual(browser.transcript(site), []);
  });

  test(`${label}: writing the same draft again is accepted, and it is typed only once`, async () => {
    const browser = new FakeSitesBrowser({});
    const adapter = await connected(make(), browser);
    await adapter.writeDraft('once');
    await adapter.writeDraft('once'); // the same draft again: accepted, not typed again
    assert.equal(browser.editorText(site), 'once');
    await adapter.send();
    assert.deepEqual(browser.transcript(site), ['once']);
  });

  // ------------------------------------------------- observe, diagnose

  test(`${label}: observe is read-only: a draft, the transcript and the focus stay as they were`, async () => {
    const browser = new FakeSitesBrowser({ [site]: { replies: ['incoming'], mode: 'silent' } });
    const adapter = await connected(make(), browser);
    await browser.insertText(tabOf(site), 'draft that must stay');

    // Count every call that could change the page. observe() may only read.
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
    const observation = await adapter.observe();
    assert.equal(typed, 0, 'observe types nothing');
    assert.equal(pressed, 0, 'observe presses no key');

    assert.equal(observation.schema, 'nova.observe/1');
    assert.equal(observation.readOnly, true);
    assert.equal(observation.tab.found, true);
    assert.equal(observation.page?.editor, true);
    assert.equal(browser.editorText(site), 'draft that must stay', 'observe does not touch the draft');
    assert.deepEqual(browser.transcript(site), []);
  });

  test(`${label}: diagnose is a structured snapshot with no message text`, async () => {
    const browser = new FakeSitesBrowser({ [site]: { mode: 'silent' } });
    const adapter = await connected(make(), browser);
    await adapter.writeDraft('very private sentence 4567');
    await adapter.send();
    const report = await adapter.diagnose();
    assert.equal(report.schema, 'nova.diagnose/1');
    assert.equal(JSON.stringify(report).includes('very private sentence'), false);
    assert.equal(JSON.stringify(report).includes('4567'), false);
  });

  test(`${label}: readLastMessage is read-only: the draft and the transcript are unchanged`, async () => {
    const browser = new FakeSitesBrowser({ [site]: { replies: ['hi'], mode: 'silent' } });
    const adapter = await connected(make(), browser);
    await adapter.writeDraft('ping');
    await adapter.send();
    browser.answer(site);
    await browser.insertText(tabOf(site), ' more');
    const before = browser.editorText(site);
    assert.equal(await adapter.readLastMessage(), 'hi');
    assert.equal(browser.editorText(site), before);
    assert.deepEqual(browser.transcript(site), ['ping']);
  });
}

// ------------------------------------------------- registry facts

test('the three messengers have distinct ids, hosts and placeholder-free registry notes', () => {
  const registries = [TELEGRAM_WEB_LOCATORS, RUBIKA_WEB_LOCATORS, EITAA_WEB_LOCATORS];
  assert.equal(new Set(registries.map((r) => r.adapterId)).size, 3);
  for (const registry of registries) {
    assert.equal(registry.fingerprint, null, `${registry.adapterId} is not calibrated yet`);
    assert.deepEqual(registry.required, ['editor']);
  }
  assert.deepEqual(
    [...KNOWN_ADAPTER_IDS].sort(),
    ['arena', 'chatgpt', 'eitaa-web', 'gemini', 'rubika-web', 'telegram-web'],
  );
});

test('a messenger tab is never mistaken for an AI chat tab, and the other way round', async () => {
  const { isSiteUrl } = await import('../src/adapters/common/dom-chat-adapter.js');
  const { CHATGPT_HOSTS } = await import('../src/adapters/chatgpt/locators.js');
  const { GEMINI_HOSTS } = await import('../src/adapters/gemini/locators.js');
  const { ARENA_HOSTS } = await import('../src/adapters/arena/locators.js');
  const aiHosts = [...CHATGPT_HOSTS, ...GEMINI_HOSTS, ...ARENA_HOSTS];
  for (const host of Object.values(MESSENGER_HOST)) {
    assert.equal(isSiteUrl(`https://${host}/`, aiHosts), false, `${host} must not match an AI chat host`);
  }
  for (const host of aiHosts) {
    for (const messenger of Object.values(MESSENGER_HOST)) {
      assert.equal(isSiteUrl(`https://${host}/`, [messenger]), false);
    }
  }
});
