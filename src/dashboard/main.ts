import { resolve } from 'node:path';

import { KNOWN_ADAPTER_IDS } from '../adapters/known-adapters.js';
import { AuditTrail } from '../core/audit.js';
import { Notifier } from '../core/notifier.js';
import { Orchestrator } from '../core/orchestrator.js';
import { Router } from '../core/router.js';
import { Store } from '../core/store.js';
import { createDashboardServer } from './server.js';

/**
 * Manager dashboard (Commit 8). Run on the manager's machine:
 *
 *   npm run dashboard            # http://127.0.0.1:8787
 *
 * Environment:
 *   NOVA_DB_PATH              database (default data/nova.db)
 *   NOVA_DASHBOARD_PORT       port (default 8787)
 *   NOVA_DASHBOARD_HOST       address (default 127.0.0.1)
 *   NOVA_DASHBOARD_ALLOW_REMOTE=1   needed to listen on any other address
 *   NOVA_DASHBOARD_OPERATOR   name written to the audit trail (default "manager")
 *
 * This process has no adapters and an approval port that always says no, so it
 * cannot send anything. Retry, resume and approve only change what the running
 * process will do next.
 */

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function main(): void {
  const host = process.env.NOVA_DASHBOARD_HOST ?? '127.0.0.1';
  const portText = process.env.NOVA_DASHBOARD_PORT ?? '8787';
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    fail(`NOVA_DASHBOARD_PORT must be a port number, got: ${portText}`);
  }
  if (!LOOPBACK.has(host) && process.env.NOVA_DASHBOARD_ALLOW_REMOTE !== '1') {
    fail(`refusing to listen on ${host}: anyone who can reach it can operate Nova. Set NOVA_DASHBOARD_ALLOW_REMOTE=1 to allow it.`);
  }
  const operator = process.env.NOVA_DASHBOARD_OPERATOR ?? 'manager';
  if (!/^[A-Za-z0-9 ._-]{1,40}$/.test(operator)) {
    fail('NOVA_DASHBOARD_OPERATOR may use letters, digits, space, dot, dash and underscore (max 40)');
  }

  const store = new Store(resolve(process.env.NOVA_DB_PATH ?? 'data/nova.db'));
  const orchestrator = new Orchestrator({
    store,
    audit: new AuditTrail(store),
    approval: { requestApproval: async () => false },
  });
  const router = new Router({
    store,
    orchestrator,
    notifier: new Notifier(store, []),
    knownAdapterIds: KNOWN_ADAPTER_IDS,
  });
  const server = createDashboardServer({ store, router, operator });
  server.listen(port, host, () => {
    console.log(`Nova dashboard: http://${host}:${port}  (operator: ${operator}; no adapters, never sends)`);
  });

  const stop = (): void => {
    server.close(() => {
      store.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main();
