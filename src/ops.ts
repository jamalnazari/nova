import { resolve } from 'node:path';

import { Store } from './core/store.js';
import { runOpsCommand } from './ops-commands.js';

/**
 * Manager's command line (Commit 5). Database: NOVA_DB_PATH, default data/nova.db.
 * The commands are in ops-commands.ts; see there for the list.
 */

const io = {
  out: (line: string) => console.log(line),
  err: (line: string) => console.error(line),
};

function main(): number {
  const argv = process.argv.slice(2);
  const store = new Store(resolve(process.env.NOVA_DB_PATH ?? 'data/nova.db'));
  try {
    return runOpsCommand(store, argv, io);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    store.close();
  }
}

process.exitCode = main();
