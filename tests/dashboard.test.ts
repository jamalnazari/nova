import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { Server } from 'node:http';

import { ChatGptAdapter } from '../src/adapters/chatgpt/chatgpt-adapter.js';
import { JSDOM } from 'jsdom';

import { createDashboardServer } from '../src/dashboard/server.js';
import { dashboardHtml, dashboardScript } from '../src/dashboard/page.js';
import { FakeSitesBrowser } from './fixtures/fake-sites.js';
import { makeHarness, type Harness } from './helpers/harness.js';

/**
 * Manager dashboard tests (Commit 8). Real Router, Store and orchestrator, the
 * fixture browser (no real site), and the real HTTP server on a loopback port.
 * The dashboard is read-first: reads change nothing, actions only call Router
 * methods, and no message text reaches the page.
 */

const FAST = { sendEnableMs: 200, sendVerifyMs: 60, recoverMs: 300, pollMs: 5 };
const SECRET = 'Secret wording alpha, never shown on the dashboard';
const OPERATOR = 'nova-test-manager';
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

interface Running {
  base: string;
  server: Server;
}

async function startDashboard(h: Harness): Promise<Running> {
  const server = createDashboardServer({ store: h.store, router: h.router, operator: OPERATOR });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, server };
}

async function stopDashboard(running: Running): Promise<void> {
  running.server.closeAllConnections();
  await new Promise<void>((resolve) => running.server.close(() => resolve()));
}

const ACTION_HEADERS = { 'Content-Type': 'application/json', 'X-Nova-Action': '1' };

async function post(base: string, action: string, body: unknown, headers: Record<string, string> = ACTION_HEADERS): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${base}/api/actions/${action}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

