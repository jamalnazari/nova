import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { test } from 'node:test';

import type { Message } from '../src/core/contracts.js';
import { runOpsCommand, type OpsIo } from '../src/ops-commands.js';
import { createDashboardServer } from '../src/dashboard/server.js';
import { FakeClock, closeQuietly, makeHarness, type Harness } from './helpers/harness.js';

/**
 * The surfaces that decide a messenger send approval (Commit 14): the dashboard
 * actions and the CLI commands. Both call the same Router methods. Real HTTP on
 * a loopback port, real store, no adapter and no site.
 */

const OPERATOR = 'nova-test-manager';
const PREVIEW = 'Secret wording delta: pending preview only';
const ACTION_HEADERS = { 'Content-Type': 'application/json', 'X-Nova-Action': '1' };

interface Fixture {
  h: Harness;
  taskId: string;
  requestId: string;
}

/** A task and a message in status 'sent', with one pending request for it. */
async function pendingFixture(preview = PREVIEW): Promise<Fixture> {
  const h = makeHarness({ adapters: [], clock: new FakeClock(Date.now()) });
  const correlationId = `surf-${Math.random().toString(36).slice(2, 8)}`;
  const task = await h.orchestrator.createTask([{ toAdapterId: 'telegram-web', body: preview }], { correlationId });
  const message: Message = {
    id: `msg-${correlationId}`,
    taskId: task.id,
    correlationId,
    fromId: 'nova',
    toId: 'telegram-web',
    subject: '',
    body: preview,
    reply: null,
    contentHash: createHash('sha256').update(preview).digest('hex'),
    status: 'sent',
    createdAt: new Date().toISOString(),
  };
  h.store.insertMessage(message);
  const record = h.router.sendRequests.create({
    taskId: task.id,
    messageId: message.id,
    correlationId,
    adapterId: 'telegram-web',
    draftHash: createHash('sha256').update(preview).digest('hex'),
    preview,
  });
  return { h, taskId: task.id, requestId: record.id };
}

async function startDashboard(h: Harness): Promise<{ base: string; server: Server }> {
  const server = createDashboardServer({ store: h.store, router: h.router, operator: OPERATOR });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, server };
}

async function stopDashboard(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function post(base: string, action: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${base}/api/actions/${action}`, {
    method: 'POST',
    headers: ACTION_HEADERS,
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

async function getJson(base: string, path: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}${path}`);
  return (await response.json()) as Record<string, unknown>;
}

function captureIo(): { io: OpsIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (line) => out.push(line), err: (line) => err.push(line) }, out, err };
}

test('dashboard: the pending request shows its preview, and approving it through the action sets it approved (single use)', async () => {
  const f = await pendingFixture();
  const running = await startDashboard(f.h);
  try {
    const before = await getJson(running.base, '/api/overview');
    const shown = (before.sendRequests as { requestId: string; status: string; preview: string | null }[]).find((r) => r.requestId === f.requestId);
    assert.equal(shown?.status, 'pending');
    assert.equal(shown?.preview, PREVIEW, 'the approver reads the preview while it is pending');

    const approved = await post(running.base, 'approve-request', { requestId: f.requestId });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.status, 'approved');
    assert.equal(approved.json.approvedBy, OPERATOR, 'the operator name is in the result');

    const after = await getJson(running.base, '/api/overview');
    const row = (after.sendRequests as { requestId: string; status: string; preview: string | null; decidedBy: string | null }[]).find((r) => r.requestId === f.requestId);
    assert.equal(row?.status, 'approved');
    assert.equal(row?.preview, null, 'once decided, the preview is no longer shown');
    assert.equal(row?.decidedBy, OPERATOR);

    assert.equal(f.h.router.sendRequests.consume(f.requestId), true, 'the sending process uses the approval');
    const consumed = await getJson(running.base, `/api/tasks/${f.taskId}`);
    const detail = (consumed.sendRequests as { requestId: string; status: string }[]).find((r) => r.requestId === f.requestId);
    assert.equal(detail?.status, 'consumed');

    const again = await post(running.base, 'approve-request', { requestId: f.requestId });
    assert.equal(again.status, 409, 'a used approval cannot be approved again');
  } finally {
    await stopDashboard(running.server);
    closeQuietly(f.h.store);
    f.h.cleanup();
  }
});

