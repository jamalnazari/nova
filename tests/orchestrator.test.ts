import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { AuditTrail } from '../src/core/audit.js';
import { NOVA_EVENT_NAMES, NovaEventBus } from '../src/core/events.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { DenyApprove, RecordingApproval } from '../src/core/approval.js';
import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { Store } from '../src/core/store.js';
import { CONTRACT_VERSION, type Capability, type OperationalStatus, type SiteAdapter } from '../src/core/contracts.js';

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
    adapters?: SiteAdapter[];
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

test('a transient error recovers the page, waits for the manager, and resume sends once with a fresh approval', async () => {
  // Commit 17: a recovery never continues the hop on its own, not even for a transient error.
  const gemini = new MockSiteAdapter({
    id: 'gemini',
    replies: ['gemini reply'],
    failOn: { method: 'send', times: 1 },
  });
  const approval = new RecordingApproval(true);
  const { dir, store, orchestrator } = setup({ adapters: [gemini], approval });

  try {
    const task = await orchestrator.createTask([{ toAdapterId: 'gemini', body: 'hi' }]);
    const first = await orchestrator.run(task.id);
    assert.equal(first.state, 'WAITING_FOR_USER');
    assert.equal(first.pause?.kind, 'WAITING_FOR_USER');
    assert.match(first.pause?.reason ?? '', /send failed .*recovered/i);
    assert.equal(gemini.countCalls('send'), 1, 'no automatic second attempt in the same hop');
    assert.equal(gemini.countCalls('recover'), 1, 'the adapter was asked to recover');
    assert.equal(approval.requests.length, 1, 'the first attempt was approved');
    const messageId = store.listMessagesByCorrelation(task.correlationId)[0]?.message.id ?? '';
    assert.equal(store.getMessage(messageId)?.status, 'failed', 'a failed send may have gone out');

    // Resume without a resend approval: the message is not sent again.
    const blocked = await orchestrator.run(task.id);
    assert.equal(blocked.state, 'WAITING_FOR_USER');
    assert.equal(blocked.pause?.kind, 'HUMAN_APPROVAL_REQUIRED');
    assert.equal(gemini.countCalls('send'), 1);

    // The manager approves the resend and resumes: a fresh approval is asked, then one more send.
    store.resendApprove(messageId, 'manager', new Date().toISOString());
    const done = await orchestrator.run(task.id);
    assert.equal(done.state, 'COMPLETED');
    assert.equal(gemini.countCalls('send'), 2, 'one failed attempt, then one sent');
    assert.equal(approval.requests.length, 2, 'a fresh approval is asked after the recovery');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a hop this process cannot run waits, and a process with the adapter resumes without repeating hops', async () => {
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
    const waiting = await first.run(task.id);
    assert.equal(waiting.state, 'WAITING_FOR_USER');
    assert.match(waiting.pause?.reason ?? '', /not registered in this process/);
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

    // Same task, same correlation id: resumed, not a new attempt.
    const result = await second.run(task.id);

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

test('{{prev}} is replaced everywhere in a body, not only the first time', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['R1'] });
  const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['chatgpt reply'] });
  const { dir, store, orchestrator } = setup({ adapters: [gemini, chatgpt] });
  try {
    const task = await orchestrator.createTask(
      [
        { toAdapterId: 'gemini', body: 'first', subject: 's1' },
        { toAdapterId: 'chatgpt', body: '{{prev}} and {{prev}}', subject: 's2' },
      ],
      { correlationId: 'corr-replace' },
    );
    await orchestrator.run(task.id);
    assert.equal(chatgpt.drafts.at(-1), 'R1 and R1');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resume rebuilds the previous reply from storage before writing the next hop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-resume-'));
  const dbPath = join(dir, 'nova.db');
  try {
    const firstStore = new Store(dbPath);
    // The second hop's write succeeds, then the process dies before the
    // orchestrator records the write: the message stays a draft.
    class CrashingWriter extends MockSiteAdapter {
      override async write(text: string): Promise<void> {
        await super.write(text);
        firstStore.close();
      }
    }
    const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['R1'] });
    const crashing = new CrashingWriter({ id: 'chatgpt', replies: ['never read'] });
    const first = new Orchestrator({
      store: firstStore,
      audit: new AuditTrail(firstStore),
      adapters: [gemini, crashing],
      readReplyTimeoutMs: 50,
      retryDelayMs: 0,
    });
    const task = await relay(first);
    await assert.rejects(first.run(task.id));

    const secondStore = new Store(dbPath);
    const gemini2 = new MockSiteAdapter({ id: 'gemini', replies: ['should not be read'] });
    const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['chatgpt reply'] });
    const second = new Orchestrator({
      store: secondStore,
      audit: new AuditTrail(secondStore),
      adapters: [gemini2, chatgpt],
      readReplyTimeoutMs: 50,
      retryDelayMs: 0,
    });
    const result = await second.run(task.id);

    assert.equal(result.state, 'COMPLETED');
    assert.equal(gemini2.countCalls('send'), 0);
    assert.equal(chatgpt.drafts.at(-1), 'forward: R1'); // the stored reply, not an empty string
    secondStore.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a send that fails for good is not repeated on retry without the manager', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-failed-'));
  const dbPath = join(dir, 'nova.db');
  try {
    const firstStore = new Store(dbPath);
    const broken = new MockSiteAdapter({
      id: 'gemini',
      replies: ['x'],
      failOn: { method: 'send', times: 3, kind: 'degraded' }, // the page is broken: the send fails for good
    });
    const first = new Orchestrator({
      store: firstStore,
      audit: new AuditTrail(firstStore),
      adapters: [broken],
      readReplyTimeoutMs: 50,
      retryDelayMs: 0,
    });
    const task = await relay(first);
    const failed = await first.run(task.id);
    assert.equal(failed.state, 'FAILED');
    assert.equal(broken.countCalls('send'), 1, 'a degraded send is not retried');
    firstStore.close();

    const secondStore = new Store(dbPath);
    const healthy = new MockSiteAdapter({ id: 'gemini', replies: ['x'] });
    const second = new Orchestrator({
      store: secondStore,
      audit: new AuditTrail(secondStore),
      adapters: [healthy],
      readReplyTimeoutMs: 50,
      retryDelayMs: 0,
    });
    const retried = await second.retry(task.id);
    const result = await second.run(retried.id);

    assert.equal(result.state, 'WAITING_FOR_USER');
    assert.equal(healthy.countCalls('send'), 0); // nothing sent without the manager
    secondStore.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed write recovers the page, waits for the manager, and resume writes and sends once', async () => {
  const gemini = new MockSiteAdapter({
    id: 'gemini',
    replies: ['ok'],
    failOn: { method: 'write', times: 1 },
  });
  const approval = new RecordingApproval(true);
  const { dir, store, orchestrator } = setup({ adapters: [gemini], approval });
  try {
    const task = await orchestrator.createTask([{ toAdapterId: 'gemini', body: 'hi' }]);
    const first = await orchestrator.run(task.id);
    // Commit 17: write failed, recover() ran, and the hop stopped for the manager.
    assert.equal(first.state, 'WAITING_FOR_USER');
    assert.equal(first.pause?.kind, 'WAITING_FOR_USER');
    assert.match(first.pause?.reason ?? '', /write failed .*recovered/i);
    assert.equal(gemini.countCalls('recover'), 1);
    assert.equal(gemini.countCalls('write'), 1, 'no automatic retry in the same hop');
    assert.equal(gemini.countCalls('send'), 0, 'nothing is sent after a recovery in the same hop');
    const messageId = store.listMessagesByCorrelation(task.correlationId)[0]?.message.id ?? '';
    assert.equal(store.getMessage(messageId)?.status, 'draft', 'the message stays a draft');

    // Resume: the gate is clean, a fresh approval is asked, then write and send once.
    const done = await orchestrator.run(task.id);
    assert.equal(done.state, 'COMPLETED');
    assert.equal(gemini.countCalls('write'), 2);
    assert.equal(gemini.countCalls('send'), 1);
    assert.equal(approval.requests.length, 2, 'a fresh approval is asked after the recovery');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent runs connect each adapter only once', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['a', 'b'] });
  const { dir, store, orchestrator } = setup({ adapters: [gemini] });
  try {
    const first = await orchestrator.createTask([{ toAdapterId: 'gemini', body: 'one' }]);
    const second = await orchestrator.createTask([{ toAdapterId: 'gemini', body: 'two' }]);
    await Promise.all([orchestrator.run(first.id), orchestrator.run(second.id)]);
    assert.equal(gemini.countCalls('connect'), 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('adapter readiness and replies are stored as task events, and approval previews are redacted', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['gemini reply'] });
  const approval = new RecordingApproval(true);
  const { dir, store, orchestrator } = setup({ adapters: [gemini], approval });
  try {
    const task = await orchestrator.createTask([
      { toAdapterId: 'gemini', body: 'call 09351234567 about the order' },
    ]);
    await orchestrator.run(task.id);
    const types = store.listEvents(task.id).map((event) => event.type);
    assert.ok(types.includes('AdapterReady'));
    assert.ok(types.includes('ReplyReceived'));
    assert.ok(!approval.requests[0]?.preview.includes('09351234567'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a degraded page stops the loop at once, without retries', async () => {
  const gemini = new MockSiteAdapter({
    id: 'gemini',
    replies: ['never'],
    failOn: { method: 'write', times: 5, kind: 'degraded', message: 'editor not found' },
  });
  const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['never'] });
  const { dir, store, orchestrator } = setup({ adapters: [gemini, chatgpt] });
  try {
    const task = await relay(orchestrator);
    const result = await orchestrator.run(task.id);

    assert.equal(result.state, 'FAILED');
    assert.ok(result.error?.startsWith('AdapterDegradedError: editor not found'));
    assert.equal(gemini.countCalls('write'), 1); // not retried
    assert.equal(chatgpt.countCalls('connect'), 0); // the loop stopped before hop two
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a human-only block pauses the task and is not retried', async () => {
  const gemini = new MockSiteAdapter({
    id: 'gemini',
    replies: ['never'],
    failOn: { method: 'send', times: 5, kind: 'humanIntervention', message: 'captcha shown' },
  });
  const { dir, store, audit, orchestrator } = setup({ adapters: [gemini] });
  try {
    const task = await orchestrator.createTask([{ toAdapterId: 'gemini', body: 'hi' }]);
    const result = await orchestrator.run(task.id);

    assert.equal(result.state, 'WAITING_FOR_USER');
    assert.equal(gemini.countCalls('send'), 1);
    const reason = audit.list(task.id).find((entry) => entry.type === 'TaskWaitingForUser');
    assert.ok(String(reason?.payload.reason).includes('HumanInterventionRequiredError'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rate limits are retried and the task continues when the limit lifts', async () => {
  const gemini = new MockSiteAdapter({
    id: 'gemini',
    replies: ['gemini reply'],
    failOn: { method: 'send', times: 2, kind: 'rateLimited' },
  });
  const { dir, store, orchestrator } = setup({ adapters: [gemini] });
  try {
    const task = await orchestrator.createTask([{ toAdapterId: 'gemini', body: 'hi' }]);
    const result = await orchestrator.run(task.id);

    assert.equal(result.state, 'COMPLETED');
    assert.equal(gemini.countCalls('send'), 3);
    assert.equal(gemini.countCalls('recover'), 0, 'a rate limit is a refusal; recover() is not called');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a rate limit that lasts waits for the manager instead of failing', async () => {
  const gemini = new MockSiteAdapter({
    id: 'gemini',
    replies: ['gemini reply'],
    failOn: { method: 'send', times: 10, kind: 'rateLimited' },
  });
  const { dir, store, orchestrator } = setup({ adapters: [gemini] });
  try {
    const task = await orchestrator.createTask([{ toAdapterId: 'gemini', body: 'hi' }]);
    const result = await orchestrator.run(task.id);

    assert.equal(result.state, 'WAITING_FOR_USER');
    assert.equal(gemini.countCalls('send'), 3); // maxAttempts, then pause
    assert.equal(gemini.countCalls('recover'), 0, 'still no recover() on a rate limit');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the full relay emits the canonical event order', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['gemini reply'] });
  const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['chatgpt reply'] });
  const events = new NovaEventBus();
  const order: string[] = [];
  for (const name of NOVA_EVENT_NAMES) {
    events.on(name, () => order.push(name));
  }
  const { dir, store, orchestrator } = setup({ adapters: [gemini, chatgpt], events });
  try {
    const task = await relay(orchestrator);
    await orchestrator.run(task.id);

    assert.deepEqual(order, [
      'TaskCreated',
      'MessageQueued',
      'AdapterReady',
      'MessageSent',
      'ReplyReceived',
      'MessageQueued',
      'AdapterReady',
      'MessageSent',
      'ReplyReceived',
      'RouteCompleted',
      'TaskCompleted',
    ]);
    // The stored log follows the same order. Commit 5 adds TaskStateChanged rows
    // (for the timeline); they are not part of the relay event set, so they are skipped here.
    const stored = store.listEvents(task.id).map((event) => event.type);
    assert.deepEqual(stored.filter((type) => type !== 'TaskCreated' && type !== 'TaskStateChanged'), [
      'MessageQueued',
      'AdapterReady',
      'MessageSent',
      'ReplyReceived',
      'MessageQueued',
      'AdapterReady',
      'MessageSent',
      'ReplyReceived',
      'RouteCompleted',
      'TaskCompleted', // stored from Commit 5 on, so the timeline shows the end of the task
    ]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A second implementation written from the contract alone, not from the mock. */
class PlainAdapter implements SiteAdapter {
  readonly id = 'plain';
  readonly version = '9.9.9';
  readonly contractVersion = CONTRACT_VERSION;
  private pending: string | null = null;
  readonly sent: string[] = [];

  async connect(): Promise<void> {}
  async capabilityCheck(): Promise<Capability> {
    return {
      adapterId: this.id,
      adapterVersion: this.version,
      contractVersion: this.contractVersion,
      domVersion: 'plain-dom',
      features: { ready: true },
      checks: [{ name: 'editor-found', ok: true }],
    };
  }
  async operationalStatus(): Promise<OperationalStatus> {
    return 'READY';
  }
  async isReady(): Promise<boolean> {
    return true;
  }
  async write(text: string): Promise<void> {
    this.pending = text;
  }
  async send(): Promise<void> {
    this.sent.push(this.pending ?? '');
  }
  async readLastReply(): Promise<string | null> {
    return `plain saw: ${this.sent.at(-1) ?? ''}`;
  }
  async recover(): Promise<void> {}
  async diagnose(): Promise<Record<string, unknown>> {
    return { adapterId: this.id };
  }
}

test('a different adapter implementation replaces the mock without changing the Orchestrator', async () => {
  const plain = new PlainAdapter();
  const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['chatgpt reply'] });
  const { dir, store, orchestrator } = setup({ adapters: [plain, chatgpt] });
  try {
    const task = await orchestrator.createTask([
      { toAdapterId: 'plain', body: 'hello' },
      { toAdapterId: 'chatgpt', body: 'forward: {{prev}}' },
    ]);
    const result = await orchestrator.run(task.id);

    assert.equal(result.state, 'COMPLETED');
    assert.deepEqual(plain.sent, ['hello']);
    assert.equal(chatgpt.drafts.at(-1), 'forward: plain saw: hello');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