async function getJson(base: string, path: string): Promise<{ status: number; text: string; json: Record<string, unknown> }> {
  const response = await fetch(`${base}${path}`);
  const text = await response.text();
  return { status: response.status, text, json: text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

interface Scenario {
  h: Harness;
  fake: FakeSitesBrowser;
  draftTaskId: string;
  draftMessageId: string;
  failedTaskId: string;
  completedTaskId: string;
}

/**
 * A draft waiting for approval (WAITING, notice open), a FAILED task and a
 * COMPLETED task. The last two are set on the store directly, because the
 * fixture cannot reach those states on its own.
 */
async function scenario(): Promise<Scenario> {
  const fake = new FakeSitesBrowser({ chatgpt: { replies: ['answer one'] } });
  const h = makeHarness({ adapters: [new ChatGptAdapter({ timeouts: FAST })], browser: fake, draftMode: true, readReplyTimeoutMs: 100 });
  const draft = await h.router.submit([{ toAdapterId: 'chatgpt', body: SECRET }], { correlationId: 'dash-draft' });
  await h.router.drain();
  const draftStatus = h.router.taskStatus(draft.id);
  const draftMessageId = draftStatus.messages[0]?.messageId as string;

  const failed = await h.orchestrator.createTask([{ toAdapterId: 'chatgpt', body: 'failed one' }], { correlationId: 'dash-failed' });
  h.store.setTaskState(failed.id, 'FAILED', 'simulated failure');
  const completed = await h.orchestrator.createTask([{ toAdapterId: 'chatgpt', body: 'done one' }], { correlationId: 'dash-done' });
  h.store.setTaskState(completed.id, 'COMPLETED', null);

  return { h, fake, draftTaskId: draft.id, draftMessageId, failedTaskId: failed.id, completedTaskId: completed.id };
}

test('overview lists every task with its state, pending draft and open notice, and holds no message text', async () => {
  const s = await scenario();
  const running = await startDashboard(s.h);
  try {
    const response = await getJson(running.base, '/api/overview');
    assert.equal(response.status, 200);
    assert.equal(response.json.schema, 'nova.dashboard/1');
    const tasks = response.json.tasks as { taskId: string; state: string; pendingDrafts: unknown[] }[];
    const byId = new Map(tasks.map((task) => [task.taskId, task]));
    assert.equal(byId.get(s.draftTaskId)?.state, 'WAITING_FOR_USER');
    assert.equal(byId.get(s.draftTaskId)?.pendingDrafts.length, 1);
    assert.equal(byId.get(s.failedTaskId)?.state, 'FAILED');
    assert.equal(byId.get(s.completedTaskId)?.state, 'COMPLETED');
    const notices = response.json.notices as { taskId: string; kind: string; action: string }[];
    assert.ok(notices.some((n) => n.taskId === s.draftTaskId && n.kind === 'HUMAN_APPROVAL_REQUIRED' && n.action === 'approve-send'));
    assert.equal(response.text.includes(SECRET), false, 'no message text in the overview');
    assert.equal(response.json.emergencyStop, null);
  } finally {
    await stopDashboard(running);
    s.h.cleanup();
  }
});

test('reads change nothing: the event and audit counts are the same before and after every GET', async () => {
  const s = await scenario();
  const running = await startDashboard(s.h);
  try {
    const countsBefore = JSON.stringify(s.h.store.countEventsByType(null));
    const auditBefore = s.h.store.listAudit().length;
    await getJson(running.base, '/api/overview');
    await getJson(running.base, `/api/tasks/${s.draftTaskId}`);
    await getJson(running.base, '/');
    await getJson(running.base, '/app.js');
    assert.equal(JSON.stringify(s.h.store.countEventsByType(null)), countsBefore);
    assert.equal(s.h.store.listAudit().length, auditBefore);
  } finally {
    await stopDashboard(running);
    s.h.cleanup();
  }
});

test('task detail: status, timeline and pending drafts, without message text; unknown task is 404', async () => {
  const s = await scenario();
  const running = await startDashboard(s.h);
  try {
    const detail = await getJson(running.base, `/api/tasks/${s.draftTaskId}`);
    assert.equal(detail.status, 200);
    const status = detail.json.status as { state: string; messages: { status: string }[] };
    assert.equal(status.state, 'WAITING_FOR_USER');
    assert.equal(status.messages[0]?.status, 'draft');
    const timeline = detail.json.timeline as { type: string }[];
    assert.ok(timeline.some((entry) => entry.type === 'TaskWaitingForUser'));
    assert.equal(detail.text.includes(SECRET), false, 'no message text in the detail');
    assert.equal((await getJson(running.base, '/api/tasks/no-such-task')).status, 404);
  } finally {
    await stopDashboard(running);
    s.h.cleanup();
  }
});

test('approve draft, then resume: the send happens once, after the approval; a second approval is refused', async () => {
  const s = await scenario();
  const running = await startDashboard(s.h);
  try {
    const approved = await post(running.base, 'approve-send', { messageId: s.draftMessageId });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.approvedBy, OPERATOR);
    assert.equal(s.fake.accepted('chatgpt'), 0, 'approval alone sends nothing');

    const again = await post(running.base, 'approve-send', { messageId: s.draftMessageId });
    assert.equal(again.status, 409);
    assert.equal(again.json.code, 'REFUSED');

    const resumed = await post(running.base, 'resume', { taskId: s.draftTaskId });
    assert.equal(resumed.status, 200);
    await s.h.router.drain();
    assert.equal(s.fake.accepted('chatgpt'), 1, 'sent once, after approval');
    assert.equal(s.h.router.taskStatus(s.draftTaskId).state, 'COMPLETED');
    const events = s.h.store.listEvents(s.draftTaskId).map((event) => event.type);
    assert.ok(events.includes('SendApproved'));
    assert.ok(events.includes('SendUsed'));
  } finally {
    await stopDashboard(running);
    s.h.cleanup();
  }
});

test('retry is for FAILED tasks: a COMPLETED task is refused, a FAILED task starts a new attempt', async () => {
  const s = await scenario();
  const running = await startDashboard(s.h);
  try {
    const refused = await post(running.base, 'retry', { taskId: s.completedTaskId });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.code, 'RETRY_NOT_FAILED');

    const retried = await post(running.base, 'retry', { taskId: s.failedTaskId });
    assert.equal(retried.status, 200);
    const newTaskId = retried.json.newTaskId as string;
    const next = s.h.store.getTask(newTaskId);
    assert.equal(next?.correlationId, 'dash-failed');
    assert.equal(next?.attempt, 2);
    assert.equal(s.fake.accepted('chatgpt'), 0, 'retry alone sends nothing');
  } finally {
    await stopDashboard(running);
    s.h.cleanup();
  }
});

test('emergency stop: shown on the overview, blocks resume, and clear-stop lifts it with the operator in the audit trail', async () => {
  const s = await scenario();
  const running = await startDashboard(s.h);
  try {
    s.h.router.emergencyStop('manager', 'test stop');
    const overview = await getJson(running.base, '/api/overview');
    assert.equal((overview.json.emergencyStop as { reason: string }).reason, 'test stop');

    const blocked = await post(running.base, 'resume', { taskId: s.draftTaskId });
    assert.equal(blocked.status, 409);

    const cleared = await post(running.base, 'clear-stop', {});
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.cleared, true);
    assert.equal((await getJson(running.base, '/api/overview')).json.emergencyStop, null);
    const audit = s.h.store.listAudit().filter((event) => event.type === 'EmergencyStopCleared');
    assert.equal(audit.length, 1);
    assert.equal(audit[0]?.payload.by, OPERATOR);
  } finally {
    await stopDashboard(running);
    s.h.cleanup();
  }
});

