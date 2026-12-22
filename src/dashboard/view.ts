import { buildStoreHealth, type HealthReport } from '../core/health.js';
import { buildMetrics, type MetricsReport } from '../core/metrics.js';
import type { Router, TaskStatus } from '../core/router.js';
import type { SendRequestRecord, SendRequestStatus, Store } from '../core/store.js';
import { buildTimeline, type TimelineEntry } from '../core/timeline.js';

/**
 * Read model for the manager dashboard (Commit 8). Every value comes from an
 * existing Core read API (Store, Router.taskStatus, buildTimeline, buildMetrics,
 * buildStoreHealth). Nothing is written, and no message text is included: the
 * timeline and status already keep text out, and this file adds no text.
 */

export const DASHBOARD_SCHEMA = 'nova.dashboard/1';

/**
 * Status of a messenger send approval, for the manager. The preview is shown
 * only while the request is pending: the approver must read it before deciding.
 * Once decided or closed, the page keeps ids and statuses only.
 */
export interface SendRequestView {
  requestId: string;
  messageId: string;
  taskId: string;
  adapterId: string;
  status: SendRequestStatus;
  createdAt: string;
  expiresAt: string;
  decidedBy: string | null;
  consumedAt: string | null;
  preview: string | null;
}

/** Status of a Draft Mode send approval (Core, Router.approveSend). */
export type CoreApprovalStatus = 'not-requested' | 'pending' | 'approved-unused' | 'consumed';

export interface OverviewTask {
  taskId: string;
  correlationId: string;
  attempt: number;
  state: string;
  error: string | null;
  currentStep: number;
  totalSteps: number;
  updatedAt: string;
  queue: string | null;
  runAfter: string | null;
  stop: { kind: string; reason: string } | null;
  /** Messages in the editor waiting for the manager's send approval. */
  pendingDrafts: { messageId: string; toId: string; approval: CoreApprovalStatus }[];
}

export interface OverviewNotice {
  taskId: string;
  at: string;
  kind: string;
  reason: string;
  action: string | null;
  retryAt: string | null;
}

export interface Overview {
  schema: typeof DASHBOARD_SCHEMA;
  at: string;
  health: HealthReport;
  emergencyStop: { by: string; reason: string; at: string } | null;
  metrics: MetricsReport;
  queue: { taskId: string; status: string; runAfter: string | null; state: string }[];
  tasks: OverviewTask[];
  notices: OverviewNotice[];
  sendRequests: SendRequestView[];
}

export interface TaskDetail {
  schema: typeof DASHBOARD_SCHEMA;
  at: string;
  status: TaskStatus;
  timeline: TimelineEntry[];
  pendingDrafts: { messageId: string; toId: string; approval: CoreApprovalStatus }[];
  sendRequests: SendRequestView[];
}

export interface ViewOptions {
  /** How many tasks the overview lists (newest first). */
  taskLimit?: number;
  now?: Date;
}

export function buildOverview(store: Store, router: Router, options: ViewOptions = {}): Overview {
  const now = options.now ?? new Date();
  const limit = options.taskLimit ?? 50;
  const tasks: OverviewTask[] = [];
  const notices: OverviewNotice[] = [];
  for (const task of store.listTasks(limit)) {
    const status = router.taskStatus(task.id);
    tasks.push(toOverviewTask(store, task, status));
    for (const event of store.listEvents(task.id)) {
      if (event.type !== 'NoticeSent') {
        continue;
      }
      const payload = parseObject(event.payload);
      notices.push({
        taskId: task.id,
        at: event.at,
        kind: stringOf(payload.kind),
        reason: stringOf(payload.reason),
        action: typeof payload.action === 'string' ? payload.action : null,
        retryAt: typeof payload.retryAt === 'string' ? payload.retryAt : null,
      });
    }
  }
  notices.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const stop = store.emergencyStop();
  return {
    schema: DASHBOARD_SCHEMA,
    at: now.toISOString(),
    health: buildStoreHealth(store, now),
    emergencyStop: stop,
    metrics: buildMetrics(store, null),
    queue: store.queueSnapshot().map((row) => ({
      taskId: row.queue.taskId,
      status: row.queue.status,
      runAfter: row.queue.runAfter,
      state: row.state,
    })),
    tasks,
    notices: notices.slice(0, 30),
    sendRequests: sendRequestViews(router, 30),
  };
}

export function buildTaskDetail(store: Store, router: Router, taskId: string, now: Date = new Date()): TaskDetail | null {
  if (!store.getTask(taskId)) {
    return null;
  }
  const status = router.taskStatus(taskId);
  return {
    schema: DASHBOARD_SCHEMA,
    at: now.toISOString(),
    status,
    timeline: buildTimeline(store, taskId),
    pendingDrafts: pendingDraftsOf(store, status.messages),
    sendRequests: sendRequestViews(router, 50).filter((request) => request.taskId === taskId),
  };
}

function pendingDraftsOf(
  store: Store,
  messages: { messageId: string; toId: string; status: string }[],
): { messageId: string; toId: string; approval: CoreApprovalStatus }[] {
  return messages
    .filter((message) => message.status === 'draft')
    .map((message) => ({ messageId: message.messageId, toId: message.toId, approval: coreApprovalOf(store, message.messageId) }));
}

/** Read-only: the Draft Mode approval row of one message, shown as a status. */
export function coreApprovalOf(store: Store, messageId: string): CoreApprovalStatus {
  const row = store.sendApprovalFor(messageId);
  if (row === null) {
    return 'not-requested';
  }
  if (row.approvedAt === null) {
    return 'pending';
  }
  return row.usedAt === null ? 'approved-unused' : 'consumed';
}

/** Newest first. list() already shows an overdue request as expired, so only a pending one has a preview. */
function sendRequestViews(router: Router, limit: number): SendRequestView[] {
  return router.sendRequests.list(limit).map((record: SendRequestRecord) => toSendRequestView(record, record.status === 'pending'));
}

export function toSendRequestView(record: SendRequestRecord, showPreview: boolean): SendRequestView {
  return {
    requestId: record.id,
    messageId: record.messageId,
    taskId: record.taskId,
    adapterId: record.adapterId,
    status: record.status,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    decidedBy: record.decidedBy,
    consumedAt: record.consumedAt,
    preview: showPreview ? record.preview : null,
  };
}

function toOverviewTask(
  store: Store,
  task: { id: string; correlationId: string; attempt: number; state: string; error: string | null; currentStep: number; totalSteps: number; updatedAt: string },
  status: TaskStatus,
): OverviewTask {
  return {
    taskId: task.id,
    correlationId: task.correlationId,
    attempt: task.attempt,
    state: task.state,
    error: task.error,
    currentStep: task.currentStep,
    totalSteps: task.totalSteps,
    updatedAt: task.updatedAt,
    queue: status.queue,
    runAfter: status.runAfter,
    stop: status.stop,
    pendingDrafts: pendingDraftsOf(store, status.messages),
  };
}

function parseObject(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
