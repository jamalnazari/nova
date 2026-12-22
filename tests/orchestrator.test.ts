import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { AuditTrail } from '../src/core/audit.js';
import { NovaEventBus } from '../src/core/events.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { DenyApprove, RecordingApproval } from '../src/core/approval.js';
import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { Store } from '../src/core/store.js';

const EVENT_NAMES = [
  'MessageQueued',
  'AdapterReady',
  'MessageSent',
  'ReplyReceived',
  'RouteCompleted',
  'MessageSkipped',
  'TaskWaitingForUser',
  'TaskFailed',
] as const;

function setup(
  options: {
    adapters?: MockSiteAdapter[];
    approval?: RecordingApproval | DenyApprove;
    store?: Store;
    audit?: AuditTrail;
    events?: NovaEventBus;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'nova-orch-'));
  const store = options.store ?? new Store(join(dir, 'nova.db'));
  const audit = options.audit ?? new AuditTrail(store);
  const events = options.events ?? new NovaEventBus();
  const seen: string[] = [];
  for (const name of EVENT_NAMES) {
    events.on(name, () => seen.push(name));
  }
  const orchestrator = new Orchestrator({
    store,
    audit,
    events,
    adapters: options.adapters ?? [],
    approval: options.approval,
    readReplyTimeoutMs: 50,
    retryDelayMs: 0,
  });
  return { dir, store, audit, events, seen, orchestrator };
}

function relay(orchestrator: Orchestrator) {
  return orchestrator.createTask(
    [
      { toAdapterId: 'gemini', body: 'first message', subject: 's1' },
      { toAdapterId: 'chatgpt', body: 'forward: {{prev}}', subject: 's2' },
    ],
    { correlationId: 'corr-relay' },
  );
}

