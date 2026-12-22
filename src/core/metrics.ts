import type { Store } from './store.js';

/**
 * Metrics (Commit 6, read-only). Counts only: events by type, messages by
 * target and status, tasks by state. No message text, no ids of people.
 */

export interface MetricsReport {
  schema: 'nova.metrics/1';
  since: string | null;
  events: Record<string, number>;
  messages: { toId: string; status: string; count: number }[];
  tasks: Record<string, number>;
}

export function buildMetrics(store: Store, sinceIso: string | null = null): MetricsReport {
  return {
    schema: 'nova.metrics/1',
    since: sinceIso,
    events: store.countEventsByType(sinceIso),
    messages: store.countMessagesByAdapterAndStatus(),
    tasks: store.countTasksByState(),
  };
}
