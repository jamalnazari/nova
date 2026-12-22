import type { LocatorRegistry } from '../../core/contracts.js';

/**
 * Gemini locators as data (Commit 6).
 *
 * `editor` and `sendButton` come from the project spec (section 4.3, observed
 * behaviour). Every other name is a CANDIDATE, not verified on the live site:
 * stopButton, the turn elements, the panel, and rateLimitNotice. They must be
 * checked on the manager's laptop before any live use (open item 19). Bump
 * `domVersion` whenever a selector changes.
 */
export const GEMINI_ADAPTER_ID = 'gemini';
export const GEMINI_ADAPTER_VERSION = '0.1.0';
export const GEMINI_HOSTS = ['gemini.google.com'] as const;

export const GEMINI_LOCATORS: LocatorRegistry = {
  adapterId: GEMINI_ADAPTER_ID,
  adapterVersion: GEMINI_ADAPTER_VERSION,
  domVersion: 'gemini-dom-2026-12-22',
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
