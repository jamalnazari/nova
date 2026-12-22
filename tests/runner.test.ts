import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { DomChatTimeouts } from '../src/adapters/common/dom-chat-adapter.js';
import { StoreSendApprovalPort } from '../src/adapters/common/store-send-approval.js';
import { runCalibration } from '../src/browser/calibration.js';
import { readRegistrySnapshot } from '../src/browser/registry-snapshot.js';
import { createLiveSites, createSiteTargets } from '../src/browser/site-set.js';
import type { LocatorRegistry } from '../src/core/contracts.js';
import { Store, type SendRequestRecord } from '../src/core/store.js';
import { NovaRunner } from '../src/runner/nova-runner.js';
import { FIXTURE_CHAT_TITLE, FakeSitesBrowser, type FakeSite } from './fixtures/fake-sites.js';

/**
 * The live runner (Commit 15), run against the fixture browser. Nothing touches
 * a real site or account. The rules under test: Draft Mode is always on, a
 * messenger needs two approvals, an uncalibrated site refuses, and an emergency
 * stop writes nothing.
 */

const AT = new Date('2026-12-22T10:00:00.000Z');
const FAST: Partial<DomChatTimeouts> = { sendEnableMs: 200, sendVerifyMs: 60, recoverMs: 300, pollMs: 5 };
const ALL_LABELS = {
  NOVA_TARGET_TELEGRAM_WEB: FIXTURE_CHAT_TITLE,
  NOVA_TARGET_RUBIKA_WEB: FIXTURE_CHAT_TITLE,
  NOVA_TARGET_EITAA_WEB: FIXTURE_CHAT_TITLE,
};

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'nova-c15-'));
}

