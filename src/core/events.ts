import { EventEmitter } from 'node:events';

/**
 * Event-driven Orchestrator (ChatGPT, pre-condition #2).
 *
 * One naming set for the whole project (Commit 2). The canonical names are
 * the ones in spec v0.1 section 8.1; ChatGPT's proposed names map onto them:
 *   TaskCreated           = TaskCreated
 *   MessageQueued         = MessageQueued
 *   AdapterStarted        = AdapterReady   (the adapter passed its capability check)
 *   ReplyReceived         = ReplyReceived
 *   Completed             = TaskCompleted
 *
 * Order of one relay (per hop: queued, ready, sent, reply):
 *   TaskCreated, then for each hop
 *     MessageQueued -> AdapterReady -> MessageSent -> ReplyReceived,
 *   then RouteCompleted -> TaskCompleted.
 * A hop that was already delivered emits MessageSkipped instead.
 * A pause emits TaskWaitingForUser; an error emits TaskFailed.
 */
export interface NovaEventMap {
  TaskCreated: { taskId: string; correlationId: string; hops: number };
  MessageQueued: { taskId: string; correlationId: string; toId: string };
  AdapterReady: {
    taskId: string;
    adapterId: string;
    adapterVersion: string;
    contractVersion: string;
    domVersion: string | null;
  };
  MessageSent: { taskId: string; toId: string; contentHash: string };
  ReplyReceived: { taskId: string; fromId: string; length: number };
  RouteCompleted: { taskId: string; hops: number };
  MessageSkipped: { taskId: string; toId: string; contentHash: string; reason: string };
  TaskWaitingForUser: {
    taskId: string;
    reason: string;
    kind?: 'WAITING_FOR_USER' | 'RATE_LIMITED' | 'HUMAN_APPROVAL_REQUIRED';
    retryAfterMs?: number;
  };
  TaskCompleted: { taskId: string };
  TaskFailed: { taskId: string; error: string };
}

export type NovaEventName = keyof NovaEventMap;

/** Every event name, in one list, so tests and listeners cannot drift apart. */
export const NOVA_EVENT_NAMES: readonly NovaEventName[] = [
  'TaskCreated',
  'MessageQueued',
  'AdapterReady',
  'MessageSent',
  'ReplyReceived',
  'RouteCompleted',
  'MessageSkipped',
  'TaskWaitingForUser',
  'TaskCompleted',
  'TaskFailed',
];

/**
 * Version of the event payload envelope (open item 14). Bump it when the
 * envelope changes; never reuse a number.
 */
export const EVENT_PAYLOAD_VERSION = 1 as const;

/**
 * Every event carries the same envelope, so a log line can be tied to its
 * task, its correlation and its hop without reading the rest of the payload.
 * `step` is the route index (0-based) or null for task-level events.
 */
export interface EventEnvelope {
  v: typeof EVENT_PAYLOAD_VERSION;
  taskId: string;
  correlationId: string;
  step: number | null;
}

export type NovaEventPayload<K extends NovaEventName> = NovaEventMap[K] & EventEnvelope;

export class NovaEventBus extends EventEmitter {
  emitEvent<K extends NovaEventName>(name: K, payload: NovaEventPayload<K>): void {
    this.emit(name, payload);
  }
}
