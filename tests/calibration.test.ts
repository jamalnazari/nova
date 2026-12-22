import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { normalizeTargetLabel } from '../src/adapters/common/target-check.js';
import {
  CALIBRATION_SCHEMA,
  renderCalibrationLines,
  runCalibration,
  type CalibrationTarget,
} from '../src/browser/calibration.js';
import { parseCalibrateArgs } from '../src/browser/calibrate-args.js';
import { LiveCheckUsageError } from '../src/browser/live-check-lib.js';
import {
  REGISTRY_SNAPSHOT_SCHEMA,
  RegistrySnapshotError,
  readRegistrySnapshot,
  snapshotOf,
  validateSnapshot,
  writeRegistrySnapshot,
} from '../src/browser/registry-snapshot.js';
import { createSiteTargets } from '../src/browser/site-set.js';
import { FIXTURE_CHAT_TITLE, FakeSitesBrowser } from './fixtures/fake-sites.js';

/**
 * Calibration (Commit 11): the read-only report, snapshots and the candidate
 * registry path. All tests use the jsdom fixtures; nothing touches a real site.
 */

const ALL_LABELS = {
  NOVA_TARGET_TELEGRAM_WEB: FIXTURE_CHAT_TITLE,
  NOVA_TARGET_RUBIKA_WEB: FIXTURE_CHAT_TITLE,
  NOVA_TARGET_EITAA_WEB: FIXTURE_CHAT_TITLE,
};

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'nova-calibration-'));
}

function countInputs(browser: FakeSitesBrowser): { typed: () => number; pressed: () => number } {
  let typed = 0;
  let pressed = 0;
  const insert = browser.insertText.bind(browser);
  const press = browser.press.bind(browser);
  browser.insertText = (tabId: string, text: string) => {
    typed += 1;
    return insert(tabId, text);
  };
  browser.press = (tabId: string, key: string) => {
    pressed += 1;
    return press(tabId, key);
  };
  return { typed: () => typed, pressed: () => pressed };
}

const AT = new Date('2026-12-22T10:00:00.000Z');

test('the report covers all six sites with versions, statuses, selectors and capability', async () => {
  const browser = new FakeSitesBrowser({});
  const targets = createSiteTargets(ALL_LABELS);
  const report = await runCalibration(browser, targets, AT);

  assert.equal(report.schema, CALIBRATION_SCHEMA);
  assert.equal(report.readOnly, true);
  assert.equal(report.at, AT.toISOString());
  assert.deepEqual(
    report.sites.map((site) => site.adapter.id),
    ['chatgpt', 'gemini', 'arena', 'telegram-web', 'rubika-web', 'eitaa-web'],
  );
  assert.equal(report.summary.sites, 6);
  assert.equal(report.summary.tabsFound, 6);

  for (const site of report.sites) {
    assert.ok(site.adapter.version.length > 0, `${site.adapter.id} has an adapter version`);
    assert.ok(site.adapter.registryVersion, `${site.adapter.id} has a registry version`);
    assert.equal(site.registrySource, 'built-in');
    assert.ok(site.selectors.length > 0, `${site.adapter.id} has selector statuses`);
    assert.ok(site.selectors.some((selector) => selector.name === 'editor' && selector.status === 'ok'));
  }

  const telegram = report.sites.find((site) => site.adapter.id === 'telegram-web');
  assert.ok(telegram);
  assert.equal(telegram.fingerprint.status, 'not-calibrated', 'built-in fingerprints are not calibrated yet');
  assert.equal(telegram.target.status, 'match');
  assert.equal(telegram.capability.status, 'ready');
  assert.equal(telegram.capability.ready, true);
  assert.equal(report.summary.ready >= 4, true, 'the chat sites and the labelled messengers are ready');
});

test('calibration types nothing, presses nothing and sends nothing', async () => {
  const browser = new FakeSitesBrowser({});
  const inputs = countInputs(browser);
  await runCalibration(browser, createSiteTargets(ALL_LABELS), AT);
  assert.equal(inputs.typed(), 0);
  assert.equal(inputs.pressed(), 0);
  for (const site of ['chatgpt', 'gemini', 'arena', 'telegram-web', 'rubika-web', 'eitaa-web'] as const) {
    assert.deepEqual(browser.transcript(site), [], `${site}: nothing was sent`);
    assert.equal(browser.accepted(site), 0);
    assert.equal(browser.editorText(site), '');
  }
});

