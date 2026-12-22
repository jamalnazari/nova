/**
 * Commit 15 addendum: the Orchestrator's operational gate (before every write and send).
 * Mock adapters for the status branches; the Arena fixture for the end-to-end paths.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ArenaAdapter } from '../src/adapters/arena/arena-adapter.js';
import type { OperationalStatus } from '../src/core/contracts.js';
import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { HumanInterventionRequiredError } from '../src/core/errors.js';
import { makeHarness } from './helpers/harness.js';
import { FakeSitesBrowser } from './fixtures/fake-sites.js';

const FAST = { sendEnableMs: 150, sendVerifyMs: 60, recoverMs: 200, pollMs: 5 };

/**
 * A mock whose status can change: `recoverTo` is the status after a successful
 * recover(); `armAfterWrite` switches the status once, right after the first write.
 */
class ScriptedSite extends MockSiteAdapter {
  recoverTo: OperationalStatus | null = 'READY';
  recoverFails = false;
  private armed: OperationalStatus | null = null;

  arm(status: OperationalStatus): void {
    this.armed = status;
  }

  override async write(text: string): Promise<void> {
    await super.write(text);
    if (this.armed !== null) {
      this.setOperationalStatus(this.armed);
      this.armed = null;
    }
  }

  override async recover(): Promise<void> {
    await super.recover();
    if (this.recoverFails) {
      throw new HumanInterventionRequiredError('a panel is blocking the page', this.id);
    }
    if (this.recoverTo !== null) {
      this.setOperationalStatus(this.recoverTo);
    }
  }

  count(method: string): number {
    return this.calls.filter((call) => call.method === method).length;
  }
}

function pausedWith(router: ReturnType<typeof makeHarness>['router'], taskId: string) {
  return router.taskStatus(taskId).stop;
}

// --------------------------------------------------------- status -> pause

