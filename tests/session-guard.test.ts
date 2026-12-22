import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SessionGuardError } from '../src/core/errors.js';
import {
  assertAllowedTab,
  assertSafeScript,
  isAllowedHost,
  redactUrl,
} from '../src/browser/session-guard.js';

test('an allowlisted host matches itself and its subdomains only', () => {
  const allowed = ['chatgpt.com'];
  assert.equal(isAllowedHost('https://chatgpt.com/c/1', allowed), true);
  assert.equal(isAllowedHost('https://www.chatgpt.com/', allowed), true);
  // A look-alike domain must not match: the check is on the label boundary.
  assert.equal(isAllowedHost('https://evilchatgpt.com/', allowed), false);
  assert.equal(isAllowedHost('https://chatgpt.com.evil.net/', allowed), false);
  assert.equal(isAllowedHost('about:blank', allowed), false);
  assert.equal(isAllowedHost('https://chatgpt.com/', []), false);
});

test('an empty allowlist entry never matches anything', () => {
  assert.equal(isAllowedHost('https://example.com/', ['', '  ']), false);
});

test('assertAllowedTab names the refused URL without its query string', () => {
  assert.throws(
    () => assertAllowedTab('https://bank.example.org/x?session=SECRET', ['example.com'], 'read'),
    (error: unknown) => {
      assert.ok(error instanceof SessionGuardError);
      assert.ok(!error.message.includes('SECRET'));
      return true;
    },
  );
});

test('redactUrl keeps origin and path and drops query and fragment', () => {
  assert.equal(redactUrl('https://a.example/p/q?token=T#frag'), 'https://a.example/p/q');
  assert.equal(redactUrl('not a url'), '[unparsed url]');
});

test('read-only scripts pass the guard', () => {
  for (const script of [
    'document.title',
    'document.querySelectorAll("a").length',
    "document.body ? document.body.innerText : ''",
  ]) {
    assert.doesNotThrow(() => assertSafeScript(script), script);
  }
});

test('indirect ways to reach session data are refused too', () => {
  for (const script of [
    'window["local" + "Storage"]',
    'globalThis["document"]["cookie"]',
    'document["cookie"]',
    'eval("1+1")',
    'Function("return 1")()',
    'document.body.constructor',
    'setTimeout("alert(1)", 0)',
    'atob("ZmV0Y2g=")',
  ]) {
    assert.throws(() => assertSafeScript(script), SessionGuardError, script);
  }
});

test('a script longer than the read-only limit is refused', () => {
  assert.throws(() => assertSafeScript('x'.repeat(5_000)), SessionGuardError);
});
