import type { MessengerAdapterOptions } from '../common/messenger-adapter.js';
import { MessengerAdapter } from '../common/messenger-adapter.js';
import { RUBIKA_WEB_ADAPTER_ID, RUBIKA_WEB_ADAPTER_VERSION, RUBIKA_WEB_HOSTS, RUBIKA_WEB_LOCATORS } from './locators.js';

/** Rubika Web adapter (Commit 10). Site configuration only; behaviour is in the messenger base. */
export class RubikaWebAdapter extends MessengerAdapter {
  constructor(options: MessengerAdapterOptions = {}) {
    super(
      {
        id: RUBIKA_WEB_ADAPTER_ID,
        version: RUBIKA_WEB_ADAPTER_VERSION,
        label: 'Rubika Web',
        hosts: RUBIKA_WEB_HOSTS,
        registry: RUBIKA_WEB_LOCATORS,
        openHint: 'Open web.rubika.ir in the Nova Chrome profile, open the chat, then continue.',
      },
      options,
    );
  }
}
