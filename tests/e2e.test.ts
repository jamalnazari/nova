import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ChatGptAdapter } from '../src/adapters/chatgpt/chatgpt-adapter.js';
import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { buildTimeline } from '../src/core/timeline.js';
import { FakeChatGptBrowser } from './fixtures/fake-chatgpt.js';
import { closeQuietly, makeHarness } from './helpers/harness.js';

/**
 * End-to-end (Commit 5). One three-hop relay, Gemini (mock, rate limited) ->
 * ChatGPT (fixture page, approval refused at first) -> Arena (mock, no reply at
 * first). Every stop kind happens, the process restarts in the middle, and the
 * relay still finishes with each send made exactly once.
 */
test('E2E: a relay with every stop kind, a restart in the middle, and no duplicate sends', async () => {
  const gemini = new MockSiteAdapter({
    id: 'gemini',
    replies: ['gemini plan'],
    failOn: { method: 'send', times: 3, kind: 'rateLimited' }, // exhausts maxAttempts once
  });
  const browser = new FakeChatGptBrowser({ replies: ['chatgpt review'] });
  const chatgpt = new ChatGptAdapter({ timeouts: { sendEnableMs: 200, sendVerifyMs: 50, recoverMs: 200, pollMs: 5 } });
  const arena = new MockSiteAdapter({
    id: 'arena',
    replies: ['arena final'],
    failOn: { method: 'readLastReply', times: 3, kind: 'transient' }, // no reply for one run
  });

  const h = makeHarness({ adapters: [gemini, chatgpt, arena], browser });
  try {
    const task = await h.router.submit(
      [
        { toAdapterId: 'gemini', body: 'Plan the release notes.' },
        { toAdapterId: 'chatgpt', body: 'Review this plan: {{prev}}' },
        { toAdapterId: 'arena', body: 'Summarise the review: {{prev}}' },
      ],
      { correlationId: 'e2e-relay' },
    );

    // 1. Gemini is rate limited: the queue schedules the retry (no approval asked again).
    const first = await h.router.pumpOnce();
    assert.equal(first?.pause?.kind, 'RATE_LIMITED');
    assert.equal(first?.queued, 'retry-scheduled');
    assert.equal(await h.router.pumpOnce(), null, 'the retry is not due yet');

    // 2. The retry is due. Gemini answers; ChatGPT is refused by the manager.
    h.clock.advance(60_000);
    h.approval.deny.add('chatgpt');
    const second = await h.router.pumpOnce();
    assert.equal(second?.pause?.kind, 'HUMAN_APPROVAL_REQUIRED');
    assert.equal(browser.clicks, 0, 'nothing was typed into ChatGPT without approval');

    // 3. The manager approves ChatGPT. Arena then gets no reply: the task waits.
    h.approval.deny.delete('chatgpt');
    h.router.resume(task.id, 'manager');
    const third = await h.router.pumpOnce();
    assert.equal(third?.pause?.kind, 'WAITING_FOR_USER');
    assert.equal(browser.clicks, 1);

    // 4. Restart: the new process resumes from the last valid point.
    const restarted = h.restart([gemini, chatgpt, arena], { owner: 'after-restart' });
    restarted.router.resume(task.id, 'manager');
    const last = await restarted.router.pumpOnce();

    assert.equal(last?.state, 'COMPLETED');
    assert.equal(gemini.countCalls('send'), 4, 'three refused, one accepted');
    assert.equal(browser.clicks, 1, 'ChatGPT received the message once');
    assert.deepEqual(browser.userTurns(), ['Review this plan: gemini plan']);
    assert.equal(arena.countCalls('send'), 1, 'Arena received the message once');
    assert.equal(arena.drafts.at(-1), 'Summarise the review: chatgpt review');

    // Notices: each stop kind once, in order.
    assert.deepEqual(
      h.sink.notices.map((notice) => notice.kind),
      ['RATE_LIMITED', 'HUMAN_APPROVAL_REQUIRED', 'WAITING_FOR_USER'],
    );

    // Queue and leases are clean.
    assert.equal(restarted.router.queue.get(task.id)?.status, 'done');
    assert.equal(restarted.store.leaseList().length, 0);

    // Timeline: every stop, every resume, the end.
    const entries = buildTimeline(restarted.store, task.id);
    const types = entries.map((entry) => entry.type);
    assert.equal(types.filter((type) => type === 'TaskParked').length, 3);
    assert.equal(types.filter((type) => type === 'TaskResumed').length, 2);
    assert.equal(types.at(-1), 'TaskCompleted');
    assert.equal(types.filter((type) => type === 'MessageSent').length, 3, 'one MessageSent per hop');
    // Each resume walks the route again; hops already delivered are skipped, not re-sent.
    const skipped = entries.filter((entry) => entry.type === 'MessageSkipped').map((entry) => entry.summary);
    assert.deepEqual(skipped, [
      'skipped -> gemini (already-received)',
      'skipped -> gemini (already-received)',
      'skipped -> chatgpt (already-received)',
    ]);
  } finally {
    closeQuietly(h.store);
    h.cleanup();
  }
});
