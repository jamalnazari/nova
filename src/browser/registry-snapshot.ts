import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { LocatorRegistry } from '../core/contracts.js';

/**
 * Locator registry snapshots (Commit 11). A snapshot is one versioned JSON file
 * holding a site's selectors and the DOM fingerprint observed on a real page.
 * Snapshots are how the manager records a calibration without editing source:
 *
 *  - `npm run calibrate -- --save` writes one into data/calibration/ (git-ignored).
 *  - `npm run calibrate -- --registry <file>` reads a candidate registry, so new
 *    selectors can be tried before they go into locators.ts.
 *
 * A snapshot never holds page text, message text or chat titles. Selectors and
 * a hash-shaped fingerprint are all it stores.
 */

export const REGISTRY_SNAPSHOT_SCHEMA = 'nova.registry-snapshot/1';

const SNAPSHOT_MAX_BYTES = 256 * 1024;
const SELECTOR_MAX_LENGTH = 300;
const SELECTOR_MAX_COUNT = 64;
const ID_PATTERN = /^[a-z][a-z0-9-]{0,40}$/;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const LOCATOR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const FINGERPRINT_PATTERN = /^fp1:[0-9a-f]{64}$/;
/** Characters that have no place in a CSS selector used with querySelector. */
const FORBIDDEN_SELECTOR_CHARS = /[\u0000-\u001f\u007f{};<`]/;

export class RegistrySnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistrySnapshotError';
  }
}

export interface RegistrySnapshot {
  schema: typeof REGISTRY_SNAPSHOT_SCHEMA;
  adapterId: string;
  adapterVersion: string;
  domVersion: string;
  registryVersion: string;
  fingerprint: string | null;
  required: string[];
  locators: Record<string, string>;
  savedAt: string;
}

/** Builds a snapshot from the registry in use and the fingerprint observed on the page. */
export function snapshotOf(
  registry: LocatorRegistry,
  fingerprint: string | null,
  savedAt: Date,
): RegistrySnapshot {
  if (!registry.registryVersion) {
    throw new RegistrySnapshotError(`registry for '${registry.adapterId}' has no registryVersion`);
  }
  return validateSnapshot({
    schema: REGISTRY_SNAPSHOT_SCHEMA,
    adapterId: registry.adapterId,
    adapterVersion: registry.adapterVersion,
    domVersion: registry.domVersion,
    registryVersion: registry.registryVersion,
    fingerprint,
    required: [...(registry.required ?? [])],
    locators: { ...registry.locators },
    savedAt: savedAt.toISOString(),
  });
}

/** Checks a parsed snapshot. Throws RegistrySnapshotError with the first problem found. */
export function validateSnapshot(value: unknown): RegistrySnapshot {
  const fail = (reason: string): never => {
    throw new RegistrySnapshotError(`invalid registry snapshot: ${reason}`);
  };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail('not an object');
  }
  const v = value as Record<string, unknown>;
  if (v.schema !== REGISTRY_SNAPSHOT_SCHEMA) {
    return fail(`schema must be ${REGISTRY_SNAPSHOT_SCHEMA}`);
  }
  if (typeof v.adapterId !== 'string' || !ID_PATTERN.test(v.adapterId)) {
    return fail('adapterId is missing or malformed');
  }
  if (typeof v.adapterVersion !== 'string' || !VERSION_PATTERN.test(v.adapterVersion)) {
    return fail('adapterVersion is missing or malformed');
  }
  if (typeof v.domVersion !== 'string' || v.domVersion.length > 128) {
    return fail('domVersion is missing or too long');
  }
  if (typeof v.registryVersion !== 'string' || !VERSION_PATTERN.test(v.registryVersion)) {
    return fail('registryVersion is missing or malformed');
  }
  if (v.fingerprint !== null && (typeof v.fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(v.fingerprint))) {
    return fail('fingerprint must be null or fp1:<64 hex>');
  }
  if (typeof v.savedAt !== 'string' || Number.isNaN(Date.parse(v.savedAt))) {
    return fail('savedAt is missing or not a date');
  }
  if (typeof v.locators !== 'object' || v.locators === null || Array.isArray(v.locators)) {
    return fail('locators must be an object');
  }
  const locators = v.locators as Record<string, unknown>;
  const names = Object.keys(locators);
  if (names.length === 0 || names.length > SELECTOR_MAX_COUNT) {
    return fail(`locators must hold 1 to ${SELECTOR_MAX_COUNT} entries`);
  }
  for (const name of names) {
    if (!LOCATOR_NAME_PATTERN.test(name)) {
      return fail(`locator name '${name.slice(0, 40)}' is malformed`);
    }
    const selector = locators[name];
    if (typeof selector !== 'string' || selector.trim().length === 0) {
      return fail(`locator '${name}' must be a non-empty string`);
    }
    if (selector.length > SELECTOR_MAX_LENGTH || FORBIDDEN_SELECTOR_CHARS.test(selector)) {
      return fail(`locator '${name}' is too long or contains forbidden characters`);
    }
  }
  if (!Array.isArray(v.required) || v.required.some((item) => typeof item !== 'string')) {
    return fail('required must be a list of locator names');
  }
  const required = v.required as string[];
  const unknown = required.filter((name) => !(name in locators));
  if (unknown.length > 0) {
    return fail(`required names a locator that is not defined: ${unknown.join(', ')}`);
  }
  return {
    schema: REGISTRY_SNAPSHOT_SCHEMA,
    adapterId: v.adapterId,
    adapterVersion: v.adapterVersion,
    domVersion: v.domVersion,
    registryVersion: v.registryVersion,
    fingerprint: v.fingerprint,
    required: [...required],
    locators: { ...(locators as Record<string, string>) },
    savedAt: v.savedAt,
  };
}

/** Reads and validates a snapshot file, and returns it as a registry the adapters accept. */
export function readRegistrySnapshot(path: string): LocatorRegistry {
  if (!existsSync(path)) {
    throw new RegistrySnapshotError(`registry snapshot not found: ${path}`);
  }
  if (statSync(path).size > SNAPSHOT_MAX_BYTES) {
    throw new RegistrySnapshotError(`registry snapshot is larger than ${SNAPSHOT_MAX_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new RegistrySnapshotError(`registry snapshot is not valid JSON: ${path}`);
  }
  const snapshot = validateSnapshot(parsed);
  return {
    adapterId: snapshot.adapterId,
    adapterVersion: snapshot.adapterVersion,
    domVersion: snapshot.domVersion,
    registryVersion: snapshot.registryVersion,
    fingerprint: snapshot.fingerprint,
    locators: snapshot.locators,
    required: snapshot.required,
  };
}

