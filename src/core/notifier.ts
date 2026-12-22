import type { PauseKind } from './contracts.js';
import type { Store } from './store.js';

/**
 * Notification for the three stops the manager must see (Commit 5):
 * WAITING_FOR_USER, RATE_LIMITED and HUMAN_APPROVAL_REQUIRED.
 *
 * Channel: the decision (desktop, console, file) is still open (open item 4),
 * so delivery goes through NoticeSink. Every notice is stored as a task event
 * first, so nothing is lost when no sink is attached.
 *
 * A notice is sent once per (task, kind, reason). It is cleared when the task
 * resumes or ends, so a new stop is announced again.
 */

export interface Notice {
  kind: PauseKind;
  taskId: string;
  correlationId: string;
  reason: string;
  /** When a queued retry will happen (RATE_LIMITED), otherwise null. */
  retryAt: string | null;
}

/**
 * What the manager should do about a stop (Commit 6):
 *  - resume: check the chat, then resume the task
 *  - approve-send: a send needs approval; resume asks again when the task runs
 *  - wait-retry: nothing to do; the queue retries at retryAt
 */
export type NoticeAction = 'resume' | 'approve-send' | 'wait-retry';

/** A notice as sinks receive it. Versioned, with the action and the command to run. */
export interface StructuredNotice extends Notice {
  v: 1;
  action: NoticeAction;
  /** The ops command that acts on it, or null when nothing is needed. */
  command: string | null;
}

export const NOTICE_PAYLOAD_VERSION = 1 as const;

export function describeNotice(notice: Notice): { action: NoticeAction; command: string | null } {
  switch (notice.kind) {
    case 'WAITING_FOR_USER':
      return { action: 'resume', command: `ops resume ${notice.taskId}` };
    case 'HUMAN_APPROVAL_REQUIRED':
      return { action: 'approve-send', command: `ops resume ${notice.taskId}` };
    case 'RATE_LIMITED':
      return { action: 'wait-retry', command: null };
  }
}

export interface NoticeSink {
  deliver(notice: StructuredNotice): void;
}

export class Notifier {
  private readonly open = new Map<string, string>();

  constructor(
    private readonly store: Store,
    private readonly sinks: NoticeSink[] = [],
  ) {}

  /** Returns false when the same notice is already open for the task. */
  notify(notice: Notice): boolean {
    const key = `${notice.kind}|${notice.reason}`;
    if (this.open.get(notice.taskId) === key) {
      return false;
    }
    this.open.set(notice.taskId, key);
    const structured: StructuredNotice = { v: NOTICE_PAYLOAD_VERSION, ...describeNotice(notice), ...notice };
    this.store.appendEvent({
      taskId: notice.taskId,
      type: 'NoticeSent',
      payload: {
        v: NOTICE_PAYLOAD_VERSION,
        kind: notice.kind,
        reason: notice.reason,
        retryAt: notice.retryAt,
        action: structured.action,
        command: structured.command,
      },
    });
    for (const sink of this.sinks) {
      try {
        sink.deliver(structured);
      } catch {
        // A broken sink must never stop the queue; the stored notice remains.
      }
    }
    return true;
  }

  clear(taskId: string): void {
    this.open.delete(taskId);
  }
}

/** Keeps notices in memory (tests and the ops report). */
export class MemoryNoticeSink implements NoticeSink {
  readonly notices: StructuredNotice[] = [];

  deliver(notice: StructuredNotice): void {
    this.notices.push(notice);
  }
}

/** Prints one line per notice. The reason never contains message text. */
export class ConsoleNoticeSink implements NoticeSink {
  deliver(notice: StructuredNotice): void {
    const retry = notice.retryAt ? ` retry at ${notice.retryAt}` : '';
    const next = notice.command ? ` -> ${notice.command}` : '';
    console.log(`[nova:${notice.kind}] task ${notice.taskId}: ${notice.reason}${retry} (${notice.action})${next}`);
  }
}
