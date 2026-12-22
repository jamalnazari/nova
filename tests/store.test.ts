import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

import { AuditTrail } from '../src/core/audit.js';
import { redactText } from '../src/core/redact.js';
import { Store } from '../src/core/store.js';
import type { Message, Task } from '../src/core/contracts.js';

const runNode = promisify(execFile);

function tempDb(): { store: Store; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'nova-store-'));
  const store = new Store(join(dir, 'nova.db'));
  return { store, dir };
}

function sampleTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    correlationId: 'corr-1',
    attempt: 1,
    state: 'CREATED',
    currentStep: 0,
    totalSteps: 2,
    error: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function sampleMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    taskId: 'task-1',
    correlationId: 'corr-1',
    fromId: 'nova',
    toId: 'gemini',
    subject: 's',
    body: 'hello',
    reply: null,
    contentHash: 'hash-1',
    status: 'draft',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

test('database runs in WAL mode', () => {
  const { store, dir } = tempDb();
  try {
    assert.equal(store.journalMode().toLowerCase(), 'wal');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tasks are persisted and can be looked up by correlation id', () => {
  const { store, dir } = tempDb();
  try {
    store.createTask(sampleTask());
    assert.equal(store.getTask('task-1')?.state, 'CREATED');
    assert.equal(store.getTaskByCorrelationId('corr-1')?.id, 'task-1');
    store.setTaskState('task-1', 'RUNNING');
    assert.equal(store.getTask('task-1')?.state, 'RUNNING');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idempotency: the same (correlationId, contentHash, toId) is stored once', () => {
  const { store, dir } = tempDb();
  try {
    store.createTask(sampleTask());
    assert.equal(store.insertMessage(sampleMessage()), true);
    assert.equal(store.insertMessage(sampleMessage({ id: 'msg-2' })), false);
    assert.equal(store.countMessages(), 1);
    const found = store.findMessage('corr-1', 'hash-1', 'gemini');
    assert.equal(found?.id, 'msg-1');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('route steps survive a restart (resume support)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-store-'));
  const dbPath = join(dir, 'nova.db');
  {
    const store = new Store(dbPath);
    store.createTask(sampleTask());
    store.insertRouteStep({
      taskId: 'task-1',
      index: 0,
      fromId: 'nova',
      toAdapterId: 'gemini',
      subject: 's',
      body: 'first',
    });
    store.insertRouteStep({
      taskId: 'task-1',
      index: 1,
      fromId: 'nova',
      toAdapterId: 'chatgpt',
      subject: 's',
      body: 'second {{prev}}',
    });
    store.close();
  }
  const reopened = new Store(dbPath);
  try {
    const steps = reopened.listRouteSteps('task-1');
    assert.equal(steps.length, 2);
    assert.equal(steps[1]?.body, 'second {{prev}}');
    assert.equal(reopened.getTask('task-1')?.totalSteps, 2);
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit trail redacts secrets and phone numbers', () => {
  const { store, dir } = tempDb();
  try {
    const audit = new AuditTrail(store);
    audit.record('MessageQueued', {
      taskId: 'task-1',
      payload: {
        apiKey: 'sk-super-secret-value',
        note: 'call 09351234567 or mail a@b.com',
        nested: { token: 'abc123', count: 3 },
      },
    });
    const raw = JSON.stringify(store.listAudit('task-1'));
    assert.ok(!raw.includes('sk-super-secret-value'));
    assert.ok(!raw.includes('abc123'));
    assert.ok(!raw.includes('09351234567'));
    assert.ok(!raw.includes('a@b.com'));
    assert.ok(raw.includes('3'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('redaction keeps ordinary numbers readable', () => {
  assert.equal(redactText('hop 2 of 5'), 'hop 2 of 5');
  assert.equal(redactText('09351234567'), '[redacted]');
});

test('two processes write to the same WAL database while a third reads, without "database is locked"', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-wal-'));
  const dbPath = join(dir, 'nova.db');
  const storeUrl = new URL('../src/core/store.js', import.meta.url).href;
  const perWriter = 400;
  const writerScript = (writer: number) => `
    const { Store } = await import(${JSON.stringify(storeUrl)});
    const store = new Store(${JSON.stringify(dbPath)});
    for (let i = 0; i < ${perWriter}; i += 1) {
      store.appendEvent({ taskId: 'wal-task', type: 'MessageQueued', payload: { writer: ${writer}, i } });
    }
    store.close();
  `;
  try {
    // Creating the schema and the parent task first avoids a race between two
    // fresh CREATE TABLE statements, and gives the events a task to belong to.
    const setup = new Store(dbPath);
    setup.createTask(sampleTask({ id: 'wal-task' }));
    setup.close();

    const writers = [1, 2].map((writer) =>
      runNode(process.execPath, ['--input-type=module', '-e', writerScript(writer)], {
        timeout: 60_000,
      }),
    );
    const reader = new Store(dbPath);
    let done = false;
    const settled = Promise.allSettled(writers).then((results) => {
      done = true;
      return results;
    });

    let reads = 0;
    while (!done) {
      reader.listEvents('wal-task');
      reads += 1;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const results = await settled;

    for (const result of results) {
      assert.equal(result.status, 'fulfilled', result.status === 'rejected' ? String(result.reason) : '');
    }
    assert.ok(reads > 0, 'the reader ran while the writers were active');
    assert.equal(reader.listEvents('wal-task').length, perWriter * 2);
    assert.equal(reader.journalMode().toLowerCase(), 'wal');
    reader.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('child rows must point at an existing task (foreign keys)', () => {
  const { store, dir } = tempDb();
  try {
    assert.throws(() => store.insertMessage(sampleMessage({ taskId: 'ghost' })));
    assert.throws(() =>
      store.insertRouteStep({
        taskId: 'ghost',
        index: 0,
        fromId: 'nova',
        toAdapterId: 'gemini',
        subject: '',
        body: 'x',
      }),
    );
    assert.throws(() => store.appendEvent({ taskId: 'ghost', type: 'TaskCreated' }));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('attempt numbers are unique per correlation id and a rollback writes nothing', () => {
  const { store, dir } = tempDb();
  try {
    store.transaction(() => {
      assert.equal(store.nextAttempt('corr-1'), 1);
      store.createTask(sampleTask({ id: 'task-a', attempt: 1 }));
    });
    store.transaction(() => {
      assert.equal(store.nextAttempt('corr-1'), 2);
      store.createTask(sampleTask({ id: 'task-b', attempt: 2 }));
    });
    assert.equal(store.getTaskByCorrelationId('corr-1')?.id, 'task-b');

    assert.throws(() =>
      store.transaction(() => {
        store.createTask(sampleTask({ id: 'task-c', attempt: 3 }));
        throw new Error('boom');
      }),
    );
    assert.equal(store.getTask('task-c'), null);
    assert.equal(store.nextAttempt('corr-1'), 3);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('event payloads are redacted before they are stored', () => {
  const { store, dir } = tempDb();
  try {
    store.createTask(sampleTask());
    store.appendEvent({
      taskId: 'task-1',
      type: 'MessageQueued',
      payload: { apiKey: 'sk-leaky-value', phone: '09351234567', toId: 'gemini' },
    });
    const raw = JSON.stringify(store.listEvents('task-1'));
    assert.ok(!raw.includes('sk-leaky-value'));
    assert.ok(!raw.includes('09351234567'));
    assert.ok(raw.includes('gemini'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('one damaged audit row does not hide the rest of the trail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-store-'));
  const dbPath = join(dir, 'nova.db');
  const store = new Store(dbPath);
  try {
    new AuditTrail(store).record('TaskCreated', { taskId: 'task-1', hops: 1 });
    // Simulate a corrupted row written by something other than Nova.
    const other = new DatabaseSync(dbPath);
    other
      .prepare(
        "INSERT INTO audit_log (task_id, correlation_id, type, payload, at) VALUES ('task-1', NULL, 'TaskFailed', '{broken', '2026-12-22T00:00:00Z')",
      )
      .run();
    other.close();
    new AuditTrail(store).record('TaskCompleted', { taskId: 'task-1' });

    const trail = store.listAudit('task-1');
    assert.equal(trail.length, 3);
    assert.deepEqual(trail[1]?.payload, { unreadable: true });
    assert.equal(trail[2]?.type, 'TaskCompleted');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reports show the attempt each message belongs to', () => {
  const { store, dir } = tempDb();
  try {
    store.createTask(sampleTask({ id: 'task-1', attempt: 1 }));
    store.insertMessage(sampleMessage({ id: 'm-1', taskId: 'task-1', contentHash: 'h-1' }));
    store.createTask(sampleTask({ id: 'task-2', attempt: 2 }));
    store.insertMessage(sampleMessage({ id: 'm-2', taskId: 'task-2', contentHash: 'h-2' }));
    const rows = store.listMessagesByCorrelation('corr-1');
    assert.deepEqual(
      rows.map((row) => [row.message.id, row.attempt]),
      [
        ['m-1', 1],
        ['m-2', 2],
      ],
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a legacy database with a unique correlation id is migrated without losing rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-legacy-'));
  const dbPath = join(dir, 'nova.db');
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, correlation_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
        current_step INTEGER NOT NULL DEFAULT 0, total_steps INTEGER NOT NULL DEFAULT 0,
        error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE route_steps (
        task_id TEXT NOT NULL, idx INTEGER NOT NULL, to_adapter_id TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL, PRIMARY KEY (task_id, idx)
      );
      INSERT INTO tasks VALUES ('legacy-1', 'corr-old', 'COMPLETED', 2, 2, NULL, '2026-01-01', '2026-01-01');
      INSERT INTO route_steps (task_id, idx, to_adapter_id, subject, body) VALUES ('legacy-1', 0, 'gemini', '', 'a');
      INSERT INTO route_steps (task_id, idx, to_adapter_id, subject, body) VALUES ('legacy-1', 1, 'chatgpt', '', 'b');
    `);
    legacy.close();

    const store = new Store(dbPath);
    try {
      const task = store.getTask('legacy-1');
      assert.equal(task?.attempt, 1);
      assert.equal(store.listRouteSteps('legacy-1').length, 2);
      assert.equal(store.nextAttempt('corr-old'), 2);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
