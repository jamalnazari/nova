import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { ArenaAdapter } from '../src/adapters/arena/arena-adapter.js';
import { ARENA_LOCATORS } from '../src/adapters/arena/locators.js';
import { ChatGptAdapter } from '../src/adapters/chatgpt/chatgpt-adapter.js';
import { CHATGPT_LOCATORS } from '../src/adapters/chatgpt/locators.js';
import { GeminiAdapter } from '../src/adapters/gemini/gemini-adapter.js';
import { GEMINI_LOCATORS } from '../src/adapters/gemini/locators.js';
import type { DomChatAdapter } from '../src/adapters/common/dom-chat-adapter.js';
import type { BrowserController, Tab } from '../src/core/contracts.js';
import { buildHealthReport, buildStoreHealth } from '../src/core/health.js';
import { buildTimeline, formatTimeline } from '../src/core/timeline.js';
import { Store } from '../src/core/store.js';
import { runOpsCommand, type OpsIo } from '../src/ops-commands.js';
import { LiveCheckUsageError, liveCheckEndpoint, runLiveCheck } from '../src/browser/live-check-lib.js';
import { FakeSitesBrowser } from './fixtures/fake-sites.js';
import { makeHarness, SwitchApproval } from './helpers/harness.js';

/**
 * Commit 7 tests: observe mode (read-only), DOM fingerprint, Draft Mode with
 * send approval, the registry version, `ops health`, the live-check script,
 * and the Commit 6 review notes (full-text matching, panel text, tab checks).
 * Everything runs on the fixture; nothing touches a real site or Chrome.
 */

const FAST = { sendEnableMs: 200, sendVerifyMs: 60, recoverMs: 300, pollMs: 5 };
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NO_LOCATORS = { adapterId: '', adapterVersion: '', domVersion: '', locators: {} };

/** Counts and records every call a caller makes to the browser. */
class SpyBrowser implements BrowserController {
  readonly calls: string[] = [];
  readonly scripts: string[] = [];
  listTabsCalls = 0;

  constructor(private readonly inner: BrowserController) {}

  async listTabs(): Promise<Tab[]> {
    this.listTabsCalls += 1;
    this.calls.push('listTabs');
    return this.inner.listTabs();
  }

  async evaluate(tabId: string, script: string): Promise<unknown> {
    this.calls.push('evaluate');
    this.scripts.push(script);
    return this.inner.evaluate(tabId, script);
  }

  async press(tabId: string, key: string): Promise<void> {
    this.calls.push('press');
    return this.inner.press(tabId, key);
  }

  async readText(tabId: string): Promise<string> {
    this.calls.push('readText');
    return this.inner.readText(tabId);
  }

  async insertText(tabId: string, text: string): Promise<void> {
    this.calls.push('insertText');
    return this.inner.insertText(tabId, text);
  }
}

/** Test-only: a DOM lookup that must exist in the fixture. */
function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) {
    throw new Error(`fixture is missing ${what}`);
  }
  return value;
}

/** Moves the editor into a new wrapper element: a structural change, text unchanged. */
function wrapEditor(doc: Parameters<Parameters<FakeSitesBrowser['mutate']>[1]>[0]): void {
  const editor = must(doc.getElementById('editor'), 'the editor');
  const parent = must(editor.parentNode, 'the editor parent');
  const wrapper = doc.createElement('div');
  parent.insertBefore(wrapper, editor);
  wrapper.appendChild(editor);
}

async function connected<T extends DomChatAdapter>(adapter: T, browser: BrowserController): Promise<T> {
  await adapter.connect({ browser, locators: NO_LOCATORS, notify: () => undefined });
  return adapter;
}

function collector(): { io: OpsIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (line) => out.push(line), err: (line) => err.push(line) }, out, err };
}

function tempStore(): { store: Store; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'nova-c7-'));
  const store = new Store(join(dir, 'nova.db'));
  return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

// ----------------------------------------------------------------- observe (item 1)

