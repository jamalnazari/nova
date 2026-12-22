import type { Router } from '../core/router.js';
import type { Store } from '../core/store.js';

/**
 * The manager's four actions on the dashboard (Commit 8). Each one calls an
 * existing Router method; the dashboard adds only the checks below.
 *
 *  - retry:        only for FAILED tasks (the case the manager needs). Starts a
 *                  new attempt. Sends nothing by itself.
 *  - resume:       Router.resume. The task is queued; a process with the
 *                  adapters runs it. Refused while a stop is active.
 *  - approve-send: Router.approveSend. Approves one draft, single use. The send
 *                  happens when a process with the adapters runs the task.
 *  - clear-stop:   Router.clearEmergencyStop. Parked tasks still wait for resume.
 *  - approve-request / reject-request: the human gate of a messenger send
 *                  (Commit 14). Router.approveSendRequest / rejectSendRequest.
 *                  The sending process consumes an approval once, at the click.
 *
 * The dashboard never sends, types or clicks. It has no adapters.
 */

export type DashboardActionName = 'retry' | 'resume' | 'approve-send' | 'clear-stop' | 'approve-request' | 'reject-request';

export const DASHBOARD_ACTIONS: readonly DashboardActionName[] = [
  'retry',
  'resume',
  'approve-send',
  'clear-stop',
  'approve-request',
  'reject-request',
];

export class DashboardActionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DashboardActionError';
  }
}

export interface ActionContext {
  store: Store;
  router: Router;
  /** Name written to the audit trail for every action (the manager's name). */
  operator: string;
}

export interface ActionResult {
  action: DashboardActionName;
  [key: string]: unknown;
}

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,80}$/;

export async function runAction(
  context: ActionContext,
  action: DashboardActionName,
  body: Record<string, unknown>,
): Promise<ActionResult> {
  switch (action) {
    case 'retry': {
      const taskId = requireId(body, 'taskId');
      const task = context.store.getTask(taskId);
      if (!task) {
        throw notFound(`unknown task: ${taskId}`);
      }
      if (task.state !== 'FAILED') {
        throw new DashboardActionError(409, 'RETRY_NOT_FAILED', `task ${taskId} is ${task.state}; retry is for FAILED tasks`);
      }
      const next = await conflictOnFailure(() => context.router.retry(taskId));
      return { action, taskId, newTaskId: next.id, correlationId: next.correlationId, attempt: next.attempt };
    }
    case 'resume': {
      const taskId = requireId(body, 'taskId');
      if (!context.store.getTask(taskId)) {
        throw notFound(`unknown task: ${taskId}`);
      }
      conflictOnFailureSync(() => context.router.resume(taskId, context.operator));
      return { action, taskId, queued: true };
    }
    case 'approve-send': {
      const messageId = requireId(body, 'messageId');
      conflictOnFailureSync(() => context.router.approveSend(messageId, context.operator));
      return { action, messageId, approvedBy: context.operator, note: 'the send happens when a process with the adapters runs the task' };
    }
    case 'clear-stop': {
      const cleared = context.router.clearEmergencyStop(context.operator);
      return { action, cleared };
    }
    case 'approve-request': {
      const requestId = requireId(body, 'requestId');
      const record = conflictOnFailureSync(() => context.router.approveSendRequest(requestId, context.operator));
      return { action, requestId, status: record.status, approvedBy: context.operator, note: 'single use: the sending process uses it once, at the click' };
    }
    case 'reject-request': {
      const requestId = requireId(body, 'requestId');
      const record = conflictOnFailureSync(() => context.router.rejectSendRequest(requestId, context.operator));
      return { action, requestId, status: record.status, rejectedBy: context.operator };
    }
  }
}

export function isDashboardAction(value: string): value is DashboardActionName {
  return (DASHBOARD_ACTIONS as readonly string[]).includes(value);
}

function requireId(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new DashboardActionError(400, 'BAD_ID', `${field} must be a short id`);
  }
  return value;
}

function notFound(message: string): DashboardActionError {
  return new DashboardActionError(404, 'NOT_FOUND', message);
}

/** Router refusals (wrong state, stop active, approval already used) become 409; unknown ids 404. */
function mapRouterError(error: unknown): DashboardActionError {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof DashboardActionError) {
    return error;
  }
  if (message.startsWith('Unknown')) {
    return notFound(message);
  }
  return new DashboardActionError(409, 'REFUSED', message);
}

async function conflictOnFailure<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw mapRouterError(error);
  }
}

function conflictOnFailureSync<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw mapRouterError(error);
  }
}
