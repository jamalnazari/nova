import type { AdapterContext, BrowserController, Capability, LocatorRegistry } from '../core/contracts.js';
import { HumanInterventionRequiredError } from '../core/errors.js';
import type { DomChatAdapter, SiteObservation } from '../adapters/common/dom-chat-adapter.js';
import type { TargetStatus } from '../adapters/common/target-check.js';
import { emptyRegistry } from './live-check-lib.js';
import { snapshotOf, writeRegistrySnapshot } from './registry-snapshot.js';

/**
 * Calibration (Commit 11). Read-only checks on the manager's real Chrome, with
 * no message sent and nothing typed or clicked. For each site it reports:
 *
 *  - adapter version and registry version (and whether the registry came from a file),
 *  - fingerprint status (calibrated? matches the page?),
 *  - selector status (how many elements each locator matches; ambiguous singletons),
 *  - target status (is the open chat the agreed one? Safe Target, Commit 11),
 *  - capability check (ready, or what stops it).
 *
 * With `saveDir` set, it also writes a registry snapshot whose fingerprint is
 * the one observed here. It saves nothing when no editor is on the page or the
 * site shows its sign-in page.
 *
 * Nothing in the report is page text: no message, no chat title, no contact.
 * Only names, counts, versions, hashes and flags.
 */

export const CALIBRATION_SCHEMA = 'nova.calibration/1';

export type FingerprintStatus = 'no-tab' | 'no-editor' | 'not-calibrated' | 'match' | 'mismatch';
export type SelectorStatus = 'ok' | 'missing' | 'absent' | 'ambiguous' | 'invalid' | 'not-checked';
export type CalibrationTargetStatus = TargetStatus | 'no-tab' | 'unknown';
export type CapabilityStatus = 'ready' | 'not-ready' | 'human-required' | 'error';

/** Locators that must match exactly one element. Several matches here means the selector is too loose. */
const SINGLETON_LOCATORS = new Set(['editor', 'sendButton', 'chatTitle']);
const DETAIL_MAX_LENGTH = 200;

export interface CalibrationTarget {
  adapter: DomChatAdapter;
  /** The registry the adapter runs with (built-in, or read from a snapshot file). */
  registry: LocatorRegistry;
  source: 'built-in' | 'file';
}

export interface CalibrationSite {
  adapter: { id: string; version: string; registryVersion: string | null; domVersion: string };
  registrySource: 'built-in' | 'file';
  tab: { found: boolean; host: string | null };
  fingerprint: { status: FingerprintStatus; value: string | null };
  selectors: { name: string; required: boolean; matches: number; status: SelectorStatus }[];
  target: { required: boolean; status: CalibrationTargetStatus };
  capability: {
    status: CapabilityStatus;
    ready: boolean;
    detail: string | null;
    checks: { name: string; ok: boolean }[];
  };
  /** File name of the snapshot written by this run, or null. */
  snapshot: string | null;
}

export interface CalibrationReport {
  schema: typeof CALIBRATION_SCHEMA;
  at: string;
  readOnly: true;
  sites: CalibrationSite[];
  summary: { sites: number; tabsFound: number; fingerprintsMatched: number; ready: number };
  notes: string[];
}

export interface CalibrationOptions {
  /** Directory for registry snapshots. Null or absent means save nothing. */
  saveDir?: string | null;
}

export async function runCalibration(
  browser: BrowserController,
  targets: readonly CalibrationTarget[],
  at: Date,
  options: CalibrationOptions = {},
): Promise<CalibrationReport> {
  const notes: string[] = [];
  const sites: CalibrationSite[] = [];
  for (const target of targets) {
    sites.push(await calibrateSite(browser, target, at, options.saveDir ?? null, notes));
  }
  return {
    schema: CALIBRATION_SCHEMA,
    at: at.toISOString(),
    readOnly: true,
    sites,
    summary: {
      sites: sites.length,
      tabsFound: sites.filter((site) => site.tab.found).length,
      fingerprintsMatched: sites.filter((site) => site.fingerprint.status === 'match').length,
      ready: sites.filter((site) => site.capability.ready).length,
    },
    notes,
  };
}

async function calibrateSite(
  browser: BrowserController,
  target: CalibrationTarget,
  at: Date,
  saveDir: string | null,
  notes: string[],
): Promise<CalibrationSite> {
  const { adapter } = target;
  const context: AdapterContext = {
    browser,
    locators: target.source === 'file' ? target.registry : emptyRegistry(adapter.id, adapter.version),
    notify: (_level, message) => notes.push(`${adapter.id}: ${message}`),
  };
  try {
    await adapter.connect(context);
  } catch {
    // No tab: reported by observe() below.
  }
  const observation = await adapter.observe();
  const probe = observation.tab.found ? await adapter.calibrationProbe().catch(() => null) : null;
  const capability = await capabilityOf(adapter);

  const site: CalibrationSite = {
    adapter: {
      id: adapter.id,
      version: adapter.version,
      registryVersion: observation.adapter.registryVersion,
      domVersion: observation.adapter.domVersion,
    },
    registrySource: target.source,
    tab: { found: observation.tab.found, host: observation.tab.host },
    fingerprint: { status: fingerprintStatus(observation), value: observation.fingerprint.value },
    selectors: selectorsOf(target.registry, probe),
    target: { required: adapter.requiresTarget, status: await targetOf(adapter, observation.tab.found) },
    capability,
    snapshot: null,
  };

  if (saveDir !== null) {
    site.snapshot = await saveSnapshot(target, observation, capability.status, saveDir, at, notes);
  }
  return site;
}

