import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TransientError } from '../src/core/errors.js';
import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { makeHarness } from './helpers/harness.js';

/**
 * Commit 17, open item 52: a recovery on the error path (recoverOnError) behaves like
 * the operational gate. After a write or send fails and the adapter's recover() is
 * tried, the hop ends in WAITING_FOR_USER; nothing is retried or sent in the same hop,
 * and the resume needs a fresh approval. A rate limit is a refusal, not a recovery.
 */

/** A mock whose recover() always fails: the manager still gets a stop, not a failed task. */
class StuckRecoverSite extends MockSiteAdapter {
  override async recover(): Promise<void> {
    this.calls.push({ method: 'recover' });
    throw new Error('panel is stuck');
  }
}

test('error path (Draft Mode): a transient write error recovers, waits, and the resume needs a new draft approval', async () => {
  const site = new MockSiteAdapter({
    id: 'draft-write',
    replies: ['ok'],
    failOn: { method: 'write', times: 1 },
  });
  const h = makeHarness({ adapters: [site], draftMode: true, readReplyTimeoutMs: 50 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'draft-write', body: 'Draft text.' }], { correlationId: 'c17-write' });
    await h.router.drain();
    const first = h.router.taskStatus(task.id);
    assert.equal(first.state, 'WAITING_FOR_USER');
    assert.match(first.stop?.reason ?? '', /HumanInterventionRequiredError: draft-write: write failed .*recovered/i);
    assert.equal(site.countCalls('recover'), 1);
    assert.equal(site.countCalls('write'), 1, 'no automatic retry in the same hop');
    assert.equal(site.countCalls('send'), 0, 'nothing is sent after a recovery in the same hop');
    const draft = first.messages[0];
    assert.equal(draft?.status, 'draft', 'the message stays a draft');

    // The approval given before the recovery is spent: resuming writes again but does not send.
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.match(h.router.taskStatus(task.id).stop?.reason ?? '', /approve the send of message/);
    assert.equal(site.countCalls('send'), 0, 'the old draft approval does not carry over');

    // A new draft approval lets the resume send it once.
    h.router.approveSend(draft?.messageId ?? '', 'manager');
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'COMPLETED');
    assert.equal(site.countCalls('send'), 1);
  } finally {
    h.cleanup();
  }
});

test('error path (Draft Mode): a transient send error recovers, waits, and the resend needs fresh approvals', async () => {
  const site = new MockSiteAdapter({
    id: 'draft-send',
    replies: ['ok'],
    failOn: { method: 'send', times: 1 },
  });
  const h = makeHarness({ adapters: [site], draftMode: true, readReplyTimeoutMs: 50 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'draft-send', body: 'Send text.' }], { correlationId: 'c17-send' });
    await h.router.drain();
    const draft = h.router.taskStatus(task.id).messages[0];
    assert.equal(draft?.status, 'draft');
    assert.equal(h.router.taskStatus(task.id).stop?.kind, 'HUMAN_APPROVAL_REQUIRED');

    h.router.approveSend(draft?.messageId ?? '', 'manager');
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    const stopped = h.router.taskStatus(task.id);
    assert.equal(stopped.state, 'WAITING_FOR_USER');
    assert.match(stopped.stop?.reason ?? '', /HumanInterventionRequiredError: draft-send: send failed .*recovered/i);
    assert.equal(site.countCalls('recover'), 1);
    assert.equal(site.countCalls('send'), 1, 'one failed send, no automatic second attempt');
    assert.equal(stopped.messages[0]?.status, 'failed', 'a failed send may have gone out');

    // Resume without a resend approval: nothing is sent.
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).stop?.kind, 'HUMAN_APPROVAL_REQUIRED');
    assert.equal(site.countCalls('send'), 1);

    // The resend approval alone is not enough in Draft Mode: the consumed draft approval asks again.
    h.router.approveResend(draft?.messageId ?? '', 'manager');
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.match(h.router.taskStatus(task.id).stop?.reason ?? '', /approve the send of message/);
    assert.equal(site.countCalls('send'), 1, 'the approval from before the recovery does not carry over');

    h.router.approveSend(draft?.messageId ?? '', 'manager');
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'COMPLETED');
    assert.equal(site.countCalls('send'), 2, 'one failed attempt, then one sent');
  } finally {
    h.cleanup();
  }
});

