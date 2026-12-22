import { randomUUID } from 'node:crypto';

import type { AuditEventType } from './contracts.js';
import { redactText } from './redact.js';
import type { SendRequestRecord, SendRequestStatus, Store } from './store.js';

/**
 * Human approval of one messenger send attempt (Commit 14, the second condition
 * of the send gate). Lifecycle:
 *
 *   pending --approve--> approved --consume (by the sending process)--> consumed
 *   pending --reject---> rejected
 *   pending or approved --time runs out--> expired
 *   pending or approved --emergency stop--> rejected (decided by the system)
 *
 * Each request is for one send attempt. An approval is single use: consume() is
 * one atomic UPDATE, so a second send needs a second request and a second
 * approval. Every transition writes a timeline event and an audit row. Neither
 * carries the preview text.
 *
 * Reads (get, list) change nothing. Expiry is applied by the writers (poll,
 * approve, reject), and list() shows an open request whose time ran out as
 * expired.
 */

export const SEND_REQUEST_TTL_MS = 10 * 60_000;

export interface CreateSendRequestInput {
  taskId: string;
  messageId: string;
  correlationId: string;
  adapterId: string;
  draftHash: string;
  /** Text the approver reads. Redacted and cut by the caller; redacted again here. */
  preview: string;
}

export interface SendRequestsOptions {
  now?: () => Date;
  ttlMs?: number;
}

export class SendRequests {
  private readonly store: Store;
  private readonly now: () => Date;
  private readonly ttlMs: number;

  constructor(store: Store, options: SendRequestsOptions = {}) {
    this.store = store;
    this.now = options.now ?? (() => new Date());
    this.ttlMs = options.ttlMs ?? SEND_REQUEST_TTL_MS;
  }

  /** New pending request for one send attempt. */
  create(input: CreateSendRequestInput): SendRequestRecord {
    const now = this.now();
    const record: SendRequestRecord = {
      id: randomUUID(),
      messageId: input.messageId,
      taskId: input.taskId,
      correlationId: input.correlationId,
      adapterId: input.adapterId,
      draftHash: input.draftHash,
      preview: redactText(input.preview),
      status: 'pending',
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.ttlMs).toISOString(),
      decidedAt: null,
      decidedBy: null,
      consumedAt: null,
    };
    this.store.insertSendRequest(record);
    this.record('SendRequested', record, {});
    return record;
  }

  /** Stored record, as it is. Read-only; no expiry is applied. */
  get(id: string): SendRequestRecord | null {
    return this.store.getSendRequest(id);
  }

  /**
   * Applies expiry to one request and returns its status. The writer's view:
   * use it in the sending process, which must not act on an expired approval.
   */
  poll(id: string): SendRequestStatus {
    const record = this.require(id);
    this.expireIfDue(record);
    return this.require(id).status;
  }

  /** Manager action: approve one pending request (single use). */
  approve(id: string, by: string): SendRequestRecord {
    return this.decide(id, 'approved', by);
  }

  /** Manager action: refuse one pending request. */
  reject(id: string, by: string): SendRequestRecord {
    return this.decide(id, 'rejected', by);
  }

  /**
   * System action: the emergency stop closes an open request. Returns false when
   * the request is already closed (nothing to do).
   */
  cancel(id: string, by: string): boolean {
    const record = this.require(id);
    const now = this.now().toISOString();
    if (!this.store.cancelSendRequest(id, by, now)) {
      return false;
    }
    this.record('SendRequestRejected', record, { by, reason: 'emergency stop' });
    return true;
  }

  /**
   * Uses an approved request once. True only for the first caller; false when it
   * is not approved, was already used, or ran out of time.
   */
  consume(id: string): boolean {
    const record = this.require(id);
    const now = this.now().toISOString();
    if (!this.store.consumeSendRequest(id, now)) {
      return false;
    }
    this.record('SendRequestConsumed', record, { consumedAt: now });
    return true;
  }

  /** Applies expiry to every open request whose time ran out. Returns how many changed. */
  expireDue(): number {
    const now = this.now().toISOString();
    let changed = 0;
    for (const id of this.store.dueSendRequestIds(now)) {
      const record = this.store.getSendRequest(id);
      if (record && this.store.expireSendRequest(id, now)) {
        this.record('SendRequestExpired', record, {});
        changed += 1;
      }
    }
    return changed;
  }

  /** Newest first. Read-only: an open request whose time ran out shows as expired. */
  list(limit: number): SendRequestRecord[] {
    const now = this.now().getTime();
    return this.store.listSendRequests(limit).map((record) => {
      const open = record.status === 'pending' || record.status === 'approved';
      return open && Date.parse(record.expiresAt) <= now ? { ...record, status: 'expired' as const } : record;
    });
  }

  // ------------------------------------------------------------ internals

  private decide(id: string, status: 'approved' | 'rejected', by: string): SendRequestRecord {
    const record = this.require(id);
    this.expireIfDue(record);
    const now = this.now().toISOString();
    if (!this.store.decideSendRequest(id, status, by, now)) {
      const current = this.require(id).status;
      throw new Error(`Send request ${id} is ${current}; only a pending request can be ${status === 'approved' ? 'approved' : 'rejected'}`);
    }
    const decided = this.require(id);
    this.record(status === 'approved' ? 'SendRequestApproved' : 'SendRequestRejected', decided, { by });
    return decided;
  }

  private expireIfDue(record: SendRequestRecord): void {
    if (record.status !== 'pending' && record.status !== 'approved') {
      return;
    }
    const now = this.now().toISOString();
    if (Date.parse(record.expiresAt) <= Date.parse(now) && this.store.expireSendRequest(record.id, now)) {
      this.record('SendRequestExpired', record, {});
    }
  }

  private require(id: string): SendRequestRecord {
    const record = this.store.getSendRequest(id);
    if (!record) {
      throw new Error(`Unknown send request: ${id}`);
    }
    return record;
  }

  /** Timeline event and audit row. The payload holds ids, the adapter, the decider and the time, never the preview. */
  private record(type: AuditEventType, record: SendRequestRecord, extra: Record<string, unknown>): void {
    const common = { requestId: record.id, messageId: record.messageId, adapterId: record.adapterId, ...extra };
    this.store.appendEvent({
      taskId: record.taskId,
      type,
      payload: { ...common, v: 1, taskId: record.taskId, correlationId: record.correlationId, step: null },
    });
    this.store.appendAudit({ type, taskId: record.taskId, correlationId: record.correlationId, payload: common });
  }
}
