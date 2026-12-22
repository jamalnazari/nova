import { createHash } from 'node:crypto';

import {
  CONTRACT_VERSION,
  type AdapterContext,
  type BrowserController,
  type Capability,
  type LocatorRegistry,
  type SiteAdapter,
} from '../../core/contracts.js';
import {
  AdapterDegradedError,
  HumanInterventionRequiredError,
  TransientError,
} from '../../core/errors.js';
import {
  CHATGPT_ADAPTER_ID,
  CHATGPT_ADAPTER_VERSION,
  CHATGPT_HOSTS,
  CHATGPT_LOCATORS,
} from './locators.js';

/**
 * ChatGPT adapter (Commit 4): the first real SiteAdapter.
 *
 * Knows only ChatGPT. Selectors come from the locator registry (data). The
 * adapter sends through the BrowserController and never imports Playwright.
 *
 * Safety rules:
 *  - write() only types into an empty editor; it never overwrites a draft.
 *  - send() only follows write(). A send that fails in the middle is verified
 *    before any second click, so the same message is never sent twice.
 *  - readLastReply() answers only the reply that follows the exact message
 *    that was sent (compared by hash), so an older answer is never returned.
 *  - recover() waits for the page, closes a blocking panel or wakes a stuck
 *    send button. It never clicks Send.
 */

export interface ChatGptTimeouts {
  /** How long send() waits for the send button to become enabled. */
  sendEnableMs: number;
  /** How long send() looks for an already-sent message before clicking again. */
  sendVerifyMs: number;
  /** How long recover() waits for the page to settle. */
  recoverMs: number;
  /** Polling interval inside every wait. */
  pollMs: number;
}

export const DEFAULT_CHATGPT_TIMEOUTS: ChatGptTimeouts = {
  sendEnableMs: 5_000,
  sendVerifyMs: 1_500,
  recoverMs: 3_000,
  pollMs: 250,
};

export interface ChatGptAdapterOptions {
  locators?: LocatorRegistry;
  timeouts?: Partial<ChatGptTimeouts>;
  sleep?: (ms: number) => Promise<void>;
}

type SendState = 'idle' | 'drafted' | 'clicking' | 'sent';

interface Probe {
  editor: boolean;
  blocking: boolean;
  dismiss: boolean;
  sendFound: boolean;
  sendEnabled: boolean;
  generating: boolean;
  /** Locator name -> present on the page. Names and flags only. */
  presence: Record<string, boolean>;
  userTurns: number;
  assistantTurns: number;
}

interface Turn {
  role: string;
  text: string;
}

const PREFIX_CHARS = 200;

export class ChatGptAdapter implements SiteAdapter {
  readonly id = CHATGPT_ADAPTER_ID;
  readonly version = CHATGPT_ADAPTER_VERSION;
  readonly contractVersion = CONTRACT_VERSION;

  private browser: BrowserController | null = null;
  private tabId: string | null = null;
  private state: SendState = 'idle';
  private draftText = '';
  private matchesBeforeClick = 0;

