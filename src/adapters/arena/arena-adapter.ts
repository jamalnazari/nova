import { DomChatAdapter, type DomChatAdapterOptions } from '../common/dom-chat-adapter.js';
import {
  ARENA_ADAPTER_ID,
  ARENA_ADAPTER_VERSION,
  ARENA_HOSTS,
  ARENA_KEEP_WORKING_TEXT,
  ARENA_LOCATORS,
} from './locators.js';

/**
 * Arena adapter (Commit 6). Site configuration only. Two site-specific facts:
 *  - the "Was this task successful?" panel is expected, so it is transient and
 *    recover() clicks the site's continue button;
 *  - that button is matched by its text (its class names are not stable).
 */
export class ArenaAdapter extends DomChatAdapter {
  constructor(options: DomChatAdapterOptions = {}) {
    super(
      {
        id: ARENA_ADAPTER_ID,
        version: ARENA_ADAPTER_VERSION,
        label: 'Arena',
        hosts: ARENA_HOSTS,
        registry: ARENA_LOCATORS,
        openHint: 'Open Arena in the Nova Chrome profile, then continue.',
        transientPanel: true,
        dismissButtonText: ARENA_KEEP_WORKING_TEXT,
      },
      options,
    );
  }
}
