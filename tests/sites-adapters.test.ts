import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { ArenaAdapter } from '../src/adapters/arena/arena-adapter.js';
import { ARENA_LOCATORS } from '../src/adapters/arena/locators.js';
import { GeminiAdapter } from '../src/adapters/gemini/gemini-adapter.js';
import { GEMINI_LOCATORS } from '../src/adapters/gemini/locators.js';
import type { SiteAdapter } from '../src/core/contracts.js';
import {
  HumanInterventionRequiredError,
  RateLimitedError,
  TransientError,
} from '../src/core/errors.js';
import { FakeSitesBrowser, type FakeSite } from './fixtures/fake-sites.js';

const FAST = { sendEnableMs: 100, sendVerifyMs: 60, recoverMs: 200, pollMs: 5 };

async function connected(
  adapter: SiteAdapter,
  browser: FakeSitesBrowser,
): Promise<SiteAdapter> {
  await adapter.connect({
    browser,
    locators: { adapterId: adapter.id, adapterVersion: adapter.version, domVersion: 'unknown', locators: {} },
    notify: () => undefined,
  });
  return adapter;
}

async function relayOnce(adapter: SiteAdapter, text: string): Promise<string | null> {
  await adapter.write(text);
  await adapter.send();
  return adapter.readLastReply({ timeoutMs: 500, sentText: text });
}

// ------------------------------------------------------------------ Gemini

test('Gemini: write, send and read the reply to that exact message', async () => {
  const browser = new FakeSitesBrowser({ gemini: { replies: ['gemini says hi'] } });
  const gemini = await connected(new GeminiAdapter({ timeouts: FAST }), browser);

  const capability = await gemini.capabilityCheck();
  assert.equal(capability.features.ready, true);
  assert.equal(capability.domVersion, GEMINI_LOCATORS.domVersion);

  assert.equal(await relayOnce(gemini, 'hello gemini'), 'gemini says hi');
  assert.deepEqual(browser.transcript('gemini'), ['hello gemini']);
});

test('Gemini: a refused send keeps the draft; the next send posts it once', async () => {
  const browser = new FakeSitesBrowser({ gemini: { replies: ['ok'], rateLimitTimes: 1 } });
  const gemini = await connected(new GeminiAdapter({ timeouts: FAST }), browser);

  await gemini.write('once only');
  await assert.rejects(gemini.send(), RateLimitedError);
  assert.equal(browser.transcript('gemini').length, 0, 'the refused message was not posted');
  assert.equal(browser.editorText('gemini'), 'once only', 'the text stays in the editor');

  // Same text again (the orchestrator writes the same draft after the pause).
  await gemini.write('once only');
  await gemini.send();
  assert.deepEqual(browser.transcript('gemini'), ['once only']);
  assert.equal(browser.refused('gemini'), 1);
});

test('Gemini: never returns an older reply for a new message', async () => {
  const browser = new FakeSitesBrowser({ gemini: { replies: ['first answer', 'second answer'] } });
  const gemini = await connected(new GeminiAdapter({ timeouts: FAST }), browser);
  assert.equal(await relayOnce(gemini, 'first question'), 'first answer');
  assert.equal(await relayOnce(gemini, 'second question'), 'second answer');
});

test('Gemini: a changed DOM is reported by the capability check (missing editor)', async () => {
  const browser = new FakeSitesBrowser({});
  const gemini = await connected(new GeminiAdapter({ timeouts: FAST }), browser);
  // The page changed: the editor element is gone.
  (browser as unknown as { state(site: FakeSite): { editor: HTMLElement } }).state('gemini').editor.remove();

  const capability = await gemini.capabilityCheck();
  assert.equal(capability.features.ready, false);
  assert.deepEqual(capability.metadata?.missingLocators, ['editor']);
});

