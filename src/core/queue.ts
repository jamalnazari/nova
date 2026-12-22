import type { Store, QueueRow } from './store.js';

/**
 * Task queue with per-adapter leases (Commit 5).
 *
 * Rules:
 *  - Turn order: entries are served by seq (enqueue order). Within one adapter,
 *    tasks never overtake each other.
 *  - Exclusion: a task runs only if it can lease every adapter in its route,
 *    and no earlier unfinished task is waiting on one of those adapters.
 *    A parked or delayed task keeps its turn: it blocks its adapters until it
 *    runs or is cancelled.
 *  - Leases expire. If the owner crashes, recoverExpired() puts the task back
 *    in the queue, and the Orchestrator resumes it from the stored state.
 *
 * All decisions run inside one IMMEDIATE transaction (Store.transaction).
 */

export interface ClaimRequest {
  now: Date;
  owner: string;
  leaseMs: number;
  /** Adapter ids the task writes to (its route). */
  resourcesOf: (taskId: string) => string[];
}

export interface Claim {
  taskId: string;
  resources: string[];
  leaseUntil: string;
}

export class TaskQueue {
  constructor(private readonly store: Store) {}

  /** Adds a task at the end of the line. Idempotent: an existing entry is left as it is. */
  enqueue(taskId: string, now: Date): boolean {
    return this.store.queueInsert(taskId, now.toISOString());
  }

  get(taskId: string): QueueRow | null {
    return this.store.queueGet(taskId);
  }

  list(): QueueRow[] {
    return this.store.queueList();
  }

  /** Picks the first entry that may run now. Returns null when nothing can run. */
  claimNext(request: ClaimRequest): Claim | null {
    return this.store.transaction(() => {
      const nowIso = request.now.toISOString();
      const blocked = new Set<string>();

      for (const row of this.store.queueList()) {
        if (row.status === 'done') {
          continue;
        }
        const resources = request.resourcesOf(row.taskId);

        if (row.status === 'running') {
          // Its leases are the block. Nothing else to decide here.
          resources.forEach((resource) => blocked.add(resource));
          continue;
        }

        const due = row.status === 'queued' && (row.runAfter === null || row.runAfter <= nowIso);
        const conflict = resources.some(
          (resource) => blocked.has(resource) || this.leaseHeldBy(resource, nowIso) !== null,
        );
        if (!due || conflict) {
          // Keeps its turn: nothing later may take these adapters first.
          resources.forEach((resource) => blocked.add(resource));
          continue;
        }

        const leaseUntil = new Date(request.now.getTime() + request.leaseMs).toISOString();
        for (const resource of resources) {
          this.store.leaseInsert({
            adapterId: resource,
            taskId: row.taskId,
            owner: request.owner,
            leaseUntil,
          });
        }
        this.store.queueUpdate(
          row.taskId,
          { status: 'running', runAfter: null, owner: request.owner, leaseUntil },
          nowIso,
        );
        return { taskId: row.taskId, resources, leaseUntil };
      }
      return null;
    });
  }

  /** Puts back tasks whose lease ran out (their owner crashed or stalled). Returns their ids. */
  recoverExpired(now: Date): string[] {
    return this.store.transaction(() => {
      const nowIso = now.toISOString();
      const taskIds = new Set(this.store.leaseDeleteExpired(nowIso).map((lease) => lease.taskId));
      for (const row of this.store.queueList('running')) {
        if (row.leaseUntil !== null && row.leaseUntil <= nowIso) {
          taskIds.add(row.taskId);
        }
      }
      const recovered: string[] = [];
      for (const taskId of taskIds) {
        const row = this.store.queueGet(taskId);
        if (row && row.status === 'running') {
          this.store.leaseReleaseForTask(taskId);
          this.store.queueUpdate(taskId, { status: 'queued', runAfter: null, owner: null, leaseUntil: null }, nowIso);
          recovered.push(taskId);
        }
      }
      return recovered;
    });
  }

  /** Task finished (completed or failed): leases released, entry closed. */
  finish(taskId: string, now: Date): void {
    this.store.transaction(() => {
      this.store.leaseReleaseForTask(taskId);
      this.store.queueUpdate(taskId, { status: 'done', runAfter: null, owner: null, leaseUntil: null }, now.toISOString());
    });
  }

  /**
   * Task paused. With `runAfter` it is retried by the queue at that time
   * (rate limit); without it, it waits for the manager (parked).
   */
  park(taskId: string, runAfter: Date | null, now: Date): void {
    this.store.transaction(() => {
      this.store.leaseReleaseForTask(taskId);
      this.store.queueUpdate(
        taskId,
        {
          status: runAfter ? 'queued' : 'parked',
          runAfter: runAfter ? runAfter.toISOString() : null,
          owner: null,
          leaseUntil: null,
        },
        now.toISOString(),
      );
    });
  }

  /** Manager resumed the task: it keeps its seq (turn) and becomes due now. */
  requeue(taskId: string, now: Date): void {
    this.store.transaction(() => {
      this.store.leaseReleaseForTask(taskId);
      this.store.queueUpdate(taskId, { status: 'queued', runAfter: null, owner: null, leaseUntil: null }, now.toISOString());
    });
  }

  private leaseHeldBy(adapterId: string, nowIso: string): string | null {
    const lease = this.store.leaseGet(adapterId);
    return lease && lease.leaseUntil > nowIso ? lease.taskId : null;
  }
}
