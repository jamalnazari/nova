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
  TaskWaitingForUser: { taskId: string; reason: string };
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

export class NovaEventBus extends EventEmitter {
  emitEvent<K extends NovaEventName>(name: K, payload: NovaEventMap[K]): void {
    this.emit(name, payload);
  }
}