test('unknown ids are 404, malformed ids are 400, and an unknown action is 404', async () => {
  const s = await scenario();
  const running = await startDashboard(s.h);
  try {
    assert.equal((await post(running.base, 'resume', { taskId: 'no-such-task' })).status, 404);
    const bad = await post(running.base, 'resume', { taskId: 'bad id!' });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, 'BAD_ID');
    assert.equal((await post(running.base, 'approve-send', { messageId: 'no-such-message' })).status, 404);
    assert.equal((await post(running.base, 'delete-everything', {})).status, 404);
  } finally {
    await stopDashboard(running);
    s.h.cleanup();
  }
});

test('an action needs the custom header, a JSON content type, a small JSON object body', async () => {
  const s = await scenario();
  const running = await startDashboard(s.h);
  try {
    const noHeader = await post(running.base, 'clear-stop', {}, { 'Content-Type': 'application/json' });
    assert.equal(noHeader.status, 403);
    assert.equal(noHeader.json.code, 'MISSING_HEADER');

    const formType = await post(running.base, 'clear-stop', {}, { 'Content-Type': 'text/plain', 'X-Nova-Action': '1' });
    assert.equal(formType.status, 415);

    const big = await post(running.base, 'resume', { taskId: s.draftTaskId, padding: 'x'.repeat(5000) });
    assert.equal(big.status, 413);

    const broken = await post(running.base, 'resume', '{not json');
    assert.equal(broken.status, 400);
    assert.equal(broken.json.code, 'BAD_JSON');

    const array = await post(running.base, 'resume', '[1,2]');
    assert.equal(array.status, 400);
  } finally {
    await stopDashboard(running);
    s.h.cleanup();
  }
});

test('methods and routes: GET on an action is 405, POST on a read is 405, unknown route is 404', async () => {
  const s = await scenario();
  const running = await startDashboard(s.h);
  try {
    const getAction = await fetch(`${running.base}/api/actions/resume`);
    assert.equal(getAction.status, 405);
    assert.equal(getAction.headers.get('allow'), 'POST');
    const postRead = await fetch(`${running.base}/api/overview`, { method: 'POST', headers: ACTION_HEADERS, body: '{}' });
    assert.equal(postRead.status, 405);
    assert.equal((await getJson(running.base, '/nowhere')).status, 404);
  } finally {
    await stopDashboard(running);
    s.h.cleanup();
  }
});

test('the page is served with a strict CSP and no inline script; the script never uses innerHTML or eval', async () => {
  const s = await scenario();
  const running = await startDashboard(s.h);
  try {
    const page = await fetch(`${running.base}/`);
    assert.equal(page.status, 200);
    const csp = page.headers.get('content-security-policy') ?? '';
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.equal(page.headers.get('cache-control'), 'no-store');
    const html = await page.text();
    assert.match(html, /<script src="\/app.js"/);
    assert.equal(/<script>/.test(html), false, 'no inline script');

    const script = await fetch(`${running.base}/app.js`);
    assert.match(script.headers.get('content-type') ?? '', /javascript/);
    const source = await script.text();
    assert.equal(source.includes('innerHTML'), false);
    assert.equal(/\beval\s*\(/.test(source), false);
  } finally {
    await stopDashboard(running);
    s.h.cleanup();
  }
});

test('the page knows the four task states and offers the manager actions', () => {
  const script = dashboardScript();
  for (const state of ['RUNNING', 'WAITING_FOR_USER', 'FAILED', 'COMPLETED']) {
    assert.ok(script.includes(`${state}:`), `${state} has a label`);
  }
  for (const action of ['retry', 'resume', 'approve-send', 'clear-stop']) {
    assert.ok(script.includes(`"${action}"`), `${action} is offered`);
  }
});

test('the dashboard source reads through Core APIs: no write call in the view, the server or the page', () => {
  const writes = /appendEvent|appendAudit|insertMessage|createTask|setTaskState|updateMessage|setEmergencyStop|queueInsert|sendApprove|sendConsume|sendPending|resendApprove/;
  for (const file of ['view.ts', 'server.ts']) {
    const source = readFileSync(join(projectRoot, 'src', 'dashboard', file), 'utf8');
    assert.equal(writes.test(source), false, `${file} must not write to the store directly`);
  }
});

test('the dashboard never touches the browser layer or Playwright, and imports only known Core and adapter ids', () => {
  const dir = join(projectRoot, 'src', 'dashboard');
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
    const source = readFileSync(join(dir, file), 'utf8');
    assert.equal(/playwright|\/browser\//.test(source), false, `${file} must not import the browser layer`);
    const adapterImports = [...source.matchAll(/from\s+'([^']*adapters[^']*)'/g)].map((match) => match[1]);
    for (const imported of adapterImports) {
      assert.equal(imported, '../adapters/known-adapters.js', `${file} may import only the known adapter ids`);
    }
  }
});

test('the server binary refuses a non-loopback address unless explicitly allowed, and a bad port', () => {
  const built = join(projectRoot, 'dist', 'src', 'dashboard', 'main.js');
  const remote = spawnSync(process.execPath, [built], {
    env: { PATH: process.env.PATH ?? '', NOVA_DASHBOARD_HOST: '0.0.0.0', NOVA_DB_PATH: join(projectRoot, 'data', 'test-dashboard-unused.db') },
    encoding: 'utf8',
  });
  assert.equal(remote.status, 2);
  assert.match(remote.stderr, /refusing to listen on 0\.0\.0\.0/);

  const badPort = spawnSync(process.execPath, [built], {
    env: { PATH: process.env.PATH ?? '', NOVA_DASHBOARD_PORT: 'abc', NOVA_DB_PATH: join(projectRoot, 'data', 'test-dashboard-unused.db') },
    encoding: 'utf8',
  });
  assert.equal(badPort.status, 2);
});

test('the server binary starts on loopback and serves the page', async () => {
  const built = join(projectRoot, 'dist', 'src', 'dashboard', 'main.js');
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const child = spawn(process.execPath, [built], {
    env: { PATH: process.env.PATH ?? '', NOVA_DASHBOARD_PORT: String(port), NOVA_DB_PATH: join(projectRoot, 'data', `test-dashboard-${port}.db`) },
  });
  try {
    let output = '';
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no banner; output: ${output}`)), 10_000);
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('Nova dashboard:')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', () => reject(new Error(`exited early: ${output}`)));
    });
    const response = await fetch(`http://127.0.0.1:${port}/api/overview`);
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { schema: string }).schema, 'nova.dashboard/1');
  } finally {
    child.kill('SIGTERM');
  }
});

