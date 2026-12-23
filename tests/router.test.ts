import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { RouteValidationError } from '../src/core/router.js';
import { makeHarness } from './helpers/harness.js';

const RETRY_MS = 60_000;

test('submit refuses an unknown adapter, an empty route and an empty body', async () => {
  const h = makeHarness({ adapters: [new MockSiteAdapter({ id: 'gemini' })] });
  try {
    await assert.rejects(h.router.submit([]), RouteValidationError);
    await assert.rejects(
      h.router.submit([{ toAdapterId: 'nobody', body: 'hi' }]),
      (error: unknown) => error instanceof RouteValidationError && /unknown adapter/.test(error.message),
    );
    await assert.rejects(h.router.submit([{ toAdapterId: 'gemini', body: '   ' }]), RouteValidationError);
    assert.equal(h.store.listTasks(10).length, 0, 'nothing is created for a refused route');
  } finally {
    h.cleanup();
  }
});

test('a submitted task is run by pumpOnce and leaves the queue when it completes', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['plan'] });
  const h = makeHarness({ adapters: [gemini] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'please plan' }], { correlationId: 'r-ok' });
    const result = await h.router.pumpOnce();

    assert.equal(result?.taskId, task.id);
    assert.equal(result?.state, 'COMPLETED');
    assert.equal(h.router.queue.get(task.id)?.status, 'done');
    assert.equal(h.store.leaseList().length, 0);
    assert.equal(h.sink.notices.length, 0, 'a completed task sends no notice');
  } finally {
    h.cleanup();
  }
});

test('no send happens without approval; approval denied parks the task as HUMAN_APPROVAL_REQUIRED', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['plan'] });
  const h = makeHarness({ adapters: [gemini] });
  try {
    h.approval.allow = false;
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'please plan' }], { correlationId: 'r-deny' });
    const first = await h.router.pumpOnce();

    assert.equal(first?.state, 'WAITING_FOR_USER');
    assert.equal(first?.pause?.kind, 'HUMAN_APPROVAL_REQUIRED');
    assert.equal(first?.queued, 'parked');
    assert.equal(gemini.countCalls('write'), 0, 'nothing is written');
    assert.equal(gemini.countCalls('send'), 0, 'nothing is sent');
    assert.equal(h.store.countMessages(task.id), 0, 'no message row before approval');
    assert.deepEqual(h.sink.notices.map((n) => n.kind), ['HUMAN_APPROVAL_REQUIRED']);

    // A parked task is not picked up again by itself.
    assert.equal(await h.router.pumpOnce(), null);

    h.approval.allow = true;
    h.router.resume(task.id, 'manager');
    const second = await h.router.pumpOnce();
    assert.equal(second?.state, 'COMPLETED');
    assert.equal(gemini.countCalls('send'), 1);
  } finally {
    h.cleanup();
  }
});

test('a rate limit is retried by the queue at the scheduled time, without a new approval', async () => {
  const gemini = new MockSiteAdapter({
    id: 'gemini',
    replies: ['plan'],
    failOn: { method: 'send', times: 3, kind: 'rateLimited' }, // exhausts maxAttempts
  });
  const h = makeHarness({ adapters: [gemini], rateLimitRetryMs: RETRY_MS });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'slow down' }], { correlationId: 'r-rate' });
    const first = await h.router.pumpOnce();

    assert.equal(first?.state, 'WAITING_FOR_USER');
    assert.equal(first?.pause?.kind, 'RATE_LIMITED');
    assert.equal(first?.queued, 'retry-scheduled');
    const row = h.router.queue.get(task.id);
    assert.equal(row?.status, 'queued');
    assert.equal(row?.runAfter, new Date(h.clock.now().getTime() + RETRY_MS).toISOString());
    assert.equal(h.sink.notices.at(-1)?.kind, 'RATE_LIMITED');
    assert.ok(h.sink.notices.at(-1)?.retryAt);

    assert.equal(await h.router.pumpOnce(), null, 'not yet due');
    h.clock.advance(RETRY_MS);
    const second = await h.router.pumpOnce();

    assert.equal(second?.state, 'COMPLETED');
    assert.equal(h.approval.asked, 1, 'the draft was approved once and not asked again');
    assert.equal(gemini.countCalls('send'), 4); // 3 refused + 1 accepted
  } finally {
    h.cleanup();
  }
});

