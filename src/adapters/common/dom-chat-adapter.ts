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
  RateLimitedError,
  TransientError,
} from '../../core/errors.js';

/**
 * Shared base for chat-website adapters (Commit 6).
 *
 * The three site adapters (ChatGPT, Gemini, Arena) follow the same contract:
 * find the tab, type into the editor, click send once, read the reply to that
 * exact message. What differs between sites is data (selectors and hosts) and
 * two explicit options. Nothing site-specific is hard-coded here.
 *
 * Safety rules (unchanged from Commit 4):
 *  - write() only types into an empty editor; it never overwrites a draft.
 *  - send() only follows write(). A send that fails in the middle is verified
 *    before any second click, so the same message is never sent twice.
 *  - readLastReply() answers only the reply that follows the exact message
 *    that was sent (compared by hash), so an older answer is never returned.
 *  - recover() waits for the page, closes a blocking panel or wakes a stuck
 *    send button. It never clicks Send.
 *
 * Message text never goes into a page script; it is typed through the browser.
 */

export interface DomChatTimeouts {
  /** How long send() waits for the send button to become enabled. */
  sendEnableMs: number;
  /** How long send() looks for an already-sent message before clicking again. */
  sendVerifyMs: number;
  /** How long recover() waits for the page to settle. */
  recoverMs: number;
  /** Polling interval inside every wait. */
  pollMs: number;
}

export const DEFAULT_DOM_CHAT_TIMEOUTS: DomChatTimeouts = {
  sendEnableMs: 5_000,
  sendVerifyMs: 1_500,
  recoverMs: 3_000,
  pollMs: 250,
};

export interface DomChatConfig {
  id: string;
  version: string;
  /** Human name used in messages ("ChatGPT", "Gemini", "Arena"). */
  label: string;
  /** Host names (exact or sub-domain) that identify the site's tab. */
  hosts: readonly string[];
  /** Built-in locator registry, used when the orchestrator passes none. */
  registry: LocatorRegistry;
  /** Hint shown when no tab of this site is open. */
  openHint: string;
  /**
   * The site shows a panel after a task that waits for a click (a continue
   * button, named in the site adapter). That panel is expected, not a failure: write() reports it
   * as transient, so the orchestrator calls recover(), which closes it, and
   * retries. Sites without such a panel keep this off (a panel is degradation).
   */
  transientPanel?: boolean;
  /** When set, recover() clicks the panel button whose text equals this value. */
  dismissButtonText?: string;
}

export interface DomChatAdapterOptions {
  locators?: LocatorRegistry;
  timeouts?: Partial<DomChatTimeouts>;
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

export class DomChatAdapter implements SiteAdapter {
  readonly id: string;
  readonly version: string;
  readonly contractVersion = CONTRACT_VERSION;

  private browser: BrowserController | null = null;
  private tabId: string | null = null;
  private state: SendState = 'idle';
  private draftText = '';
  private matchesBeforeClick = 0;

  private locators: Record<string, string>;
  private required: readonly string[];
  private domVersion: string;
  private readonly timeouts: DomChatTimeouts;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly label: string;
  private readonly hosts: readonly string[];
  private readonly openHint: string;
  private readonly transientPanel: boolean;
  private readonly dismissButtonText: string | null;

