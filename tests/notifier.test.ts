import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { MemoryNoticeSink, Notifier, type Notice, type NoticeSink } from '../src/core/notifier.js';
import { makeHarness } from './helpers/harness.js';

function notice(taskId: string, overrides: Partial<Notice> = {}): Notice {
  return {
    kind: 'WAITING_FOR_USER',
    taskId,
    correlationId: 'notice-corr',
    reason: 'no reply within timeout',
    retryAt: null,
    ...overrides,
  };
}

test('a notice is delivered once while it stays open, then again after it is cleared', async () => {
  const h = makeHarness({ adapters: [new MockSiteAdapter({ id: 'gemini', replies: ['x'] })] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'hi' }], { correlationId: 'n-once' });
    const sink = new MemoryNoticeSink();
    const notifier = new Notifier(h.store, [sink]);

    assert.equal(notifier.notify(notice(task.id)), true);
    assert.equal(notifier.notify(notice(task.id)), false, 'same notice while open: no repeat');
    assert.equal(sink.notices.length, 1);

    notifier.clear(task.id);
    assert.equal(notifier.notify(notice(task.id)), true, 'after clear the same stop is announced again');
    assert.equal(sink.notices.length, 2);
  } finally {
    h.cleanup();
  }
});

test('a different reason or kind is a new notice even while another is open', async () => {
  const h = makeHarness({ adapters: [new MockSiteAdapter({ id: 'gemini', replies: ['x'] })] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'hi' }], { correlationId: 'n-diff' });
    const sink = new MemoryNoticeSink();
    const notifier = new Notifier(h.store, [sink]);

    notifier.notify(notice(task.id));
    assert.equal(notifier.notify(notice(task.id, { reason: 'another reason' })), true);
    assert.equal(notifier.notify(notice(task.id, { kind: 'RATE_LIMITED', retryAt: '2026-12-22T11:00:00.000Z' })), true);
    assert.equal(sink.notices.length, 3);
  } finally {
    h.cleanup();
  }
});

test('every notice is stored as an event, even with no sink attached', async () => {
  const h = makeHarness({ adapters: [new MockSiteAdapter({ id: 'gemini', replies: ['x'] })] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'hi' }], { correlationId: 'n-store' });
    const notifier = new Notifier(h.store, []);
    notifier.notify(notice(task.id, { kind: 'HUMAN_APPROVAL_REQUIRED', reason: 'send not approved' }));

    const stored = h.store.listEvents(task.id).filter((event) => event.type === 'NoticeSent');
    assert.equal(stored.length, 1);
    const payload = JSON.parse(stored[0]!.payload) as { kind: string; reason: string };
    assert.equal(payload.kind, 'HUMAN_APPROVAL_REQUIRED');
    assert.equal(payload.reason, 'send not approved');
  } finally {
    h.cleanup();
  }
});

test('a broken sink does not stop the queue or the other sinks', async () => {
  const h = makeHarness({ adapters: [new MockSiteAdapter({ id: 'gemini', replies: ['x'] })] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'hi' }], { correlationId: 'n-broken' });
    const broken: NoticeSink = {
      deliver() {
        throw new Error('desktop notifier is down');
      },
    };
    const good = new MemoryNoticeSink();
    const notifier = new Notifier(h.store, [broken, good]);

    assert.doesNotThrow(() => notifier.notify(notice(task.id)));
    assert.equal(good.notices.length, 1, 'the working sink still gets the notice');
    assert.equal(h.store.listEvents(task.id).filter((event) => event.type === 'NoticeSent').length, 1);
  } finally {
    h.cleanup();
  }
});

test('the router announces a parked task once, and nothing after it is resumed and completed', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['plan'] });
  const h = makeHarness({ adapters: [gemini] });
  try {
    h.approval.deny.add('gemini');
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'plan' }], { correlationId: 'n-router' });
    await h.router.pumpOnce();
    await h.router.pumpOnce(); // still parked: no second notice for the same stop

    assert.deepEqual(
      h.sink.notices.map((item) => item.kind),
      ['HUMAN_APPROVAL_REQUIRED'],
    );

    h.approval.deny.delete('gemini');
    h.router.resume(task.id, 'manager');
    const done = await h.router.pumpOnce();
    assert.equal(done?.state, 'COMPLETED');
    assert.equal(h.sink.notices.length, 1, 'completing a task adds no notice');
  } finally {
    h.cleanup();
  }
});

test('each stop gets an action and a command; sinks and the stored event carry them', async () => {
  const h = makeHarness({ adapters: [new MockSiteAdapter({ id: 'gemini', replies: ['x'] })] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'hi' }], { correlationId: 'n-action' });
    const sink = new MemoryNoticeSink();
    const notifier = new Notifier(h.store, [sink]);

    notifier.notify(notice(task.id, { kind: 'WAITING_FOR_USER', reason: 'no reply' }));
    notifier.clear(task.id);
    notifier.notify(notice(task.id, { kind: 'HUMAN_APPROVAL_REQUIRED', reason: 'not approved' }));
    notifier.clear(task.id);
    notifier.notify(notice(task.id, { kind: 'RATE_LIMITED', reason: 'limited', retryAt: '2026-12-22T11:00:00.000Z' }));

    assert.deepEqual(
      sink.notices.map((item) => [item.v, item.kind, item.action, item.command]),
      [
        [1, 'WAITING_FOR_USER', 'resume', `ops resume ${task.id}`],
        [1, 'HUMAN_APPROVAL_REQUIRED', 'approve-send', `ops resume ${task.id}`],
        [1, 'RATE_LIMITED', 'wait-retry', null],
      ],
    );
    const stored = h.store.listEvents(task.id).filter((event) => event.type === 'NoticeSent').map((event) => JSON.parse(event.payload) as Record<string, unknown>);
    assert.equal(stored[0]?.action, 'resume');
    assert.equal(stored[2]?.action, 'wait-retry');
  } finally {
    h.cleanup();
  }
});

