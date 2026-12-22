import type { MessengerAdapterOptions } from '../common/messenger-adapter.js';
import { MessengerAdapter } from '../common/messenger-adapter.js';
import { EITAA_WEB_ADAPTER_ID, EITAA_WEB_ADAPTER_VERSION, EITAA_WEB_HOSTS, EITAA_WEB_LOCATORS } from './locators.js';

/** Eitaa Web adapter (Commit 10). Site configuration only; behaviour is in the messenger base. */
export class EitaaWebAdapter extends MessengerAdapter {
  constructor(options: MessengerAdapterOptions = {}) {
    super(
      {
        id: EITAA_WEB_ADAPTER_ID,
        version: EITAA_WEB_ADAPTER_VERSION,
        label: 'Eitaa Web',
        hosts: EITAA_WEB_HOSTS,
        registry: EITAA_WEB_LOCATORS,
        openHint: 'Open web.eitaa.com in the Nova Chrome profile, open the chat, then continue.',
      },
      options,
    );
  }
}
