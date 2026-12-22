import { resolve } from 'node:path';

import { AuditTrail } from './core/audit.js';
import { NovaEventBus } from './core/events.js';
import { Orchestrator } from './core/orchestrator.js';
import { MockSiteAdapter } from './core/mock/mock-site-adapter.js';
import { Store } from './core/store.js';

/**
 * Commit 1 demo: one relay task, two mock adapters, full audit trail.
 * No browser, no network, no real account.
 */
async function main(): Promise<void> {
  const dbPath = resolve(process.env.NOVA_DB_PATH ?? 'data/nova.db');
  const store = new Store(dbPath);
  const audit = new AuditTrail(store);
  const events = new NovaEventBus();

  const gemini = new MockSiteAdapter({
    id: 'gemini',
    replies: ['Gemini: plan drafted in three steps.'],
    fallbackReply: 'Gemini: ack',
  });
  const chatgpt = new MockSiteAdapter({
    id: 'chatgpt',
    replies: ['ChatGPT: reviewed, looks good.'],
    fallbackReply: 'ChatGPT: ack',
  });

  const orchestrator = new Orchestrator({
    store,
    audit,
    events,
    adapters: [gemini, chatgpt],
    notify: (level, message) => console.log(`[${level}] ${message}`),
    readReplyTimeoutMs: 1_000,
  });

  events.on('MessageQueued', (payload) =>
    console.log('  event MessageQueued ->', payload.toId),
  );
  events.on('AdapterReady', (payload) =>
    console.log('  event AdapterReady  ->', payload.adapterId, payload.domVersion),
  );
  events.on('MessageSent', (payload) =>
    console.log('  event MessageSent   ->', payload.toId),
  );
  events.on('ReplyReceived', (payload) =>
    console.log('  event ReplyReceived <-', payload.fromId),
  );
  events.on('RouteCompleted', (payload) =>
    console.log('  event RouteCompleted:', payload.hops, 'hops'),
  );

  const task = await orchestrator.createTask(
    [
      {
        toAdapterId: 'gemini',
        subject: 'وضعیت پروژه Nova',
        body: 'لطفاً وضعیت پروژه Nova را در سه مرحله خلاصه کن.',
      },
      {
        toAdapterId: 'chatgpt',
        subject: 'بازبینی',
        body: 'پاسخ Gemini را بازبینی کن: {{prev}}',
      },
    ],
    { correlationId: 'demo-commits-1' },
  );

  console.log(`task ${task.id} (correlation ${task.correlationId})`);
  const result = await orchestrator.run(task.id);
  console.log('result:', result);

  console.log('\naudit trail:');
  for (const entry of audit.list(task.id)) {
    console.log(`  ${entry.at} ${entry.type} ${JSON.stringify(entry.payload)}`);
  }

  console.log('\nstored messages:', store.countMessages(task.id));
  console.log('journal mode:', store.journalMode());
  console.log('\nNote: Commit 1 runs on mocks only - no browser, no real account.');

  store.close();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