test('dashboard: reject refuses the request, a second decision is 409, an unknown id is 404 and a bad id is 400', async () => {
  const f = await pendingFixture();
  const running = await startDashboard(f.h);
  try {
    const rejected = await post(running.base, 'reject-request', { requestId: f.requestId });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.json.status, 'rejected');
    assert.equal(f.h.store.getSendRequest(f.requestId)?.status, 'rejected');

    const twice = await post(running.base, 'approve-request', { requestId: f.requestId });
    assert.equal(twice.status, 409, 'a rejected request cannot be approved');

    const unknown = await post(running.base, 'approve-request', { requestId: 'no-such-request' });
    assert.equal(unknown.status, 404);
    const malformed = await post(running.base, 'approve-request', { requestId: 'bad id with spaces' });
    assert.equal(malformed.status, 400);
  } finally {
    await stopDashboard(running.server);
    closeQuietly(f.h.store);
    f.h.cleanup();
  }
});

test('dashboard: an expired request cannot be approved, and the overview shows it as expired', async () => {
  const f = await pendingFixture();
  const running = await startDashboard(f.h);
  try {
    // The router clock is a FakeClock: move it past the request's expiry.
    const clock = f.h.clock;
    clock.advance(11 * 60_000);
    const shown = await getJson(running.base, '/api/overview');
    const row = (shown.sendRequests as { requestId: string; status: string; preview: string | null }[]).find((r) => r.requestId === f.requestId);
    assert.equal(row?.status, 'expired');
    assert.equal(row?.preview, null);
    const refused = await post(running.base, 'approve-request', { requestId: f.requestId });
    assert.equal(refused.status, 409);
    assert.match(String(refused.json.error), /is expired/);
  } finally {
    await stopDashboard(running.server);
    closeQuietly(f.h.store);
    f.h.cleanup();
  }
});

test('CLI: send-requests shows the preview only for a pending request; approve needs --yes; reject works', async () => {
  const f = await pendingFixture();
  try {
    const list = captureIo();
    assert.equal(runOpsCommand(f.h.store, ['send-requests'], list.io), 0);
    const text = list.out.join('\n');
    assert.match(text, new RegExp(f.requestId));
    assert.match(text, /pending/);
    assert.match(text, /preview: Secret wording delta/, 'the approver sees the preview of a pending request');

    const noYes = captureIo();
    assert.equal(runOpsCommand(f.h.store, ['approve-request', f.requestId], noYes.io), 2, 'approval without --yes is a usage error');
    assert.equal(f.h.store.getSendRequest(f.requestId)?.status, 'pending', 'nothing changed');

    const approve = captureIo();
    assert.equal(runOpsCommand(f.h.store, ['approve-request', f.requestId, '--yes', '--by', 'manager'], approve.io), 0);
    assert.equal(f.h.store.getSendRequest(f.requestId)?.status, 'approved');
    assert.equal(f.h.store.getSendRequest(f.requestId)?.decidedBy, 'manager');

    const afterList = captureIo();
    runOpsCommand(f.h.store, ['send-requests'], afterList.io);
    assert.equal(afterList.out.join('\n').includes('preview:'), false, 'no preview once the request is decided');
    assert.equal(afterList.out.join('\n').includes('Secret wording delta'), false);

    const again = captureIo();
    assert.equal(runOpsCommand(f.h.store, ['reject-request', f.requestId], again.io), 1, 'an approved request cannot be rejected');
    assert.match(again.err.join('\n'), /is approved/);

    const unknown = captureIo();
    assert.equal(runOpsCommand(f.h.store, ['approve-request', 'no-such-request', '--yes'], unknown.io), 1);
    assert.match(unknown.err.join('\n'), /Unknown send request/);
  } finally {
    closeQuietly(f.h.store);
    f.h.cleanup();
  }
});

test('CLI: reject-request refuses a pending request and leaves the draft for the manager', async () => {
  const f = await pendingFixture();
  try {
    const io = captureIo();
    assert.equal(runOpsCommand(f.h.store, ['reject-request', f.requestId, '--by', 'manager'], io.io), 0);
    assert.equal(f.h.store.getSendRequest(f.requestId)?.status, 'rejected');
    assert.match(io.out.join('\n'), /nothing is sent/);
  } finally {
    closeQuietly(f.h.store);
    f.h.cleanup();
  }
});
