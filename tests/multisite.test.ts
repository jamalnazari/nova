import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ArenaAdapter } from '../src/adapters/arena/arena-adapter.js';
import { ChatGptAdapter } from '../src/adapters/chatgpt/chatgpt-adapter.js';
import { GeminiAdapter } from '../src/adapters/gemini/gemini-adapter.js';
import type { SiteAdapter } from '../src/core/contracts.js';
import { buildHealthReport } from '../src/core/health.js';
import { buildMetrics } from '../src/core/metrics.js';
import { buildTimeline, formatTimeline } from '../src/core/timeline.js';
import { FakeSitesBrowser } from './fixtures/fake-sites.js';
import { closeQuietly, makeHarness } from './helpers/harness.js';

/**
 * The first multi-site workflow (Commit 6). Three real site adapters (Gemini,
 * ChatGPT, Arena) run on one browser with three tabs. Router, Queue, Contracts,
 * Timeline and Replay all take part, and the Core is not changed for it.
 *
 *   1. Gemini   plan                 refused 3 times (rate limit) -> queued retry
 *   2. ChatGPT  review               manager refuses, then approves; reply comes late
 *   3. Arena    summary              feedback panel opens after the answer
 *   4. Gemini   title                (Gemini's answer is kept, not sent again)
 *   5. Arena    publish              panel blocks the write -> Keep working -> sent
 *
 * The process restarts while ChatGPT's reply is pending. The resumed run reads
 * that reply and never sends the ChatGPT message again.
 */

const FAST = { sendEnableMs: 200, sendVerifyMs: 60, recoverMs: 300, pollMs: 5 };

function freshAdapters(): SiteAdapter[] {
  return [new GeminiAdapter({ timeouts: FAST }), new ChatGptAdapter({ timeouts: FAST }), new ArenaAdapter({ timeouts: FAST })];
}

const PLAN = 'Plan the release notes for Nova v0.1.';
const PLAN_REPLY = 'Plan: ship the release notes in three parts.';
const REVIEW_REPLY = 'Review: the plan is sound.';
const SUMMARY_REPLY = 'Summary: all three agree.';
const TITLE_REPLY = 'Title: Release notes v0.1';
const PUBLISHED_REPLY = 'Published: done.';

