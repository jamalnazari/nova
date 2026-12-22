import type { BrowserController, LocatorRegistry } from '../core/contracts.js';
import type { CalibrationReport, CalibrationSite, CalibrationTarget } from './calibration.js';
import { runCalibration } from './calibration.js';
import { RegistrySnapshotError, snapshotOf, validateSnapshot } from './registry-snapshot.js';

/**
 * Live Validation Toolkit (Commit 14, part 2). Read-only: it checks the Chrome
 * connection, the locator registries, the Safe Target and the fingerprints, and
 * gives every site one verdict. It never types, clicks, sends, or saves a
 * snapshot. The page checks are the calibration checks (Commit 11) with saveDir
 * set to null.
 *
 * Verdicts, per site:
 *  - ok:        Nova can act on this site, and nothing needs the manager.
 *  - attention: Nova can act, but the manager should look (no tab, not calibrated,
 *               signed out, page changed since calibration, a loose selector).
 *  - blocked:   Nova cannot act safely now (no CDP, a broken registry, the open
 *               chat is not the agreed chat, no message box, a required selector
 *               is missing).
 *
 * The report holds names, statuses, counts and short reasons. It holds no page
 * text, no chat title and no message.
 */

export const VALIDATE_SCHEMA = 'nova.validate/1';

export type SiteVerdict = 'ok' | 'attention' | 'blocked';

export interface CdpCheck {
  endpoint: string;
  reachable: boolean;
  /** Browser product string from the DevTools endpoint, e.g. "Chrome/126.0". Null when unreachable. */
  browser: string | null;
  /** Short reason when unreachable, never a page message. */
  error: string | null;
}

export interface RegistryCheck {
  ok: boolean;
  source: 'built-in' | 'file';
  problems: string[];
}

export interface ValidationSite {
  adapterId: string;
  verdict: SiteVerdict;
  reasons: string[];
  registry: RegistryCheck;
  /** The calibration facts for this site, or null when Chrome was not reachable. */
  calibration: CalibrationSite | null;
}

export interface ValidationReport {
  schema: typeof VALIDATE_SCHEMA;
  at: string;
  readOnly: true;
  cdp: CdpCheck;
  sites: ValidationSite[];
  summary: { sites: number; ok: number; attention: number; blocked: number };
}

const CDP_TIMEOUT_MS = 3_000;
const REASON_MAX_LENGTH = 200;

export type JsonFetch = (url: string, timeoutMs: number) => Promise<unknown>;

/** Real fetch with a timeout. Used only for the local DevTools endpoint. */
export const fetchJsonWithTimeout: JsonFetch = async (url, timeoutMs) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
};

/**
 * Checks that Chrome answers on the DevTools endpoint (GET /json/version). Reads
 * one small JSON object, which names the browser. The endpoint must be http or
 * https, and is set on purpose by the manager.
 */