  constructor(config: DomChatConfig, options: DomChatAdapterOptions = {}) {
    this.id = config.id;
    this.version = config.version;
    this.label = config.label;
    this.hosts = config.hosts;
    this.openHint = config.openHint;
    this.transientPanel = config.transientPanel ?? false;
    this.dismissButtonText = config.dismissButtonText ?? null;

    const registry = options.locators ?? config.registry;
    this.locators = registry.locators;
    this.required = registry.required ?? [];
    this.domVersion = registry.domVersion;
    this.timeouts = { ...DEFAULT_DOM_CHAT_TIMEOUTS, ...options.timeouts };
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async connect(ctx: AdapterContext): Promise<void> {
    this.browser = ctx.browser;
    // The registry injected by the orchestrator wins when it is for this adapter
    // and not empty. Otherwise the built-in registry stays in use.
    if (ctx.locators.adapterId === this.id && Object.keys(ctx.locators.locators).length > 0) {
      this.locators = ctx.locators.locators;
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
      // No tab of this site: reported below as a failed check, not thrown.
    }
    const editor = probe?.editor ?? false;
    const blocking = probe?.blocking ?? false;
    const found = probe ? Object.keys(probe.presence).filter((name) => probe.presence[name]) : [];
    // DOM drift detection: a required locator that is gone means the page changed.
    const missing = this.required.filter((name) => !found.includes(name));
    // A transient panel (Arena's feedback panel) is an expected state, not a
    // failure: it is reported as a feature, and recover() closes it before the
    // next write. Any other panel makes the page not ready.
    const panelIsFailure = blocking && !this.transientPanel;
    return {
      adapterId: this.id,
      adapterVersion: this.version,
      contractVersion: this.contractVersion,
      domVersion: this.domVersion,
      features: {
        ready: tabOpen && missing.length === 0 && !panelIsFailure,
        editor,
        sendButton: probe?.sendFound ?? false,
        panelOpen: blocking,
      },
      checks: [
        { name: 'tab-open', ok: tabOpen },
        { name: 'editor-found', ok: editor },
        {
          name: 'required-locators',
          ok: tabOpen && missing.length === 0,
          detail: missing.length > 0 ? `missing: ${missing.join(', ')}` : undefined,
        },
        {
          name: 'no-blocking-panel',
          ok: tabOpen && !panelIsFailure,
          detail: blocking && this.transientPanel ? 'expected panel open; closed before the next write' : undefined,
        },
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
    // Refused while a click may be in flight, or while a different draft waits.
    // The same text again is the same draft (a retry after a rate limit), so it
    // is accepted below without typing it twice.
    if (this.state === 'clicking') {
      throw new Error('write refused: the previous message is still clicking');
    }
    if (this.state === 'drafted' && normalize(this.draftText) !== normalize(text)) {
      throw new Error('write refused: a different message is still a draft');
    }
    await this.ensureTab();
    const focus = await this.evalPage<{ found: boolean; length: number }>(this.focusScript());
    if (!focus.found) {
      throw new AdapterDegradedError(`${this.label} editor not found`, this.id, this.domVersion);
    }
    const probe = await this.probe();
    if (probe.blocking) {
      if (this.transientPanel) {
        // Expected after a task: recover() closes the panel, then the write is retried.
        throw new TransientError(`A ${this.label} panel is open; it is closed before the next write`, this.id);
      }
      throw new AdapterDegradedError(`A panel is blocking the ${this.label} editor`, this.id, this.domVersion);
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
        `The ${this.label} editor already has text. Clear it or send it yourself, then continue.`,
        this.id,
      );
    }

    await this.requireBrowser().insertText(this.requireTab(), text);

    const readBack = await this.evalPage<string | null>(this.readEditorScript());
    if (!readBack || !normalize(readBack).includes(normalize(text).slice(0, PREFIX_CHARS))) {
      throw new AdapterDegradedError(`The text did not reach the ${this.label} editor`, this.id, this.domVersion);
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
      throw new AdapterDegradedError(`The draft is no longer in the ${this.label} editor`, this.id, this.domVersion);
    }

    const enabled = await this.waitUntil(
      async () => ((await this.probe()).sendEnabled ? true : null),
      this.timeouts.sendEnableMs,
    );
    if (!enabled) {
      // Nothing was clicked, so nothing was sent. recover() may wake the button.
      throw new TransientError(`The ${this.label} send button is not enabled yet`, this.id);
    }

    this.matchesBeforeClick = await this.countMatches();
    this.state = 'clicking';
    const result = await this.evalPage<{ clicked: boolean }>(this.clickSendScript());
    if (!result.clicked) {
      this.state = 'drafted';
      throw new AdapterDegradedError(`The ${this.label} send button disappeared`, this.id, this.domVersion);
    }

    // The site refused the message (rate limit): it did not go out, so the
    // draft stays and a later send may try again. Checked only when the site
    // has such a notice locator.
    if (this.locators.rateLimitNotice) {
      const limited = await this.waitUntil(
        async () => ((await this.probe()).presence.rateLimitNotice ? true : null),
        this.timeouts.sendVerifyMs,
      );
      if (limited) {
        this.state = 'drafted';
        throw new RateLimitedError(`${this.label} refused the message: rate limit`, this.id);
      }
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
      throw new AdapterDegradedError(`The ${this.label} editor did not come back`, this.id, this.domVersion);
    }

    const before = await this.probe();
    if (before.blocking) {
      if (before.dismiss) {
        await this.evalPage<boolean>(this.dismissPanelScript());
      }
      const cleared = await this.waitUntil(async () => ((await this.probe()).blocking ? null : true), this.timeouts.recoverMs);
      if (!cleared) {
        throw new HumanInterventionRequiredError(`A panel is blocking ${this.label}. Close it, then continue.`, this.id);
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
      throw new Error(`${this.label} adapter: connect() has not been called`);
    }
    return this.browser;
  }

  private requireTab(): string {
    if (!this.tabId) {
      throw new HumanInterventionRequiredError(`No ${this.label} tab is open`, this.id);
    }
    return this.tabId;
  }

  private async findTab(): Promise<void> {
    const tabs = await this.requireBrowser().listTabs();
    const tab = tabs.find((candidate) => isSiteUrl(candidate.url, this.hosts));
    if (!tab) {
      this.tabId = null;
      throw new HumanInterventionRequiredError(this.openHint, this.id);
    }
    this.tabId = tab.id;
  }

  /** Re-finds the tab when it was closed or the browser reconnected (ids change). */
  private async ensureTab(): Promise<void> {
    if (this.tabId) {
      const tabs = await this.requireBrowser().listTabs();
      if (tabs.some((tab) => tab.id === this.tabId && isSiteUrl(tab.url, this.hosts))) {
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
    return `(() => { const S = ${JSON.stringify(this.locators)}; const D = ${JSON.stringify(this.dismissButtonText)}; const q = (k) => document.querySelector(S[k]); ${body} })()`;
  }

  private probeScript(): string {
    return this.script(`
      const send = q('sendButton');
      const presence = {};
      for (const name of Object.keys(S)) {
        try { presence[name] = !!document.querySelector(S[name]); } catch (e) { presence[name] = false; }
      }
      return {
        editor: !!q('editor'),
        blocking: !!q('blockingPanel'),
        dismiss: !!q('dismissPanel'),
        sendFound: !!send,
        sendEnabled: !!send && !send.disabled && send.getAttribute('aria-disabled') !== 'true',
        generating: !!q('stopButton'),
        presence,
        userTurns: document.querySelectorAll(S.userTurn || '#nova-none').length,
        assistantTurns: document.querySelectorAll(S.assistantTurn || '#nova-none').length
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
        role: el.matches(S.userTurn) ? 'user' : (el.matches(S.assistantTurn) ? 'assistant' : ''),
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

  /** Clicks the panel's dismiss button; when the site names it, the text must match too. */
  private dismissPanelScript(): string {
    return this.script(`
      const candidates = Array.from(document.querySelectorAll(S.dismissPanel));
      const button = D === null
        ? candidates[0]
        : candidates.find((el) => (el.textContent || '').trim() === D);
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

/** True only for the site's own host (or its sub-domain), never for a look-alike. */
export function isSiteUrl(url: string, hosts: readonly string[]): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  } catch {
    return false;
  }
}
