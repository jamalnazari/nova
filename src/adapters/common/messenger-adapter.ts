import { DomChatAdapter, type DomChatConfig, type DomChatAdapterOptions } from './dom-chat-adapter.js';

/**
 * Shared framework for messenger web adapters (Commit 10): Telegram Web,
 * Rubika Web and Eitaa Web. It adds what a messenger needs on top of the chat
 * base, and nothing site-specific.
 *
 * Messenger facts that differ from an AI chat:
 *  - A chat holds many messages, and many of them may stay unanswered (people
 *    do not reply in order). So the chat base's strict pairing rule would
 *    rarely match. readLastMessage() reads the newest incoming message on its
 *    own, without pairing.
 *  - The chat is chosen by the manager, and Nova checks it before acting
 *    (Commit 11, Safe Target Verification). The page's chat title is compared
 *    with the agreed label inside the page: only yes or no leaves the page. A
 *    wrong or unset target stops writes and sends (HumanInterventionRequired).
 *  - A sign-in page is a human step: Nova never logs in. The base class reports
 *    it as HumanInterventionRequired when the registry has a `signedOut`
 *    locator.
 *  - Contacts, phone numbers and file uploads are out of scope for this layer.
 *
 * Message text is read here and never placed into a page script (the base
 * class keeps that rule).
 */
export type MessengerConfig = DomChatConfig;
export type MessengerAdapterOptions = DomChatAdapterOptions;

export class MessengerAdapter extends DomChatAdapter {
  constructor(config: MessengerConfig, options: MessengerAdapterOptions = {}) {
    // On for messengers: a message goes to real people (Commit 11).
    super(config, { ...options, requireTarget: options.requireTarget ?? true });
  }

  /**
   * Types the message into the open chat without sending it. The same rules as
   * write(): an empty editor, or the same draft again; a human draft is never
   * overwritten.
   */
  async writeDraft(text: string): Promise<void> {
    return this.write(text);
  }

  /**
   * Text of the newest incoming message in the open chat, or null when there is
   * none. Read-only: one page read, nothing typed or clicked.
   */
  async readLastMessage(): Promise<string | null> {
    await this.ensureTab();
    const conversation = await this.readConversation();
    const incoming = conversation.turns.filter((turn) => turn.role === 'assistant');
    const last = incoming[incoming.length - 1];
    const text = last?.text.trim() ?? '';
    return text.length > 0 ? text : null;
  }
}