test('a stop with no reply is WAITING_FOR_USER; resume reads the reply and never sends again', async () => {
  const arena = new MockSiteAdapter({
    id: 'arena',
    replies: ['final'],
    failOn: { method: 'readLastReply', times: 3, kind: 'transient' },
  });
  const h = makeHarness({ adapters: [arena] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'arena', body: 'wrap up' }], { correlationId: 'r-noreply' });
    const first = await h.router.pumpOnce();

    assert.equal(first?.state, 'WAITING_FOR_USER');
    assert.equal(first?.pause?.kind, 'WAITING_FOR_USER');
    assert.equal(arena.countCalls('send'), 1);
    assert.equal(h.sink.notices.at(-1)?.kind, 'WAITING_FOR_USER');

    h.router.resume(task.id);
    const second = await h.router.pumpOnce();
    assert.equal(second?.state, 'COMPLETED');
    assert.equal(arena.countCalls('send'), 1, 'the sent message is not sent again');
  } finally {
    h.cleanup();
  }
});

test('the same stop is announced once while it stays open; a resume opens a new announcement', async () => {
  const arena = new MockSiteAdapter({
    id: 'arena',
    replies: ['final'],
    failOn: { method: 'readLastReply', times: 9, kind: 'transient' },
  });
  const h = makeHarness({ adapters: [arena] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'arena', body: 'again' }], { correlationId: 'r-dedupe' });
    await h.router.pumpOnce();
    assert.equal(h.sink.notices.length, 1);

    const notice = { kind: 'WAITING_FOR_USER' as const, taskId: task.id, correlationId: 'r-dedupe', reason: h.sink.notices[0]?.reason ?? '', retryAt: null };
    assert.equal(h.router.notifierForTests().notify(notice), false, 'same stop, still open: not announced again');
    assert.equal(h.sink.notices.length, 1);

    h.router.resume(task.id); // the manager has looked: the stop is closed
    await h.router.pumpOnce();
    assert.equal(h.sink.notices.length, 2, 'a new stop after a resume is announced again');
    assert.equal(h.store.listEvents(task.id).filter((event) => event.type === 'NoticeSent').length, 2);
  } finally {
    h.cleanup();
  }
});

test('a transient send failure recovers and ends the attempt; a resume waits for an explicit, single-use resend approval', async () => {
  const gemini = new MockSiteAdapter({
    id: 'gemini',
    replies: ['plan'],
    failOn: { method: 'send', times: 1 }, // the first attempt fails, the resend succeeds
  });
  const h = makeHarness({ adapters: [gemini] });
  try {
    const first = await h.router.submit([{ toAdapterId: 'gemini', body: 'important' }], { correlationId: 'r-resend' });
    const stopped = await h.router.pumpOnce();
    // Commit 17: the recovery ends the hop; the queue does not retry on its own.
    assert.equal(stopped?.state, 'WAITING_FOR_USER');
    assert.equal(stopped?.pause?.kind, 'WAITING_FOR_USER');
    assert.equal(gemini.countCalls('recover'), 1);
    assert.equal(gemini.countCalls('send'), 1);
    const messageId = h.store.listMessagesByCorrelation('r-resend')[0]?.message.id ?? '';
    assert.equal(h.store.getMessage(messageId)?.status, 'failed');

    // Resume without approving the resend: parked on HUMAN_APPROVAL_REQUIRED, nothing sent.
    h.router.resume(first.id, 'manager');
    const parked = await h.router.pumpOnce();
    assert.equal(parked?.state, 'WAITING_FOR_USER');
    assert.equal(parked?.pause?.kind, 'HUMAN_APPROVAL_REQUIRED');
    assert.equal(gemini.countCalls('send'), 1, 'nothing is sent without approval');
    assert.equal(h.sink.notices.at(-1)?.kind, 'HUMAN_APPROVAL_REQUIRED');

    h.router.approveResend(messageId, 'manager');
    assert.throws(() => h.router.approveResend(messageId, 'manager'), /unused resend approval/);
    h.router.resume(first.id);
    const done = await h.router.pumpOnce();
    assert.equal(done?.state, 'COMPLETED');
    assert.equal(gemini.countCalls('send'), 2);
    assert.equal(h.store.getMessage(messageId)?.status, 'received');
  } finally {
    h.cleanup();
  }
});

