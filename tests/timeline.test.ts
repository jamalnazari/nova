import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { buildTimeline, formatTimeline } from '../src/core/timeline.js';
import { makeHarness } from './helpers/harness.js';

const MARKER = 'SECRET-BODY-MARKER-9931';

test('the timeline lists every step of a task in order, with state changes and queue decisions', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['plan'] });
  const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['review'] });
  const h = makeHarness({ adapters: [gemini, chatgpt] });
  try {
    const task = await h.router.submit(
      [
        { toAdapterId: 'gemini', body: `plan ${MARKER}` },
        { toAdapterId: 'chatgpt', body: 'review: {{prev}}' },
      ],
      { correlationId: 'tl-1' },
    );
    await h.router.pumpOnce();

    const entries = buildTimeline(h.store, task.id);
    const types = entries.map((entry) => entry.type);
    assert.equal(types[0], 'TaskCreated');
    assert.ok(types.includes('TaskQueued'));
    assert.ok(types.includes('TaskLeased'));
    assert.equal(types.at(-1), 'TaskCompleted');

    const order = ['MessageQueued', 'MessageSent', 'ReplyReceived', 'RouteCompleted', 'TaskCompleted'];
    const positions = order.map((type) => types.lastIndexOf(type));
    assert.ok(positions.every((position) => position >= 0));
    assert.deepEqual([...positions].sort((a, b) => a - b), positions);

    const states = entries.filter((entry) => entry.type === 'TaskStateChanged').map((entry) => entry.summary);
    assert.deepEqual(states, ['CREATED -> RUNNING', 'RUNNING -> COMPLETED']);

    const steps = entries.filter((entry) => entry.type === 'MessageSent').map((entry) => entry.step);
    assert.deepEqual(steps, [0, 1]);
  } finally {
    h.cleanup();
  }
});

test('the timeline and its text never contain message text', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['plan'] });
  const h = makeHarness({ adapters: [gemini] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: `secret ${MARKER}` }], { correlationId: 'tl-2' });
    await h.router.pumpOnce();

    const text = formatTimeline(buildTimeline(h.store, task.id));
    assert.equal(text.includes(MARKER), false);
    assert.equal(JSON.stringify(h.store.listEvents(task.id)).includes(MARKER), false);
    assert.equal(text.split('\n').length, buildTimeline(h.store, task.id).length);
  } finally {
    h.cleanup();
  }
});

test('a paused task shows its pause kind and the retry time', async () => {
  const gemini = new MockSiteAdapter({
    id: 'gemini',
    replies: ['plan'],
    failOn: { method: 'send', times: 3, kind: 'rateLimited' },
  });
  const h = makeHarness({ adapters: [gemini] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'wait' }], { correlationId: 'tl-3' });
    await h.router.pumpOnce();
    const text = formatTimeline(buildTimeline(h.store, task.id));
    assert.match(text, /TaskParked\s+parked \(RATE_LIMITED\), retry /);
    assert.match(text, /NoticeSent\s+notice RATE_LIMITED/);
  } finally {
    h.cleanup();
  }
});
