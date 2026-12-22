import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import type { CalibrationTarget } from '../src/browser/calibration.js';
import { LiveCheckUsageError } from '../src/browser/live-check-lib.js';
import { parseValidateArgs } from '../src/browser/validate-args.js';
import {
  VALIDATE_SCHEMA,
  allClear,
  checkCdp,
  checkRegistry,
  renderValidationLines,
  runValidation,
  verdictOf,
  type CdpCheck,
} from '../src/browser/validate-lib.js';
import { createSiteTargets } from '../src/browser/site-set.js';
import { FIXTURE_CHAT_TITLE, FakeSitesBrowser } from './fixtures/fake-sites.js';

/**
 * Live validation toolkit (Commit 14, part 2). Fixtures and a local HTTP stand-in
 * for the DevTools endpoint only. Nothing touches a real site or a real Chrome.
 */

const AT = new Date('2026-12-22T10:00:00.000Z');
const ALL_LABELS = {
  NOVA_TARGET_TELEGRAM_WEB: FIXTURE_CHAT_TITLE,
  NOVA_TARGET_RUBIKA_WEB: FIXTURE_CHAT_TITLE,
  NOVA_TARGET_EITAA_WEB: FIXTURE_CHAT_TITLE,
};
const REACHABLE: CdpCheck = { endpoint: 'http://127.0.0.1:9222', reachable: true, browser: 'Chrome/126.0', error: null };
const UNREACHABLE: CdpCheck = { endpoint: 'http://127.0.0.1:9222', reachable: false, browser: null, error: 'unreachable' };

/**
 * Counts the typing and key channels the browser receives. A read-only run must
 * leave them at zero. (Sends are checked separately with accepted().)
 */
function countWrites(browser: FakeSitesBrowser): () => number {
  let writes = 0;
  const insert = browser.insertText.bind(browser);
  const press = browser.press.bind(browser);
  browser.insertText = (tabId: string, text: string) => {
    writes += 1;
    return insert(tabId, text);
  };
  browser.press = (tabId: string, key: string) => {
    writes += 1;
    return press(tabId, key);
  };
  return () => writes;
}

function assertNothingSent(browser: FakeSitesBrowser): void {
  for (const site of ['chatgpt', 'gemini', 'arena', 'telegram-web', 'rubika-web', 'eitaa-web'] as const) {
    assert.equal(browser.accepted(site), 0, `${site}: nothing was sent`);
    assert.equal(browser.editorText(site), '', `${site}: the editor was not written`);
  }
}

