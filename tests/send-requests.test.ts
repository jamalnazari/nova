import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { SEND_REQUEST_TTL_MS, SendRequests } from '../src/core/send-requests.js';
import { redactText } from '../src/core/redact.js';
import type { Message } from '../src/core/contracts.js';
import { closeQuietly, makeHarness, type Harness } from './helpers/harness.js';

/**
 * Human approval requests for messenger sends (Commit 14), service level. Real
 * Store and SendRequests on a file database; time is a hand-moved clock, so
 * expiry is exact. No adapter and no browser are involved.
 */

const SECRET = 'Secret wording beta, never in an event or audit row';

class Clock {
  time = Date.parse('2026-12-22T10:00:00.000Z');
  now = (): Date => new Date(this.time);
  advance(ms: number): void {
    this.time += ms;
  }
}

async function setup(): Promise<{ h: Harness; clock: Clock; requests: SendRequests; taskId: string; messageId: string; correlationId: string }> {
  const h = makeHarness({ adapters: [] });
  const clock = new Clock();
  const requests = new SendRequests(h.store, { now: clock.now, ttlMs: 60_000 });
  const correlationId = 'corr-send-requests';
  const task = await h.orchestrator.createTask([{ toAdapterId: 'telegram-web', body: SECRET }], { correlationId });
  const message: Message = {
    id: 'msg-send-requests',
    taskId: task.id,
    correlationId,
    fromId: 'nova',
    toId: 'telegram-web',
    subject: '',
    body: SECRET,
    reply: null,
    contentHash: 'hash-send-requests',
    status: 'sent',
    createdAt: clock.now().toISOString(),
  };
  h.store.insertMessage(message);
  return { h, clock, requests, taskId: task.id, messageId: message.id, correlationId };
}

function createFor(requests: SendRequests, ctx: { taskId: string; messageId: string; correlationId: string }, preview = 'hello there') {
  return requests.create({
    taskId: ctx.taskId,
    messageId: ctx.messageId,
    correlationId: ctx.correlationId,
    adapterId: 'telegram-web',
    draftHash: createHash('sha256').update(preview).digest('hex'),
    preview,
  });
}

test('a new request is pending, holds the redacted preview, and expires after the time limit', async () => {
  const ctx = await setup();
  try {
    const record = createFor(ctx.requests, ctx, 'write to +98 912 345 6789 today');
    assert.equal(record.status, 'pending');
    assert.equal(record.preview, redactText('write to +98 912 345 6789 today'), 'the preview is redacted before it is stored');
    assert.equal(Date.parse(record.expiresAt) - Date.parse(record.createdAt), 60_000);
    assert.equal(SEND_REQUEST_TTL_MS, 10 * 60_000, 'default time limit is ten minutes');
  } finally {
    closeQuietly(ctx.h.store);
    ctx.h.cleanup();
  }
});

test('approve once, consume once: the second consume and a re-approval are refused', async () => {
  const ctx = await setup();
  try {
    const record = createFor(ctx.requests, ctx);
    const approved = ctx.requests.approve(record.id, 'manager');
    assert.equal(approved.status, 'approved');
    assert.equal(approved.decidedBy, 'manager');

    assert.equal(ctx.requests.consume(record.id), true, 'the first use succeeds');
    assert.equal(ctx.requests.get(record.id)?.status, 'consumed');
    assert.equal(ctx.requests.consume(record.id), false, 'the second use is refused');
    assert.throws(() => ctx.requests.approve(record.id, 'manager'), /is consumed; only a pending request can be approved/);
  } finally {
    closeQuietly(ctx.h.store);
    ctx.h.cleanup();
  }
});

test('a pending request cannot be consumed, and a rejected one cannot be approved', async () => {
  const ctx = await setup();
  try {
    const pending = createFor(ctx.requests, ctx);
    assert.equal(ctx.requests.consume(pending.id), false, 'nothing is consumed before the manager approves');

    const rejected = createFor(ctx.requests, ctx, 'another draft');
    ctx.requests.reject(rejected.id, 'manager');
    assert.throws(() => ctx.requests.approve(rejected.id, 'manager'), /is rejected/);
    assert.equal(ctx.requests.consume(rejected.id), false);
  } finally {
    closeQuietly(ctx.h.store);
    ctx.h.cleanup();
  }
});

test('an expired request is refused: approval throws, the status becomes expired, and nothing can be consumed', async () => {
  const ctx = await setup();
  try {
    const record = createFor(ctx.requests, ctx);
    ctx.clock.advance(60_001);
    assert.equal(ctx.requests.list(10)[0]?.status, 'expired', 'the list shows an overdue request as expired');
    assert.throws(() => ctx.requests.approve(record.id, 'manager'), /is expired/);
    assert.equal(ctx.requests.get(record.id)?.status, 'expired', 'the approval attempt recorded the expiry');
    assert.equal(ctx.requests.poll(record.id), 'expired');
    const expiredEvents = ctx.h.store.listEvents(ctx.taskId).filter((event) => event.type === 'SendRequestExpired');
    assert.equal(expiredEvents.length, 1, 'the expiry is written once');
  } finally {
    closeQuietly(ctx.h.store);
    ctx.h.cleanup();
  }
});

