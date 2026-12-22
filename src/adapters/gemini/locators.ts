import type { LocatorRegistry } from '../../core/contracts.js';

/**
 * Gemini locators as data (Commit 6).
 *
 * `editor` and `sendButton` come from the project spec (section 4.3, observed
 * behaviour). Every other name is a CANDIDATE, not verified on the live site:
 * stopButton, the turn elements, the panel, and rateLimitNotice. They must be
 * checked on the manager's laptop before any live use (open item 19). Bump
 * `domVersion` whenever a selector changes.
 *
 * sendButton (Commit 7 review note): both the Persian aria-label and the
 * English one are language-based, so the button is found only in the UI
 * language the selector names. A locale-independent attribute must be found on
 * the real page before live use (see docs/manager-live-check-guide.md). Until
 * then, a missing button is reported as AdapterDegraded before any action, and
 * send() never clicks a button it did not locate.
 */
export const GEMINI_ADAPTER_ID = 'gemini';
export const GEMINI_ADAPTER_VERSION = '0.1.0';
export const GEMINI_HOSTS = ['gemini.google.com'] as const;

export const GEMINI_LOCATORS: LocatorRegistry = {
  adapterId: GEMINI_ADAPTER_ID,
  adapterVersion: GEMINI_ADAPTER_VERSION,
  domVersion: 'gemini-dom-2026-12-22',
  // Bumped to 0.2.0 in Commit 7: the registry changed (fingerprint field, notes
  // on sendButton). The adapter code version stays 0.1.0 on its own.
  registryVersion: '0.2.0',
  // Null until calibrated on the manager's Chrome with `npm run live-check`.
  fingerprint: null,
  locators: {
    editor: 'rich-textarea div[contenteditable="true"], div[contenteditable="true"]',
    sendButton: 'button[aria-label="ارسال کردن پیام"]',
    stopButton: 'button[aria-label="توقف"], button[aria-label="Stop response"]',
    turn: 'user-query, model-response',
    userTurn: 'user-query',
    assistantTurn: 'model-response',
    blockingPanel: '[role="dialog"]',
    dismissPanel: '[role="dialog"] button[aria-label="Close"], [role="dialog"] button[aria-label="بستن"]',
    rateLimitNotice: '[data-testid="rate-limit-notice"]',
  },
  required: ['editor', 'sendButton'],
};
