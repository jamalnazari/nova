import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(here, '..', '..');
const coreDir = join(projectRoot, 'src', 'core');

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectFiles(full));
    } else if (entry.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * ChatGPT pre-condition #1: the core must stay independent of Playwright.
 * The browser layer is an adapter; the core only knows BrowserController.
 */
test('core never imports playwright', () => {
  const offenders: string[] = [];
  for (const file of collectFiles(coreDir)) {
    const content = readFileSync(file, 'utf8');
    if (/from\s+['"][^'"]*playwright[^'"]*['"]/.test(content)) {
      offenders.push(file);
    }
  }
  assert.deepEqual(offenders, []);
});

test('no source file hardcodes an api key literal', () => {
  const offenders: string[] = [];
  for (const file of collectFiles(join(projectRoot, 'src'))) {
    const content = readFileSync(file, 'utf8');
    if (/sk-[A-Za-z0-9]{16,}/.test(content)) {
      offenders.push(file);
    }
  }
  assert.deepEqual(offenders, []);
});

/**
 * Commit 2 condition (Gemini): the core knows no page internals and no
 * browser protocol. Those belong to adapters and the locator registry.
 */
test('core knows no browser protocol or front-end internals', () => {
  const forbidden = [
    /from\s+['"][^'"]*(playwright|puppeteer|chrome-remote-interface)[^'"]*['"]/,
    /__ngContext__/,
    /appImManager/,
    /\.\s*cdp\b|\bcdpSession\b/,
  ];
  const offenders: string[] = [];
  for (const file of collectFiles(coreDir)) {
    const content = readFileSync(file, 'utf8');
    if (forbidden.some((pattern) => pattern.test(content))) {
      offenders.push(file);
    }
  }
  assert.deepEqual(offenders, []);
});

/**
 * Commit 3 condition: only the browser layer may import playwright-core, and
 * the core may not import the browser layer. The core stays replaceable.
 */
test('playwright-core is imported only by the browser layer, never by the core', () => {
  const srcDir = join(projectRoot, 'src');
  const offenders: string[] = [];
  for (const file of collectFiles(srcDir)) {
    const content = readFileSync(file, 'utf8');
    const importsPlaywright = /from\s+['"]playwright-core['"]|import\(\s*['"]playwright-core['"]\s*\)/.test(content);
    const importsBrowserLayer = /from\s+['"][^'"]*\/browser\/[^'"]*['"]/.test(content);
    const inBrowser = file.startsWith(join(srcDir, 'browser'));
    if (importsPlaywright && !inBrowser) {
      offenders.push(`playwright outside browser layer: ${file}`);
    }
    if (importsBrowserLayer && file.startsWith(coreDir)) {
      offenders.push(`core imports browser layer: ${file}`);
    }
  }
  assert.deepEqual(offenders, []);
});
