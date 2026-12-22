import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { makeHarness, type Harness } from './helpers/harness.js';

const T0 = new Date('2026-12-22T10:00:00.000Z');
const LEASE = 60_000;

function adapters() {
  return [
    new MockSiteAdapter({ id: 'chatgpt' }),
    new MockSiteAdapter({ id: 'gemini' }),
    new MockSiteAdapter({ id: 'arena' }),
  ];
}

async function task(h: Harness, hops: string[], correlationId: string): Promise<string> {
  const created = await h.orchestrator.createTask(
    hops.map((toAdapterId, index) => ({ toAdapterId, body: `msg ${correlationId} ${index}`, subject: 's' })),
    { correlationId },
  );
  h.router.queue.enqueue(created.id, T0);
  return created.id;
}

function claim(h: Harness, now: Date) {
  return h.router.queue.claimNext({
    now,
    owner: 'test',
    leaseMs: LEASE,
    resourcesOf: (taskId) => [...new Set(h.store.listRouteSteps(taskId).map((step) => step.toAdapterId))].sort(),
  });
}

test('two tasks on the same adapter never run at the same time', async () => {
  const h = makeHarness({ adapters: adapters() });
  try {
    const first = await task(h, ['chatgpt'], 'q-same-1');
    const second = await task(h, ['chatgpt'], 'q-same-2');

    assert.equal(claim(h, T0)?.taskId, first);
    assert.equal(claim(h, T0), null, 'chatgpt is leased by the first task');
    h.router.queue.finish(first, T0);
    assert.equal(claim(h, T0)?.taskId, second);
  } finally {
    h.cleanup();
  }
});

test('a task on another adapter is not blocked by a lease', async () => {
  const h = makeHarness({ adapters: adapters() });
  try {
    const chat = await task(h, ['chatgpt'], 'q-other-1');
    const other = await task(h, ['arena'], 'q-other-2');

    assert.equal(claim(h, T0)?.taskId, chat);
    assert.equal(claim(h, T0)?.taskId, other);
  } finally {
    h.cleanup();
  }
});

test('turn order: a parked earlier task keeps its adapters, later tasks wait behind it', async () => {
  const h = makeHarness({ adapters: adapters() });
  try {
    const first = await task(h, ['gemini', 'chatgpt'], 'q-turn-1');
    const second = await task(h, ['chatgpt'], 'q-turn-2');
    const third = await task(h, ['arena'], 'q-turn-3');

    assert.equal(claim(h, T0)?.taskId, first);
    h.router.queue.park(first, null, T0); // waiting for the manager
    assert.equal(claim(h, T0)?.taskId, third, 'arena is free, chatgpt is not');
    assert.equal(claim(h, T0), null, 'the second task still waits on chatgpt');

    h.router.queue.requeue(first, T0); // manager resumed the first task
    assert.equal(claim(h, T0)?.taskId, first, 'the resumed task keeps its turn');
    h.router.queue.finish(first, T0);
    assert.equal(claim(h, T0)?.taskId, second);
  } finally {
    h.cleanup();
  }
});

test('a delayed retry is not due before its time', async () => {
  const h = makeHarness({ adapters: adapters() });
  try {
    const id = await task(h, ['gemini'], 'q-delay');
    assert.equal(claim(h, T0)?.taskId, id);
    const retryAt = new Date(T0.getTime() + 60_000);
    h.router.queue.park(id, retryAt, T0);

    assert.equal(claim(h, new Date(T0.getTime() + 59_000)), null);
    assert.equal(claim(h, retryAt)?.taskId, id);
  } finally {
    h.cleanup();
  }
});

test('an expired lease is recovered and the task can run again', async () => {
  const h = makeHarness({ adapters: adapters() });
  try {
    const id = await task(h, ['chatgpt'], 'q-expire');
    assert.equal(claim(h, T0)?.taskId, id);

    const later = new Date(T0.getTime() + LEASE + 1);
    assert.deepEqual(h.router.queue.recoverExpired(later), [id]);
    assert.equal(h.store.leaseList().length, 0);
    assert.equal(claim(h, later)?.taskId, id);
  } finally {
    h.cleanup();
  }
});

test('a lease that has not expired is not recovered', async () => {
  const h = makeHarness({ adapters: adapters() });
  try {
    const id = await task(h, ['chatgpt'], 'q-live');
    assert.equal(claim(h, T0)?.taskId, id);
    assert.deepEqual(h.router.queue.recoverExpired(new Date(T0.getTime() + 1_000)), []);
    assert.equal(h.router.queue.get(id)?.status, 'running');
  } finally {
    h.cleanup();
  }
});

test('enqueue is idempotent', async () => {
  const h = makeHarness({ adapters: adapters() });
  try {
    const id = await task(h, ['chatgpt'], 'q-idem');
    assert.equal(h.router.queue.enqueue(id, T0), false);
    assert.equal(h.router.queue.list().length, 1);
  } finally {
    h.cleanup();
  }
});
