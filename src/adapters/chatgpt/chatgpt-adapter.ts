import {
  DomChatAdapter,
  DEFAULT_DOM_CHAT_TIMEOUTS,
  type DomChatAdapterOptions,
  type DomChatTimeouts,
} from '../common/dom-chat-adapter.js';
import {
  CHATGPT_ADAPTER_ID,
  CHATGPT_ADAPTER_VERSION,
  CHATGPT_HOSTS,
  CHATGPT_LOCATORS,
} from './locators.js';

/**
 * ChatGPT adapter (Commit 4, moved onto the shared DomChatAdapter in Commit 6).
 *
 * This class holds only ChatGPT's configuration. The behaviour (safe write,
 * single send, reply matching, recovery) lives in the shared base, and the
 * selectors live in the locator registry.
 */

export type ChatGptTimeouts = DomChatTimeouts;
export const DEFAULT_CHATGPT_TIMEOUTS: ChatGptTimeouts = DEFAULT_DOM_CHAT_TIMEOUTS;
export type ChatGptAdapterOptions = DomChatAdapterOptions;

export class ChatGptAdapter extends DomChatAdapter {
  constructor(options: ChatGptAdapterOptions = {}) {
    super(
      {
        id: CHATGPT_ADAPTER_ID,
        version: CHATGPT_ADAPTER_VERSION,
        label: 'ChatGPT',
        hosts: CHATGPT_HOSTS,
        registry: CHATGPT_LOCATORS,
        openHint: 'Open chatgpt.com in the Nova Chrome profile, then continue.',
      },
      options,
    );
  }
}
