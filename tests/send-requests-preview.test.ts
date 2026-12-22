import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import type { Message } from '../src/core/contracts.js';
import { Store } from '../src/core/store.js';
import { FakeClock, makeHarness, type Harness } from './helpers/harness.js';

/**
 * Item 48 (ChatGPT decision): the draft text is kept only while a send request is
 * pending. Approved, consumed, rejected and expired requests keep id, time and
 * status, and no text. Checked on the stored row, not only in the view.
 */

const PREVIEW = 'Item 48 wording: visible only while pending';

async function newRequest(h: Harness, label: string): Promise<string> {
  const correlationId = `item48-${label}`;
  const task = await h.orchestrator.createTask([{ toAdapterId: 'telegram-web', body: PREVIEW }], { correlationId });
  const hash = createHash('sha256').update(PREVIEW).digest('hex');
  const message: Message = {
    id: `msg-${correlationId}`,
    taskId: task.id,
    correlationId,
    fromId: 'nova',
    toId: 'telegram-web',
    subject: '',
    body: PREVIEW,
    reply: null,
    contentHash: hash,
    status: 'sent',
    createdAt: new Date().toISOString(),
  };
  h.store.insertMessage(message);
  return h.router.sendRequests.create({
    taskId: task.id,
    messageId: message.id,
    correlationId,
    adapterId: 'telegram-web',
    draftHash: hash,
    preview: PREVIEW,
  }).id;
}

function previewOf(h: Harness, id: string): string | undefined {
  return h.store.getSendRequest(id)?.preview;
}

test('item 48: the text is stored while pending, and gone after approve, reject, cancel and expiry', async () => {
  const clock = new FakeClock(Date.now());
  const h = makeHarness({ adapters: [], clock });
  try {
    const pending = await newRequest(h, 'pending');
    assert.equal(previewOf(h, pending), PREVIEW, 'the text is kept while pending, for the approver');

    const approved = await newRequest(h, 'approved');
    h.router.sendRequests.approve(approved, 'manager');
    assert.equal(h.store.getSendRequest(approved)?.status, 'approved');
    assert.equal(previewOf(h, approved), '', 'approved: no text stored');

    const rejected = await newRequest(h, 'rejected');
    h.router.sendRequests.reject(rejected, 'manager');
    assert.equal(previewOf(h, rejected), '', 'rejected: no text stored');

    const cancelled = await newRequest(h, 'cancelled');
    assert.equal(h.router.sendRequests.cancel(cancelled, 'system:emergency-stop'), true);
    assert.equal(previewOf(h, cancelled), '', 'cancelled by an emergency stop: no text stored');

    const expiring = await newRequest(h, 'expiring');
    clock.advance(11 * 60_000);
    h.router.sendRequests.expireDue();
    assert.equal(h.store.getSendRequest(expiring)?.status, 'expired');
    assert.equal(previewOf(h, expiring), '', 'expired: no text stored');
  } finally {
    h.cleanup();
  }
});

test('item 48: an approved request that is used keeps no text either', async () => {
  const h = makeHarness({ adapters: [], clock: new FakeClock(Date.now()) });
  try {
    const id = await newRequest(h, 'consumed');
    h.router.sendRequests.approve(id, 'manager');
    assert.equal(h.router.sendRequests.consume(id), true);
    assert.equal(h.store.getSendRequest(id)?.status, 'consumed');
    assert.equal(previewOf(h, id), '');
  } finally {
    h.cleanup();
  }
});

test('item 48: text that was stored before this rule is cleared on the next open, and pending text is kept', async () => {
  const h = makeHarness({ adapters: [], clock: new FakeClock(Date.now()) });
  const dbPath = h.dbPath;
  try {
    const decided = await newRequest(h, 'legacy-decided');
    const stillPending = await newRequest(h, 'legacy-pending');
    h.store.close();

    // Simulate rows written by the earlier code: decided, with their text left in place.
    const raw = new DatabaseSync(dbPath);
    raw.prepare("UPDATE send_requests SET status = 'rejected', decided_by = 'manager', preview = ? WHERE id = ?").run(PREVIEW, decided);
    raw.close();

    const reopened = new Store(dbPath);
    try {
      assert.equal(reopened.getSendRequest(decided)?.preview, '', 'the decided row is cleared on open');
      assert.equal(reopened.getSendRequest(stillPending)?.preview, PREVIEW, 'the pending row keeps its text');
      assert.equal(reopened.getSendRequest(stillPending)?.status, 'pending');
    } finally {
      reopened.close();
    }
  } finally {
    h.cleanup();
  }
});
