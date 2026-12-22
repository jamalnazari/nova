import type { MessengerAdapterOptions } from '../common/messenger-adapter.js';
import { MessengerAdapter } from '../common/messenger-adapter.js';
import {
  TELEGRAM_WEB_ADAPTER_ID,
  TELEGRAM_WEB_ADAPTER_VERSION,
  TELEGRAM_WEB_HOSTS,
  TELEGRAM_WEB_LOCATORS,
} from './locators.js';

/** Telegram Web adapter (Commit 10). Site configuration only; behaviour is in the messenger base. */
export class TelegramWebAdapter extends MessengerAdapter {
  constructor(options: MessengerAdapterOptions = {}) {
    super(
      {
        id: TELEGRAM_WEB_ADAPTER_ID,
        version: TELEGRAM_WEB_ADAPTER_VERSION,
        label: 'Telegram Web',
        hosts: TELEGRAM_WEB_HOSTS,
        registry: TELEGRAM_WEB_LOCATORS,
        openHint: 'Open web.telegram.org in the Nova Chrome profile, open the chat, then continue.',
      },
      options,
    );
  }
}