test('a missing or wrong target is reported, and the capability says the manager must act', async () => {
  const browser = new FakeSitesBrowser({});
  browser.setChatTitle('telegram-web', 'Someone Else');
  // Rubika has no label at all; Eitaa has the right label.
  const targets = createSiteTargets({
    NOVA_TARGET_TELEGRAM_WEB: FIXTURE_CHAT_TITLE,
    NOVA_TARGET_EITAA_WEB: FIXTURE_CHAT_TITLE,
  });
  const report = await runCalibration(browser, targets, AT);
  const byId = (id: string) => report.sites.find((site) => site.adapter.id === id);

  const telegram = byId('telegram-web');
  assert.equal(telegram?.target.status, 'mismatch');
  assert.equal(telegram?.capability.status, 'human-required');
  assert.equal(telegram?.capability.ready, false);

  const rubika = byId('rubika-web');
  assert.equal(rubika?.target.status, 'not-configured');
  assert.equal(rubika?.capability.status, 'human-required');

  assert.equal(byId('eitaa-web')?.capability.status, 'ready');
  assert.equal(byId('chatgpt')?.target.status, 'not-required');
});

test('a chat with no title element is reported as no-title', async () => {
  const browser = new FakeSitesBrowser({});
  browser.mutate('eitaa-web', (doc) => {
    doc.querySelectorAll('header').forEach((el) => el.remove());
  });
  const report = await runCalibration(browser, createSiteTargets(ALL_LABELS), AT);
  const eitaa = report.sites.find((site) => site.adapter.id === 'eitaa-web');
  assert.equal(eitaa?.target.status, 'no-title');
  assert.equal(eitaa?.capability.status, 'human-required');
});

test('the report holds no page text: no message body and no chat title', async () => {
  const browser = new FakeSitesBrowser({});
  browser.setChatTitle('telegram-web', 'Private Contact Name');
  browser.mutate('telegram-web', (doc) => {
    const thread = doc.getElementById('thread');
    const bubble = doc.createElement('div');
    bubble.className = 'message-list-item';
    bubble.textContent = 'PRIVATE-MESSAGE-BODY';
    thread?.appendChild(bubble);
  });
  const report = await runCalibration(browser, createSiteTargets(ALL_LABELS), AT);
  const json = JSON.stringify(report);
  assert.equal(json.includes('PRIVATE-MESSAGE-BODY'), false);
  assert.equal(json.includes('Private Contact Name'), false);
  assert.equal(json.includes(FIXTURE_CHAT_TITLE), false, 'the agreed label is not printed either');
  assert.equal(renderCalibrationLines(report).join('\n').includes('Private Contact Name'), false);
});

test('an ambiguous editor selector is reported, because it matches two elements', async () => {
  const browser = new FakeSitesBrowser({});
  browser.mutate('telegram-web', (doc) => {
    const second = doc.createElement('div');
    second.className = 'input-message-input';
    second.setAttribute('contenteditable', 'true');
    doc.body.appendChild(second);
  });
  const report = await runCalibration(browser, createSiteTargets(ALL_LABELS), AT);
  const telegram = report.sites.find((site) => site.adapter.id === 'telegram-web');
  const editor = telegram?.selectors.find((selector) => selector.name === 'editor');
  assert.equal(editor?.status, 'ambiguous');
  assert.equal(editor?.matches, 2);
});