test('observe is read-only: it lists tabs and reads the page, and never types, presses, clicks or sends', async () => {
  const fake = new FakeSitesBrowser();
  const spy = new SpyBrowser(fake);
  const adapters = [new ChatGptAdapter({ timeouts: FAST }), new GeminiAdapter({ timeouts: FAST }), new ArenaAdapter({ timeouts: FAST })];
  for (const adapter of adapters) {
    await connected(adapter, spy);
    const observation = await adapter.observe();
    assert.equal(observation.schema, 'nova.observe/1');
    assert.equal(observation.readOnly, true);
    assert.equal(observation.tab.found, true);
    assert.equal(observation.page?.editor, true);
    assert.equal(observation.page?.sendEnabled, false, 'an empty editor has a disabled send button');
    assert.equal(observation.page?.userTurns, 0);
  }
  assert.deepEqual([...new Set(spy.calls)].sort(), ['evaluate', 'listTabs']);
  assert.equal(spy.scripts.some((script) => /\.click\s*\(/.test(script)), false, 'no script clicks anything');
  for (const site of ['chatgpt', 'gemini', 'arena'] as const) {
    assert.equal(fake.editorText(site), '', `${site}: the editor is untouched`);
    assert.equal(fake.accepted(site), 0, `${site}: nothing is sent`);
  }
});

test('observe reports a missing tab without raising, and the page is not read', async () => {
  // connect() refuses when there is no tab (by design); observe() is the one that reports it.
  const noTabs: BrowserController = {
    listTabs: async () => [],
    evaluate: async () => {
      throw new Error('must not be called');
    },
    press: async () => undefined,
    readText: async () => '',
    insertText: async () => {
      throw new Error('must not type');
    },
  };
  const adapter = new GeminiAdapter({ timeouts: FAST });
  await assert.rejects(() => adapter.connect({ browser: noTabs, locators: NO_LOCATORS, notify: () => undefined }), /Open gemini.google.com/);
  const observation = await adapter.observe();
  assert.equal(observation.tab.found, false);
  assert.equal(observation.page, null);
  assert.equal(observation.fingerprint.value, null);
});

// --------------------------------------------------------- DOM fingerprint (item 3)

test('fingerprint: a calibrated value matches the page; a changed page is AdapterDegraded before any action', async () => {
  const calibrationPage = new FakeSitesBrowser();
  const observed = await connected(new GeminiAdapter({ timeouts: FAST }), calibrationPage);
  const fingerprint = (await observed.observe()).fingerprint.value;
  assert.ok(fingerprint?.startsWith('fp1:'), 'the fingerprint is recorded');

  const calibrated = () =>
    new GeminiAdapter({
      timeouts: FAST,
      locators: { ...GEMINI_LOCATORS, fingerprint },
      requireFingerprint: true,
    });

  const same = await connected(calibrated(), new FakeSitesBrowser());
  const ok = await same.capabilityCheck();
  assert.equal(ok.checks.find((check) => check.name === 'dom-fingerprint')?.ok, true);
  assert.equal(ok.features.ready, true);

  // The same registry on a page whose structure changed (the editor is wrapped in a new element).
  const changedPage = new FakeSitesBrowser();
  changedPage.mutate('gemini', wrapEditor);
  const changed = await connected(calibrated(), changedPage);
  const drift = await changed.capabilityCheck();
  assert.equal(drift.checks.find((check) => check.name === 'dom-fingerprint')?.ok, false);
  assert.equal(drift.features.ready, false);
  assert.equal(changedPage.accepted('gemini'), 0);
});

test('fingerprint: a changed page stops the run before any text is typed', async () => {
  const calibrationPage = new FakeSitesBrowser();
  const fingerprint = (await (await connected(new GeminiAdapter({ timeouts: FAST }), calibrationPage)).observe()).fingerprint.value;
  const changedPage = new FakeSitesBrowser();
  changedPage.mutate('gemini', wrapEditor);
  const h = makeHarness({
    adapters: [new GeminiAdapter({ timeouts: FAST, locators: { ...GEMINI_LOCATORS, fingerprint }, requireFingerprint: true })],
    browser: changedPage,
  });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'Must not be typed.' }], { correlationId: 'drift-1' });
    await h.router.drain();
    assert.equal(changedPage.editorText('gemini'), '');
    assert.equal(changedPage.accepted('gemini'), 0);
    const status = h.router.taskStatus(task.id);
    assert.notEqual(status.state, 'COMPLETED');
    assert.ok(
      h.store.listEvents(task.id).some((event) => event.type === 'AdapterReady') === false,
      'the adapter is never reported ready',
    );
  } finally {
    h.cleanup();
  }
});