test('a resend approval that was used cannot be reused: the next resend needs a new approval', async () => {
  const gemini = new MockSiteAdapter({
    id: 'gemini',
    replies: ['plan'],
    failOn: { method: 'send', times: 2 }, // the first attempt and the first resend both fail
  });
  const h = makeHarness({ adapters: [gemini] });
  try {
    const first = await h.router.submit([{ toAdapterId: 'gemini', body: 'once more' }], { correlationId: 'r-once' });
    const stopped = await h.router.pumpOnce(); // Commit 17: stops after the first failure, waits for the manager
    assert.equal(stopped?.state, 'WAITING_FOR_USER');
    const messageId = h.store.listMessagesByCorrelation('r-once')[0]?.message.id ?? '';

    h.router.approveResend(messageId, 'manager');
    assert.throws(() => h.router.approveResend(messageId, 'manager'), /unused resend approval/);
    h.router.resume(first.id, 'manager');
    const resent = await h.router.pumpOnce(); // the approved resend fails again
    assert.equal(resent?.state, 'WAITING_FOR_USER');
    assert.equal(gemini.countCalls('send'), 2);
    assert.equal(h.store.resendApprovalFor(messageId)?.usedAt !== null, true);

    h.router.resume(first.id, 'manager');
    const blocked = await h.router.pumpOnce();
    assert.equal(blocked?.pause?.kind, 'HUMAN_APPROVAL_REQUIRED', 'the spent approval does not cover a new attempt');
    assert.equal(gemini.countCalls('send'), 2, 'nothing sent without a new approval');
  } finally {
    h.cleanup();
  }
});

test('resume refuses a finished task and a task that is running', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['plan'] });
  const h = makeHarness({ adapters: [gemini] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'done soon' }], { correlationId: 'r-finished' });
    await h.router.pumpOnce();
    assert.throws(() => h.router.resume(task.id), /already COMPLETED/);

    const other = await h.router.submit([{ toAdapterId: 'gemini', body: 'busy' }], { correlationId: 'r-busy' });
    const claim = h.router.queue.claimNext({
      now: h.clock.now(),
      owner: 'someone-else',
      leaseMs: 60_000,
      resourcesOf: () => ['gemini'],
    });
    assert.equal(claim?.taskId, other.id);
    assert.throws(() => h.router.resume(other.id), /is running/);
  } finally {
    h.cleanup();
  }
});

test('an unexpected error in a run parks the task and tells the manager, instead of crashing the queue', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['plan'] });
  const h = makeHarness({ adapters: [gemini] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'boom' }], { correlationId: 'r-boom' });
    h.orchestrator.run = async () => {
      throw new Error('boom');
    };
    const result = await h.router.pumpOnce();
    assert.equal(result?.queued, 'parked');
    assert.equal(h.router.queue.get(task.id)?.status, 'parked');
    assert.match(h.sink.notices.at(-1)?.reason ?? '', /internal error: boom/);
  } finally {
    h.cleanup();
  }
});