/** Fails the second write only: the first write (before the manager's approval) succeeds. */
class FailSecondWrite extends MockSiteAdapter {
  private writes = 0;
  override async write(text: string): Promise<void> {
    this.writes += 1;
    if (this.writes === 2) {
      this.calls.push({ method: 'write', arg: text });
      throw new TransientError('second write failed', this.id);
    }
    await super.write(text);
  }
}

test('error path (Draft Mode): a draft approval given before a write failure is spent by the recovery', async () => {
  const site = new FailSecondWrite({ id: 'draft-spent', replies: ['ok'] });
  const h = makeHarness({ adapters: [site], draftMode: true, readReplyTimeoutMs: 50 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'draft-spent', body: 'Draft text.' }], { correlationId: 'c17-spent' });
    await h.router.drain();
    const draft = h.router.taskStatus(task.id).messages[0];
    assert.equal(draft?.status, 'draft');
    assert.equal(h.router.taskStatus(task.id).stop?.kind, 'HUMAN_APPROVAL_REQUIRED');
    h.router.approveSend(draft?.messageId ?? '', 'manager');

    // Resume: the second write fails with a transient error. The recovery spends the approval and stops.
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.match(h.router.taskStatus(task.id).stop?.reason ?? '', /write failed .*second write failed/);
    assert.equal(site.countCalls('recover'), 1);
    assert.equal(site.countCalls('send'), 0, 'nothing is sent in the hop that recovered');

    // The approval was spent: resuming writes again but the send needs a new draft approval.
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).stop?.kind, 'HUMAN_APPROVAL_REQUIRED');
    assert.match(h.router.taskStatus(task.id).stop?.reason ?? '', /approve the send of message/);
    assert.equal(site.countCalls('send'), 0, 'the approval from before the recovery does not carry over');

    h.router.approveSend(draft?.messageId ?? '', 'manager');
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'COMPLETED');
    assert.equal(site.countCalls('send'), 1);
  } finally {
    h.cleanup();
  }
});

test('error path: a transient error whose recovery fails still stops for the manager, and resume completes', async () => {
  const site = new StuckRecoverSite({
    id: 'stuck',
    replies: ['ok'],
    failOn: { method: 'write', times: 1 },
  });
  const h = makeHarness({ adapters: [site], readReplyTimeoutMs: 50 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'stuck', body: 'hello' }], { correlationId: 'c17-stuck' });
    await h.router.drain();
    const first = h.router.taskStatus(task.id);
    assert.equal(first.state, 'WAITING_FOR_USER');
    assert.match(first.stop?.reason ?? '', /write failed .*recovery failed: panel is stuck/);
    assert.equal(site.countCalls('write'), 1);
    assert.equal(site.countCalls('send'), 0);
    assert.equal(h.approval.asked, 1, 'the first attempt was approved before the write');

    // The manager fixes the page and resumes: the gate is clean, a fresh approval is asked, then write and send.
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'COMPLETED');
    assert.equal(h.approval.asked, 2, 'a fresh approval is asked after the recovery');
    assert.equal(site.countCalls('write'), 2);
    assert.equal(site.countCalls('send'), 1);
  } finally {
    h.cleanup();
  }
});

test('error path: a rate limit is a refusal, not a recovery: recover() is not called and the retry still runs', async () => {
  const site = new MockSiteAdapter({
    id: 'limited',
    replies: ['ok'],
    failOn: { method: 'send', times: 1, kind: 'rateLimited' },
  });
  const h = makeHarness({ adapters: [site], readReplyTimeoutMs: 50 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'limited', body: 'hello' }], { correlationId: 'c17-rate' });
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'COMPLETED');
    assert.equal(site.countCalls('recover'), 0, 'no recover() on a rate limit');
    assert.equal(site.countCalls('send'), 2, 'one refused attempt, then the retry sent');
  } finally {
    h.cleanup();
  }
});