test('Gemini: only the real host is accepted, not a look-alike', async () => {
  const browser = new FakeSitesBrowser({});
  const lookalike = {
    ...browser,
    listTabs: async () => [{ id: 'tab-gemini', url: 'https://gemini.google.com.evil.example/app', title: 'x' }],
  };
  const gemini = new GeminiAdapter({ timeouts: FAST });
  await assert.rejects(
    gemini.connect({ browser: lookalike as never, locators: { adapterId: 'gemini', adapterVersion: '0', domVersion: 'unknown', locators: {} }, notify: () => undefined }),
    HumanInterventionRequiredError,
  );
});

// ------------------------------------------------------------------- Arena

test('Arena: the feedback panel blocks the next write as a transient error, and "Keep working" clears it', async () => {
  const browser = new FakeSitesBrowser({ arena: { replies: ['arena answer', 'second answer'], feedbackPanel: true } });
  const arena = await connected(new ArenaAdapter({ timeouts: FAST }), browser);

  assert.equal(await relayOnce(arena, 'first task'), 'arena answer');
  assert.equal(browser.panelOpen('arena'), true, 'Arena shows the feedback panel after the answer');
  // The panel is expected: the page is still ready, the panel is a feature, and no check fails.
  const open = await arena.capabilityCheck();
  assert.equal(open.features.ready, true);
  assert.equal(open.features.panelOpen, true);
  assert.equal(open.checks.every((check) => check.ok), true);

  await assert.rejects(arena.write('second task'), TransientError);
  await arena.recover();
  assert.equal(browser.panelOpen('arena'), false);

  await arena.write('second task');
  await arena.send();
  assert.equal(await arena.readLastReply({ timeoutMs: 500, sentText: 'second task' }), 'second answer');
  assert.deepEqual(browser.transcript('arena'), ['first task', 'second task']);
});

test('Arena: a panel without "Keep working" asks the manager instead of guessing', async () => {
  const browser = new FakeSitesBrowser({ arena: { replies: ['x'], feedbackPanel: true } });
  const arena = await connected(new ArenaAdapter({ timeouts: FAST }), browser);
  await relayOnce(arena, 'task');
  // Another button takes the place of "Keep working".
  const doc = (browser as unknown as { state(site: FakeSite): { panelHost: HTMLElement } }).state('arena').panelHost.ownerDocument;
  doc.querySelector('[role="dialog"] button')!.textContent = 'Something else';

  await assert.rejects(arena.recover(), HumanInterventionRequiredError);
  assert.equal(browser.panelOpen('arena'), true, 'nothing was clicked by mistake');
});

test('Arena: its editor and send button come from the spec, and the registry carries the candidate notes', () => {
  assert.equal(ARENA_LOCATORS.locators.editor, 'div.tiptap.ProseMirror');
  assert.equal(ARENA_LOCATORS.locators.sendButton, 'button[aria-label="Send message"]');
  assert.equal(ARENA_LOCATORS.required?.includes('editor'), true);
});

// ------------------------------------------------------- data, not logic

test('no site adapter file contains selector text: selectors live in the locator registries', () => {
  const files = [
    'src/adapters/common/dom-chat-adapter.ts',
    'src/adapters/chatgpt/chatgpt-adapter.ts',
    'src/adapters/gemini/gemini-adapter.ts',
    'src/adapters/arena/arena-adapter.ts',
    'src/adapters/common/messenger-adapter.ts',
    'src/adapters/common/target-check.ts',
    'src/adapters/telegram-web/telegram-web-adapter.ts',
    'src/adapters/rubika-web/rubika-web-adapter.ts',
    'src/adapters/eitaa-web/eitaa-web-adapter.ts',
  ];
  const tokens = [
    'data-testid',
    'aria-label',
    'contenteditable',
    'ProseMirror',
    'tiptap',
    'data-message-author-role',
    'data-turn-role',
    'rich-textarea',
    'role="dialog"',
    'Send message',
    'Keep working',
    'ارسال کردن پیام',
  ];
  for (const file of files) {
    const source = readFileSync(join(process.cwd(), file), 'utf8');
    for (const token of tokens) {
      assert.equal(source.includes(token), false, `${file} must not contain selector text: ${token}`);
    }
  }
});
