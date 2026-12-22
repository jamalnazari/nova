import { createHash } from 'node:crypto';

import { HumanInterventionRequiredError } from '../../core/errors.js';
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
 *  - A message goes to real people, so a send needs TWO independent conditions
 *    (Commit 12): (1) the Safe Target Check, and (2) an explicit human approval
 *    from the send approval port, asked right before the click. Neither one
 *    replaces the other. Without the port, a messenger never sends.
 *  - A sign-in page is a human step: Nova never logs in. The base class reports
 *    it as HumanInterventionRequired when the registry has a `signedOut`
 *    locator.
 *  - Contacts, phone numbers and file uploads are out of scope for this layer.
 *
 * Message text is read here and never placed into a page script (the base
 * class keeps that rule).
 */

/** What the human sees before approving. Never the chat title, never the contact. */
export interface SendApprovalRequest {
  adapterId: string;
  /** The draft that would be sent, cut to SEND_PREVIEW_MAX characters. */
  preview: string;
  /** sha256 (hex) of the full draft text. Binds the approval to this exact text (Commit 14). */
  draftHash: string;
}

/**
 * The second condition of the send gate. The runner that owns the UI provides
 * it (a prompt in the dashboard, or a CLI question). It must answer for this
 * exact send; it is asked again for every send, including retries.
 */
export interface SendApprovalPort {
  requestSendApproval(request: SendApprovalRequest): Promise<boolean>;
}

export const SEND_PREVIEW_MAX = 200;

export interface MessengerAdapterOptions extends DomChatAdapterOptions {
  /** Second condition of the send gate (Commit 12). Null or absent: this messenger does not send. */
  sendApproval?: SendApprovalPort | null;
}

export type MessengerConfig = DomChatConfig;

export class MessengerAdapter extends DomChatAdapter {
  private readonly sendApproval: SendApprovalPort | null;

  constructor(config: MessengerConfig, options: MessengerAdapterOptions = {}) {
    // On for messengers: a message goes to real people (Commit 11).
    super(config, { ...options, requireTarget: options.requireTarget ?? true });
    this.sendApproval = options.sendApproval ?? null;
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

  /**
   * Second condition of the send gate (Commit 12). Runs after the target check
   * and right before the click:
   *  1. no port configured: refuse (nothing is sent, the draft stays),
   *  2. ask the human about this exact draft; a no is a refusal,
   *  3. check the target again: the human may have switched chats while the
   *     prompt was open, and the answer was for the chat they saw.
   */
  protected override async beforeClick(draft: string): Promise<void> {
    if (this.sendApproval === null) {
      throw new HumanInterventionRequiredError(
        `Sending to ${this.label} needs a human approval, and no approval is configured. Nothing was sent.`,
        this.id,
      );
    }
    const preview = draft.length > SEND_PREVIEW_MAX ? `${draft.slice(0, SEND_PREVIEW_MAX - 1)}…` : draft;
    const draftHash = createHash('sha256').update(draft).digest('hex');
    const approved = await this.sendApproval.requestSendApproval({ adapterId: this.id, preview, draftHash });
    if (approved !== true) {
      throw new HumanInterventionRequiredError(
        `The send to ${this.label} was not approved. The draft stays in the editor; nothing was sent.`,
        this.id,
      );
    }
    await this.assertTarget();
  }
}