test('fingerprint: an uncalibrated registry is refused when requireFingerprint is on, and accepted otherwise', async () => {
  const strict = await connected(new ChatGptAdapter({ timeouts: FAST, requireFingerprint: true }), new FakeSitesBrowser());
  const refused = (await strict.capabilityCheck()).checks.find((check) => check.name === 'dom-fingerprint');
  assert.equal(refused?.ok, false);
  assert.match(refused?.detail ?? '', /not calibrated/);

  const loose = await connected(new ChatGptAdapter({ timeouts: FAST }), new FakeSitesBrowser());
  assert.equal((await loose.capabilityCheck()).checks.find((check) => check.name === 'dom-fingerprint')?.ok, true);
});

test('fingerprint: stays the same while the manager types, the send button is enabled, and a reply arrives', async () => {
  const fake = new FakeSitesBrowser({ chatgpt: { replies: ['answer'] } });
  const adapter = await connected(new ChatGptAdapter({ timeouts: FAST }), fake);
  const before = (await adapter.observe()).fingerprint.value;
  await adapter.write('Hello from Nova.');
  await adapter.send();
  assert.equal(await adapter.readLastReply({ timeoutMs: 500, sentText: 'Hello from Nova.' }), 'answer');
  const after = await adapter.observe();
  assert.equal(after.fingerprint.value, before);
});

// ------------------------------------------------- registry version (item 5)

test('registry version is its own number, separate from the adapter version', async () => {
  const gemini = await connected(new GeminiAdapter({ timeouts: FAST }), new FakeSitesBrowser());
  const capability = await gemini.capabilityCheck();
  assert.equal(gemini.version, '0.1.0', 'adapter code version');
  assert.equal(capability.metadata?.registryVersion, GEMINI_LOCATORS.registryVersion);
  assert.equal(GEMINI_LOCATORS.registryVersion, '0.2.0', 'the registry moved on its own');

  const bumped = await connected(
    new ChatGptAdapter({ timeouts: FAST, locators: { ...CHATGPT_LOCATORS, registryVersion: '9.9.9' } }),
    new FakeSitesBrowser(),
  );
  const bumpedCapability = await bumped.capabilityCheck();
  assert.equal(bumpedCapability.metadata?.registryVersion, '9.9.9');
  assert.equal(bumped.version, CHATGPT_LOCATORS.adapterVersion, 'a selector change does not touch the adapter version');
  assert.equal(ARENA_LOCATORS.registryVersion, '0.1.0');
});

// ------------------------------------------------------ Draft Mode (item 2)

test('draft mode: text goes into the editor, nothing is sent until the manager approves that message', async () => {
  const fake = new FakeSitesBrowser({ chatgpt: { replies: ['answer'] } });
  const h = makeHarness({ adapters: [new ChatGptAdapter({ timeouts: FAST })], browser: fake, draftMode: true, readReplyTimeoutMs: 300 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'chatgpt', body: 'Draft this sentence.' }], { correlationId: 'draft-1' });
    await h.router.drain();
    assert.equal(fake.editorText('chatgpt'), 'Draft this sentence.', 'the text is in the editor');
    assert.equal(fake.accepted('chatgpt'), 0, 'nothing is sent before approval');
    assert.equal(h.approval.asked, 0, 'draft mode asks at the send, not before typing');

    const draft = must(h.router.taskStatus(task.id).messages[0], 'the draft message');
    assert.equal(draft.status, 'draft');

    // Running again without approval still sends nothing.
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(fake.accepted('chatgpt'), 0, 'a second run without approval sends nothing');

    h.router.approveSend(draft.messageId, 'manager');
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(fake.accepted('chatgpt'), 1, 'sent once, after approval');
    assert.deepEqual(fake.transcript('chatgpt'), ['Draft this sentence.']);
    assert.equal(h.router.taskStatus(task.id).state, 'COMPLETED');

    const timeline = formatTimeline(buildTimeline(h.store, task.id));
    assert.match(timeline, /send approved for message/);
    assert.match(timeline, /send approval used for message/);

    assert.throws(() => h.router.approveSend(draft.messageId, 'manager'), /is 'received', not a draft/);
  } finally {
    h.cleanup();
  }
});

