import type { Store } from './store.js';

/**
 * Timeline of one task (Commit 5): every stored event in order, with a short
 * human summary. Built only from stored task events, so it shows what really
 * happened, including state changes, queue decisions, notices and approvals.
 * Message text is never stored in events, so it never appears here.
 */

export interface TimelineEntry {
  index: number;
  at: string;
  type: string;
  step: number | null;
  summary: string;
}

export function buildTimeline(store: Store, taskId: string): TimelineEntry[] {
  return store.listEvents(taskId).map((event, index) => {
    const payload = parse(event.payload);
    return {
      index: index + 1,
      at: event.at,
      type: event.type,
      step: typeof payload.step === 'number' ? payload.step : null,
      summary: summarize(event.type, payload),
    };
  });
}

export function formatTimeline(entries: TimelineEntry[]): string {
  return entries
    .map((entry) => {
      const step = entry.step === null ? '   ' : `#${entry.step}`.padEnd(3);
      return `${String(entry.index).padStart(3)}  ${entry.at}  ${step} ${entry.type.padEnd(20)} ${entry.summary}`;
    })
    .join('\n');
}

function parse(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return value === undefined || value === null ? '' : String(value);
}

function summarize(type: string, p: Record<string, unknown>): string {
  switch (type) {
    case 'TaskCreated':
      return `${text(p, 'hops')} hop(s)`;
    case 'TaskStateChanged':
      return `${text(p, 'from')} -> ${text(p, 'to')}`;
    case 'TaskQueued':
      return p.runAfter ? `queued, due ${text(p, 'runAfter')}` : 'queued';
    case 'TaskLeased':
      return `leased adapters: ${Array.isArray(p.adapters) ? p.adapters.join(', ') : ''}`;
    case 'TaskParked':
      return `parked (${text(p, 'kind')})${p.runAfter ? `, retry ${text(p, 'runAfter')}` : ''}`;
    case 'TaskResumed':
      return `resumed by ${text(p, 'by')}`;
    case 'TaskWaitingForUser':
      return `${text(p, 'kind') || 'WAITING_FOR_USER'}: ${text(p, 'reason')}`;
    case 'NoticeSent':
      return `notice ${text(p, 'kind')}`;
    case 'ResendApproved':
      return `resend approved for message ${text(p, 'messageId')} by ${text(p, 'approvedBy')}`;
    case 'ResendUsed':
      return `resend approval used for message ${text(p, 'messageId')}`;
    case 'SendApproved':
      return `send approved for message ${text(p, 'messageId')} by ${text(p, 'approvedBy')}`;
    case 'SendUsed':
      return `send approval used for message ${text(p, 'messageId')}`;
    case 'SendRequested':
      return `send request for ${text(p, 'adapterId')} (message ${text(p, 'messageId')})`;
    case 'SendRequestApproved':
      return `send request approved by ${text(p, 'by')} (single use)`;
    case 'SendRequestRejected':
      return `send request rejected by ${text(p, 'by')}`;
    case 'SendRequestConsumed':
      return `send request used for ${text(p, 'adapterId')}`;
    case 'SendRequestExpired':
      return `send request expired for ${text(p, 'adapterId')}`;
    case 'MessageQueued':
      return `-> ${text(p, 'toId')}`;
    case 'AdapterReady':
      return `${text(p, 'adapterId')} v${text(p, 'adapterVersion')} (dom ${text(p, 'domVersion') || '-'})`;
    case 'MessageSent':
      return `sent -> ${text(p, 'toId')}`;
    case 'ReplyReceived':
      return `reply from ${text(p, 'fromId')} (${text(p, 'length')} chars)`;
    case 'MessageSkipped':
      return `skipped -> ${text(p, 'toId')} (${text(p, 'reason')})`;
    case 'RouteCompleted':
      return `route done, ${text(p, 'hops')} hop(s)`;
    case 'TaskCompleted':
      return 'task completed';
    case 'TaskFailed':
      return `failed: ${text(p, 'error')}`;
    default:
      return '';
  }
}
