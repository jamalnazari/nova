import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockSiteAdapter } from '../src/core/mock/mock-site-adapter.js';
import { makeHarness } from './helpers/harness.js';

/** Writes the text, then runs a hook before returning (used to stop mid-write). */
class StopAfterWrite extends MockSiteAdapter {
  onWrite: (() => void) | null = null;

  override async write(text: string): Promise<void> {
    await super.write(text);
    this.onWrite?.();
  }
}

test('stop before any work: nothing runs, the task is queryable, the stop survives a restart', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['plan'] });
  const h = makeHarness({ adapters: [gemini] });
  try {
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'one' }], { correlationId: 'stop-early' });
    assert.equal(h.router.emergencyStop('manager', 'test stop'), true);
    assert.equal(h.router.emergencyStop('someone-else', 'second'), false, 'a second stop changes nothing');

    assert.equal(await h.router.pumpOnce(), null, 'no task runs while stopped');
    assert.equal(gemini.countCalls('send'), 0);

    const status = h.router.taskStatus(task.id);
    assert.equal(status.emergencyStop, true);
    assert.equal(status.queue, 'parked');
    assert.equal(status.state, 'CREATED');

    // Another process (a restart) sees the same stop.
    const again = h.restart([gemini]);
    assert.equal(await again.router.pumpOnce(), null);
    assert.throws(() => again.router.resume(task.id), /emergency stop is active/);
    assert.deepEqual(h.store.emergencyStop()?.by, 'manager', 'the first stop record is kept');
  } finally {
    h.cleanup();
  }
});

test('stop between hops: the next hop is not written or sent, and the task waits', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['plan'] });
  const arena = new MockSiteAdapter({ id: 'arena', replies: ['final'] });
  const h = makeHarness({ adapters: [gemini, arena] });
  try {
    h.approval.onAsk = (adapterId) => {
      if (adapterId === 'arena') {
        h.router.emergencyStop('manager', 'stop before arena');
      }
    };
    const task = await h.router.submit(
      [
        { toAdapterId: 'gemini', body: 'one' },
        { toAdapterId: 'arena', body: 'two: {{prev}}' },
      ],
      { correlationId: 'stop-between' },
    );
    const result = await h.router.pumpOnce();

    assert.equal(result?.state, 'WAITING_FOR_USER');
    assert.equal(result?.pause?.kind, 'WAITING_FOR_USER');
    assert.match(result?.pause?.reason ?? '', /EMERGENCY_STOP/);
    assert.equal(gemini.countCalls('send'), 1, 'the first hop finished before the stop');
    assert.equal(arena.countCalls('send'), 0, 'the second hop was never sent');
    assert.equal(arena.drafts.length, 0, 'the second hop was never written');

    const status = h.router.taskStatus(task.id);
    assert.equal(status.state, 'WAITING_FOR_USER');
    assert.equal(status.stop?.kind, 'WAITING_FOR_USER');
    assert.deepEqual(
      status.messages.map((message) => [message.toId, message.status]),
      [['gemini', 'received']],
      'no message for arena was stored',
    );
  } finally {
    h.cleanup();
  }
});

test('stop during a write: the text is typed but not sent, and resume after clearing sends it once', async () => {
  const gemini = new StopAfterWrite({ id: 'gemini', replies: ['plan'] });
  const h = makeHarness({ adapters: [gemini] });
  try {
    gemini.onWrite = () => {
      h.router.emergencyStop('manager', 'stop during write');
      gemini.onWrite = null;
    };
    const task = await h.router.submit([{ toAdapterId: 'gemini', body: 'draft me' }], { correlationId: 'stop-write' });
    const result = await h.router.pumpOnce();

    assert.equal(result?.state, 'WAITING_FOR_USER');
    assert.match(result?.pause?.reason ?? '', /text typed, not sent/);
    assert.equal(gemini.countCalls('send'), 0, 'the send did not start');
    assert.equal(h.router.taskStatus(task.id).messages[0]?.status, 'draft');

    assert.equal(h.router.clearEmergencyStop('manager'), true);
    h.router.resume(task.id, 'manager');
    const done = await h.router.pumpOnce();

    assert.equal(done?.state, 'COMPLETED');
    assert.equal(gemini.countCalls('send'), 1, 'sent exactly once after the stop was cleared');
    assert.equal(h.router.taskStatus(task.id).messages[0]?.status, 'received');
  } finally {
    h.cleanup();
  }
});

test('after a clear, a parked task waits for resume; a completed task reports its exact status', async () => {
  const gemini = new MockSiteAdapter({ id: 'gemini', replies: ['plan'] });
  const h = makeHarness({ adapters: [gemini] });
  try {
    const finished = await h.router.submit([{ toAdapterId: 'gemini', body: 'done first' }], { correlationId: 'stop-done' });
    await h.router.pumpOnce();
    const pending = await h.router.submit([{ toAdapterId: 'gemini', body: 'second' }], { correlationId: 'stop-pending' });

    h.router.emergencyStop('manager', 'pause everything');
    assert.equal(h.router.taskStatus(finished.id).state, 'COMPLETED', 'a finished task is not changed');
    assert.equal(h.router.taskStatus(finished.id).queue, 'done');

    h.router.clearEmergencyStop('manager');
    assert.equal(h.router.taskStatus(pending.id).emergencyStop, false);
    // The pending task was parked by the stop: it waits for an explicit resume.
    assert.equal(await h.router.pumpOnce(), null);
    h.router.resume(pending.id, 'manager');
    const next = await h.router.pumpOnce();
    assert.equal(next?.state, 'COMPLETED');
    assert.equal(gemini.countCalls('send'), 2);

    const status = h.router.taskStatus(pending.id);
    assert.equal(status.state, 'COMPLETED');
    assert.equal(status.queue, 'done');
    assert.equal(status.stop, null);
    assert.equal(status.error, null);
    assert.equal(status.totalSteps, 1);
    assert.equal(status.currentStep, 1);
    assert.deepEqual(
      status.messages.map((message) => message.status),
      ['received'],
    );

    // Both actions are in the audit trail.
    const audit = h.store.listAudit().map((event) => event.type);
    assert.ok(audit.includes('EmergencyStop'));
    assert.ok(audit.includes('EmergencyStopCleared'));
  } finally {
    h.cleanup();
  }
});

test('taskStatus rejects unknown tasks', () => {
  const h = makeHarness({ adapters: [] });
  try {
    assert.throws(() => h.router.taskStatus('nope'), /Unknown task/);
  } finally {
    h.cleanup();
  }
});
