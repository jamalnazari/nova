import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ChatGptAdapter } from '../src/adapters/chatgpt/chatgpt-adapter.js';
import { EitaaWebAdapter } from '../src/adapters/eitaa-web/eitaa-web-adapter.js';
import { GeminiAdapter } from '../src/adapters/gemini/gemini-adapter.js';
import { RubikaWebAdapter } from '../src/adapters/rubika-web/rubika-web-adapter.js';
import { TelegramWebAdapter } from '../src/adapters/telegram-web/telegram-web-adapter.js';
import type { SiteAdapter } from '../src/core/contracts.js';
import { RouteValidationError } from '../src/core/router.js';
import { buildHealthReport } from '../src/core/health.js';
import { buildMetrics } from '../src/core/metrics.js';
import { buildTimeline, formatTimeline } from '../src/core/timeline.js';
import { FIXTURE_CHAT_TITLE, FakeSitesBrowser } from './fixtures/fake-sites.js';
import { approvalPort } from './helpers/send-approval.js';
import { closeQuietly, makeHarness } from './helpers/harness.js';

/**
 * Multi-site workflow with the three messengers (Commit 10). Six adapters run
 * on one browser: the three AI chats and the three messengers. The Core is not
 * changed for it. Router, Queue, Orchestrator, Approval, Timeline, Health and
 * Metrics all take part.
 *
 *   1. ChatGPT    draft a notice                 -> reply
 *   2. Telegram   post it to the group           manager approves after a pause
 *   3. Rubika     summarise the reply            signed out -> WAITING, manager logs in
 *   4. Eitaa      translate the summary
 *   5. Gemini     title
 *
 * The process restarts while Rubika waits for the login. Telegram's message
 * is sent once, and the resumed run never posts it again.
 */

const FAST = { sendEnableMs: 200, sendVerifyMs: 60, recoverMs: 300, pollMs: 5 };

function freshAdapters(): SiteAdapter[] {
  return [
    new ChatGptAdapter({ timeouts: FAST }),
    new TelegramWebAdapter({ timeouts: FAST, targetLabel: FIXTURE_CHAT_TITLE, sendApproval: approvalPort(true) }),
    new RubikaWebAdapter({ timeouts: FAST, targetLabel: FIXTURE_CHAT_TITLE, sendApproval: approvalPort(true) }),
    new EitaaWebAdapter({ timeouts: FAST, targetLabel: FIXTURE_CHAT_TITLE, sendApproval: approvalPort(true) }),
    new GeminiAdapter({ timeouts: FAST }),
  ];
}

const DRAFT = 'Draft a short notice for the group.';
const NOTICE_REPLY = 'Notice: the release is out.';
const POSTED_REPLY = 'Posted. Thanks!';
const SUMMARY_REPLY = 'Summary: the group is happy.';
const TRANSLATED_REPLY = 'ترجمه: گروه خوشحال است.';
const TITLE_REPLY = 'Title: Release day';