function fingerprintStatus(observation: SiteObservation): FingerprintStatus {
  if (!observation.tab.found) {
    return 'no-tab';
  }
  if (observation.fingerprint.value === null) {
    return 'no-editor';
  }
  if (!observation.fingerprint.calibrated) {
    return 'not-calibrated';
  }
  return observation.fingerprint.matches === true ? 'match' : 'mismatch';
}

function selectorsOf(
  registry: LocatorRegistry,
  probe: { required: string[]; counts: Record<string, number> } | null,
): CalibrationSite['selectors'] {
  const names = Object.keys(registry.locators);
  if (probe === null) {
    const required = new Set(registry.required ?? []);
    return names.map((name) => ({ name, required: required.has(name), matches: 0, status: 'not-checked' }));
  }
  const required = new Set(probe.required);
  return Object.keys(probe.counts).map((name) => {
    const matches = probe.counts[name] ?? 0;
    return {
      name,
      required: required.has(name),
      matches: Math.max(matches, 0),
      status: selectorStatus(name, required.has(name), matches),
    };
  });
}

function selectorStatus(name: string, required: boolean, matches: number): SelectorStatus {
  if (matches < 0) {
    return 'invalid';
  }
  if (matches === 0) {
    return required ? 'missing' : 'absent';
  }
  if (matches > 1 && SINGLETON_LOCATORS.has(name)) {
    return 'ambiguous';
  }
  return 'ok';
}

async function targetOf(adapter: DomChatAdapter, tabFound: boolean): Promise<CalibrationTargetStatus> {
  if (!adapter.requiresTarget) {
    return 'not-required';
  }
  if (!tabFound) {
    return 'no-tab';
  }
  return adapter.targetStatus().catch((): CalibrationTargetStatus => 'unknown');
}

async function capabilityOf(adapter: DomChatAdapter): Promise<CalibrationSite['capability']> {
  try {
    const capability: Capability = await adapter.capabilityCheck();
    const ready = capability.features.ready === true;
    return {
      status: ready ? 'ready' : 'not-ready',
      ready,
      detail: null,
      checks: capability.checks.map((check) => ({ name: check.name, ok: check.ok })),
    };
  } catch (error) {
    if (error instanceof HumanInterventionRequiredError) {
      return { status: 'human-required', ready: false, detail: clip(error.message), checks: [] };
    }
    const label = error instanceof Error ? error.name : 'Error';
    return { status: 'error', ready: false, detail: clip(label), checks: [] };
  }
}

async function saveSnapshot(
  target: CalibrationTarget,
  observation: SiteObservation,
  capabilityStatus: CapabilityStatus,
  saveDir: string,
  at: Date,
  notes: string[],
): Promise<string | null> {
  const id = target.adapter.id;
  if (!observation.tab.found || observation.fingerprint.value === null || capabilityStatus === 'human-required') {
    notes.push(`${id}: snapshot not saved (no editor on the page, or the site is signed out or not on the target chat)`);
    return null;
  }
  if (!target.registry.registryVersion) {
    notes.push(`${id}: snapshot not saved (the registry has no registryVersion)`);
    return null;
  }
  const snapshot = snapshotOf(target.registry, observation.fingerprint.value, at);
  const name = writeRegistrySnapshot(saveDir, snapshot);
  notes.push(`${id}: snapshot saved as ${name}`);
  return name;
}

function clip(text: string): string {
  return text.length > DETAIL_MAX_LENGTH ? `${text.slice(0, DETAIL_MAX_LENGTH - 1)}…` : text;
}

/** One line per site for the terminal. Built from the report, so it holds no page text either. */
export function renderCalibrationLines(report: CalibrationReport): string[] {
  return report.sites.flatMap((site) => {
    const problems = site.selectors
      .filter((selector) => selector.status !== 'ok' && selector.status !== 'absent')
      .map((selector) => `${selector.name}=${selector.status}`);
    const detail = site.capability.detail === null ? '' : ` (${site.capability.detail})`;
    return [
      `${site.adapter.id}: adapter ${site.adapter.version}, registry ${site.adapter.registryVersion ?? '-'} [${site.registrySource}]`,
      `  fingerprint ${site.fingerprint.status}, target ${site.target.status}, capability ${site.capability.status}${detail}`,
      `  selectors ${site.selectors.length} checked${problems.length > 0 ? `, problems: ${problems.join(', ')}` : ', no problems'}`,
    ];
  });
}
