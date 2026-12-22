import { createHash } from 'node:crypto';

import { HumanInterventionRequiredError } from '../../core/errors.js';
import { SendRequests } from '../../core/send-requests.js';
import type { Store } from '../../core/store.js';
import type { SendApprovalPort, SendApprovalRequest } from './messenger-adapter.js';

/**
 * The live second condition of the send gate (Commit 14). It is the
 * SendApprovalPort that the runner gives to the messenger adapters, and it talks
 * to the manager through the store, not a prompt:
 *
 *  1. it refuses while an emergency stop is active (no request is made),
 *  2. it binds the send to exactly one message that is in status 'sent' with the
 *     same draft text (sha256). The orchestrator marks the message 'sent' before it
 *     calls adapter.send(), so the message is already 'sent' when this runs (checked
 *     by the approve test in tests/send-approval-port.test.ts). Zero or several
 *     matches: refused, nothing is sent,
 *  3. it creates one pending request, and waits. The dashboard or the CLI approves
 *     or rejects it; nothing else can,
 *  4. it consumes an approved request once and returns true. A rejected, expired
 *     or stopped request returns false. The adapter then keeps the draft.
 *
 * The runner process must be running for the wait to end. The dashboard and the
 * CLI never send: they only decide the request.
 */

export const STORE_APPROVAL_POLL_MS = 500;

export interface StoreSendApprovalOptions {
  /** How long a request waits for the manager (default: SEND_REQUEST_TTL_MS in send-requests.ts). */
  ttlMs?: number;
  pollMs?: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export class StoreSendApprovalPort implements SendApprovalPort {
  private readonly store: Store;
  private readonly requests: SendRequests;
  private readonly pollMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(store: Store, options: StoreSendApprovalOptions = {}) {
    this.store = store;
    this.requests = new SendRequests(store, { now: options.now, ttlMs: options.ttlMs });
    this.pollMs = options.pollMs ?? STORE_APPROVAL_POLL_MS;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async requestSendApproval(request: SendApprovalRequest): Promise<boolean> {
    if (this.store.emergencyStop() !== null) {
      throw new HumanInterventionRequiredError(
        `an emergency stop is active; nothing is sent to '${request.adapterId}' until it is cleared`,
        request.adapterId,
      );
    }
    const message = bindSentMessage(this.store, request.adapterId, request.draftHash);
    if (message === null) {
      throw new HumanInterventionRequiredError(
        `could not match this send to exactly one message for '${request.adapterId}'; nothing was sent`,
        request.adapterId,
      );
    }
    const record = this.requests.create({
      taskId: message.taskId,
      messageId: message.id,
      correlationId: message.correlationId,
      adapterId: request.adapterId,
      draftHash: request.draftHash,
      preview: request.preview,
    });

    for (;;) {
      if (this.store.emergencyStop() !== null) {
        this.requests.cancel(record.id, 'system:emergency-stop');
        return false;
      }
      const status = this.requests.poll(record.id);
      if (status === 'approved') {
        return this.requests.consume(record.id);
      }
      if (status !== 'pending') {
        // rejected, expired, or already consumed: the human did not approve this send.
        return false;
      }
      await this.sleep(this.pollMs);
    }
  }
}

/** The one message in status 'sent' whose text has this hash, or null when there is not exactly one. */
export function bindSentMessage(
  store: Store,
  toAdapterId: string,
  draftHash: string,
): { id: string; taskId: string; correlationId: string } | null {
  const matches = store
    .sentMessagesTo(toAdapterId)
    .filter((message) => createHash('sha256').update(message.body).digest('hex') === draftHash);
  return matches.length === 1 ? { id: matches[0]!.id, taskId: matches[0]!.taskId, correlationId: matches[0]!.correlationId } : null;
}