test('a relay emits the agreed event order and ends COMPLETED', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['gemini reply'] });
  const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['chatgpt reply'] });
  const { dir, store, seen, orchestrator } = setup({ adapters: [gemini, chatgpt] });

  try {
    const task = await relay(orchestrator);
    const result = await orchestrator.run(task.id);

    assert.equal(result.state, 'COMPLETED');
    assert.equal(result.sent, 2);
    assert.deepEqual(seen, [
      'MessageQueued',
      'AdapterReady',
      'MessageSent',
      'ReplyReceived',
      'MessageQueued',
      'AdapterReady',
      'MessageSent',
      'ReplyReceived',
      'RouteCompleted',
    ]);

    // the second hop carries the first reply
    assert.equal(chatgpt.drafts[0], 'forward: gemini reply');
    assert.equal(store.getTask(task.id)?.state, 'COMPLETED');
    assert.equal(store.countMessages(task.id), 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('running a finished task again sends nothing', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['gemini reply'] });
  const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['chatgpt reply'] });
  const { dir, store, orchestrator } = setup({ adapters: [gemini, chatgpt] });

  try {
    const task = await relay(orchestrator);
    await orchestrator.run(task.id);
    const sendsAfterFirstRun = gemini.countCalls('send') + chatgpt.countCalls('send');

    const result = await orchestrator.run(task.id);

    assert.equal(result.state, 'COMPLETED');
    assert.equal(result.sent, 0);
    assert.equal(
      gemini.countCalls('send') + chatgpt.countCalls('send'),
      sendsAfterFirstRun,
    );
    assert.equal(store.countMessages(), 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a denied approval pauses the task in WAITING_FOR_USER', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['gemini reply'] });
  const { dir, store, seen, orchestrator } = setup({
    adapters: [gemini],
    approval: new DenyApprove(),
  });

  try {
    const task = await relay(orchestrator);
    const result = await orchestrator.run(task.id);

    assert.equal(result.state, 'WAITING_FOR_USER');
    assert.equal(result.sent, 0);
    assert.ok(seen.includes('TaskWaitingForUser'));
    assert.equal(gemini.countCalls('send'), 0);
    assert.equal(store.countMessages(), 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('approval is requested before every send', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['gemini reply'] });
  const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['chatgpt reply'] });
  const approval = new RecordingApproval(true);
  const { dir, store, orchestrator } = setup({ adapters: [gemini, chatgpt], approval });

  try {
    const task = await relay(orchestrator);
    await orchestrator.run(task.id);
    assert.equal(approval.requests.length, 2);
    assert.equal(approval.requests[0]?.adapterId, 'gemini');
    assert.equal(approval.requests[1]?.adapterId, 'chatgpt');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a broken DOM (capability check) fails the task and is audited', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', ready: false });
  const { dir, store, audit, seen, orchestrator } = setup({ adapters: [gemini] });

  try {
    const task = await relay(orchestrator);
    const result = await orchestrator.run(task.id);

    assert.equal(result.state, 'FAILED');
    assert.ok(result.error?.includes('Capability check failed'));
    assert.ok(seen.includes('TaskFailed'));
    const types = audit.list(task.id).map((entry) => entry.type);
    assert.ok(types.includes('TaskFailed'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a transient failure is retried', async () => {
  const gemini = new MockSiteAdapter({
    id: 'gemini',
    replies: ['gemini reply'],
    failOn: { method: 'send', times: 1 },
  });
  const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['chatgpt reply'] });
  const { dir, store, orchestrator } = setup({ adapters: [gemini, chatgpt] });

  try {
    const task = await relay(orchestrator);
    const result = await orchestrator.run(task.id);
    assert.equal(result.state, 'COMPLETED');
    assert.equal(gemini.countCalls('send'), 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed hop does not repeat the hops that already succeeded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-orch-'));
  const dbPath = join(dir, 'nova.db');
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['gemini reply'] });

  try {
    const firstStore = new Store(dbPath);
    const first = new Orchestrator({
      store: firstStore,
      audit: new AuditTrail(firstStore),
      adapters: [gemini], // chatgpt is missing -> the second hop fails
      readReplyTimeoutMs: 50,
      retryDelayMs: 0,
    });
    const task = await relay(first);
    const failed = await first.run(task.id);
    assert.equal(failed.state, 'FAILED');
    assert.equal(gemini.countCalls('send'), 1);
    firstStore.close();

    const secondStore = new Store(dbPath);
    const seen: string[] = [];
    const events = new NovaEventBus();
    events.on('MessageSkipped', () => seen.push('MessageSkipped'));
    const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['chatgpt reply'] });
    const second = new Orchestrator({
      store: secondStore,
      audit: new AuditTrail(secondStore),
      events,
      adapters: [gemini, chatgpt],
      readReplyTimeoutMs: 50,
      retryDelayMs: 0,
    });

    const attempt = await second.retry(task.id);
    assert.equal(attempt.attempt, 2);
    const result = await second.run(attempt.id);

    assert.equal(result.state, 'COMPLETED');
    assert.ok(seen.includes('MessageSkipped'));
    assert.equal(gemini.countCalls('send'), 1); // not sent twice
    assert.equal(chatgpt.countCalls('send'), 1);
    secondStore.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a dropped connection never triggers an automatic re-send', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-orch-'));
  const dbPath = join(dir, 'nova.db');
  const silent = new MockSiteAdapter({ id: 'gemini', noReply: true });

  try {
    const firstStore = new Store(dbPath);
    const first = new Orchestrator({
      store: firstStore,
      audit: new AuditTrail(firstStore),
      adapters: [silent],
      readReplyTimeoutMs: 50,
      retryDelayMs: 0,
    });
    const task = await relay(first);
    const paused = await first.run(task.id);

    assert.equal(paused.state, 'WAITING_FOR_USER');
    assert.equal(silent.countCalls('send'), 1);
    firstStore.close();

    const secondStore = new Store(dbPath);
    const answering = new MockSiteAdapter({
      id: 'gemini',
      replies: ['late reply'],
    });
    const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['chatgpt reply'] });
    const second = new Orchestrator({
      store: secondStore,
      audit: new AuditTrail(secondStore),
      adapters: [answering, chatgpt],
      readReplyTimeoutMs: 50,
      retryDelayMs: 0,
    });
    const result = await second.run(task.id);

    assert.equal(result.state, 'COMPLETED');
    assert.equal(answering.countCalls('send'), 0); // the message was already sent
    assert.equal(silent.countCalls('send'), 1);
    secondStore.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a crash in the middle of a send resumes without sending the message twice', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-crash-'));
  const dbPath = join(dir, 'nova.db');
  try {
    const firstStore = new Store(dbPath);

    // The message leaves the browser, then the process dies before the
    // orchestrator can record the send: the database is closed under it.
    class CrashingAdapter extends MockSiteAdapter {
      override async send(): Promise<void> {
        await super.send();
        firstStore.close();
      }
    }
    const crashing = new CrashingAdapter({ id: 'gemini', replies: ['never read'] });
    const first = new Orchestrator({
      store: firstStore,
      audit: new AuditTrail(firstStore),
      adapters: [crashing],
      readReplyTimeoutMs: 50,
      retryDelayMs: 0,
    });
    const task = await relay(first);
    await assert.rejects(first.run(task.id));
    assert.equal(crashing.countCalls('send'), 1);

    // A new process opens the same database and resumes the task.
    const secondStore = new Store(dbPath);
    const answering = new MockSiteAdapter({ id: 'gemini', replies: ['late reply'] });
    const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['chatgpt reply'] });
    const second = new Orchestrator({
      store: secondStore,
      audit: new AuditTrail(secondStore),
      adapters: [answering, chatgpt],
      readReplyTimeoutMs: 50,
      retryDelayMs: 0,
    });
    const result = await second.run(task.id);

    assert.equal(result.state, 'COMPLETED');
    assert.equal(answering.countCalls('send'), 0); // not sent again after the crash
    assert.equal(chatgpt.countCalls('send'), 1);
    assert.equal(secondStore.countMessages(), 2); // no duplicate rows
    secondStore.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
