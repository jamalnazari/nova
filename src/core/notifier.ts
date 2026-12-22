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

export interface NoticeSink {
  deliver(notice: Notice): void;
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
    this.store.appendEvent({
      taskId: notice.taskId,
      type: 'NoticeSent',
      payload: { kind: notice.kind, reason: notice.reason, retryAt: notice.retryAt },
    });
    for (const sink of this.sinks) {
      try {
        sink.deliver(notice);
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
  readonly notices: Notice[] = [];

  deliver(notice: Notice): void {
    this.notices.push(notice);
  }
}

/** Prints one line per notice. The reason never contains message text. */
export class ConsoleNoticeSink implements NoticeSink {
  deliver(notice: Notice): void {
    const retry = notice.retryAt ? ` retry at ${notice.retryAt}` : '';
    console.log(`[nova:${notice.kind}] task ${notice.taskId}: ${notice.reason}${retry}`);
  }
}
