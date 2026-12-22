import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { redactText, REDACTED } from '../src/core/redact.js';

test('redaction keeps UUIDs whole, including the ones that look like phone numbers', () => {
  // 2184-4832-8056 is a digit run that the phone pattern would match on its own.
  const looksLikePhone = 'e8eb6b26-2184-4832-8056-7bd87bb28f0b';
  assert.equal(redactText(looksLikePhone), looksLikePhone);
  for (let i = 0; i < 5000; i += 1) {
    const id = randomUUID();
    assert.equal(redactText(`correlation ${id} done`), `correlation ${id} done`);
  }
});

test('redaction still masks phone numbers and emails around UUIDs', () => {
  const id = 'e8eb6b26-2184-4832-8056-7bd87bb28f0b';
  assert.equal(redactText(`call 09351234567 for ${id}`), `call ${REDACTED} for ${id}`);
  assert.equal(redactText(`call +66 81 234 5678 for ${id}`), `call ${REDACTED} for ${id}`);
  assert.equal(redactText(`mail a@b.co ${id}`), `mail ${REDACTED} ${id}`);
});

test('short digit runs and hashes are not masked', () => {
  assert.equal(redactText('hop 2 of 5'), 'hop 2 of 5');
  assert.equal(redactText('hash 1234567890abcdef'), 'hash 1234567890abcdef');
});
