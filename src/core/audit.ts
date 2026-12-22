import type { AuditEvent, AuditEventType } from './contracts.js';
import { redactObject } from './redact.js';
import type { Store } from './store.js';

/**
 * Audit trail (ChatGPT, pre-condition #6: audit from day one).
 * Every payload is redacted before it is written, so secrets and contact
 * numbers can never reach a text log or the model.
 */
export class AuditTrail {
  constructor(private readonly store: Store) {}

  record(
    type: AuditEventType,
    input: {
      taskId?: string | null;
      correlationId?: string | null;
    } & Record<string, unknown> = {},
  ): void {
    const { taskId = null, correlationId = null, ...payload } = input;
    this.store.appendAudit({
      taskId: taskId ?? null,
      correlationId: correlationId ?? null,
      type,
      payload: redactObject(payload),
    });
  }

  list(taskId?: string): AuditEvent[] {
    return this.store.listAudit(taskId);
  }
}