test('multi-site: one workflow across Gemini, ChatGPT and Arena, with a restart and no duplicate sends', async () => {
  const browser = new FakeSitesBrowser({
    gemini: { replies: [PLAN_REPLY, TITLE_REPLY], rateLimitTimes: 3 },
    chatgpt: { replies: [REVIEW_REPLY], mode: 'silent' },
    arena: { replies: [SUMMARY_REPLY, PUBLISHED_REPLY], feedbackPanel: true },
  });
  const h = makeHarness({ adapters: freshAdapters(), browser, readReplyTimeoutMs: 300 });
  try {
    h.approval.deny.add('chatgpt');
    const task = await h.router.submit(
      [
        { toAdapterId: 'gemini', body: PLAN },
        { toAdapterId: 'chatgpt', body: 'Review this plan: {{prev}}' },
        { toAdapterId: 'arena', body: 'Summarise the review: {{prev}}' },
        { toAdapterId: 'gemini', body: 'Give a title for: {{prev}}' },
        { toAdapterId: 'arena', body: 'Publish this title: {{prev}}' },
      ],
      { correlationId: 'multisite-1' },
    );

    // Pump 1: Gemini refuses three times -> the queue retries later.
    const first = await h.router.pumpOnce();
    assert.equal(first?.pause?.kind, 'RATE_LIMITED');
    assert.equal(browser.refused('gemini'), 3);
    assert.equal(browser.accepted('gemini'), 0);

    // Pump 2 (a minute later): Gemini accepts; ChatGPT waits for the manager.
    h.clock.advance(60_000);
    // The site's rate limit has passed by now. Its notice would otherwise block the
    // write (Commit 15 addendum: a visible RATE_LIMITED status pauses before writing).
    browser.clearRateLimitNotice('gemini');
    const second = await h.router.pumpOnce();
    assert.equal(second?.pause?.kind, 'HUMAN_APPROVAL_REQUIRED');
    assert.equal(browser.accepted('gemini'), 1);
    assert.deepEqual(browser.transcript('chatgpt'), [], 'nothing typed into ChatGPT without approval');

    // Pump 3: approved. ChatGPT sends, but its reply has not arrived yet.
    h.approval.deny.delete('chatgpt');
    h.router.resume(task.id, 'manager');
    const third = await h.router.pumpOnce();
    assert.equal(third?.pause?.kind, 'WAITING_FOR_USER');
    assert.equal(browser.accepted('chatgpt'), 1);

    // Restart while the reply is pending. The new process has new adapters.
    const afterRestart = freshAdapters();
    const restarted = h.restart(afterRestart, { owner: 'after-restart' });
    browser.answer('chatgpt'); // the reply arrives now
    restarted.router.resume(task.id, 'manager');
    const last = await restarted.router.pumpOnce();

    assert.equal(last?.state, 'COMPLETED', restarted.router.taskStatus(task.id).error ?? 'no error');
    assert.equal(browser.accepted('chatgpt'), 1, 'ChatGPT received the message exactly once');

    // What each site actually received, in order.
    assert.deepEqual(browser.transcript('gemini'), [PLAN, `Give a title for: ${SUMMARY_REPLY}`]);
    assert.deepEqual(browser.transcript('chatgpt'), [`Review this plan: ${PLAN_REPLY}`]);
    assert.deepEqual(browser.transcript('arena'), [`Summarise the review: ${REVIEW_REPLY}`, `Publish this title: ${TITLE_REPLY}`]);
    assert.deepEqual(browser.answers('gemini'), [PLAN_REPLY, TITLE_REPLY]);

    // Every hop is stored once, with its own status.
    const status = restarted.router.taskStatus(task.id);
    assert.equal(status.state, 'COMPLETED');
    assert.deepEqual(
      status.messages.map((message) => [message.toId, message.status]),
      [
        ['gemini', 'received'],
        ['chatgpt', 'received'],
        ['arena', 'received'],
        ['gemini', 'received'],
        ['arena', 'received'],
      ],
    );

    // Timeline: one send per hop, the two skipped re-walks, two manual resumes.
    const entries = buildTimeline(restarted.store, task.id);
    const types = entries.map((entry) => entry.type);
    assert.equal(types.filter((type) => type === 'MessageSent').length, 5);
    assert.equal(types.filter((type) => type === 'ReplyReceived').length, 5);
    assert.equal(types.filter((type) => type === 'TaskParked').length, 3, 'rate limit, approval, no reply');
    assert.equal(types.filter((type) => type === 'TaskResumed').length, 2);
    assert.equal(types.filter((type) => type === 'MessageSkipped').length, 2, 'gemini plan was skipped on each re-walk');
    assert.equal(types.at(-1), 'TaskCompleted');

    // Message text never reaches the timeline or the status report.
    const rendered = formatTimeline(entries) + JSON.stringify(status);
    assert.equal(rendered.includes(PLAN), false);
    assert.equal(rendered.includes(REVIEW_REPLY), false);

    // The sent-but-unanswered ChatGPT hop was read after the restart, not sent again.
    assert.equal(
      types.filter((type) => type === 'MessageSent').length,
      5,
      'no fifth or sixth send after the restart',
    );

    // The last hop left Arena's feedback panel open. That is expected, so health stays ok.
    assert.equal(browser.panelOpen('arena'), true);
    const health = await buildHealthReport(restarted.store, afterRestart, new Date());
    assert.equal(health.ok, true);
    assert.deepEqual(
      health.adapters.map((item) => [item.adapterId, item.ready, item.panelOpen]),
      [
        ['gemini', true, false],
        ['chatgpt', true, false],
        ['arena', true, true],
      ],
    );

    // Notices: each stop once, with what the manager should do.
    assert.deepEqual(
      h.sink.notices.map((notice) => [notice.kind, notice.action]),
      [
        ['RATE_LIMITED', 'wait-retry'],
        ['HUMAN_APPROVAL_REQUIRED', 'approve-send'],
        ['WAITING_FOR_USER', 'resume'],
      ],
    );

    // Metrics: one received message per hop, by site.
    const metrics = buildMetrics(restarted.store);
    assert.deepEqual(metrics.messages, [
      { toId: 'arena', status: 'received', count: 2 },
      { toId: 'chatgpt', status: 'received', count: 1 },
      { toId: 'gemini', status: 'received', count: 2 },
    ]);
  } finally {
    closeQuietly(h.store);
    h.cleanup();
  }
});
