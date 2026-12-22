import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import type { Router } from '../core/router.js';
import type { Store } from '../core/store.js';
import { dashboardHtml, dashboardScript } from './page.js';
import { DashboardActionError, isDashboardAction, runAction } from './actions.js';
import { buildOverview, buildTaskDetail } from './view.js';

/**
 * HTTP layer of the manager dashboard (Commit 8). Standard library only.
 *
 * Reads (GET) never change anything. Actions (POST) need all of:
 *  - the header `X-Nova-Action: 1`, which a plain cross-site form cannot send
 *    (it would need a CORS preflight, and this server answers none);
 *  - a JSON content type and a small body (4 KB);
 *  - one of the four known actions.
 * Responses carry no-store caching and a strict CSP. The page is served with
 * no inline script and never builds HTML from data.
 */

export const ACTION_HEADER = 'x-nova-action';
export const MAX_BODY_BYTES = 4 * 1024;

export interface DashboardServerOptions {
  store: Store;
  router: Router;
  /** The manager's name, written to the audit trail for every action. */
  operator: string;
  now?: () => Date;
  taskLimit?: number;
  maxBodyBytes?: number;
}

export function createDashboardServer(options: DashboardServerOptions): Server {
  const maxBody = options.maxBodyBytes ?? MAX_BODY_BYTES;
  return createServer((req, res) => {
    handle(req, res, options, maxBody).catch(() => {
      // Details stay out of the response; the audit trail has the action records.
      sendJson(res, 500, { error: 'internal error' });
    });
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, options: DashboardServerOptions, maxBody: number): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://dashboard.local');
  const path = url.pathname;
  const method = req.method ?? 'GET';
  const now = options.now ?? (() => new Date());

  if (path === '/') {
    return method === 'GET' ? sendText(res, 200, 'text/html; charset=utf-8', dashboardHtml(), true) : sendMethodNotAllowed(res, 'GET');
  }
  if (path === '/app.js') {
    return method === 'GET' ? sendText(res, 200, 'text/javascript; charset=utf-8', dashboardScript(), false) : sendMethodNotAllowed(res, 'GET');
  }
  if (path === '/api/overview') {
    if (method !== 'GET') {
      return sendMethodNotAllowed(res, 'GET');
    }
    const overview = buildOverview(options.store, options.router, { now: now(), taskLimit: options.taskLimit });
    return sendJson(res, 200, overview);
  }
  const taskMatch = /^\/api\/tasks\/([A-Za-z0-9._:-]{1,80})$/.exec(path);
  if (taskMatch) {
    if (method !== 'GET') {
      return sendMethodNotAllowed(res, 'GET');
    }
    const detail = buildTaskDetail(options.store, options.router, taskMatch[1] as string, now());
    return detail ? sendJson(res, 200, detail) : sendJson(res, 404, { error: 'unknown task' });
  }
  const actionMatch = /^\/api\/actions\/([a-z-]+)$/.exec(path);
  if (actionMatch) {
    if (method !== 'POST') {
      return sendMethodNotAllowed(res, 'POST');
    }
    const name = actionMatch[1] as string;
    if (!isDashboardAction(name)) {
      return sendJson(res, 404, { error: 'unknown action' });
    }
    if (req.headers[ACTION_HEADER] !== '1') {
      return sendJson(res, 403, { error: `actions need the ${ACTION_HEADER} header`, code: 'MISSING_HEADER' });
    }
    const contentType = req.headers['content-type'] ?? '';
    if (!contentType.toLowerCase().startsWith('application/json')) {
      return sendJson(res, 415, { error: 'actions take application/json', code: 'BAD_CONTENT_TYPE' });
    }
    const body = await readBody(req, maxBody);
    if (body === 'too-large') {
      return sendJson(res, 413, { error: 'request body is too large', code: 'TOO_LARGE' });
    }
    const parsed = parseBody(body);
    if (parsed === null) {
      return sendJson(res, 400, { error: 'body must be a JSON object', code: 'BAD_JSON' });
    }
    try {
      const result = await runAction({ store: options.store, router: options.router, operator: options.operator }, name, parsed);
      return sendJson(res, 200, result);
    } catch (error) {
      if (error instanceof DashboardActionError) {
        return sendJson(res, error.status, { error: error.message, code: error.code });
      }
      throw error;
    }
  }
  return sendJson(res, 404, { error: 'not found' });
}

async function readBody(req: IncomingMessage, maxBody: number): Promise<string | 'too-large'> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > maxBody) {
      req.resume();
      return 'too-large';
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseBody(raw: string): Record<string, unknown> | null {
  if (raw.trim().length === 0) {
    return {};
  }
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const COMMON_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, type: string, body: string, isPage: boolean): void {
  const headers: Record<string, string> = { ...COMMON_HEADERS, 'Content-Type': type };
  if (isPage) {
    headers['Content-Security-Policy'] =
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    headers['X-Frame-Options'] = 'DENY';
  }
  res.writeHead(status, headers);
  res.end(body);
}

function sendMethodNotAllowed(res: ServerResponse, allowed: string): void {
  res.writeHead(405, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8', Allow: allowed });
  res.end(JSON.stringify({ error: 'method not allowed' }));
}
