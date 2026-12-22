import type { LocatorRegistry } from '../../core/contracts.js';

/**
 * Eitaa Web locators as data (Commit 10).
 *
 * PLACEHOLDERS. Nothing here was read from the live site or from a public
 * copy of its page. The names follow the messenger layout the base class
 * expects, so the fixture can exercise the logic. Calibrate on the manager's
 * laptop with `npm run live-check` before any live use (open item 39).
 */
export const EITAA_WEB_ADAPTER_ID = 'eitaa-web';
export const EITAA_WEB_ADAPTER_VERSION = '0.1.0';
export const EITAA_WEB_HOSTS = ['web.eitaa.com'] as const;

export const EITAA_WEB_LOCATORS: LocatorRegistry = {
  adapterId: EITAA_WEB_ADAPTER_ID,
  adapterVersion: EITAA_WEB_ADAPTER_VERSION,
  domVersion: 'eitaa-web-placeholder-2026-12-22',
  registryVersion: '0.1.0',
  fingerprint: null,
  locators: {
    editor: 'div[contenteditable="true"].input-message',
    sendButton: 'button.send-btn',
    turn: '.bubble',
    userTurn: '.bubble.out',
    assistantTurn: '.bubble.in',
    blockingPanel: '.modal.show',
    signedOut: '.auth-page',
    // Placeholder chat title (Commit 11). Calibrate before any live use (open item 39).
    chatTitle: '.chat-header .chat-title',
  },
  required: ['editor'],
};
