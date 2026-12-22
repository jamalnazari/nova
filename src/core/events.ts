import { EventEmitter } from 'node:events';

/**
 * Event-driven Orchestrator (ChatGPT, pre-condition #2).
 * The canonical relay cycle is:
 *   MessageQueued -> AdapterReady -> MessageSent -> ReplyReceived -> RouteCompleted
 */
export interface NovaEventMap {
  TaskCreated: { taskId: string; correlationId: string; hops: number };
  MessageQueued: { taskId: string; correlationId: string; toId: string };
  AdapterReady: {
    taskId: string;
    adapterId: string;
    adapterVersion: string;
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

export class NovaEventBus extends EventEmitter {
  emitEvent<K extends NovaEventName>(name: K, payload: NovaEventMap[K]): void {
    this.emit(name, payload);
  }
}
