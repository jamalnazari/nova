import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { join, resolve } from 'node:path';

import { LiveCheckUsageError } from '../src/browser/live-check-lib.js';
import { CONFIRM_LIVE_FLAG, parseRunnerArgs } from '../src/runner/runner-args.js';

/**
 * The live switch (Commit 15). The runner must not start by default: the manager
 * types --confirm-live, and a missing or extra flag is a usage error.
 */

const ENV = { NOVA_CDP_URL: 'http://127.0.0.1:9222' };

test('the runner refuses to start without --confirm-live, even with everything else set', () => {
  assert.throws(() => parseRunnerArgs([], ENV), (error: unknown) => {
    assert.ok(error instanceof LiveCheckUsageError);
    assert.match(error.message, /does not start without --confirm-live/);
    return true;
  });
});

test('--confirm-live with a local endpoint is accepted, and nothing else is turned on', () => {
  const args = parseRunnerArgs([CONFIRM_LIVE_FLAG], ENV);
  assert.equal(args.confirmLive, true);
  assert.equal(args.endpoint, 'http://127.0.0.1:9222');
  assert.deepEqual(args.registries, []);
  assert.equal(args.dbPath, resolve('data/nova.db'));
});

test('a registry snapshot can be given more than once, and the database path follows NOVA_DB_PATH', () => {
  const args = parseRunnerArgs(
    [CONFIRM_LIVE_FLAG, '--registry', 'a.json', '--registry', 'b.json'],
    { ...ENV, NOVA_DB_PATH: 'custom/nova.db' },
  );
  assert.deepEqual(args.registries, ['a.json', 'b.json']);
  assert.equal(args.dbPath, resolve('custom/nova.db'));
});

test('a missing NOVA_CDP_URL is refused: there is no default endpoint for a live run', () => {
  assert.throws(() => parseRunnerArgs([CONFIRM_LIVE_FLAG], {}), /NOVA_CDP_URL is not set/);
  assert.throws(() => parseRunnerArgs([CONFIRM_LIVE_FLAG], { NOVA_CDP_URL: '   ' }), /NOVA_CDP_URL is not set/);
});

test('save, out and unknown flags are refused, and --registry needs a path', () => {
  assert.throws(() => parseRunnerArgs([CONFIRM_LIVE_FLAG, '--save'], ENV), /does not take --save/);
  assert.throws(() => parseRunnerArgs([CONFIRM_LIVE_FLAG, '--out', 'x.json'], ENV), /does not take --out/);
  assert.throws(() => parseRunnerArgs([CONFIRM_LIVE_FLAG, '--send-all'], ENV), /unknown argument: --send-all/);
  assert.throws(() => parseRunnerArgs([CONFIRM_LIVE_FLAG, '--registry'], ENV), /--registry needs a file path/);
  assert.throws(() => parseRunnerArgs([CONFIRM_LIVE_FLAG, '--registry', '--confirm-live'], ENV), /--registry needs a file path/);
});

test('the process exits with code 2 and starts nothing when the flag is missing', () => {
  const result = spawnSync(process.execPath, ['dist/src/runner/main.js'], {
    cwd: resolve('.'),
    env: { ...process.env, NOVA_CDP_URL: 'http://127.0.0.1:9222' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /does not start without --confirm-live/);
  assert.equal(result.stdout, '', 'nothing is printed as if the runner had started');
});

test('a remote CDP endpoint is refused with exit 2, before any database file is created', () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'nova-c15-remote-')), 'nova.db');
  const result = spawnSync(process.execPath, ['dist/src/runner/main.js', CONFIRM_LIVE_FLAG], {
    cwd: resolve('.'),
    env: { ...process.env, NOVA_CDP_URL: 'http://10.0.0.5:9222', NOVA_DB_PATH: dbPath },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /NOVA_CDP_URL refused/);
  assert.equal(existsSync(dbPath), false, 'no database is opened for a refused endpoint');
});
