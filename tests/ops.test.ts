import assert from 'node:assert/strict';
import { test } from 'node:test';

import { KNOWN_ADAPTER_IDS } from '../src/adapters/known-adapters.js';
import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { runOpsCommand, type OpsIo } from '../src/ops-commands.js';
import { makeHarness } from './helpers/harness.js';

const SECRET = 'SECRET-BODY-4417';

function collector(): { io: OpsIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { out: (line) => out.push(line), err: (line) => err.push(line) },
    out,
    err,
  };
}

test('ops knows exactly the adapters this build can run', () => {
  assert.deepEqual([...KNOWN_ADAPTER_IDS], ['chatgpt', 'gemini', 'arena', 'telegram-web', 'rubika-web', 'eitaa-web']);
});

test('ops: resume refuses a route with an adapter this build does not know, and leaves the task parked', async () => {
  const unknown = new MockSiteAdapter({ id: 'claude', replies: ['plan'] });
  const h = makeHarness({ adapters: [unknown] });
  try {
    h.approval.deny.add('claude');
    const task = await h.router.submit([{ toAdapterId: 'claude', body: `${SECRET} plan` }], { correlationId: 'ops-unknown' });
    await h.router.pumpOnce();
    assert.equal(h.store.getTask(task.id)?.state, 'WAITING_FOR_USER');

    const c = collector();
    const code = runOpsCommand(h.store, ['resume', task.id], c.io);
    assert.equal(code, 1);
    assert.match(c.err.join('\n'), /unknown adapter 'claude'/);
    assert.equal(h.store.queueGet(task.id)?.status, 'parked', 'not queued');
  } finally {
    h.cleanup();
  }
});

test('ops: resume queues a parked task whose route uses a known adapter', async () => {
  const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['review'] });
  const h = makeHarness({ adapters: [chatgpt] });
  try {
    h.approval.deny.add('chatgpt');
    const task = await h.router.submit([{ toAdapterId: 'chatgpt', body: `${SECRET} review` }], { correlationId: 'ops-known' });
    await h.router.pumpOnce();

    const c = collector();
    assert.equal(runOpsCommand(h.store, ['resume', task.id], c.io), 0);
    assert.equal(h.store.queueGet(task.id)?.status, 'queued');
    assert.equal(chatgpt.countCalls('send'), 0, 'the CLI never sends');
    assert.match(c.out.join('\n'), /queued/);
  } finally {
    h.cleanup();
  }
});

test('ops: stop, task status and clear-stop; no message text in any output', async () => {
  const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['review'] });
  const h = makeHarness({ adapters: [chatgpt] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'chatgpt', body: `${SECRET} hello` }], { correlationId: 'ops-stop' });

    const stop = collector();
    assert.equal(runOpsCommand(h.store, ['stop', '--by', 'manager', '--reason', 'test'], stop.io), 0);

    const status = collector();
    assert.equal(runOpsCommand(h.store, ['status'], status.io), 0);
    assert.match(status.out.join('\n'), /EMERGENCY STOP since .* by manager: test/);

    const taskOut = collector();
    assert.equal(runOpsCommand(h.store, ['task', task.id], taskOut.io), 0);
    const parsed = JSON.parse(taskOut.out.join('\n')) as { emergencyStop: boolean; state: string; queue: string };
    assert.equal(parsed.emergencyStop, true);
    assert.equal(parsed.state, 'CREATED');
    assert.equal(parsed.queue, 'parked');

    const clear = collector();
    assert.equal(runOpsCommand(h.store, ['clear-stop', '--by', 'manager'], clear.io), 0);
    const after = collector();
    runOpsCommand(h.store, ['task', task.id], after.io);
    assert.equal((JSON.parse(after.out.join('\n')) as { emergencyStop: boolean }).emergencyStop, false);

    const all = [...stop.out, ...status.out, ...taskOut.out, ...clear.out, ...after.out].join('\n');
    assert.equal(all.includes(SECRET), false, 'message text never reaches the output');
    assert.equal(chatgpt.countCalls('send'), 0);
  } finally {
    h.cleanup();
  }
});

test('ops: usage errors, approve-resend guard, unknown ids', async () => {
  const h = makeHarness({ adapters: [] });
  try {
    const c = collector();
    assert.equal(runOpsCommand(h.store, ['bogus'], c.io), 2);
    assert.equal(runOpsCommand(h.store, ['task'], c.io), 2);
    assert.equal(runOpsCommand(h.store, ['approve-resend', 'm1'], c.io), 2, 'needs --yes');
    assert.match(c.err.join('\n'), /--yes/);
    assert.equal(runOpsCommand(h.store, ['timeline', 'nope'], c.io), 1);
    assert.equal(runOpsCommand(h.store, ['task', 'nope'], c.io), 1);
    assert.equal(runOpsCommand(h.store, ['clear-stop'], c.io), 0);
    assert.match(c.out.join('\n'), /no emergency stop was active/);
  } finally {
    h.cleanup();
  }
});

test('ops metrics prints counts as JSON and refuses a bad --since', async () => {
  const chatgpt = new MockSiteAdapter({ id: 'chatgpt', replies: ['x'] });
  const h = makeHarness({ adapters: [chatgpt] });
  try {
    await h.router.submit([{ toAdapterId: 'chatgpt', body: `${SECRET} hi` }], { correlationId: 'ops-metrics' });
    await h.router.pumpOnce();

    const c = collector();
    assert.equal(runOpsCommand(h.store, ['metrics'], c.io), 0);
    const parsed = JSON.parse(c.out.join('\n')) as { schema: string; tasks: Record<string, number> };
    assert.equal(parsed.schema, 'nova.metrics/1');
    assert.equal(parsed.tasks.COMPLETED, 1);
    assert.equal(c.out.join('\n').includes(SECRET), false);

    const bad = collector();
    assert.equal(runOpsCommand(h.store, ['metrics', '--since', 'yesterday'], bad.io), 2);
  } finally {
    h.cleanup();
  }
});

