import type { LocatorRegistry } from '../../core/contracts.js';

/**
 * Rubika Web locators as data (Commit 10).
 *
 * PLACEHOLDERS. Nothing here was read from the live site or from a public
 * copy of its page. The names follow the messenger layout the base class
 * expects, so the fixture can exercise the logic. Calibrate on the manager's
 * laptop with `npm run live-check` before any live use (open item 38).
 */
export const RUBIKA_WEB_ADAPTER_ID = 'rubika-web';
export const RUBIKA_WEB_ADAPTER_VERSION = '0.1.0';
export const RUBIKA_WEB_HOSTS = ['web.rubika.ir'] as const;

export const RUBIKA_WEB_LOCATORS: LocatorRegistry = {
  adapterId: RUBIKA_WEB_ADAPTER_ID,
  adapterVersion: RUBIKA_WEB_ADAPTER_VERSION,
  domVersion: 'rubika-web-placeholder-2026-12-22',
  registryVersion: '0.1.0',
  fingerprint: null,
  locators: {
    editor: 'div[contenteditable="true"].message-input',
    sendButton: 'button.send-message',
    turn: '.message-bubble',
    userTurn: '.message-bubble.outgoing',
    assistantTurn: '.message-bubble.incoming',
    blockingPanel: '.modal-dialog[role="dialog"]',
    signedOut: '.login-page',
    // Placeholder chat title (Commit 11). Calibrate before any live use (open item 38).
    chatTitle: '.chat-header .chat-title',
  },
  required: ['editor'],
};