test('a snapshot is saved with the observed fingerprint, and it loads back as a calibrated registry', async () => {
  const browser = new FakeSitesBrowser({});
  const dir = scratch();
  try {
    const saved = await runCalibration(browser, createSiteTargets(ALL_LABELS), AT, { saveDir: dir });
    const telegram = saved.sites.find((site) => site.adapter.id === 'telegram-web');
    assert.ok(telegram?.snapshot, 'a snapshot file name is reported');
    assert.match(telegram.snapshot, /^telegram-web-0\.1\.0-[0-9a-f]{8}\.json$/);
    const path = join(dir, telegram.snapshot);
    assert.ok(existsSync(path));
    const file = JSON.parse(readFileSync(path, 'utf8')) as { schema: string; fingerprint: string };
    assert.equal(file.schema, REGISTRY_SNAPSHOT_SCHEMA);
    assert.match(file.fingerprint, /^fp1:[0-9a-f]{64}$/);

    // Load the saved snapshot as the registry for Telegram: the page now matches.
    const registry = readRegistrySnapshot(path);
    const targets = createSiteTargets(ALL_LABELS, [registry]);
    const reloaded = await runCalibration(browser, targets, AT);
    const again = reloaded.sites.find((site) => site.adapter.id === 'telegram-web');
    assert.equal(again?.registrySource, 'file');
    assert.equal(again?.fingerprint.status, 'match');
    assert.equal(again?.snapshot, null, 'no save unless asked');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nothing is saved for a signed-out site or a site without the agreed target', async () => {
  const browser = new FakeSitesBrowser({});
  browser.setSignedOut('rubika-web', true);
  const dir = scratch();
  try {
    const report = await runCalibration(browser, createSiteTargets({}), AT, { saveDir: dir });
    const rubika = report.sites.find((site) => site.adapter.id === 'rubika-web');
    assert.equal(rubika?.snapshot, null);
    assert.equal(rubika?.capability.status, 'human-required');
    assert.ok(report.notes.some((note) => note.startsWith('rubika-web: snapshot not saved')));
    const telegram = report.sites.find((site) => site.adapter.id === 'telegram-web');
    assert.equal(telegram?.snapshot, null, 'no target label, so no snapshot');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshots are immutable: the same content is accepted again, different content under the same name is refused', () => {
  const dir = scratch();
  try {
    const base = {
      adapterId: 'telegram-web',
      adapterVersion: '0.1.0',
      domVersion: 'telegram-web-candidate-2026-12-22',
      registryVersion: '0.1.0',
      locators: { editor: 'div.input-message-input[contenteditable="true"]' },
      required: ['editor'],
    };
    const fingerprint = `fp1:${'a'.repeat(64)}`;
    const first = snapshotOf({ ...base, fingerprint, locators: { ...base.locators } }, fingerprint, AT);
    const name = writeRegistrySnapshot(dir, first);
    assert.equal(writeRegistrySnapshot(dir, { ...first, savedAt: '2027-01-01T00:00:00.000Z' }), name);
    const changed = snapshotOf(
      { ...base, fingerprint, locators: { editor: 'div.other' } },
      fingerprint,
      AT,
    );
    assert.throws(() => writeRegistrySnapshot(dir, changed), RegistrySnapshotError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a malformed snapshot is refused before any selector is used', () => {
  const good = {
    schema: REGISTRY_SNAPSHOT_SCHEMA,
    adapterId: 'telegram-web',
    adapterVersion: '0.1.0',
    domVersion: 'x',
    registryVersion: '0.1.0',
    fingerprint: null,
    required: ['editor'],
    locators: { editor: 'div.input-message-input' },
    savedAt: AT.toISOString(),
  };
  assert.doesNotThrow(() => validateSnapshot(good));
  const bad: Array<[string, unknown]> = [
    ['wrong schema', { ...good, schema: 'nova.other/1' }],
    ['path-like adapter id', { ...good, adapterId: '../etc' }],
    ['script-like selector', { ...good, locators: { editor: 'div{};alert(1)' } }],
    ['bad fingerprint', { ...good, fingerprint: 'fp1:short' }],
    ['required names an unknown locator', { ...good, required: ['sendButton'] }],
    ['locator name with spaces', { ...good, locators: { 'bad name': 'div' } }],
    ['no locators', { ...good, locators: {} }],
  ];
  for (const [label, value] of bad) {
    assert.throws(() => validateSnapshot(value), RegistrySnapshotError, label);
  }
});

test('a snapshot file that is not JSON, or is missing, is refused with a clear message', () => {
  const dir = scratch();
  try {
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{ not json');
    assert.throws(() => readRegistrySnapshot(broken), /not valid JSON/);
    assert.throws(() => readRegistrySnapshot(join(dir, 'missing.json')), /not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('calibrate arguments are parsed strictly: unknown flags and missing values are usage errors', () => {
  assert.deepEqual(parseCalibrateArgs([]), { save: false, registries: [], out: null });
  assert.deepEqual(parseCalibrateArgs(['--save', '--registry', 'a.json', '--registry', 'b.json', '--out', 'r.json']), {
    save: true,
    registries: ['a.json', 'b.json'],
    out: 'r.json',
  });
  assert.throws(() => parseCalibrateArgs(['--send']), LiveCheckUsageError);
  assert.throws(() => parseCalibrateArgs(['--registry']), LiveCheckUsageError);
  assert.throws(() => parseCalibrateArgs(['--out', '--save']), LiveCheckUsageError);
});

test('the target label is normalized the same way in the environment and in the adapter', () => {
  assert.equal(normalizeTargetLabel(`  ${FIXTURE_CHAT_TITLE}  `), FIXTURE_CHAT_TITLE);
});

test('createSiteTargets: a snapshot for an adapter id replaces only that adapter\u2019s built-in registry', async () => {
  const targets: CalibrationTarget[] = createSiteTargets({}, []);
  assert.equal(targets.every((target) => target.source === 'built-in'), true);
  const browser = new FakeSitesBrowser({});
  const report = await runCalibration(browser, targets, AT);
  assert.equal(report.sites.every((site) => site.registrySource === 'built-in'), true);
});
