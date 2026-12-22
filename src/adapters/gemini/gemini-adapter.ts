import { DomChatAdapter, type DomChatAdapterOptions } from '../common/dom-chat-adapter.js';
import { GEMINI_ADAPTER_ID, GEMINI_ADAPTER_VERSION, GEMINI_HOSTS, GEMINI_LOCATORS } from './locators.js';

/** Gemini adapter (Commit 6): site configuration only; behaviour is in the shared base. */
export class GeminiAdapter extends DomChatAdapter {
  constructor(options: DomChatAdapterOptions = {}) {
    super(
      {
        id: GEMINI_ADAPTER_ID,
        version: GEMINI_ADAPTER_VERSION,
        label: 'Gemini',
        hosts: GEMINI_HOSTS,
        registry: GEMINI_LOCATORS,
        openHint: 'Open gemini.google.com in the Nova Chrome profile, then continue.',
      },
      options,
    );
  }
}
