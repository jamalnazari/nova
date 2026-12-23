import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { ChatGptAdapter } from '../src/adapters/chatgpt/chatgpt-adapter.js';
import { CHATGPT_LOCATORS } from '../src/adapters/chatgpt/locators.js';
import { AuditTrail } from '../src/core/audit.js';
import { DenyApprove, RecordingApproval } from '../src/core/approval.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { Store } from '../src/core/store.js';
import { AdapterDegradedError, HumanInterventionRequiredError, TransientError } from '../src/core/errors.js';
import { FakeChatGptBrowser, type FakeChatGptOptions } from './fixtures/fake-chatgpt.js';

const FAST = { sendEnableMs: 150, sendVerifyMs: 60, recoverMs: 300, pollMs: 5 };
const ctxFor = (browser: FakeChatGptBrowser) => ({
  browser,
  locators: CHATGPT_LOCATORS,
  notify: () => undefined,
});

async function readyAdapter(options: FakeChatGptOptions = {}, timeouts = FAST) {
  const browser = new FakeChatGptBrowser(options);
  const adapter = new ChatGptAdapter({ timeouts });
  await adapter.connect(ctxFor(browser));
  return { browser, adapter };
}

function setupOrchestrator(
  browser: FakeChatGptBrowser,
  options: { approval?: RecordingApproval | DenyApprove; adapters?: ChatGptAdapter[] } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'nova-chatgpt-'));
  const store = new Store(join(dir, 'nova.db'));
  const audit = new AuditTrail(store);
  const chatgpt = options.adapters?.[0] ?? new ChatGptAdapter({ timeouts: FAST });
  const orchestrator = new Orchestrator({
    store,
    audit,
    browser,
    adapters: [chatgpt],
    approval: options.approval,
    readReplyTimeoutMs: 300,
    retryDelayMs: 0,
    locators: { chatgpt: CHATGPT_LOCATORS },
  });
  return {
    dir,
    store,
    orchestrator,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------- data, not logic

test('selectors live in the registry, not in the adapter code', () => {
  const source = readFileSync(join(process.cwd(), 'src/adapters/chatgpt/chatgpt-adapter.ts'), 'utf8');
  for (const token of ['data-testid', 'aria-label', 'contenteditable', 'ProseMirror', 'data-message-author-role']) {
    assert.equal(source.includes(token), false, `adapter code must not contain selector text: ${token}`);
  }
  assert.ok(CHATGPT_LOCATORS.domVersion.length > 0, 'registry carries a DOM version');
  assert.ok(CHATGPT_LOCATORS.locators.editor, 'registry has an editor locator');
});

test('capability check reports the DOM version from the registry and does not write', async () => {
  const { browser, adapter } = await readyAdapter();
  const capability = await adapter.capabilityCheck();
  assert.equal(capability.domVersion, CHATGPT_LOCATORS.domVersion);
  assert.equal(capability.features.ready, true);
  assert.equal(browser.clicks, 0);
  assert.equal(browser.editorText(), '');
});

test('diagnose reports counts and flags only, never message text', async () => {
  const { adapter } = await readyAdapter();
  await adapter.write('TOP-SECRET-MARKER-42');
  const report = JSON.stringify(await adapter.diagnose());
  assert.equal(report.includes('TOP-SECRET-MARKER-42'), false);
});

test('message text never appears in a page script', async () => {
  const { browser, adapter } = await readyAdapter();
  await adapter.write('PRIVATE-PAYLOAD-7f3');
  await adapter.send();
  assert.equal(browser.scripts.some((script) => script.includes('PRIVATE-PAYLOAD-7f3')), false);
  assert.equal(browser.userTurns().includes('PRIVATE-PAYLOAD-7f3'), true);
});

// ---------------------------------------------------------------- happy path

test('isReady -> write -> send -> readLastReply returns the reply to that message', async () => {
  const { browser, adapter } = await readyAdapter({ replies: ['Hello back'] });
  assert.equal(await adapter.isReady(), true);
  await adapter.write('Hi there');
  await adapter.send();
  const reply = await adapter.readLastReply({ timeoutMs: 500, sentText: 'Hi there' });
  assert.equal(reply, 'Hello back');
  assert.equal(browser.clicks, 1);
  await adapter.recover();
});

// ---------------------------------------------------------------- no draft overwrite

test('write refuses to overwrite a draft the manager is typing', async () => {
  const { browser, adapter } = await readyAdapter();
  browser.setEditorText('my own unfinished text');
  await assert.rejects(adapter.write('relay text'), HumanInterventionRequiredError);
  assert.equal(browser.editorText(), 'my own unfinished text');
});

test('write refuses while a panel blocks the editor', async () => {
  const { adapter } = await readyAdapter({ panel: true, panelCloses: true });
  await assert.rejects(adapter.write('x'), AdapterDegradedError);
});

// ---------------------------------------------------------------- recover

test('recover closes a blocking panel and the write then succeeds', async () => {
  const { browser, adapter } = await readyAdapter({ panel: true, panelCloses: true });
  await adapter.recover();
  await adapter.write('after panel');
  assert.equal(browser.editorText(), 'after panel');
});

test('recover asks the manager when the panel does not close', async () => {
  const { adapter } = await readyAdapter({ panel: true, panelCloses: false });
  await assert.rejects(adapter.recover(), HumanInterventionRequiredError);
});

test('recover waits for a late editor (delayed DOM)', async () => {
  const { adapter } = await readyAdapter({ editorDelayMs: 80 });
  assert.equal(await adapter.isReady(), false);
  await adapter.recover();
  assert.equal(await adapter.isReady(), true);
});

test('recover wakes a disabled Send button after a draft is stuck', async () => {
  const { browser, adapter } = await readyAdapter({ stuckSend: true, replies: ['ok'] });
  await adapter.write('stuck draft');
  await assert.rejects(adapter.send(), TransientError);
  assert.equal(browser.clicks, 0, 'a disabled button must not be clicked');
  await adapter.recover();
  assert.ok(browser.wakeCount() > 0, 'recover sends an input event');
  await adapter.send();
  assert.equal(browser.clicks, 1);
});

// ---------------------------------------------------------------- stale reply

test('readLastReply never returns an older answer for a new message', async () => {
  const { adapter } = await readyAdapter({
    history: [
      { role: 'user', text: 'old question' },
      { role: 'assistant', text: 'OLD ANSWER' },
    ],
    replyDelayMs: 0, // ChatGPT never answers the new message
  });
  await adapter.write('new question');
  await adapter.send();
  const reply = await adapter.readLastReply({ timeoutMs: 80, sentText: 'new question' });
  assert.equal(reply, null);
});

test('readLastReply without sentText returns nothing', async () => {
  const { adapter } = await readyAdapter({
    history: [
      { role: 'user', text: 'old question' },
      { role: 'assistant', text: 'OLD ANSWER' },
    ],
  });
  assert.equal(await adapter.readLastReply({ timeoutMs: 50 }), null);
});

test('readLastReply matches the reply to the same text when it was sent twice', async () => {
  const { adapter } = await readyAdapter({
    history: [
      { role: 'user', text: 'same question' },
      { role: 'assistant', text: 'first answer' },
    ],
    replies: ['second answer'],
  });
  await adapter.write('same question');
  await adapter.send();
  assert.equal(await adapter.readLastReply({ timeoutMs: 500, sentText: 'same question' }), 'second answer');
});

// ---------------------------------------------------------------- timeout & retry without crash

test('readLastReply times out with null instead of throwing', async () => {
  const { adapter } = await readyAdapter({ replyDelayMs: 0 });
  await adapter.write('wait for me');
  await adapter.send();
  const started = Date.now();
  assert.equal(await adapter.readLastReply({ timeoutMs: 60, sentText: 'wait for me' }), null);
  assert.ok(Date.now() - started < 1_000);
});

test('a lost send response is verified before any second click (one message only)', async () => {
  const { browser, adapter } = await readyAdapter({ loseResponseOnce: true, replies: ['ok'] });
  await adapter.write('send once please');
  await assert.rejects(adapter.send(), TransientError); // click happened, response lost
  await adapter.send(); // retry: page checked first, message found, no click
  assert.equal(browser.clicks, 1);
  assert.deepEqual(browser.userTurns(), ['send once please']);
});

test('a dropped send (no click happened) is retried and sends exactly once', async () => {
  const { browser, adapter } = await readyAdapter({ dropClickOnce: true, replies: ['ok'] });
  await adapter.write('retry this');
  await assert.rejects(adapter.send(), TransientError);
  assert.equal(browser.clicks, 0);
  await adapter.send();
  assert.equal(browser.clicks, 1);
  assert.deepEqual(browser.userTurns(), ['retry this']);
});

test('send after a completed send is a no-op', async () => {
  const { browser, adapter } = await readyAdapter({ replies: ['ok'] });
  await adapter.write('once');
  await adapter.send();
  await adapter.send();
  assert.equal(browser.clicks, 1);
});

test('a transient send error recovers the page and waits for the manager; nothing is clicked again on its own', async () => {
  const browser = new FakeChatGptBrowser({ loseResponseOnce: true, replies: ['ack'] });
  const env = setupOrchestrator(browser);
  try {
    const task = await env.orchestrator.createTask(
      [{ toAdapterId: 'chatgpt', body: 'exactly once', subject: 's' }],
      { correlationId: 'corr-once' },
    );
    const first = await env.orchestrator.run(task.id);
    // Commit 17: a transient send error no longer retries inside the hop.
    assert.equal(first.state, 'WAITING_FOR_USER');
    assert.equal(browser.clicks, 1, 'the click happened once');
    assert.deepEqual(browser.userTurns(), ['exactly once']);
    const messageId = env.store.listMessagesByCorrelation('corr-once')[0]?.message.id ?? '';
    assert.equal(env.store.getMessage(messageId)?.status, 'failed', 'the manager decides whether it went out');

    // Resume without approving the resend: nothing is written or clicked.
    const parked = await env.orchestrator.run(task.id);
    assert.equal(parked.state, 'WAITING_FOR_USER');
    assert.equal(parked.pause?.kind, 'HUMAN_APPROVAL_REQUIRED');
    assert.equal(browser.clicks, 1, 'no second click');
    assert.deepEqual(browser.userTurns(), ['exactly once']);
  } finally {
    env.cleanup();
  }
});

test('the orchestrator pauses with WAITING_FOR_USER when no reply comes (no crash)', async () => {
  const browser = new FakeChatGptBrowser({ replyDelayMs: 0 });
  const env = setupOrchestrator(browser);
  try {
    const task = await env.orchestrator.createTask(
      [{ toAdapterId: 'chatgpt', body: 'nobody answers', subject: 's' }],
      { correlationId: 'corr-timeout' },
    );
    const result = await env.orchestrator.run(task.id);
    assert.equal(result.state, 'WAITING_FOR_USER');
    assert.equal(browser.clicks, 1);
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------- approval

test('Draft / Human Approval: nothing is written or sent without approval', async () => {
  const browser = new FakeChatGptBrowser({ replies: ['ok'] });
  const env = setupOrchestrator(browser, { approval: new DenyApprove() });
  try {
    const task = await env.orchestrator.createTask(
      [{ toAdapterId: 'chatgpt', body: 'needs approval', subject: 's' }],
      { correlationId: 'corr-deny' },
    );
    const result = await env.orchestrator.run(task.id);
    assert.equal(result.state, 'WAITING_FOR_USER');
    assert.equal(browser.clicks, 0);
    assert.equal(browser.editorText(), '');
    assert.deepEqual(browser.userTurns(), []);
  } finally {
    env.cleanup();
  }
});

test('an approved message is sent after the approval request', async () => {
  const browser = new FakeChatGptBrowser({ replies: ['ok'] });
  const approval = new RecordingApproval(true);
  const env = setupOrchestrator(browser, { approval });
  try {
    const task = await env.orchestrator.createTask(
      [{ toAdapterId: 'chatgpt', body: 'approved text', subject: 's' }],
      { correlationId: 'corr-approve' },
    );
    const result = await env.orchestrator.run(task.id);
    assert.equal(result.state, 'COMPLETED');
    assert.equal(approval.requests.length, 1);
    assert.equal(browser.clicks, 1);
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------- unique IDs

test('every message in a relay gets its own unique ID', async () => {
  const browser = new FakeChatGptBrowser({ replies: ['r1', 'r2', 'r3'] });
  const env = setupOrchestrator(browser);
  try {
    const task = await env.orchestrator.createTask(
      [
        { toAdapterId: 'chatgpt', body: 'one', subject: 's1' },
        { toAdapterId: 'chatgpt', body: 'two', subject: 's2' },
        { toAdapterId: 'chatgpt', body: 'three', subject: 's3' },
      ],
      { correlationId: 'corr-ids' },
    );
    const result = await env.orchestrator.run(task.id);
    assert.equal(result.state, 'COMPLETED');
    const ids = env.store.listMessagesByCorrelation('corr-ids').map((row) => row.message.id);
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids).size, 3);
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------- tab safety

test('a look-alike domain is not treated as ChatGPT', async () => {
  const browser = new FakeChatGptBrowser({ tabUrl: 'https://chatgpt.com.evil.example/' });
  const adapter = new ChatGptAdapter({ timeouts: FAST });
  await assert.rejects(adapter.connect(ctxFor(browser)), HumanInterventionRequiredError);
  assert.equal(await adapter.isReady(), false);
});

test('a backoff retry does not crash and waits between attempts', async () => {
  // Reading the reply still uses the backoff retry (Commit 17 left it there: it is not a write or a send).
  const mock = new MockSiteAdapter({ id: 'flaky', failOn: { method: 'readLastReply', times: 2, kind: 'transient' } });
  const browser = new FakeChatGptBrowser();
  const dir = mkdtempSync(join(tmpdir(), 'nova-backoff-'));
  const store = new Store(join(dir, 'nova.db'));
  try {
    const orchestrator = new Orchestrator({
      store,
      audit: new AuditTrail(store),
      browser,
      adapters: [mock],
      readReplyTimeoutMs: 50,
      retryDelayMs: 20,
    });
    const task = await orchestrator.createTask([{ toAdapterId: 'flaky', body: 'x', subject: 's' }], {
      correlationId: 'corr-backoff',
    });
    const started = Date.now();
    const result = await orchestrator.run(task.id);
    const elapsed = Date.now() - started;
    assert.equal(result.state, 'COMPLETED');
    assert.ok(elapsed >= 60, `expected 20 + 40 ms of backoff, got ${elapsed}`);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