test('an approved request that runs out of time before it is used cannot be consumed', async () => {
  const ctx = await setup();
  try {
    const record = createFor(ctx.requests, ctx);
    ctx.requests.approve(record.id, 'manager');
    ctx.clock.advance(60_001);
    assert.equal(ctx.requests.consume(record.id), false, 'a late use is refused');
    assert.equal(ctx.requests.poll(record.id), 'expired');
  } finally {
    closeQuietly(ctx.h.store);
    ctx.h.cleanup();
  }
});

test('expireDue closes every overdue open request and writes one event for each', async () => {
  const ctx = await setup();
  try {
    createFor(ctx.requests, ctx, 'one');
    createFor(ctx.requests, ctx, 'two');
    const approved = createFor(ctx.requests, ctx, 'three');
    ctx.requests.approve(approved.id, 'manager');
    ctx.clock.advance(60_001);
    assert.equal(ctx.requests.expireDue(), 3);
    assert.equal(ctx.requests.expireDue(), 0, 'a second sweep changes nothing');
    assert.deepEqual(
      ctx.requests.list(10).map((record) => record.status),
      ['expired', 'expired', 'expired'],
    );
  } finally {
    closeQuietly(ctx.h.store);
    ctx.h.cleanup();
  }
});

test('the emergency stop cancels an open request, approved or not, as rejected by the system', async () => {
  const ctx = await setup();
  try {
    const pending = createFor(ctx.requests, ctx, 'pending draft');
    const approved = createFor(ctx.requests, ctx, 'approved draft');
    ctx.requests.approve(approved.id, 'manager');
    assert.equal(ctx.requests.cancel(pending.id, 'system:emergency-stop'), true);
    assert.equal(ctx.requests.cancel(approved.id, 'system:emergency-stop'), true);
    assert.equal(ctx.requests.cancel(approved.id, 'system:emergency-stop'), false, 'already closed');
    assert.equal(ctx.requests.get(approved.id)?.status, 'rejected');
    assert.equal(ctx.requests.get(approved.id)?.decidedBy, 'system:emergency-stop');
    assert.equal(ctx.requests.consume(approved.id), false, 'a cancelled approval is never used');
  } finally {
    closeQuietly(ctx.h.store);
    ctx.h.cleanup();
  }
});

test('every transition is on the timeline and in the audit trail, with ids and status only (no preview text)', async () => {
  const ctx = await setup();
  try {
    const record = createFor(ctx.requests, ctx, SECRET);
    ctx.requests.approve(record.id, 'manager');
    ctx.requests.consume(record.id);

    const events = ctx.h.store.listEvents(ctx.taskId);
    const types = events.map((event) => event.type).filter((type) => type.startsWith('SendRequest'));
    assert.deepEqual(types, ['SendRequested', 'SendRequestApproved', 'SendRequestConsumed']);

    for (const event of events.filter((item) => item.type.startsWith('SendRequest'))) {
      const payload = JSON.parse(event.payload) as Record<string, unknown>;
      assert.equal(payload.v, 1, `${event.type} carries the event version`);
      assert.equal(payload.taskId, ctx.taskId);
      assert.equal(payload.requestId, record.id);
    }
    const audit = ctx.h.store.listAudit(ctx.taskId).filter((row) => row.type.startsWith('SendRequest'));
    assert.deepEqual(
      audit.map((row) => row.type),
      ['SendRequested', 'SendRequestApproved', 'SendRequestConsumed'],
      'the audit trail has the same transitions',
    );

    const everything = JSON.stringify(events) + JSON.stringify(audit);
    assert.equal(everything.includes(SECRET), false, 'the preview text is not in any event or audit row');
  } finally {
    closeQuietly(ctx.h.store);
    ctx.h.cleanup();
  }
});

test('reads change nothing: list and get leave the stored status and the event count as they were', async () => {
  const ctx = await setup();
  try {
    const record = createFor(ctx.requests, ctx);
    const before = ctx.h.store.listEvents(ctx.taskId).length;
    ctx.clock.advance(60_001);
    assert.equal(ctx.requests.list(10)[0]?.status, 'expired');
    assert.equal(ctx.requests.get(record.id)?.status, 'pending', 'the stored status is not written by a read');
    assert.equal(ctx.h.store.listEvents(ctx.taskId).length, before, 'no event from a read');
  } finally {
    closeQuietly(ctx.h.store);
    ctx.h.cleanup();
  }
});

test('an unknown request id is refused with a message that starts with Unknown', async () => {
  const ctx = await setup();
  try {
    assert.throws(() => ctx.requests.approve('no-such-request', 'manager'), /^Error: Unknown send request/);
    assert.throws(() => ctx.requests.reject('no-such-request', 'manager'), /Unknown send request/);
  } finally {
    closeQuietly(ctx.h.store);
    ctx.h.cleanup();
  }
});
