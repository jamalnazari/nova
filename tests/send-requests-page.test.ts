import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { test } from 'node:test';

import { JSDOM } from 'jsdom';

import type { Message } from '../src/core/contracts.js';
import { createDashboardServer } from '../src/dashboard/server.js';
import { dashboardHtml, dashboardScript } from '../src/dashboard/page.js';
import { FakeClock, closeQuietly, makeHarness, type Harness } from './helpers/harness.js';

/**
 * The Send Approval section of the dashboard page, run in jsdom against the real
 * server and store. The page must show buttons only for a pending request, and a
 * button click must post the request id. Nothing is sent: no adapter is involved.
 */

const OPERATOR = 'nova-test-manager';
const PREVIEW = 'Page wording: pending preview only';
// The label the page shows for each status (REQUEST_FA in src/dashboard/page.ts).
const APPROVED_LABEL = 'تأیید شده، مصرف نشده (Approved, unused)';

interface Fixture {
  h: Harness;
  requestId: string;
}

async function pendingFixture(): Promise<Fixture> {
  const h = makeHarness({ adapters: [], clock: new FakeClock(Date.now()) });
  const correlationId = `page-${Math.random().toString(36).slice(2, 8)}`;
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
  const record = h.router.sendRequests.create({
    taskId: task.id,
    messageId: message.id,
    correlationId,
    adapterId: 'telegram-web',
    draftHash: hash,
    preview: PREVIEW,
  });
  return { h, requestId: record.id };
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

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for: ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Opens the page in jsdom against the real server; `answer` is what confirm() returns. */
function openPage(base: string, answer: boolean): { win: Window & typeof globalThis; posts: { url: string; body: string }[]; inFlight: () => number; errors: string[] } {
  const dom = new JSDOM(dashboardHtml(), { runScripts: 'outside-only', url: `${base}/` });
  const win = dom.window as unknown as Window & typeof globalThis;
  const posts: { url: string; body: string }[] = [];
  const errors: string[] = [];
  let inFlight = 0;
  win.addEventListener('error', (event: ErrorEvent) => errors.push(event.message));
  (win as unknown as { fetch: typeof fetch }).fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    inFlight += 1;
    if (init?.method === 'POST') {
      posts.push({ url: String(input), body: String(init.body ?? '') });
    }
    return fetch(`${base}${String(input)}`, init).finally(() => {
      inFlight -= 1;
    });
  };
  (win as unknown as { confirm: () => boolean }).confirm = () => answer;
  win.eval(dashboardScript());
  return { win, posts, inFlight: () => inFlight, errors };
}

/** Each test creates exactly one request, so the section has exactly one row. */
function onlyRow(win: Window & typeof globalThis): Element | undefined {
  return win.document.querySelectorAll('#send-requests tbody tr')[0];
}

test('page: a pending request shows its preview and both buttons; approve posts the request id and the row changes', async () => {
  const f = await pendingFixture();
  const running = await startDashboard(f.h);
  const page = openPage(running.base, true);
  try {
    await waitFor(() => page.win.document.querySelectorAll('#send-requests tbody tr').length === 1, 'the pending request row');
    const row = onlyRow(page.win);
    assert.ok(row, 'the request is listed');
    assert.ok(row?.textContent?.includes(PREVIEW), 'the pending preview is shown to the approver');
    const labels = [...(row?.querySelectorAll('button') ?? [])].map((b) => b.textContent);
    assert.deepEqual(labels, ['تأیید این ارسال', 'رد'], 'a pending request has exactly the approve and reject buttons');

    const approve = [...(row?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'تأیید این ارسال');
    assert.ok(approve);
    approve?.dispatchEvent(new page.win.MouseEvent('click', { bubbles: true }));
    await waitFor(() => page.posts.length === 1, 'the approve post');

    const [post] = page.posts;
    assert.ok(post, 'one post was made');
    assert.equal(post.url, '/api/actions/approve-request');
    assert.deepEqual(JSON.parse(post.body), { requestId: f.requestId }, 'the post carries only the request id');

    await waitFor(() => f.h.router.sendRequests.get(f.requestId)?.status === 'approved', 'the store to show approved');
    await waitFor(() => page.inFlight() === 0, 'in-flight requests');
    await waitFor(() => onlyRow(page.win)?.textContent?.includes(APPROVED_LABEL) === true, 'the row to show approved');

    const after = onlyRow(page.win);
    assert.equal(after?.querySelectorAll('button').length ?? 0, 0, 'an approved request has no buttons');
    assert.equal(after?.textContent?.includes(PREVIEW) ?? false, false, 'once decided, the preview is no longer shown');
    assert.deepEqual(page.errors, [], 'no script errors');
  } finally {
    await waitFor(() => page.inFlight() === 0, 'in-flight requests');
    page.win.close();
    await stopDashboard(running.server);
    closeQuietly(f.h.store);
    f.h.cleanup();
  }
});

test('page: cancelling the confirm posts nothing, and reject posts the request id', async () => {
  const f = await pendingFixture();
  const running = await startDashboard(f.h);
  const declined = openPage(running.base, false);
  try {
    await waitFor(() => declined.win.document.querySelectorAll('#send-requests tbody tr').length === 1, 'the pending request row');
    const row = onlyRow(declined.win);
    const reject = [...(row?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'رد');
    assert.ok(reject);
    reject?.dispatchEvent(new declined.win.MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(declined.posts.length, 0, 'a declined confirm sends no request');
    assert.equal(f.h.router.sendRequests.get(f.requestId)?.status, 'pending', 'the request stays pending');
    assert.equal(declined.win.document.querySelectorAll('#send-requests tbody tr button').length, 2, 'the buttons are still there');
  } finally {
    await waitFor(() => declined.inFlight() === 0, 'in-flight requests');
    declined.win.close();
    await stopDashboard(running.server);
    closeQuietly(f.h.store);
    f.h.cleanup();
  }

  const g = await pendingFixture();
  const running2 = await startDashboard(g.h);
  const accepted = openPage(running2.base, true);
  try {
    await waitFor(() => accepted.win.document.querySelectorAll('#send-requests tbody tr').length === 1, 'the pending request row');
    const row = onlyRow(accepted.win);
    const reject = [...(row?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'رد');
    reject?.dispatchEvent(new accepted.win.MouseEvent('click', { bubbles: true }));
    await waitFor(() => accepted.posts.length === 1, 'the reject post');
    const [post] = accepted.posts;
    assert.ok(post, 'one post was made');
    assert.equal(post.url, '/api/actions/reject-request');
    assert.deepEqual(JSON.parse(post.body), { requestId: g.requestId });
    await waitFor(() => g.h.router.sendRequests.get(g.requestId)?.status === 'rejected', 'the store to show rejected');
    await waitFor(() => accepted.inFlight() === 0, 'in-flight requests');
    assert.deepEqual(accepted.errors, [], 'no script errors');
  } finally {
    await waitFor(() => accepted.inFlight() === 0, 'in-flight requests');
    accepted.win.close();
    await stopDashboard(running2.server);
    closeQuietly(g.h.store);
    g.h.cleanup();
  }
});