async function until<T>(read: () => T | null | undefined, label: string, timeoutMs = 3_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value !== null && value !== undefined) {
      return value;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Calibrated registries for the fixture: the same path an operator takes (calibrate
 * with --save, then read the snapshots back). A site with no snapshot stays uncalibrated.
 */
async function calibratedRegistries(browser: FakeSitesBrowser): Promise<LocatorRegistry[]> {
  const dir = scratch();
  try {
    const report = await runCalibration(browser, createSiteTargets(ALL_LABELS), AT, { saveDir: dir });
    return report.sites
      .filter((site) => site.snapshot !== null)
      .map((site) => readRegistrySnapshot(join(dir, site.snapshot as string)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Rig {
  runner: NovaRunner;
  store: Store;
  browser: FakeSitesBrowser;
  cleanup: () => void;
}

function rig(options: {
  env: Record<string, string>;
  registries: LocatorRegistry[];
  browser: FakeSitesBrowser;
  allowNewChat?: boolean;
}): Rig {
  const dir = scratch();
  const store = new Store(join(dir, 'nova.db'));
  const port = new StoreSendApprovalPort(store, { ttlMs: 5_000, pollMs: 5 });
  const sites = createLiveSites(
    options.env,
    { sendApproval: port, timeouts: FAST, allowNewChat: options.allowNewChat === true },
    options.registries,
  );
  const runner = new NovaRunner({
    store,
    browser: options.browser,
    sites,
    owner: 'runner-test',
    readReplyTimeoutMs: 300,
  });
  return {
    runner,
    store,
    browser: options.browser,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Runs steps until nothing is due. Each step is what the live process does once. */
async function drainSteps(runner: NovaRunner, max = 20): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    if ((await runner.step()) === null) {
      return;
    }
  }
  throw new Error('the runner did not go idle');
}

function pendingRequest(store: Store): SendRequestRecord | null {
  return store.listSendRequests(10).find((record) => record.status === 'pending') ?? null;
}

test('live: a chat draft is typed, waits, and is sent only after the manager approves it', async () => {
  const browser = new FakeSitesBrowser({ chatgpt: { replies: ['answer'] } });
  const r = rig({ env: ALL_LABELS, registries: await calibratedRegistries(browser), browser });
  try {
    const task = await r.runner.router.submit([{ toAdapterId: 'chatgpt', body: 'Draft this sentence.' }], { correlationId: 'live-chat' });
    await drainSteps(r.runner);
    assert.equal(browser.editorText('chatgpt'), 'Draft this sentence.', 'the draft is in the editor');
    assert.equal(browser.accepted('chatgpt'), 0, 'nothing is sent before approval');

    // Running again without approval still sends nothing (Draft Mode is on in the runner).
    r.runner.router.resume(task.id, 'manager');
    await drainSteps(r.runner);
    assert.equal(browser.accepted('chatgpt'), 0, 'a later step without approval sends nothing');

    const draft = r.runner.router.taskStatus(task.id).messages[0];
    assert.ok(draft);
    r.runner.router.approveSend(draft.messageId, 'manager');
    r.runner.router.resume(task.id, 'manager');
    await drainSteps(r.runner);
    assert.equal(browser.accepted('chatgpt'), 1, 'sent once, after approval');
    assert.deepEqual(browser.transcript('chatgpt'), ['Draft this sentence.']);
  } finally {
    r.cleanup();
  }
});

test('live: a messenger send needs the draft approval and then the send approval; approve sends it once', async () => {
  const browser = new FakeSitesBrowser({});
  const r = rig({ env: ALL_LABELS, registries: await calibratedRegistries(browser), browser });
  try {
    const task = await r.runner.router.submit([{ toAdapterId: 'telegram-web', body: 'Secret wording alpha' }], { correlationId: 'live-tg' });
    await drainSteps(r.runner);
    assert.equal(browser.accepted('telegram-web'), 0);
    const draft = r.runner.router.taskStatus(task.id).messages[0];
    assert.ok(draft);
    r.runner.router.approveSend(draft.messageId, 'manager');
    r.runner.router.resume(task.id, 'manager');

    const running = r.runner.step();
    const request = await until(() => pendingRequest(r.store), 'the send request');
    assert.equal(request.preview, 'Secret wording alpha', 'the approver reads the draft while it is pending');
    assert.equal(browser.accepted('telegram-web'), 0, 'not sent while the send is waiting');

    r.runner.router.approveSendRequest(request.id, 'manager');
    await running;
    assert.equal(browser.accepted('telegram-web'), 1, 'sent once, after both approvals');
    assert.deepEqual(browser.transcript('telegram-web'), ['Secret wording alpha']);
    assert.equal(r.store.getSendRequest(request.id)?.status, 'consumed');
    assert.equal(r.store.getSendRequest(request.id)?.preview, '', 'item 48: the text is gone once used');
  } finally {
    r.cleanup();
  }
});

test('live: a rejected messenger send is not sent, and the draft stays in the editor', async () => {
  const browser = new FakeSitesBrowser({});
  const r = rig({ env: ALL_LABELS, registries: await calibratedRegistries(browser), browser });
  try {
    const task = await r.runner.router.submit([{ toAdapterId: 'telegram-web', body: 'Rejected wording beta' }], { correlationId: 'live-tg-no' });
    await drainSteps(r.runner);
    const draft = r.runner.router.taskStatus(task.id).messages[0];
    assert.ok(draft);
    r.runner.router.approveSend(draft.messageId, 'manager');
    r.runner.router.resume(task.id, 'manager');

    const running = r.runner.step();
    const request = await until(() => pendingRequest(r.store), 'the send request');
    r.runner.router.rejectSendRequest(request.id, 'manager');
    await running;

    assert.equal(browser.accepted('telegram-web'), 0, 'nothing is sent after a rejection');
    assert.equal(r.runner.router.taskStatus(task.id).messages[0]?.status, 'draft', 'the message is a draft again');
    assert.equal(r.store.getSendRequest(request.id)?.status, 'rejected');
    assert.equal(r.store.getSendRequest(request.id)?.preview, '', 'item 48: a rejected request keeps no text');
  } finally {
    r.cleanup();
  }
});

test('live: a messenger without its agreed chat title types nothing and asks for no send approval', async () => {
  const browser = new FakeSitesBrowser({});
  // No NOVA_TARGET_TELEGRAM_WEB: the messenger refuses to write (fail closed).
  const r = rig({ env: { NOVA_TARGET_RUBIKA_WEB: FIXTURE_CHAT_TITLE }, registries: await calibratedRegistries(browser), browser });
  try {
    await r.runner.router.submit([{ toAdapterId: 'telegram-web', body: 'Nothing should be typed' }], { correlationId: 'live-tg-target' });
    await drainSteps(r.runner);
    assert.equal(browser.editorText('telegram-web'), '', 'nothing is typed without the agreed target');
    assert.equal(browser.accepted('telegram-web'), 0);
    assert.equal(r.store.listSendRequests(10).length, 0, 'no send request is made');
  } finally {
    r.cleanup();
  }
});

test('live: a site with no calibrated fingerprint refuses to act, even though its page is open', async () => {
  const browser = new FakeSitesBrowser({ chatgpt: { replies: ['answer'] } });
  // No registries: every site keeps its built-in registry, which is not calibrated.
  const r = rig({ env: ALL_LABELS, registries: [], browser });
  try {
    await r.runner.router.submit([{ toAdapterId: 'chatgpt', body: 'Uncalibrated draft' }], { correlationId: 'live-uncal' });
    await drainSteps(r.runner);
    assert.equal(browser.editorText('chatgpt'), '', 'nothing is typed into an uncalibrated site');
    assert.equal(browser.accepted('chatgpt'), 0);
  } finally {
    r.cleanup();
  }
});

test('live: an emergency stop means no step writes anything', async () => {
  const browser = new FakeSitesBrowser({ chatgpt: { replies: ['answer'] } });
  const r = rig({ env: ALL_LABELS, registries: await calibratedRegistries(browser), browser });
  try {
    await r.runner.router.submit([{ toAdapterId: 'chatgpt', body: 'Stopped before typing' }], { correlationId: 'live-stop' });
    r.runner.router.emergencyStop('manager', 'test stop');
    assert.equal(await r.runner.step(), null, 'no task runs during a stop');
    assert.equal(browser.editorText('chatgpt'), '');
    assert.equal(browser.accepted('chatgpt'), 0);
  } finally {
    r.cleanup();
  }
});

test('live: the run loop ends as soon as shouldStop says so, and runs no step after it', async () => {
  const browser = new FakeSitesBrowser({});
  const r = rig({ env: ALL_LABELS, registries: await calibratedRegistries(browser), browser });
  try {
    let steps = 0;
    const original = r.runner.step.bind(r.runner);
    r.runner.step = async () => {
      steps += 1;
      return original();
    };
    await r.runner.run({ pollMs: 1, sleep: async () => {}, shouldStop: () => steps >= 3 });
    assert.equal(steps, 3, 'exactly three steps ran before the stop');
  } finally {
    r.cleanup();
  }
});

test('live: the sites are the six known adapters, in order, and the built-in registries are never calibrated', async () => {
  const store = new Store(':memory:');
  const sites = createLiveSites(ALL_LABELS, { sendApproval: new StoreSendApprovalPort(store), timeouts: FAST }, []);
  store.close();
  assert.deepEqual(
    sites.adapters.map((adapter) => adapter.id),
    ['chatgpt', 'gemini', 'arena', 'telegram-web', 'rubika-web', 'eitaa-web'] satisfies FakeSite[],
  );
  assert.deepEqual(
    sites.status.map((status) => [status.siteId, status.calibrated]),
    [
      ['chatgpt', false],
      ['gemini', false],
      ['arena', false],
      ['telegram-web', false],
      ['rubika-web', false],
      ['eitaa-web', false],
    ],
  );
});

test('live (Arena fixture): with --allow-new-chat, a New chat stops the run; resume drafts; approve sends once', async () => {
  // Commit 16: the recovery is part of the run, so the manager sees each step.
  const browser = new FakeSitesBrowser({ arena: { replies: ['Got it.'] } });
  const r = rig({ env: ALL_LABELS, registries: await calibratedRegistries(browser), browser, allowNewChat: true });
  try {
    // 1. The Arena chat is on a reconnect screen with no composer. The gate starts a New chat, then stops.
    browser.showRecovery('arena', 'reconnect', { newChat: true });
    browser.mutate('arena', (doc) => {
      for (const button of Array.from(doc.querySelectorAll('button'))) {
        if (button.textContent === 'Reconnect') {
          button.remove();
        }
      }
    });
    const task = await r.runner.router.submit([{ toAdapterId: 'arena', body: 'Summarise this.' }], { correlationId: 'live-arena' });
    await drainSteps(r.runner);
    assert.equal(browser.recoveryClicks('arena').newChat, 1, 'New chat was started, once');
    assert.equal(r.runner.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.equal(browser.accepted('arena'), 0, 'nothing sent in the stopped run');
    assert.equal(browser.editorText('arena'), '', 'nothing typed in the stopped run');

    // 2. Resume: the text is typed as a draft, and nothing is sent.
    r.runner.router.resume(task.id, 'manager');
    await drainSteps(r.runner);
    assert.equal(browser.editorText('arena'), 'Summarise this.', 'the draft is in the editor');
    assert.equal(browser.accepted('arena'), 0, 'a draft is never sent by itself');
    const draft = r.runner.router.taskStatus(task.id).messages[0];
    assert.equal(draft?.status, 'draft');

    // 3. The manager approves the draft; the resume sends it once.
    r.runner.router.approveSend(draft?.messageId ?? '', 'manager');
    r.runner.router.resume(task.id, 'manager');
    await drainSteps(r.runner);
    assert.equal(r.runner.router.taskStatus(task.id).state, 'COMPLETED');
    assert.equal(browser.accepted('arena'), 1, 'sent once, after approval');
    assert.deepEqual(browser.transcript('arena'), ['Summarise this.']);
  } finally {
    r.cleanup();
  }
});

test('live (Arena fixture): without --allow-new-chat, the same reconnect screen stops for the manager and no New chat is started', async () => {
  const browser = new FakeSitesBrowser({ arena: { replies: ['Got it.'] } });
  const r = rig({ env: ALL_LABELS, registries: await calibratedRegistries(browser), browser });
  try {
    browser.showRecovery('arena', 'reconnect', { newChat: true });
    browser.mutate('arena', (doc) => {
      for (const button of Array.from(doc.querySelectorAll('button'))) {
        if (button.textContent === 'Reconnect') {
          button.remove();
        }
      }
    });
    const task = await r.runner.router.submit([{ toAdapterId: 'arena', body: 'Summarise this.' }], { correlationId: 'live-arena-off' });
    await drainSteps(r.runner);
    assert.equal(browser.recoveryClicks('arena').newChat, 0, 'New chat is never started by default');
    assert.equal(r.runner.router.taskStatus(task.id).state, 'WAITING_FOR_USER');
    assert.equal(browser.accepted('arena'), 0);
  } finally {
    r.cleanup();
  }
});