test('multi-site with messengers: six adapters, one approval, one login, one restart, and no duplicate posts', async () => {
  const browser = new FakeSitesBrowser({
    chatgpt: { replies: [NOTICE_REPLY] },
    'telegram-web': { replies: [POSTED_REPLY] },
    'rubika-web': { replies: [SUMMARY_REPLY], signedOut: true },
    'eitaa-web': { replies: [TRANSLATED_REPLY] },
    gemini: { replies: [TITLE_REPLY] },
  });
  const h = makeHarness({ adapters: freshAdapters(), browser, readReplyTimeoutMs: 300 });
  try {
    h.approval.deny.add('telegram-web');
    const task = await h.router.submit(
      [
        { toAdapterId: 'chatgpt', body: DRAFT },
        { toAdapterId: 'telegram-web', body: 'Post this to the group: {{prev}}' },
        { toAdapterId: 'rubika-web', body: 'Summarise the group reply: {{prev}}' },
        { toAdapterId: 'eitaa-web', body: 'Translate this summary: {{prev}}' },
        { toAdapterId: 'gemini', body: 'Give a title for: {{prev}}' },
      ],
      { correlationId: 'messengers-1' },
    );

    // Pump 1: ChatGPT sends; Telegram waits for the manager's approval.
    const first = await h.router.pumpOnce();
    assert.equal(first?.pause?.kind, 'HUMAN_APPROVAL_REQUIRED');
    assert.equal(browser.accepted('chatgpt'), 1);
    assert.deepEqual(browser.transcript('telegram-web'), [], 'nothing posted without approval');

    // Pump 2: approved. Telegram posts once; Rubika is signed out, so the task waits.
    h.approval.deny.delete('telegram-web');
    h.router.resume(task.id, 'manager');
    const second = await h.router.pumpOnce();
    assert.equal(second?.pause?.kind, 'WAITING_FOR_USER');
    // The Orchestrator's sign-in gate reports the state (Commit 15 addendum), before the write.
    assert.match(second?.pause?.reason ?? '', /sign-in page\. Log in yourself/);
    assert.equal(browser.accepted('telegram-web'), 1);
    assert.equal(browser.accepted('rubika-web'), 0, 'nothing typed into a sign-in page');

    // Restart while Rubika waits. The new process has new adapters.
    const afterRestart = freshAdapters();
    const restarted = h.restart(afterRestart, { owner: 'after-restart' });

    // The manager logs in on Rubika, then resumes. Nova never logs in itself.
    browser.setSignedOut('rubika-web', false);
    restarted.router.resume(task.id, 'manager');
    const last = await restarted.router.pumpOnce();
    assert.equal(last?.state, 'COMPLETED', restarted.router.taskStatus(task.id).error ?? 'no error');

    // What each site actually received, in order, each message once.
    assert.deepEqual(browser.transcript('chatgpt'), [DRAFT]);
    assert.deepEqual(browser.transcript('telegram-web'), [`Post this to the group: ${NOTICE_REPLY}`]);
    assert.deepEqual(browser.transcript('rubika-web'), [`Summarise the group reply: ${POSTED_REPLY}`]);
    assert.deepEqual(browser.transcript('eitaa-web'), [`Translate this summary: ${SUMMARY_REPLY}`]);
    assert.deepEqual(browser.transcript('gemini'), [`Give a title for: ${TRANSLATED_REPLY}`]);
    for (const site of ['chatgpt', 'telegram-web', 'rubika-web', 'eitaa-web', 'gemini'] as const) {
      assert.equal(browser.accepted(site), 1, `${site} received exactly one message`);
    }

    // Every hop stored once, with its own status.
    const status = restarted.router.taskStatus(task.id);
    assert.deepEqual(
      status.messages.map((message) => [message.toId, message.status]),
      [
        ['chatgpt', 'received'],
        ['telegram-web', 'received'],
        ['rubika-web', 'received'],
        ['eitaa-web', 'received'],
        ['gemini', 'received'],
      ],
    );

    // Timeline: one send per hop, two pauses (approval, login), two resumes.
    const entries = buildTimeline(restarted.store, task.id);
    const types = entries.map((entry) => entry.type);
    assert.equal(types.filter((type) => type === 'MessageSent').length, 5);
    assert.equal(types.filter((type) => type === 'ReplyReceived').length, 5);
    assert.equal(types.filter((type) => type === 'TaskParked').length, 2, 'approval and login');
    assert.equal(types.filter((type) => type === 'TaskResumed').length, 2);
    assert.equal(types.at(-1), 'TaskCompleted');

    // Message text never reaches the timeline or the status report.
    const rendered = formatTimeline(entries) + JSON.stringify(status);
    assert.equal(rendered.includes(NOTICE_REPLY), false);
    assert.equal(rendered.includes(TRANSLATED_REPLY), false);

    // Notices: each stop once, with what the manager should do.
    assert.deepEqual(
      h.sink.notices.map((notice) => [notice.kind, notice.action]),
      [
        ['HUMAN_APPROVAL_REQUIRED', 'approve-send'],
        ['WAITING_FOR_USER', 'resume'],
      ],
    );

    // Health: every adapter is ready once the manager has logged in.
    const health = await buildHealthReport(restarted.store, afterRestart, new Date());
    assert.equal(health.ok, true);
    const readiness = Object.fromEntries(health.adapters.map((item) => [item.adapterId, item.ready]));
    assert.equal(readiness['telegram-web'], true);
    assert.equal(readiness['rubika-web'], true);
    assert.equal(readiness['eitaa-web'], true);

    // Metrics: one received message per hop, by site.
    const metrics = buildMetrics(restarted.store);
    assert.deepEqual(
      metrics.messages.map((row) => [row.toId, row.count]),
      [
        ['chatgpt', 1],
        ['eitaa-web', 1],
        ['gemini', 1],
        ['rubika-web', 1],
        ['telegram-web', 1],
      ],
    );
  } finally {
    closeQuietly(h.store);
    h.cleanup();
  }
});

test('the router accepts the messenger ids and refuses an unknown one, so routes name adapters by id only', async () => {
  const h = makeHarness({ adapters: freshAdapters(), browser: new FakeSitesBrowser({}) });
  try {
    await h.router.submit([{ toAdapterId: 'telegram-web', body: 'hello' }]);
    await h.router.submit([{ toAdapterId: 'rubika-web', body: 'hello' }]);
    await h.router.submit([{ toAdapterId: 'eitaa-web', body: 'hello' }]);
    await assert.rejects(
      h.router.submit([{ toAdapterId: 'whatsapp-web', body: 'hello' }]),
      RouteValidationError,
    );
  } finally {
    closeQuietly(h.store);
    h.cleanup();
  }
});

test('adding the three messengers needed no Core change: no Core file names them', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const coreDir = join(here, '..', '..', 'src', 'core');
  const names = ['telegram-web', 'rubika-web', 'eitaa-web', 'TelegramWeb', 'RubikaWeb', 'EitaaWeb'];
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (full.endsWith('.ts')) {
        const content = readFileSync(full, 'utf8');
        if (names.some((name) => content.includes(name))) {
          offenders.push(full);
        }
      }
    }
  };
  walk(coreDir);
  assert.deepEqual(offenders, []);
});

test('the messengers and the AI chats are all in one browser, each on its own tab', async () => {
  const browser = new FakeSitesBrowser({});
  const tabs = await browser.listTabs();
  const ids = tabs.map((tab) => tab.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 6);
});
