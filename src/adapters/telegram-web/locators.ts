import type { LocatorRegistry } from '../../core/contracts.js';

/**
 * Telegram Web locators as data (Commit 10).
 *
 * CANDIDATES ONLY. None of these selectors has been checked on the live site,
 * and no live use is allowed before the manager calibrates them on the laptop
 * with `npm run live-check` (open item 37). The fixture in
 * tests/fixtures/fake-sites.ts uses the same names, so the tests prove the
 * adapter logic, not that the selectors match Telegram.
 *
 * Only the editor is required. The send button appears only after text is
 * typed in some messenger layouts, so requiring it would mark an empty chat as
 * broken (the same problem noted for Gemini in Commit 7).
 */
export const TELEGRAM_WEB_ADAPTER_ID = 'telegram-web';
export const TELEGRAM_WEB_ADAPTER_VERSION = '0.1.0';
export const TELEGRAM_WEB_HOSTS = ['web.telegram.org'] as const;

export const TELEGRAM_WEB_LOCATORS: LocatorRegistry = {
  adapterId: TELEGRAM_WEB_ADAPTER_ID,
  adapterVersion: TELEGRAM_WEB_ADAPTER_VERSION,
  domVersion: 'telegram-web-candidate-2026-12-22',
  registryVersion: '0.1.0',
  // Null until calibrated on the manager's Chrome with `npm run live-check`.
  fingerprint: null,
  locators: {
    editor: 'div#editable-message-text, div.input-message-input[contenteditable="true"]',
    sendButton: 'button.btn-send',
    turn: '.message-list-item',
    userTurn: '.message-list-item.own',
    assistantTurn: '.message-list-item:not(.own)',
    blockingPanel: '.popup.active, .modal.active',
    signedOut: '#auth-pages',
    // Calibrated title of the open chat (Commit 11). Candidate, see open item 37.
    chatTitle: '.ChatInfo .fullName',
  },
  required: ['editor'],
};