test('draft mode: a draft is not sent by a process that runs without draft mode, unless the manager approves it there', async () => {
  const fake = new FakeSitesBrowser({ chatgpt: { replies: ['answer'] } });
  const drafting = makeHarness({ adapters: [new ChatGptAdapter({ timeouts: FAST })], browser: fake, draftMode: true, readReplyTimeoutMs: 100 });
  const dir = drafting.dir;
  try {
    const task = await drafting.router.submit([{ toAdapterId: 'chatgpt', body: 'Pending in the editor.' }], { correlationId: 'draft-mixed' });
    await drafting.router.drain();
    drafting.store.close();

    // A process with Draft Mode off, and a manager who refuses the normal approval question.
    const plain = makeHarness({
      dir,
      adapters: [new ChatGptAdapter({ timeouts: FAST })],
      browser: fake,
      approval: new SwitchApproval(false),
      readReplyTimeoutMs: 100,
    });
    try {
      plain.router.resume(task.id, 'manager');
      await plain.router.drain();
      assert.equal(fake.accepted('chatgpt'), 0, 'the pending draft is not sent');
      assert.ok(plain.approval.asked >= 1, 'the normal approval question is asked');
    } finally {
      plain.cleanup();
    }
  } finally {
    drafting.cleanup();
  }
});

test('draft mode: nothing is sent across a restart while no approval exists', async () => {
  const fake = new FakeSitesBrowser({ chatgpt: { replies: ['answer'] } });
  const h = makeHarness({ adapters: [new ChatGptAdapter({ timeouts: FAST })], browser: fake, draftMode: true, readReplyTimeoutMs: 100 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'chatgpt', body: 'Waiting for the manager.' }], { correlationId: 'draft-restart' });
    await h.router.drain();
    const restarted = h.restart([new ChatGptAdapter({ timeouts: FAST })]);
    // Restarts keep the harness options, so draft mode stays on in the new process too.
    restarted.router.resume(task.id, 'manager');
    await restarted.router.drain();
    assert.equal(fake.accepted('chatgpt'), 0);
    restarted.cleanup();
  } finally {
    h.cleanup();
  }
});

test('draft mode: an approval is single use, and a second approval before the send is refused', async () => {
  const { store, cleanup } = tempStore();
  try {
    store.createTask({
      id: 'task-s1',
      correlationId: 'corr-s1',
      attempt: 1,
      state: 'CREATED',
      error: null,
      currentStep: 0,
      totalSteps: 1,
      createdAt: '2026-12-22T10:00:00.000Z',
      updatedAt: '2026-12-22T10:00:00.000Z',
    });
    store.insertMessage({
      id: 'msg-s1', taskId: 'task-s1', correlationId: 'corr-s1', fromId: 'manager', toId: 'chatgpt',
      subject: 'test', body: 'x', reply: null, contentHash: 'h1', status: 'draft', createdAt: '2026-12-22T10:00:00.000Z',
    });
    assert.equal(store.sendApprove('msg-s1', 'manager', '2026-12-22T10:01:00.000Z'), true);
    assert.equal(store.sendApprove('msg-s1', 'manager', '2026-12-22T10:01:30.000Z'), false, 'an unused approval exists');
    assert.equal(store.sendConsume('msg-s1', '2026-12-22T10:02:00.000Z'), true);
    assert.equal(store.sendConsume('msg-s1', '2026-12-22T10:02:01.000Z'), false, 'single use');
    assert.equal(store.sendApprovalFor('msg-s1')?.usedAt, '2026-12-22T10:02:00.000Z');
    assert.equal(store.sendApprove('msg-s1', 'manager', '2026-12-22T10:03:00.000Z'), true, 'a new approval after use');
  } finally {
    cleanup();
  }
});

