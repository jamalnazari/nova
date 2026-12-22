import type { LocatorRegistry } from '../../core/contracts.js';

/**
 * Arena locators as data (Commit 6).
 *
 * `editor` and `sendButton` come from the project spec (section 4.3). Every
 * other name is a CANDIDATE, not verified on the live site: stopButton, the
 * turn markers, the task-feedback panel and rateLimitNotice. Check them on the
 * manager's laptop before any live use (open item 19).
 *
 * After a task Arena shows the panel "Was this task successful?". Its
 * "Keep working" button must be clicked before the composer works again (spec
 * 4.3). The panel is an expected state, so the adapter treats it as transient.
 */
export const ARENA_ADAPTER_ID = 'arena';
export const ARENA_ADAPTER_VERSION = '0.1.0';
export const ARENA_HOSTS = ['arena.ai', 'lmarena.ai'] as const;
export const ARENA_KEEP_WORKING_TEXT = 'Keep working';

export const ARENA_LOCATORS: LocatorRegistry = {
  adapterId: ARENA_ADAPTER_ID,
  adapterVersion: ARENA_ADAPTER_VERSION,
  domVersion: 'arena-dom-2026-12-22',
  registryVersion: '0.1.0',
  // Null until calibrated on the manager's Chrome with `npm run live-check`.
  fingerprint: null,
  locators: {
    editor: 'div.tiptap.ProseMirror',
    sendButton: 'button[aria-label="Send message"]',
    stopButton: 'button[aria-label="Stop"], button[aria-label="Stop generating"]',
    turn: '[data-turn-role]',
    userTurn: '[data-turn-role="user"]',
    assistantTurn: '[data-turn-role="assistant"]',
    blockingPanel: '[role="dialog"], [data-testid="task-feedback"]',
    dismissPanel: '[role="dialog"] button, [data-testid="task-feedback"] button',
    rateLimitNotice: '[data-testid="rate-limit-notice"]',
  },
  required: ['editor', 'sendButton'],
};