  private locators: Record<string, string>;
  private attributes: Record<string, string>;
  private required: readonly string[];
  private domVersion: string;
  private readonly timeouts: ChatGptTimeouts;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: ChatGptAdapterOptions = {}) {
    const registry = options.locators ?? CHATGPT_LOCATORS;
    this.locators = registry.locators;
    this.attributes = registry.attributes ?? {};
    this.required = registry.required ?? [];
    this.domVersion = registry.domVersion;
    this.timeouts = { ...DEFAULT_CHATGPT_TIMEOUTS, ...options.timeouts };
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async connect(ctx: AdapterContext): Promise<void> {
    this.browser = ctx.browser;
    // The registry injected by the orchestrator wins when it is for this adapter
    // and not empty. Otherwise the built-in registry stays in use.
    if (ctx.locators.adapterId === this.id && Object.keys(ctx.locators.locators).length > 0) {
      this.locators = ctx.locators.locators;
      this.attributes = ctx.locators.attributes ?? this.attributes;
      this.required = ctx.locators.required ?? this.required;
      this.domVersion = ctx.locators.domVersion;
    }
    await this.findTab();
  }

  async isReady(): Promise<boolean> {
    try {
      await this.ensureTab();
      const probe = await this.probe();
      return probe.editor && !probe.blocking;
    } catch {
      return false;
    }
  }

  async capabilityCheck(): Promise<Capability> {
    let tabOpen = false;
    let probe: Probe | null = null;
    try {
      await this.ensureTab();
      tabOpen = true;
      probe = await this.probe();
    } catch {
      // No ChatGPT tab: reported below as a failed check, not thrown.
    }
    const editor = probe?.editor ?? false;
    const blocking = probe?.blocking ?? false;
    const found = probe ? Object.keys(probe.presence).filter((name) => probe.presence[name]) : [];
    // DOM drift detection: a required locator that is gone means the page changed.
    const missing = this.required.filter((name) => !found.includes(name));
    return {
      adapterId: this.id,
      adapterVersion: this.version,
      contractVersion: this.contractVersion,
      domVersion: this.domVersion,
      features: {
        ready: tabOpen && missing.length === 0 && !blocking,
        editor,
        sendButton: probe?.sendFound ?? false,
      },
      checks: [
        { name: 'tab-open', ok: tabOpen },
        { name: 'editor-found', ok: editor },
        {
          name: 'required-locators',
          ok: tabOpen && missing.length === 0,
          detail: missing.length > 0 ? `missing: ${missing.join(', ')}` : undefined,
        },
        { name: 'no-blocking-panel', ok: tabOpen && !blocking },
      ],
      metadata: {
        locatorsVersion: this.domVersion,
        requiredLocators: [...this.required],
        missingLocators: tabOpen ? missing : [...this.required],
        foundLocators: found,
      },
    };
  }

  async write(text: string): Promise<void> {
    // Allowed from idle, or after a sent message whose reply was not read yet.
    // Refused while a draft is waiting or a click may still be in flight.
    if (this.state === 'drafted' || this.state === 'clicking') {
      throw new Error(`write refused: the previous message is still ${this.state}`);
    }
    await this.ensureTab();
    const focus = await this.evalPage<{ found: boolean; length: number }>(this.focusScript());
    if (!focus.found) {
      throw new AdapterDegradedError('ChatGPT editor not found', this.id, this.domVersion);
    }
    const probe = await this.probe();
    if (probe.blocking) {
      throw new AdapterDegradedError('A panel is blocking the ChatGPT editor', this.id, this.domVersion);
    }
    if (focus.length > 0) {
      // The same text already in the editor is this draft (a retry after a
      // rate limit or a restart): nothing to write again.
      const current = await this.evalPage<string | null>(this.readEditorScript());
      if (current !== null && normalize(current) === normalize(text)) {
        this.draftText = text;
        this.state = 'drafted';
        return;
      }
      // Never overwrite a draft the manager may have typed.
      throw new HumanInterventionRequiredError(
        'The ChatGPT editor already has text. Clear it or send it yourself, then continue.',
        this.id,
      );
    }

    await this.requireBrowser().insertText(this.requireTab(), text);

    const readBack = await this.evalPage<string | null>(this.readEditorScript());
    if (!readBack || !normalize(readBack).includes(normalize(text).slice(0, PREFIX_CHARS))) {
      throw new AdapterDegradedError('The text did not reach the ChatGPT editor', this.id, this.domVersion);
    }
    this.draftText = text;
    this.state = 'drafted';
  }

  async send(): Promise<void> {
    if (this.state === 'sent') {
      return; // already sent: never click twice
    }
    if (this.state === 'clicking') {
      // A previous click may have gone through even though it reported an error.
      if (await this.waitUntil(async () => ((await this.countMatches()) > this.matchesBeforeClick ? true : null), this.timeouts.sendVerifyMs)) {
        this.state = 'sent';
        return;
      }
      // Verified: the message is not on the page, so a new click is safe.
    } else if (this.state !== 'drafted') {
      throw new Error('send refused: nothing was written, so there is nothing to send');
    }

    await this.ensureTab();
    const draftStillThere = await this.evalPage<string | null>(this.readEditorScript());
    if (!draftStillThere || !normalize(draftStillThere).includes(normalize(this.draftText).slice(0, PREFIX_CHARS))) {
      throw new AdapterDegradedError('The draft is no longer in the ChatGPT editor', this.id, this.domVersion);
    }

    const enabled = await this.waitUntil(
      async () => ((await this.probe()).sendEnabled ? true : null),
      this.timeouts.sendEnableMs,
    );
    if (!enabled) {
      // Nothing was clicked, so nothing was sent. recover() may wake the button.
      throw new TransientError('The ChatGPT send button is not enabled yet', this.id);
    }

    this.matchesBeforeClick = await this.countMatches();
    this.state = 'clicking';
    const result = await this.evalPage<{ clicked: boolean }>(this.clickSendScript());
    if (!result.clicked) {
      this.state = 'drafted';
      throw new AdapterDegradedError('The ChatGPT send button disappeared', this.id, this.domVersion);
    }
    this.state = 'sent';
  }

  async readLastReply(opts: { timeoutMs: number; sentText?: string }): Promise<string | null> {
    if (!opts.sentText) {
      return null; // without the sent message there is no safe way to choose the reply
    }
    await this.ensureTab();
    const key = prefixHash(opts.sentText);
    const reply = await this.waitUntil(async () => {
      const conversation = await this.readConversation();
      if (conversation.generating) {
        return null;
      }
      let index = -1;
      conversation.turns.forEach((turn, position) => {
        if (turn.role === 'user' && prefixHash(turn.text) === key) {
          index = position; // the newest matching message wins
        }
      });
      if (index < 0) {
        return null;
      }
      const answer = conversation.turns.slice(index + 1).find((turn) => turn.role === 'assistant');
      const text = answer?.text.trim() ?? '';
      return text.length > 0 ? text : null;
    }, opts.timeoutMs);
    if (reply !== null && this.state === 'sent') {
      this.state = 'idle';
      this.draftText = '';
    }
    return reply;
  }

  async recover(): Promise<void> {
    // Never sends. Never changes a message whose send may already have happened.
    await this.ensureTab();

    const editorBack = await this.waitUntil(async () => ((await this.probe()).editor ? true : null), this.timeouts.recoverMs);
    if (!editorBack) {
      throw new AdapterDegradedError('The ChatGPT editor did not come back', this.id, this.domVersion);
    }

    const before = await this.probe();
    if (before.blocking) {
      if (before.dismiss) {
        await this.evalPage<boolean>(this.dismissPanelScript());
      }
      const cleared = await this.waitUntil(async () => ((await this.probe()).blocking ? null : true), this.timeouts.recoverMs);
      if (!cleared) {
        throw new HumanInterventionRequiredError('A panel is blocking ChatGPT. Close it, then continue.', this.id);
      }
    }

    if (this.state === 'drafted' && !(await this.probe()).sendEnabled) {
      // A stuck send button often wakes up after an input event.
      await this.evalPage<boolean>(this.wakeScript());
    }
  }

  /**
   * Structured snapshot for logs and support (schema nova.diagnose/1).
   * Counts, flags and locator names only: never message text, never a selector value.
   */
  async diagnose(): Promise<Record<string, unknown>> {
    const tabFound = this.tabId !== null;
    const probe = tabFound ? await this.probe().catch(() => null) : null;
    const found = probe ? Object.keys(probe.presence).filter((name) => probe.presence[name]) : [];
    return {
      schema: 'nova.diagnose/1',
      adapter: { id: this.id, version: this.version, contractVersion: this.contractVersion },
      dom: {
        expected: this.domVersion,
        requiredLocators: [...this.required],
        missingLocators: probe ? this.required.filter((name) => !found.includes(name)) : [...this.required],
      },
      state: this.state,
      tabFound,
      page: probe
        ? {
            editor: probe.editor,
            blocking: probe.blocking,
            sendFound: probe.sendFound,
            sendEnabled: probe.sendEnabled,
            generating: probe.generating,
            userTurns: probe.userTurns,
            assistantTurns: probe.assistantTurns,
            locatorsPresent: found,
          }
        : null,
    };
  }

  // ------------------------------------------------------------ internals

  private requireBrowser(): BrowserController {
    if (!this.browser) {
      throw new Error('ChatGptAdapter: connect() has not been called');
    }
    return this.browser;
  }

  private requireTab(): string {
    if (!this.tabId) {
      throw new HumanInterventionRequiredError('No ChatGPT tab is open', this.id);
    }
    return this.tabId;
  }

  private async findTab(): Promise<void> {
    const tabs = await this.requireBrowser().listTabs();
    const tab = tabs.find((candidate) => isChatGptUrl(candidate.url));
    if (!tab) {
      this.tabId = null;
      throw new HumanInterventionRequiredError(
        'Open chatgpt.com in the Nova Chrome profile, then continue.',
        this.id,
      );
    }
    this.tabId = tab.id;
  }

  /** Re-finds the tab when it was closed or the browser reconnected (ids change). */
  private async ensureTab(): Promise<void> {
    if (this.tabId) {
      const tabs = await this.requireBrowser().listTabs();
      if (tabs.some((tab) => tab.id === this.tabId && isChatGptUrl(tab.url))) {
        return;
      }
    }
    await this.findTab();
  }

  private async evalPage<T>(script: string): Promise<T> {
    return (await this.requireBrowser().evaluate(this.requireTab(), script)) as T;
  }

  private async probe(): Promise<Probe> {
    return this.evalPage<Probe>(this.probeScript());
  }

  private async readConversation(): Promise<{ turns: Turn[]; generating: boolean }> {
    return this.evalPage<{ turns: Turn[]; generating: boolean }>(this.conversationScript());
  }

  /** Number of user messages that match the message being sent. */
  private async countMatches(): Promise<number> {
    const key = prefixHash(this.draftText);
    const conversation = await this.readConversation();
    return conversation.turns.filter((turn) => turn.role === 'user' && prefixHash(turn.text) === key).length;
  }

  private async waitUntil<T>(check: () => Promise<T | null>, timeoutMs: number): Promise<T | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const result = await check();
      if (result !== null) {
        return result;
      }
      if (Date.now() >= deadline) {
        return null;
      }
      await this.sleep(this.timeouts.pollMs);
    }
  }

  // ------------------------------------------------- page scripts (built from locators)

  /** Every script is built here, from the registry. Message text is never placed in a script. */
  private script(body: string): string {
    return `(() => { const S = ${JSON.stringify(this.locators)}; const A = ${JSON.stringify(this.attributes)}; const q = (k) => document.querySelector(S[k]); ${body} })()`;
  }

  private probeScript(): string {
    return this.script(`
      const send = q('sendButton');
      const presence = {};
      for (const name of Object.keys(S)) {
        try { presence[name] = !!document.querySelector(S[name]); } catch (e) { presence[name] = false; }
      }
      const role = A.roleAttribute;
      return {
        editor: !!q('editor'),
        blocking: !!q('blockingPanel'),
        dismiss: !!q('dismissPanel'),
        sendFound: !!send,
        sendEnabled: !!send && !send.disabled && send.getAttribute('aria-disabled') !== 'true',
        generating: !!q('stopButton'),
        presence,
        userTurns: document.querySelectorAll('[' + role + '="user"]').length,
        assistantTurns: document.querySelectorAll('[' + role + '="assistant"]').length
      };
    `);
  }

  private focusScript(): string {
    return this.script(`
      const el = q('editor');
      if (!el) return { found: false, length: 0 };
      el.focus();
      return { found: true, length: (el.textContent || '').trim().length };
    `);
  }

  private readEditorScript(): string {
    return this.script(`
      const el = q('editor');
      return el ? (el.textContent || '') : null;
    `);
  }

  private conversationScript(): string {
    return this.script(`
      const turns = Array.from(document.querySelectorAll(S.turn)).map((el) => ({
        role: el.getAttribute(A.roleAttribute) || '',
        text: el.textContent || ''
      }));
      return { turns, generating: !!q('stopButton') };
    `);
  }

  private clickSendScript(): string {
    return this.script(`
      const button = q('sendButton');
      if (!button) return { clicked: false };
      button.click();
      return { clicked: true };
    `);
  }

  private dismissPanelScript(): string {
    return this.script(`
      const button = q('dismissPanel');
      if (!button) return false;
      button.click();
      return true;
    `);
  }

  private wakeScript(): string {
    return this.script(`
      const el = q('editor');
      if (!el) return false;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    `);
  }
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Hash of the first characters of a message, used to match a message on the page. */
function prefixHash(text: string): string {
  return createHash('sha256').update(normalize(text).slice(0, PREFIX_CHARS)).digest('hex');
}

function isChatGptUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return CHATGPT_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  } catch {
    return false;
  }
}
