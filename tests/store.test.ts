import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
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
    // Creating the schema first avoids a race between two fresh CREATE TABLE statements.
    new Store(dbPath).close();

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
