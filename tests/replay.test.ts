import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { closeQuietly, makeHarness } from './helpers/harness.js';

/** A send that never returns: the process "dies" in the middle of it. */
class HangingSend extends MockSiteAdapter {
  sendCalls = 0;

  override async send(): Promise<void> {
    this.sendCalls += 1;
    await new Promise<void>(() => {});
  }
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error('condition not reached in time');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('a crash in the middle of a send: after the lease expires, the sent message is read, never sent again', async () => {
  const hanging = new HangingSend({ id: 'arena', replies: ['final'] });
  const first = makeHarness({ adapters: [hanging], leaseMs: 10 * 60_000 });
  await first.router.submit([{ toAdapterId: 'arena', body: 'wrap up' }], { correlationId: 'replay-crash' });
  void first.router.pumpOnce(); // stays inside send() forever
  await waitFor(() => first.store.listMessagesByCorrelation('replay-crash')[0]?.message.status === 'sent');

  // The process is gone. A new one starts on the same database.
  const healthy = new MockSiteAdapter({ id: 'arena', replies: ['final'] });
  const second = first.restart([healthy], { owner: 'after-restart' });

  assert.equal(await second.router.pumpOnce(), null, 'the dead owner still holds its lease');
  second.clock.advance(11 * 60_000);
  const resumed = await second.router.pumpOnce();

  assert.equal(resumed?.state, 'COMPLETED');
  assert.equal(hanging.sendCalls, 1, 'the crashed run sent once');
  assert.equal(healthy.countCalls('send'), 0, 'the restarted run did not send again');
  assert.equal(healthy.countCalls('readLastReply'), 1, 'it only read the reply');
  closeQuietly(first.store);
  second.cleanup();
});

test('a restart keeps turn order: a later task waits behind a parked earlier one, and both run once', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['r1', 'r2'] });
  const first = makeHarness({ adapters: [gemini] });
  first.approval.allow = false;
  const earlier = await first.router.submit([{ toAdapterId: 'gemini', body: 'first body' }], { correlationId: 'turn-1' });
  const later = await first.router.submit([{ toAdapterId: 'gemini', body: 'second body' }], { correlationId: 'turn-2' });

  assert.equal((await first.router.pumpOnce())?.pause?.kind, 'HUMAN_APPROVAL_REQUIRED');
  assert.deepEqual(await first.router.drain(), [], 'the later task waits on gemini');

  const second = first.restart([gemini]);
  second.approval.allow = true;
  assert.deepEqual(await second.router.drain(), [], 'still parked after the restart');

  second.router.resume(earlier.id);
  const done = await second.router.drain();
  assert.deepEqual(
    done.map((result) => result.taskId),
    [earlier.id, later.id],
    'turn order is kept',
  );
  assert.deepEqual(gemini.drafts, ['first body', 'second body'], 'each body is written once, in turn');
  assert.equal(gemini.countCalls('send'), 2);
  closeQuietly(first.store);
  second.cleanup();
});

test('a manager resume is refused while another owner holds the lease', async () => {
  const hanging = new HangingSend({ id: 'arena', replies: ['final'] });
  const first = makeHarness({ adapters: [hanging] });
  const task = await first.router.submit([{ toAdapterId: 'arena', body: 'busy' }], { correlationId: 'replay-busy' });
  void first.router.pumpOnce();
  await waitFor(() => first.store.listMessagesByCorrelation('replay-busy')[0]?.message.status === 'sent');

  const second = first.restart([new MockSiteAdapter({ id: 'arena', replies: ['x'] })]);
  assert.throws(() => second.router.resume(task.id), /is running/);
  closeQuietly(first.store);
  second.cleanup();
});