test('draft mode: the Router refuses approval of a message that is not a draft, and a double approval', async () => {
  const fake = new FakeSitesBrowser({ chatgpt: { replies: ['answer'] } });
  const h = makeHarness({ adapters: [new ChatGptAdapter({ timeouts: FAST })], browser: fake, draftMode: true });
  try {
    const task = await h.router.submit([{ toAdapterId: 'chatgpt', body: 'Approve me once.' }], { correlationId: 'draft-double' });
    await h.router.drain();
    const messageId = must(h.router.taskStatus(task.id).messages[0], 'the message').messageId;
    h.router.approveSend(messageId, 'manager');
    assert.throws(() => h.router.approveSend(messageId, 'manager'), /already has an unused send approval/);
    assert.throws(() => h.router.approveSend('no-such-message', 'manager'), /Unknown message/);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------- ops health (item 4)

test('ops health: store-only report, says browser checks were not run, and an emergency stop makes it not ok', () => {
  const { store, cleanup } = tempStore();
  try {
    const first = collector();
    assert.equal(runOpsCommand(store, ['health'], first.io), 0);
    const report = JSON.parse(first.out.join('\n'));
    assert.equal(report.schema, 'nova.health/1');
    assert.equal(report.adaptersChecked, 0);
    assert.equal(report.ok, true);
    assert.match(report.browserChecks, /npm run live-check/);

    runOpsCommand(store, ['stop', '--by', 'manager', '--reason', 'test'], collector().io);
    const second = collector();
    assert.equal(runOpsCommand(store, ['health'], second.io), 1);
    assert.equal(JSON.parse(second.out.join('\n')).ok, false);
  } finally {
    cleanup();
  }
});

test('ops health: the store-only report equals the full report when no adapters are checked', async () => {
  const { store, cleanup } = tempStore();
  try {
    const now = new Date('2026-12-22T10:00:00.000Z');
    const full = await buildHealthReport(store, [], now);
    assert.deepEqual(buildStoreHealth(store, now), full);
  } finally {
    cleanup();
  }
});

// ------------------------------------------------------- live check (item 7)

test('live check: runs read-only on the three sites and reports each fingerprint', async () => {
  const fake = new FakeSitesBrowser();
  const spy = new SpyBrowser(fake);
  const at = new Date('2026-12-22T10:00:00.000Z');
  const report = await runLiveCheck(spy, [new ChatGptAdapter({ timeouts: FAST }), new GeminiAdapter({ timeouts: FAST }), new ArenaAdapter({ timeouts: FAST })], at);
  assert.equal(report.schema, 'nova.live-check/1');
  assert.equal(report.readOnly, true);
  assert.equal(report.sites.length, 3);
  for (const site of report.sites) {
    assert.equal(site.tab.found, true);
    assert.ok(site.fingerprint.value?.startsWith('fp1:'));
    assert.equal(site.fingerprint.calibrated, false, 'nothing is calibrated in this build');
  }
  assert.deepEqual([...new Set(spy.calls)].sort(), ['evaluate', 'listTabs']);
  assert.equal(spy.scripts.some((script) => /\.click\s*\(/.test(script)), false);
  assert.equal(report.notes.length, 0);
});

test('live check: a site with no open tab is reported in the notes, not hidden', async () => {
  const onlyChatGpt: BrowserController = new FakeSitesBrowser();
  const filtered: BrowserController = {
    ...onlyChatGpt,
    listTabs: async () => (await onlyChatGpt.listTabs()).filter((tab) => tab.url.includes('chatgpt.com')),
    evaluate: (tabId, script) => onlyChatGpt.evaluate(tabId, script),
    press: (tabId, key) => onlyChatGpt.press(tabId, key),
    readText: (tabId) => onlyChatGpt.readText(tabId),
    insertText: (tabId, text) => onlyChatGpt.insertText(tabId, text),
  };
  const report = await runLiveCheck(filtered, [new ChatGptAdapter({ timeouts: FAST }), new GeminiAdapter({ timeouts: FAST })], new Date());
  assert.equal(report.sites.find((site) => site.adapter.id === 'gemini')?.tab.found, false);
  assert.ok(report.notes.some((note) => /gemini: no tab open/.test(note)));
});

test('live check: the endpoint must be set on purpose', () => {
  assert.throws(() => liveCheckEndpoint({}), LiveCheckUsageError);
  assert.throws(() => liveCheckEndpoint({ NOVA_CDP_URL: '   ' }), /NOVA_CDP_URL is not set/);
  assert.equal(liveCheckEndpoint({ NOVA_CDP_URL: 'http://127.0.0.1:9222' }), 'http://127.0.0.1:9222');
});

test('live check CLI: without NOVA_CDP_URL it exits with usage code 2 and does not connect', () => {
  const built = join(projectRoot, 'dist', 'src', 'browser', 'live-check.js');
  const result = spawnSync(process.execPath, [built], { env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /NOVA_CDP_URL is not set/);
});

test('live check: its source cannot type, press, send, click or approve', () => {
  const forbidden = /insertText\s*\(|\.press\s*\(|\.write\s*\(|\.send\s*\(|\.click\s*\(|approveSend|approveResend|Router/;
  for (const file of ['src/browser/live-check.ts', 'src/browser/live-check-lib.ts']) {
    const source = readFileSync(join(projectRoot, file), 'utf8');
    assert.equal(forbidden.test(source), false, `${file} must stay read-only`);
  }
});

// -------------------------------------- Commit 6 review notes (Gemini and ChatGPT)

test('full-text matching: re-reading an earlier message returns its own reply, not a newer one with the same prefix', async () => {
  const shared = 'Long shared context for the review. '.repeat(8);
  const alpha = `${shared}Question alpha.`;
  const beta = `${shared}Question beta.`;
  const fake = new FakeSitesBrowser({ chatgpt: { replies: ['reply to alpha', 'reply to beta'] } });
  const adapter = await connected(new ChatGptAdapter({ timeouts: FAST }), fake);
  assert.ok(shared.length > 200, 'the shared prefix is longer than the old 200-character key');

  await adapter.write(alpha);
  await adapter.send();
  assert.equal(await adapter.readLastReply({ timeoutMs: 500, sentText: alpha }), 'reply to alpha');
  await adapter.write(beta);
  await adapter.send();
  assert.equal(await adapter.readLastReply({ timeoutMs: 500, sentText: beta }), 'reply to beta');
  assert.equal(await adapter.readLastReply({ timeoutMs: 500, sentText: alpha }), 'reply to alpha');
});

test('two messages in flight: a reply is never paired with the wrong message (the read times out instead)', async () => {
  const fake = new FakeSitesBrowser({ chatgpt: { replies: ['reply to first', 'reply to second'] } });
  const adapter = await connected(new ChatGptAdapter({ timeouts: FAST }), fake);
  await adapter.write('first question');
  await adapter.send();
  await adapter.write('second question');
  await adapter.send();
  // Both user messages are on the page before any answer: the pairing is unclear.
  const second = await adapter.readLastReply({ timeoutMs: 200, sentText: 'second question' });
  assert.notEqual(second, 'reply to first', 'a stale answer is never returned');
  assert.equal(second, null);
  const first = await adapter.readLastReply({ timeoutMs: 200, sentText: 'first question' });
  assert.equal(first, null);
});

test('reading an older reply does not reset the state of a newer send', async () => {
  const fake = new FakeSitesBrowser({ chatgpt: { replies: ['first', 'second'] } });
  const adapter = await connected(new ChatGptAdapter({ timeouts: FAST }), fake);
  await adapter.write('one');
  await adapter.send();
  assert.equal(await adapter.readLastReply({ timeoutMs: 500, sentText: 'one' }), 'first');
  await adapter.write('two');
  await adapter.send();
  assert.equal(await adapter.readLastReply({ timeoutMs: 500, sentText: 'one' }), 'first');
  assert.equal((await adapter.diagnose()).state, 'sent', 'the newer send is still open');
  assert.equal(await adapter.readLastReply({ timeoutMs: 500, sentText: 'two' }), 'second');
  assert.equal((await adapter.diagnose()).state, 'idle');
});

test('Arena: the "Keep working" panel is closed by its text even when the site adds words to the button', async () => {
  const fake = new FakeSitesBrowser({ arena: { replies: ['done'], feedbackPanel: true } });
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST }), fake);
  await adapter.write('finish the task');
  await adapter.send();
  assert.equal(await adapter.readLastReply({ timeoutMs: 500, sentText: 'finish the task' }), 'done');
  assert.equal(fake.panelOpen('arena'), true);

  fake.mutate('arena', (doc) => {
    must(doc.querySelector('[role="dialog"] button'), 'the panel button').textContent = '  Keep   working — continue  ';
  });
  await adapter.recover();
  assert.equal(fake.panelOpen('arena'), false);
});

test('Arena: a panel button without the expected text is not clicked; recover asks the manager', async () => {
  const fake = new FakeSitesBrowser({ arena: { replies: ['done'], feedbackPanel: true } });
  const adapter = await connected(new ArenaAdapter({ timeouts: FAST }), fake);
  await adapter.write('finish the task');
  await adapter.send();
  await adapter.readLastReply({ timeoutMs: 500, sentText: 'finish the task' });
  fake.mutate('arena', (doc) => {
    must(doc.querySelector('[role="dialog"] button'), 'the panel button').textContent = 'Dismiss';
  });
  await assert.rejects(() => adapter.recover(), (error: Error) => error.name === 'HumanInterventionRequiredError');
  assert.equal(fake.panelOpen('arena'), true, 'the unknown button was not clicked');
});

test('a missing send button on Gemini is AdapterDegraded before any text is typed', async () => {
  const fake = new FakeSitesBrowser();
  fake.mutate('gemini', (doc) => must(doc.getElementById('send'), 'the send button').remove());
  const adapter = await connected(new GeminiAdapter({ timeouts: FAST }), fake);
  const capability = await adapter.capabilityCheck();
  assert.equal(capability.features.ready, false);
  assert.ok(capability.metadata?.missingLocators?.includes('sendButton'));
  const h = makeHarness({ adapters: [new GeminiAdapter({ timeouts: FAST })], browser: fake });
  try {
    await h.router.submit([{ toAdapterId: 'gemini', body: 'Not typed.' }], { correlationId: 'no-send-button' });
    await h.router.drain();
    assert.equal(fake.editorText('gemini'), '');
    assert.equal(fake.accepted('gemini'), 0);
  } finally {
    h.cleanup();
  }
});

test('tab checks: a long relay asks the browser for its tab list once per window, not on every step', async () => {
  const replies = Array.from({ length: 5 }, (_, i) => `answer ${i}`);
  const run = async (tabCheckMs: number): Promise<number> => {
    const fake = new FakeSitesBrowser({ arena: { replies } });
    const spy = new SpyBrowser(fake);
    const adapter = await connected(new ArenaAdapter({ timeouts: FAST, tabCheckMs }), spy);
    for (let i = 0; i < 5; i += 1) {
      assert.equal(await adapter.isReady(), true);
      await adapter.write(`step ${i}`);
      await adapter.send();
      assert.equal(await adapter.readLastReply({ timeoutMs: 500, sentText: `step ${i}` }), `answer ${i}`);
    }
    return spy.listTabsCalls;
  };
  const cached = await run(60_000);
  const uncached = await run(0);
  assert.equal(cached, 1, 'only the connection looked at the tabs');
  assert.ok(uncached > cached, `without the window it asks ${uncached} times`);
});