test('gate: a sign-in page stops the hop before anything is typed', async () => {
  const site = new ScriptedSite({ id: 'gate-a', ready: true, operationalStatus: 'NEEDS_LOGIN' });
  const h = makeHarness({ adapters: [site], readReplyTimeoutMs: 50 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gate-a', body: 'hello' }], { correlationId: 'gate-a' });
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.match(pausedWith(h.router, task.id)?.reason ?? '', /sign-in page/);
    assert.equal(site.count('write'), 0);
    assert.equal(site.count('send'), 0);
    assert.equal(site.count('recover'), 0, 'a sign-in page is not something recover() can fix');
  } finally {
    h.cleanup();
  }
});

test('gate: a page that changed stops for recalibration, and nothing is typed', async () => {
  const site = new ScriptedSite({ id: 'gate-b', ready: true, operationalStatus: 'DOM_CHANGED' });
  const h = makeHarness({ adapters: [site], readReplyTimeoutMs: 50 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gate-b', body: 'hello' }], { correlationId: 'gate-b' });
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.match(pausedWith(h.router, task.id)?.reason ?? '', /recalibrate/);
    assert.equal(site.count('write'), 0);
  } finally {
    h.cleanup();
  }
});

test('gate: a rate-limit status pauses as RATE_LIMITED with a retry time, and writes nothing', async () => {
  const site = new ScriptedSite({ id: 'gate-c', ready: true, operationalStatus: 'RATE_LIMITED' });
  const h = makeHarness({ adapters: [site], readReplyTimeoutMs: 50, rateLimitRetryMs: 30_000 });
  try {
    await h.router.submit([{ toAdapterId: 'gate-c', body: 'hello' }], { correlationId: 'gate-c' });
    const first = await h.router.pumpOnce();
    assert.equal(first?.pause?.kind, 'RATE_LIMITED');
    assert.ok((first?.pause?.retryAfterMs ?? 0) >= 30_000);
    assert.equal(site.count('write'), 0);
  } finally {
    h.cleanup();
  }
});

// ------------------------------------------------------ recovery before a write

test('gate: a limit is recovered once, then the hop stops; nothing is typed or sent, and no approval is asked', async () => {
  const site = new ScriptedSite({ id: 'gate-d', ready: true, operationalStatus: 'LIMIT_REACHED' });
  const h = makeHarness({ adapters: [site], readReplyTimeoutMs: 50 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gate-d', body: 'hello' }], { correlationId: 'gate-d' });
    await h.router.drain();
    // Commit 16: the recovery ends the hop. No write, no send, no approval question in this hop.
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.match(pausedWith(h.router, task.id)?.reason ?? '', /recovered from LIMIT_REACHED\. Nothing was typed/);
    assert.equal(site.count('recover'), 1);
    assert.equal(site.count('write'), 0);
    assert.equal(site.count('send'), 0);
    assert.equal(h.approval.asked, 0, 'no approval question during the recovery hop');

    // The manager resumes: the gate is READY, the approval is asked once, then the send.
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'COMPLETED');
    assert.equal(h.approval.asked, 1, 'asked once, on the resume');
    assert.equal(site.count('write'), 1);
    assert.equal(site.count('send'), 1);
  } finally {
    h.cleanup();
  }
});

test('gate: a limit that recovery does not clear waits for the manager', async () => {
  const site = new ScriptedSite({ id: 'gate-e', ready: true, operationalStatus: 'LIMIT_REACHED' });
  site.recoverTo = null;
  const h = makeHarness({ adapters: [site], readReplyTimeoutMs: 50 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gate-e', body: 'hello' }], { correlationId: 'gate-e' });
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.match(pausedWith(h.router, task.id)?.reason ?? '', /still LIMIT_REACHED after recovery/);
    assert.equal(site.count('write'), 0);
  } finally {
    h.cleanup();
  }
});

test('gate: a failed recovery waits for the manager; it is not a task failure', async () => {
  const site = new ScriptedSite({ id: 'gate-f', ready: true, operationalStatus: 'LIMIT_REACHED' });
  site.recoverFails = true;
  const h = makeHarness({ adapters: [site], readReplyTimeoutMs: 50 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gate-f', body: 'hello' }], { correlationId: 'gate-f' });
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.match(pausedWith(h.router, task.id)?.reason ?? '', /recovery from LIMIT_REACHED failed/);
    assert.equal(site.count('write'), 0);
  } finally {
    h.cleanup();
  }
});

// ------------------------------------------- recovery between write and send

test('gate: a recovery before the send keeps the draft; the send waits for the resume and a new approval', async () => {
  // The status is READY when the write starts, then a limit appears right after the
  // text is typed. The gate runs before the send, recovers, and must not send in the same hop.
  const site = new ScriptedSite({ id: 'gate-g', ready: true, operationalStatus: 'READY' });
  site.arm('LIMIT_REACHED');
  const h = makeHarness({ adapters: [site], draftMode: true, readReplyTimeoutMs: 50 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gate-g', body: 'Draft text.' }], { correlationId: 'gate-g' });
    await h.router.drain();
    const first = h.router.taskStatus(task.id);
    assert.equal(first.state, 'WAITING_FOR_USER');
    assert.match(first.stop?.reason ?? '', /recovered from LIMIT_REACHED\. The draft is kept and nothing was clicked/);
    assert.equal(site.count('send'), 0, 'nothing was clicked');
    const draft = first.messages[0];
    assert.equal(draft?.status, 'draft', 'the message is still a draft, not sent');

    // The stop spent the approval, so the manager's approval is needed now.
    h.router.approveSend(draft?.messageId ?? '', 'manager');
    assert.throws(() => h.router.approveSend(draft?.messageId ?? '', 'manager'), /already has an unused send approval/);

    // Resume: the text is written again, then sent once with the approval.
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'COMPLETED');
    assert.equal(site.count('send'), 1, 'sent once, after resume');
  } finally {
    h.cleanup();
  }
});

test('gate (Draft Mode): an approval given before a recovery is spent; the resume needs a new one', async () => {
  const site = new ScriptedSite({ id: 'gate-h', ready: true, operationalStatus: 'READY' });
  const h = makeHarness({ adapters: [site], draftMode: true, readReplyTimeoutMs: 50 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gate-h', body: 'Draft this.' }], { correlationId: 'gate-h' });
    await h.router.drain();
    // The draft is written and waits for the manager.
    const draft = h.router.taskStatus(task.id).messages[0];
    assert.equal(draft?.status, 'draft');
    h.router.approveSend(draft?.messageId ?? '', 'manager');

    // Before the resume the page shows a limit. The gate stops the write, and the approval is spent.
    site.setOperationalStatus('LIMIT_REACHED');
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.match(h.router.taskStatus(task.id).stop?.reason ?? '', /Nothing was typed/);
    assert.equal(site.count('send'), 0);

    // The page is READY again: the write runs, but the send needs a new draft approval.
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(site.count('send'), 0, 'the old approval does not carry over');
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.match(h.router.taskStatus(task.id).stop?.reason ?? '', /approve the send/);

    h.router.approveSend(draft?.messageId ?? '', 'manager');
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'COMPLETED');
    assert.equal(site.count('send'), 1);
  } finally {
    h.cleanup();
  }
});

test('gate (no Draft Mode): a recovery after the send question asks again on the resume', async () => {
  // The send question is answered before the write; the page then changes, so the send gate recovers.
  const site = new ScriptedSite({ id: 'gate-i', ready: true, operationalStatus: 'READY' });
  site.arm('LIMIT_REACHED');
  const h = makeHarness({ adapters: [site], readReplyTimeoutMs: 50 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gate-i', body: 'hello' }], { correlationId: 'gate-i' });
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.equal(h.approval.asked, 1, 'the question was asked once, before the write');
    assert.equal(site.count('send'), 0);

    // The old answer does not carry over: the resume asks again, and only then sends.
    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.approval.asked, 2, 'asked again on the resume');
    assert.equal(h.router.taskStatus(task.id).state, 'COMPLETED');
    assert.equal(site.count('send'), 1);
  } finally {
    h.cleanup();
  }
});

// ------------------------------------------------- Arena fixture, end to end

test('gate (Arena fixture): a limit screen is recovered, the hop stops, and the resume sends the message', async () => {
  const fake = new FakeSitesBrowser({ arena: { replies: ['Got it.'] } });
  fake.showRecovery('arena', 'limit');
  const h = makeHarness({ adapters: [new ArenaAdapter({ timeouts: FAST })], browser: fake, readReplyTimeoutMs: 300 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'arena', body: 'Summarise this.' }], { correlationId: 'arena-limit' });
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.equal(fake.recoveryClicks('arena').continue, 1);
    assert.equal(fake.accepted('arena'), 0, 'nothing sent in the recovery hop');
    assert.deepEqual(fake.transcript('arena'), []);

    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'COMPLETED');
    assert.equal(fake.accepted('arena'), 1);
    assert.deepEqual(fake.transcript('arena'), ['Summarise this.']);
  } finally {
    h.cleanup();
  }
});

test('gate (Arena fixture): a reconnect screen with no permission for a new chat types nothing and waits', async () => {
  const fake = new FakeSitesBrowser({ arena: { replies: ['Got it.'] } });
  fake.showRecovery('arena', 'reconnect', { newChat: true });
  fake.mutate('arena', (doc) => {
    for (const button of Array.from(doc.querySelectorAll('button'))) {
      if (button.textContent === 'Reconnect') {
        button.remove();
      }
    }
  });
  const h = makeHarness({ adapters: [new ArenaAdapter({ timeouts: FAST })], browser: fake, readReplyTimeoutMs: 300 });
  try {
    const task = await h.router.submit([{ toAdapterId: 'arena', body: 'Summarise this.' }], { correlationId: 'arena-stop' });
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.equal(fake.recoveryClicks('arena').newChat, 0, 'no new chat without permission');
    assert.equal(fake.accepted('arena'), 0);
    assert.deepEqual(fake.transcript('arena'), []);
  } finally {
    h.cleanup();
  }
});

test('gate (Arena fixture): with permission, the new chat is started, the hop stops, and the resume sends there', async () => {
  const fake = new FakeSitesBrowser({ arena: { replies: ['Got it.'] } });
  fake.showRecovery('arena', 'reconnect', { newChat: true });
  fake.mutate('arena', (doc) => {
    for (const button of Array.from(doc.querySelectorAll('button'))) {
      if (button.textContent === 'Reconnect') {
        button.remove();
      }
    }
  });
  const h = makeHarness({
    adapters: [new ArenaAdapter({ timeouts: FAST, allowNewChat: true })],
    browser: fake,
    readReplyTimeoutMs: 300,
  });
  try {
    const task = await h.router.submit([{ toAdapterId: 'arena', body: 'Summarise this.' }], { correlationId: 'arena-new' });
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.equal(fake.recoveryClicks('arena').newChat, 1);
    assert.equal(fake.accepted('arena'), 0, 'nothing sent in the recovery hop');

    h.router.resume(task.id, 'manager');
    await h.router.drain();
    assert.equal(h.router.taskStatus(task.id).state, 'COMPLETED');
    assert.equal(fake.accepted('arena'), 1);
  } finally {
    h.cleanup();
  }
});