export async function checkCdp(endpoint: string, fetchJson: JsonFetch = fetchJsonWithTimeout): Promise<CdpCheck> {
  let url: URL;
  try {
    url = new URL('/json/version', endpoint);
  } catch {
    return { endpoint, reachable: false, browser: null, error: 'NOVA_CDP_URL is not a URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { endpoint, reachable: false, browser: null, error: 'NOVA_CDP_URL must start with http:// or https://' };
  }
  try {
    const value = await fetchJson(url.toString(), CDP_TIMEOUT_MS);
    const browser = value !== null && typeof value === 'object' && typeof (value as { Browser?: unknown }).Browser === 'string' ? (value as { Browser: string }).Browser : null;
    if (browser === null) {
      return { endpoint, reachable: false, browser: null, error: 'the endpoint answered, but not as a Chrome DevTools endpoint' };
    }
    return { endpoint, reachable: true, browser: clip(browser), error: null };
  } catch (error) {
    const label = error instanceof Error ? error.name : 'Error';
    return { endpoint, reachable: false, browser: null, error: clip(`${label}: Chrome did not answer on ${url.origin}`) };
  }
}

/**
 * Registry validation: the registry must have a version, every required locator
 * must exist, and the snapshot rules (selector length, forbidden characters, id
 * formats) must hold. It reuses the snapshot validator, so the rules are the same
 * as for a saved snapshot.
 */
export function checkRegistry(target: CalibrationTarget, fingerprint: string | null, at: Date): RegistryCheck {
  const registry: LocatorRegistry = target.registry;
  const problems: string[] = [];
  if (!registry.registryVersion) {
    problems.push('the registry has no registryVersion');
  }
  for (const name of registry.required ?? []) {
    if (!(name in registry.locators)) {
      problems.push(`required locator '${name}' is not in the registry`);
    }
  }
  if (registry.registryVersion) {
    try {
      validateSnapshot(snapshotOf(registry, fingerprint, at));
    } catch (error) {
      if (error instanceof RegistrySnapshotError) {
        problems.push(clip(error.message));
      } else {
        throw error;
      }
    }
  }
  return { ok: problems.length === 0, source: target.source, problems };
}

/** One verdict for one site, from its calibration facts, its registry check and the Chrome check. */
export function verdictOf(
  site: CalibrationSite,
  registry: RegistryCheck,
  cdp: CdpCheck,
): { verdict: SiteVerdict; reasons: string[] } {
  const blocked: string[] = [];
  const attention: string[] = [];
  if (!cdp.reachable) {
    blocked.push('Chrome is not reachable on NOVA_CDP_URL; start Chrome with remote debugging');
  }
  for (const problem of registry.problems) {
    blocked.push(`registry: ${problem}`);
  }

  if (!site.tab.found) {
    attention.push('no tab for this site; open it in the Nova Chrome profile');
  } else {
    const target = targetReason(site);
    if (target !== null) {
      (target.blocks ? blocked : attention).push(target.text);
    }
    if (site.fingerprint.status === 'no-editor') {
      blocked.push('no message box on the page; the site may be on a sign-in or another page');
    } else if (site.fingerprint.status === 'not-calibrated') {
      attention.push('the fingerprint is not calibrated yet; run calibration with --save');
    } else if (site.fingerprint.status === 'mismatch') {
      attention.push('the page structure differs from the calibrated fingerprint; calibrate again');
    }
    for (const selector of site.selectors) {
      if (selector.status === 'ok' || selector.status === 'absent') {
        continue;
      }
      const text = `selector '${selector.name}' is ${selector.status}`;
      if (selector.required && (selector.status === 'missing' || selector.status === 'invalid' || selector.status === 'ambiguous')) {
        blocked.push(text);
      } else {
        attention.push(text);
      }
    }
    if (site.capability.status === 'human-required') {
      attention.push('the site needs a human step (sign in or a dialog); Nova does not log in');
    } else if (site.capability.status === 'not-ready') {
      attention.push('the capability check is not ready');
    } else if (site.capability.status === 'error') {
      blocked.push('the capability check failed');
    }
  }

  const verdict: SiteVerdict = blocked.length > 0 ? 'blocked' : attention.length > 0 ? 'attention' : 'ok';
  return { verdict, reasons: [...blocked, ...attention] };
}

function targetReason(site: CalibrationSite): { text: string; blocks: boolean } | null {
  if (!site.target.required) {
    return null;
  }
  switch (site.target.status) {
    case 'match':
      return null;
    case 'not-configured':
      return { text: 'the agreed chat label is not set (NOVA_TARGET_<SITE_ID>)', blocks: true };
    case 'mismatch':
      return { text: 'the open chat is not the agreed chat; nothing is written or sent', blocks: true };
    case 'no-title':
      return { text: 'the open chat has no title to check; nothing is written or sent', blocks: true };
    case 'unknown':
      return { text: 'the target could not be read', blocks: true };
    default:
      return null;
  }
}

/**
 * Runs the whole check. With no browser (Chrome was not reachable), every site is
 * blocked and nothing is connected. With a browser, calibration runs read-only.
 */
export async function runValidation(
  browser: BrowserController | null,
  targets: readonly CalibrationTarget[],
  cdp: CdpCheck,
  at: Date,
): Promise<ValidationReport> {
  let calibration: CalibrationReport | null = null;
  if (browser !== null && cdp.reachable) {
    calibration = await runCalibration(browser, targets, at, { saveDir: null });
  }
  const sites: ValidationSite[] = targets.map((target) => {
    const found = calibration?.sites.find((site) => site.adapter.id === target.adapter.id) ?? null;
    const fingerprint = found?.fingerprint.value ?? null;
    const registry = checkRegistry(target, fingerprint, at);
    if (found === null) {
      // Chrome was not reachable, so no page was read. The site is blocked, with the registry problems.
      const reason = cdp.reachable ? 'not checked' : 'Chrome is not reachable on NOVA_CDP_URL; start Chrome with remote debugging';
      return {
        adapterId: target.adapter.id,
        verdict: 'blocked' as const,
        reasons: [...registry.problems.map((problem) => `registry: ${problem}`), reason],
        registry,
        calibration: null,
      };
    }
    const { verdict, reasons } = verdictOf(found, registry, cdp);
    return { adapterId: target.adapter.id, verdict, reasons, registry, calibration: found };
  });
  const count = (verdict: SiteVerdict): number => sites.filter((site) => site.verdict === verdict).length;
  return {
    schema: VALIDATE_SCHEMA,
    at: at.toISOString(),
    readOnly: true,
    cdp,
    sites,
    summary: { sites: sites.length, ok: count('ok'), attention: count('attention'), blocked: count('blocked') },
  };
}

/** True only when Chrome answered and every site is ok. The CLI exits 0 on this. */
export function allClear(report: ValidationReport): boolean {
  return report.cdp.reachable && report.summary.ok === report.summary.sites;
}

/** One block of lines per site, for the terminal. Built from the report, so it holds no page text. */
export function renderValidationLines(report: ValidationReport): string[] {
  const lines = [
    `Chrome: ${report.cdp.reachable ? `reachable (${report.cdp.browser ?? 'browser'})` : `NOT reachable: ${report.cdp.error ?? 'unknown'}`}`,
  ];
  for (const site of report.sites) {
    lines.push(`${site.adapterId}: ${site.verdict.toUpperCase()}`);
    for (const reason of site.reasons) {
      lines.push(`  - ${reason}`);
    }
  }
  lines.push(`summary: ${report.summary.ok} ok, ${report.summary.attention} attention, ${report.summary.blocked} blocked of ${report.summary.sites} sites`);
  return lines;
}

function clip(text: string): string {
  return text.length > REASON_MAX_LENGTH ? `${text.slice(0, REASON_MAX_LENGTH - 1)}…` : text;
}
