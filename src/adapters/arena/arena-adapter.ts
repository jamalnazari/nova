import {
  AdapterDegradedError,
  HumanInterventionRequiredError,
} from '../../core/errors.js';
import { DomChatAdapter, type DomChatAdapterOptions } from '../common/dom-chat-adapter.js';
import {
  ARENA_ADAPTER_ID,
  ARENA_ADAPTER_VERSION,
  ARENA_HOSTS,
  ARENA_KEEP_WORKING_TEXT,
  ARENA_LOCATORS,
  ARENA_RECOVERY_TEXTS,
} from './locators.js';

export interface ArenaAdapterOptions extends DomChatAdapterOptions {
  /**
   * Permission to start a new chat when the conversation cannot be continued
   * (Commit 15 addendum). Off by default: a new chat drops the conversation the
   * task was running in, so the manager decides.
   */
  allowNewChat?: boolean;
}

/**
 * Arena adapter (Commit 6, recovery added in Commit 15). Site configuration plus
 * one piece of site-specific logic:
 *  - the "Was this task successful?" panel is expected, so it is transient and
 *    recover() clicks the site's keep-working button (matched by its text);
 *  - after an outage or a limit, recover() clicks Continue, or Reconnect, and
 *    starts a new chat only when the adapter is allowed to and no send is
 *    underway. Otherwise it stops and leaves the chat to the manager.
 */
export class ArenaAdapter extends DomChatAdapter {
  private readonly allowNewChat: boolean;

  constructor(options: ArenaAdapterOptions = {}) {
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
        recoveryTexts: ARENA_RECOVERY_TEXTS,
      },
      options,
    );
    this.allowNewChat = options.allowNewChat === true;
  }

  /**
   * Continue (or Reconnect) first. If the composer still does not come back,
   * a new chat is allowed only when permitted, the button exists, and no send
   * is underway. Any other case throws HumanInterventionRequired, which the
   * Orchestrator reports as WAITING_FOR_USER.
   */
  override async recover(): Promise<void> {
    await this.ensureTab();
    const before = await this.recoveryButtons();
    if (before.continue) {
      await this.clickRecovery('continue');
    } else if (before.reconnect) {
      await this.clickRecovery('reconnect');
    }

    if (!(await this.waitForComposer())) {
      const after = await this.recoveryButtons();
      if (!after.newChat || !this.allowNewChat || this.sendStarted) {
        throw new HumanInterventionRequiredError(
          'Arena did not come back. Continue the chat yourself, then resume.',
          this.id,
        );
      }
      await this.clickRecovery('newChat');
      if (!(await this.waitForComposer())) {
        throw new AdapterDegradedError('The Arena editor did not come back after a new chat', this.id);
      }
    }

    await super.recover();
  }
}
