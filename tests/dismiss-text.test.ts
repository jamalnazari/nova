import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ArenaAdapter } from '../src/adapters/arena/arena-adapter.js';
import { HumanInterventionRequiredError } from '../src/core/errors.js';
import { FakeSitesBrowser } from './fixtures/fake-sites.js';

/**
 * Regression test for open item 44 (Commit 12). The helper `flat` in the page
 * script collapses runs of whitespace, so a dismiss button whose text is spaced
 * out still matches "Keep working". The item was logged as a bug and was found
 * to be wrong (the helper was correct); this test keeps it that way.
 */

const FAST = { sendEnableMs: 100, sendVerifyMs: 60, recoverMs: 200, pollMs: 5 };

async function arenaWithPanel(): Promise<{ browser: FakeSitesBrowser; arena: ArenaAdapter }> {
  const browser = new FakeSitesBrowser({ arena: { replies: ['done'], feedbackPanel: true } });
  const arena = new ArenaAdapter({ timeouts: FAST });
  await arena.connect({
    browser,
    locators: { adapterId: arena.id, adapterVersion: arena.version, domVersion: 'unknown', locators: {} },
    notify: () => undefined,
  });
  await arena.write('task');
  await arena.send();
  assert.equal(await arena.readLastReply({ timeoutMs: 500, sentText: 'task' }), 'done');
  assert.equal(browser.panelOpen('arena'), true);
  return { browser, arena };
}

test('the dismiss button matches when its text has extra spaces and line breaks', async () => {
  const { browser, arena } = await arenaWithPanel();
  browser.mutate('arena', (doc) => {
    const button = doc.querySelector('[role="dialog"] button');
    if (button) {
      button.textContent = '  Keep \n     working  ';
    }
  });
  await arena.recover();
  assert.equal(browser.panelOpen('arena'), false, 'the panel is closed');
});

test('a button with other text is not clicked', async () => {
  const { browser, arena } = await arenaWithPanel();
  browser.mutate('arena', (doc) => {
    const button = doc.querySelector('[role="dialog"] button');
    if (button) {
      button.textContent = 'Keep it open';
    }
  });
  // Not guessed at: the adapter asks the manager instead of clicking.
  await assert.rejects(arena.recover(), HumanInterventionRequiredError);
  assert.equal(browser.panelOpen('arena'), true, 'the panel stays open');
});