/** `<adapter>-<registryVersion>-<fingerprint prefix or nofp>.json`. */
export function snapshotFileName(snapshot: RegistrySnapshot): string {
  const fp = snapshot.fingerprint === null ? 'nofp' : snapshot.fingerprint.slice(4, 12);
  return `${snapshot.adapterId}-${snapshot.registryVersion}-${fp}.json`;
}

/**
 * Writes a snapshot into `dir`. Snapshots are immutable: writing the same
 * content again is a no-op (savedAt aside), and different content under the
 * same name is refused. A new selector set needs a new registryVersion.
 */
export function writeRegistrySnapshot(dir: string, snapshot: RegistrySnapshot): string {
  mkdirSync(dir, { recursive: true });
  const name = snapshotFileName(snapshot);
  const path = join(dir, name);
  if (existsSync(path)) {
    const existing = JSON.parse(readFileSync(path, 'utf8')) as Partial<RegistrySnapshot>;
    if (JSON.stringify(withoutSavedAt(existing)) !== JSON.stringify(withoutSavedAt(snapshot))) {
      throw new RegistrySnapshotError(
        `${name} already exists with different content: bump registryVersion before saving new selectors`,
      );
    }
    return name;
  }
  writeFileSync(path, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: 'wx' });
  return name;
}

function withoutSavedAt(value: Partial<RegistrySnapshot>): Partial<RegistrySnapshot> {
  const { savedAt: _ignored, ...rest } = value;
  return rest;
}