test('the page script runs in a DOM: tasks render, a task opens, and a draft is approved through the real server', async () => {
  const s = await scenario();
  const running = await startDashboard(s.h);
  const dom = new JSDOM(dashboardHtml(), { runScripts: 'outside-only', url: `${running.base}/` });
  const win = dom.window as unknown as Window & typeof globalThis;
  const errors: string[] = [];
  let inFlight = 0;
  win.addEventListener('error', (event: ErrorEvent) => errors.push(event.message));
  const wait = async (check: () => boolean, label: string): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (!check()) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for: ${label}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  try {
    // The page script uses relative URLs; the jsdom window is pointed at the real server.
    (win as unknown as { fetch: typeof fetch }).fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      inFlight += 1;
      return fetch(`${running.base}${String(input)}`, init).finally(() => {
        inFlight -= 1;
      });
    };
    (win as unknown as { confirm: () => boolean }).confirm = () => true;
    win.eval(dashboardScript());

    const doc = win.document;
    await wait(() => doc.querySelectorAll('#tasks tbody tr').length === 3, 'three task rows');
    assert.ok(doc.getElementById('tasks')?.textContent?.includes('منتظر مدیر'));
    // Health means "no stop and the adapters are fine". A task waiting for the manager is
    // normal, so the pill stays healthy and the WAITING card shows it instead.
    assert.equal(doc.getElementById('health')?.textContent, 'سالم');
    assert.ok(doc.getElementById('cards')?.textContent?.includes('WAITING'));

    const draftRow = [...doc.querySelectorAll('#tasks tbody tr')].find((row) => row.textContent?.includes(s.draftTaskId.slice(0, 8)));
    assert.ok(draftRow, 'the draft task row is listed');
    draftRow.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    await wait(() => doc.getElementById('detail-body')?.textContent?.includes('تأیید ارسال این پیش‌نویس') === true, 'draft approve button');

    const approve = [...doc.querySelectorAll('#detail-body button')].find((button) => button.textContent === 'تأیید ارسال این پیش‌نویس');
    assert.ok(approve);
    approve.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    await wait(() => doc.getElementById('flash')?.textContent?.startsWith('انجام شد') === true, 'approval confirmation');

    const approval = s.h.store.sendApprovalFor(s.draftMessageId);
    assert.ok(approval?.approvedAt, 'the approval reached the store through the button');
    assert.equal(approval?.approvedBy, OPERATOR);
    assert.equal(s.fake.accepted('chatgpt'), 0, 'the page approved only; nothing was sent');
    assert.deepEqual(errors, [], 'no script errors');
  } finally {
    // A refresh started by the last click may still be in flight. Let it finish before the
    // window closes, so no page callback runs against a closed document.
    await wait(() => inFlight === 0, 'in-flight requests');
    await new Promise((resolve) => setTimeout(resolve, 50));
    win.close();
    await stopDashboard(running);
    s.h.cleanup();
  }
});