async function withCdpServer(body: unknown, run: (endpoint: string) => Promise<void>): Promise<void> {
  const server: Server = createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('CDP check: a Chrome DevTools answer is reachable and names the browser', async () => {
  await withCdpServer({ Browser: 'Chrome/126.0.6478.0', 'Protocol-Version': '1.3' }, async (endpoint) => {
    const cdp = await checkCdp(endpoint);
    assert.equal(cdp.reachable, true);
    assert.equal(cdp.browser, 'Chrome/126.0.6478.0');
    assert.equal(cdp.error, null);
  });
});

test('CDP check: a server that is not Chrome, or sends no JSON, is not reachable', async () => {
  await withCdpServer('<html>hello</html>', async (endpoint) => {
    const cdp = await checkCdp(endpoint);
    assert.equal(cdp.reachable, false);
    assert.match(String(cdp.error), /not as a Chrome DevTools endpoint|did not answer/);
  });
});

test('CDP check: a closed port is reported as not reachable, with no stack trace or page text', async () => {
  const cdp = await checkCdp('http://127.0.0.1:1');
  assert.equal(cdp.reachable, false);
  assert.match(String(cdp.error), /did not answer on http:\/\/127\.0\.0\.1:1/);
});

test('CDP check: only http and https endpoints are accepted, and a non-URL is refused', async () => {
  assert.match(String((await checkCdp('ws://127.0.0.1:9222')).error), /must start with http/);
  assert.match(String((await checkCdp('not a url')).error), /not a URL/);
});

test('CDP check: the fetch is injected, so the check is testable without a network', async () => {
  const seen: string[] = [];
  const cdp = await checkCdp('http://127.0.0.1:9222/', async (url) => {
    seen.push(url);
    return { Browser: 'Chrome/1' };
  });
  assert.equal(cdp.reachable, true);
  assert.deepEqual(seen, ['http://127.0.0.1:9222/json/version'], 'the path is always /json/version');
});

test('registry check: a valid built-in registry has no problems', () => {
  const [telegram] = createSiteTargets(ALL_LABELS).filter((target) => target.adapter.id === 'telegram-web');
  assert.ok(telegram);
  const check = checkRegistry(telegram, null, AT);
  assert.equal(check.ok, true, check.problems.join('; '));
  assert.equal(check.source, 'built-in');
});

test('registry check: a missing required locator, a forbidden selector and no version are each reported', () => {
  const base = createSiteTargets(ALL_LABELS).find((target) => target.adapter.id === 'telegram-web');
  assert.ok(base);
  const missing: CalibrationTarget = {
    ...base,
    registry: { ...base.registry, required: ['editor', 'noSuchLocator'], locators: { editor: base.registry.locators.editor ?? '#x' } },
  };
  assert.ok(checkRegistry(missing, null, AT).problems.some((problem) => /required locator 'noSuchLocator'/.test(problem)));

  const forbidden: CalibrationTarget = {
    ...base,
    registry: { ...base.registry, locators: { ...base.registry.locators, editor: 'div{injected}' } },
  };
  assert.ok(checkRegistry(forbidden, null, AT).problems.some((problem) => /forbidden characters/.test(problem)));

  const unversioned: CalibrationTarget = { ...base, registry: { ...base.registry, registryVersion: '' } };
  assert.ok(checkRegistry(unversioned, null, AT).problems.some((problem) => /no registryVersion/.test(problem)));
});

test('the full run covers six sites, is read-only, and holds no chat title or message text', async () => {
  const browser = new FakeSitesBrowser({});
  const writes = countWrites(browser);
  const report = await runValidation(browser, createSiteTargets(ALL_LABELS), REACHABLE, AT);

  assert.equal(report.schema, VALIDATE_SCHEMA);
  assert.equal(report.readOnly, true);
  assert.deepEqual(report.sites.map((site) => site.adapterId), ['chatgpt', 'gemini', 'arena', 'telegram-web', 'rubika-web', 'eitaa-web']);
  assert.equal(report.summary.sites, 6);
  assert.equal(writes(), 0, 'nothing was typed or pressed');
  assertNothingSent(browser);
  assert.equal(JSON.stringify(report).includes(FIXTURE_CHAT_TITLE), false, 'the chat title is not in the report');
});

test('an uncalibrated site is never ok: built-in fingerprints are null, so every site with a tab is attention or worse', async () => {
  const browser = new FakeSitesBrowser({});
  const report = await runValidation(browser, createSiteTargets(ALL_LABELS), REACHABLE, AT);
  assert.equal(report.summary.ok, 0, 'no site is ok before calibration');
  for (const site of report.sites) {
    assert.notEqual(site.verdict, 'ok', `${site.adapterId} is not ok`);
    assert.ok(site.reasons.some((reason) => /not calibrated/.test(reason)), `${site.adapterId} says the fingerprint is not calibrated`);
  }
  assert.equal(allClear(report), false);
});

test('a messenger with no agreed label is blocked, with the reason to set NOVA_TARGET', async () => {
  const browser = new FakeSitesBrowser({});
  const report = await runValidation(browser, createSiteTargets({ NOVA_TARGET_TELEGRAM_WEB: FIXTURE_CHAT_TITLE }), REACHABLE, AT);
  const rubika = report.sites.find((site) => site.adapterId === 'rubika-web');
  assert.equal(rubika?.verdict, 'blocked');
  assert.ok(rubika?.reasons.some((reason) => /NOVA_TARGET_<SITE_ID>/.test(reason)));
});

test('a messenger on the wrong chat is blocked, and nothing is written', async () => {
  const browser = new FakeSitesBrowser({});
  browser.setChatTitle('telegram-web', 'Someone Else');
  const writes = countWrites(browser);
  const report = await runValidation(browser, createSiteTargets(ALL_LABELS), REACHABLE, AT);
  const telegram = report.sites.find((site) => site.adapterId === 'telegram-web');
  assert.equal(telegram?.verdict, 'blocked');
  assert.ok(telegram?.reasons.some((reason) => /not the agreed chat/.test(reason)));
  assert.equal(writes(), 0);
  assertNothingSent(browser);
  assert.equal(JSON.stringify(report).includes('Someone Else'), false, 'the other chat title is not in the report either');
});

test('Chrome not reachable: every site is blocked, and no browser is touched', async () => {
  const report = await runValidation(null, createSiteTargets(ALL_LABELS), UNREACHABLE, AT);
  assert.equal(report.summary.blocked, 6);
  assert.equal(report.summary.ok, 0);
  for (const site of report.sites) {
    assert.equal(site.calibration, null);
    assert.ok(site.reasons.some((reason) => /Chrome is not reachable/.test(reason)));
  }
  assert.equal(allClear(report), false);
});

test('verdicts: a required selector that is missing blocks, an optional one only adds attention', () => {
  const base = {
    adapter: { id: 'x', version: '1', registryVersion: 'r1', domVersion: '' },
    registrySource: 'built-in' as const,
    tab: { found: true, host: 'x' },
    fingerprint: { status: 'match' as const, value: 'fp1:0' },
    selectors: [{ name: 'editor', required: true, matches: 0, status: 'missing' as const }],
    target: { required: false, status: 'not-required' as const },
    capability: { status: 'ready' as const, ready: true, detail: null, checks: [] },
    snapshot: null,
  };
  const registry = { ok: true, source: 'built-in' as const, problems: [] };
  assert.equal(verdictOf(base, registry, REACHABLE).verdict, 'blocked');

  const optional = { ...base, selectors: [{ name: 'panel', required: false, matches: 2, status: 'ambiguous' as const }] };
  assert.equal(verdictOf(optional, registry, REACHABLE).verdict, 'attention');

  const clean = { ...base, selectors: [{ name: 'editor', required: true, matches: 1, status: 'ok' as const }] };
  assert.equal(verdictOf(clean, registry, REACHABLE).verdict, 'ok', 'a calibrated, matching, ready site is ok');
});

test('verdicts: sign-in is attention (the manager logs in), a capability error is blocked', () => {
  const base = {
    adapter: { id: 'x', version: '1', registryVersion: 'r1', domVersion: '' },
    registrySource: 'built-in' as const,
    tab: { found: true, host: 'x' },
    fingerprint: { status: 'match' as const, value: 'fp1:0' },
    selectors: [],
    target: { required: false, status: 'not-required' as const },
    capability: { status: 'human-required' as const, ready: false, detail: null, checks: [] },
    snapshot: null,
  };
  const registry = { ok: true, source: 'built-in' as const, problems: [] };
  assert.equal(verdictOf(base, registry, REACHABLE).verdict, 'attention');
  assert.equal(verdictOf({ ...base, capability: { ...base.capability, status: 'error' as const } }, registry, REACHABLE).verdict, 'blocked');
});

test('the terminal lines name Chrome, every site and the summary, and hold no page text', async () => {
  const browser = new FakeSitesBrowser({});
  const report = await runValidation(browser, createSiteTargets(ALL_LABELS), REACHABLE, AT);
  const lines = renderValidationLines(report);
  assert.match(lines[0] ?? '', /Chrome: reachable \(Chrome\/126\.0\)/);
  assert.ok(lines.some((line) => /^telegram-web: /.test(line)));
  assert.match(lines[lines.length - 1] ?? '', /of 6 sites/);
  assert.equal(lines.join('\n').includes(FIXTURE_CHAT_TITLE), false);
});

test('the validator has no save flag: --save and other unknown flags are usage errors', () => {
  assert.throws(() => parseValidateArgs(['--save']), LiveCheckUsageError);
  assert.throws(() => parseValidateArgs(['--whatever']), /unknown argument/);
  assert.throws(() => parseValidateArgs(['--registry']), /needs a file path/);
  assert.throws(() => parseValidateArgs(['--out', '--registry']), /needs a file path/);
  assert.deepEqual(parseValidateArgs([]), { registries: [], out: null });
  assert.deepEqual(parseValidateArgs(['--registry', 'a.json', '--registry', 'b.json', '--out', 'r.json']), {
    registries: ['a.json', 'b.json'],
    out: 'r.json',
  });
});
