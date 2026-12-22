import { AuditTrail } from './core/audit.js';
import { ConsoleNoticeSink, Notifier } from './core/notifier.js';
import { buildMetrics } from './core/metrics.js';
import { buildStoreHealth } from './core/health.js';
import { Orchestrator } from './core/orchestrator.js';
import { Router } from './core/router.js';
import type { Store } from './core/store.js';
import { buildTimeline, formatTimeline } from './core/timeline.js';
import { KNOWN_ADAPTER_IDS } from './adapters/known-adapters.js';

/**
 * Manager commands (Commit 5). Logic lives here so tests can call it; ops.ts
 * only opens the database and prints.
 *
 * The CLI never sends a message: its Orchestrator has no adapters and an
 * approval port that refuses everything. A task it resumes is queued; a process
 * that has the adapters runs it.
 *
 *   status                                   tasks, queue, leases, emergency stop
 *   task <taskId>                            exact status of one task (JSON)
 *   timeline <taskId>                        every event of one task, in order
 *   resume <taskId>                          queue a parked task from its last valid point
 *   approve-resend <messageId> --yes [--by]  allow one more send of a failed message
 *   stop [--by <name>] [--reason <text>]     emergency stop: nothing is sent until cleared
 *   clear-stop [--by <name>]                 lift the emergency stop
 *   metrics [--since <ISO time>]             counts of events, messages and tasks (JSON)
 *
 * Message text is never printed: reports show ids, states and reasons only.
 */

export interface OpsIo {
  out(line: string): void;
  err(line: string): void;
}

export const usage = [
  'usage:',
  '  ops status',
  '  ops task <taskId>',
  '  ops timeline <taskId>',
  '  ops resume <taskId>',
  '  ops approve-resend <messageId> --yes [--by <name>]',
  '  ops stop [--by <name>] [--reason <text>]',
  '  ops clear-stop [--by <name>]',
  '  ops metrics [--since <ISO time>]',
  '  ops health',
].join('\n');

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

/** Runs one command and returns the exit code (0 ok, 1 refused or unknown, 2 usage). */
export function runOpsCommand(store: Store, argv: string[], io: OpsIo): number {
  const [command = 'status', ...args] = argv;
  const audit = new AuditTrail(store);
  const notifier = new Notifier(store, [new ConsoleNoticeSink()]);
  // No adapters and no approval: this process can queue and report, never send.
  const orchestrator = new Orchestrator({
    store,
    audit,
    approval: { requestApproval: async () => false },
  });
  const router = new Router({ store, orchestrator, notifier, knownAdapterIds: KNOWN_ADAPTER_IDS });

  switch (command) {
    case 'status': {
      const stop = store.emergencyStop();
      if (stop) {
        io.out(`EMERGENCY STOP since ${stop.at} by ${stop.by}: ${stop.reason}`);
      }
      const tasks = store.listTasks(20);
      const queue = new Map(store.queueSnapshot().map((row) => [row.queue.taskId, row]));
      if (tasks.length === 0) {
        io.out('no tasks');
      }
      for (const task of tasks) {
        const row = queue.get(task.id);
        const queueText = row ? `${row.queue.status}${row.queue.runAfter ? ` retry ${row.queue.runAfter}` : ''}` : '-';
        const error = task.error ? `  error: ${task.error}` : '';
        io.out(
          `${task.id}  ${task.state.padEnd(17)} queue ${queueText}  correlation ${task.correlationId} attempt ${task.attempt}${error}`,
        );
      }
      for (const lease of store.leaseList()) {
        io.out(`lease ${lease.adapterId} -> task ${lease.taskId} until ${lease.leaseUntil}`);
      }
      return 0;
    }
    case 'task': {
      const taskId = args[0];
      if (!taskId) {
        io.err(usage);
        return 2;
      }
      if (!store.getTask(taskId)) {
        io.err(`unknown task: ${taskId}`);
        return 1;
      }
      io.out(JSON.stringify(router.taskStatus(taskId), null, 2));
      return 0;
    }
    case 'timeline': {
      const taskId = args[0];
      if (!taskId) {
        io.err(usage);
        return 2;
      }
      if (!store.getTask(taskId)) {
        io.err(`unknown task: ${taskId}`);
        return 1;
      }
      io.out(formatTimeline(buildTimeline(store, taskId)));
      return 0;
    }
    case 'resume': {
      const taskId = args[0];
      if (!taskId) {
        io.err(usage);
        return 2;
      }
      try {
        router.resume(taskId, flag(args, '--by') ?? 'manager');
      } catch (error) {
        io.err(error instanceof Error ? error.message : String(error));
        return 1;
      }
      io.out(`task ${taskId} is queued; a process with its adapters runs it on the next pump`);
      return 0;
    }
    case 'approve-resend': {
      const messageId = args[0];
      if (!messageId || !args.includes('--yes')) {
        io.err(usage);
        io.err('\nResending can duplicate a message if the first send actually went through.');
        io.err('Check the chat page first, then run again with --yes.');
        return 2;
      }
      try {
        router.approveResend(messageId, flag(args, '--by') ?? 'manager');
      } catch (error) {
        io.err(error instanceof Error ? error.message : String(error));
        return 1;
      }
      io.out(`resend approved for message ${messageId} (single use)`);
      return 0;
    }
    case 'stop': {
      const by = flag(args, '--by') ?? 'manager';
      const reason = flag(args, '--reason') ?? 'manual stop';
      const started = router.emergencyStop(by, reason);
      io.out(started ? 'emergency stop is active; nothing is sent until clear-stop' : 'emergency stop was already active');
      return 0;
    }
    case 'metrics': {
      const since = flag(args, '--since') ?? null;
      if (since !== null && Number.isNaN(Date.parse(since))) {
        io.err(`--since needs an ISO time, got: ${since}`);
        return 2;
      }
      io.out(JSON.stringify(buildMetrics(store, since), null, 2));
      return 0;
    }
    case 'health': {
      // Store only: no adapters, no browser. The report says so itself.
      const report = { ...buildStoreHealth(store), browserChecks: 'not run: ops has no adapters; use npm run live-check on the manager laptop' };
      io.out(JSON.stringify(report, null, 2));
      return report.ok ? 0 : 1;
    }
    case 'clear-stop': {
      const cleared = router.clearEmergencyStop(flag(args, '--by') ?? 'manager');
      io.out(cleared ? 'emergency stop cleared; parked tasks still wait for resume' : 'no emergency stop was active');
      return 0;
    }
    default:
      io.err(usage);
      return 2;
  }
}
