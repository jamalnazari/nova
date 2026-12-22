import type { LocatorRegistry } from '../../core/contracts.js';

/**
 * ChatGPT locators as data (ChatGPT condition #5, Gemini's checklist).
 *
 * A DOM change should touch this file and nothing else. The adapter reads
 * these names; it never hard-codes a selector.
 *
 * STATUS: these selectors are NOT yet verified against the live site. The
 * first candidates come from the observations recorded in the project spec.
 * They must be checked on the manager's own laptop before any live use
 * (open item in docs/open-items.md). Bump `domVersion` whenever they change.
 */
export const CHATGPT_ADAPTER_ID = 'chatgpt';
export const CHATGPT_ADAPTER_VERSION = '0.1.0';
export const CHATGPT_HOSTS = ['chatgpt.com'] as const;

export const CHATGPT_LOCATORS: LocatorRegistry = {
  adapterId: CHATGPT_ADAPTER_ID,
  adapterVersion: CHATGPT_ADAPTER_VERSION,
  domVersion: 'chatgpt-dom-2026-12-22',
  // Selector-set version, independent of the adapter code version (Commit 7).
  registryVersion: '0.1.0',
  // Null until calibrated on the manager's Chrome with `npm run live-check`.
  fingerprint: null,
  locators: {
    editor: 'div#prompt-textarea[contenteditable="true"], div[contenteditable="true"].ProseMirror',
    sendButton:
      'button[data-testid="send-button"], button[aria-label="Send"], button[aria-label="Send prompt"]',
    stopButton: 'button[data-testid="stop-button"], button[aria-label="Stop generating"]',
    turn: '[data-message-author-role]',
    userTurn: '[data-message-author-role="user"]',
    assistantTurn: '[data-message-author-role="assistant"]',
    blockingPanel: '[role="dialog"]',
    dismissPanel: '[role="dialog"] button[aria-label="Close"]',
  },
  // The page is "ready" only when these exist. Anything else may be missing
  // while the page is idle (the send button appears after typing).
  required: ['editor'],
  attributes: {
    roleAttribute: 'data-message-author-role',
  },
};
