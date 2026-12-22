import { createHash } from 'node:crypto';

import {
  CONTRACT_VERSION,
  type AdapterContext,
  type BrowserController,
  type Capability,
  type LocatorRegistry,
  type OperationalStatus,
  type SiteAdapter,
} from '../../core/contracts.js';
import {
  AdapterDegradedError,
  HumanInterventionRequiredError,
  RateLimitedError,
  SendNotSentError,
  TransientError,
} from '../../core/errors.js';
import { normalizeTargetLabel, normalizeTitle, type TargetStatus } from './target-check.js';

/**
 * Shared base for chat-website adapters (Commit 4, extended in 6 and 7).
 *
 * The site adapters (ChatGPT, Gemini, Arena) follow one contract: find the tab,
 * type into the editor, click send once, read the reply to that exact message.
 * What differs between sites is data (selectors, hosts) and a few explicit
 * options. Nothing site-specific is hard-coded here.
 *
 * Safety rules:
 *  - write() only types into an empty editor (or the same draft); it never
 *    overwrites a draft the manager may have typed.
 *  - send() only follows write(). A send that fails in the middle is verified
 *    before any second click, so the same message is never sent twice.
 *  - readLastReply() answers only the reply that follows the exact message
 *    that was sent (full text match), so an older answer is never returned.
 *  - recover() waits for the page, closes a blocking panel or wakes a stuck
 *    send button. It never clicks Send.
 *  - observe() is read-only: one page probe, no typing, no clicks, no focus.
 *  - capabilityCheck() compares the DOM fingerprint with the calibrated one.
 *    A different fingerprint is a DOM change, and the orchestrator stops the
 *    run before any action (AdapterDegraded).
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

/** How long a confirmed tab is trusted before the tab list is asked again. */
export const DEFAULT_TAB_CHECK_MS = 1_500;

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
   * button, named in the site adapter). That panel is expected, not a failure:
   * write() reports it as transient, so the orchestrator calls recover(), which
   * closes it, and retries. Sites without such a panel keep this off.
   */
  transientPanel?: boolean;
  /** When set, recover() clicks the panel button whose text contains this value. */
  dismissButtonText?: string;
  /**
   * Exact button labels of the site's recovery controls (Commit 15 addendum).
   * Matched against the text of the `recoveryButton` locator, never by class.
   */
  recoveryTexts?: RecoveryTexts;
}

export type RecoveryKind = 'continue' | 'reconnect' | 'newChat';

export type RecoveryTexts = Partial<Record<RecoveryKind, string>>;

/** Which recovery controls are on the page right now. Names and flags only. */
export type RecoveryButtons = Record<RecoveryKind, boolean>;

export interface DomChatAdapterOptions {
  locators?: LocatorRegistry;
  timeouts?: Partial<DomChatTimeouts>;
  sleep?: (ms: number) => Promise<void>;
  /** How long a confirmed tab is trusted (default 1.5 s). */
  tabCheckMs?: number;
  /**
   * Live use: refuse to act unless the DOM fingerprint is calibrated and matches.
   * Tests leave it off, so an uncalibrated registry still works on fixtures.
   */
  requireFingerprint?: boolean;
  /**
   * Safe Target Verification (Commit 11). When on, write() and send() refuse
   * unless the open chat's title equals `targetLabel`. Messengers turn it on;
   * the chat sites leave it off (their tab is their own conversation).
   */
  requireTarget?: boolean;
  /** The agreed chat title (see target-check.ts). Null or blank means not configured. */
  targetLabel?: string | null;
}

/** Read-only snapshot of a site tab (schema nova.observe/1). Counts and flags only. */
export interface SiteObservation {
  schema: 'nova.observe/1';
  adapter: { id: string; version: string; registryVersion: string | null; domVersion: string };
  tab: { found: boolean; host: string | null };
  page: {
    editor: boolean;
    sendButton: boolean;
    sendEnabled: boolean;
    panelOpen: boolean;
    generating: boolean;
    userTurns: number;
    assistantTurns: number;
  } | null;
  fingerprint: { value: string | null; calibrated: boolean; matches: boolean | null };
  missingRequired: string[];
  readOnly: true;
}

type SendState = 'idle' | 'drafted' | 'clicking' | 'sent';

/** Structure of an element as the fingerprint sees it: tag names and stable attribute names. */
interface ElementShape {
  tag: string;
  path: string[];
  attrs: string[];
  editable: boolean;
}

export interface Probe {
  editor: boolean;
  /** The site shows its sign-in page: Nova never logs in, so the manager must. */
  signedOut: boolean;
  blocking: boolean;
  dismiss: boolean;
  sendFound: boolean;
  sendEnabled: boolean;
  generating: boolean;
  /** Locator name -> present on the page. Names and flags only. */
  presence: Record<string, boolean>;
  userTurns: number;
  assistantTurns: number;
  shape: { editor: ElementShape | null; send: ElementShape | null };
}

export interface Turn {
  role: string;
  text: string;
}

export class DomChatAdapter implements SiteAdapter {
  readonly id: string;
  readonly version: string;
  readonly contractVersion = CONTRACT_VERSION;

  private browser: BrowserController | null = null;
  private tabId: string | null = null;
  private currentUrl: string | null = null;
  private tabConfirmedAt = 0;
  private state: SendState = 'idle';
  private draftText = '';
  private matchesBeforeClick = 0;

  private locators: Record<string, string>;
  private required: readonly string[];
  private domVersion: string;
  private registryVersion: string | null;
  private fingerprint: string | null;
  private readonly timeouts: DomChatTimeouts;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly tabCheckMs: number;
  private readonly requireFingerprint: boolean;
  private readonly requireTarget: boolean;
  private readonly targetLabel: string | null;
  protected readonly label: string;
  private readonly hosts: readonly string[];
  private readonly openHint: string;
  private readonly transientPanel: boolean;
  private readonly dismissButtonText: string | null;
  private readonly recoveryTexts: RecoveryTexts;

  constructor(config: DomChatConfig, options: DomChatAdapterOptions = {}) {
    this.id = config.id;
    this.version = config.version;
    this.label = config.label;
    this.hosts = config.hosts;
    this.openHint = config.openHint;
    this.transientPanel = config.transientPanel ?? false;
    this.dismissButtonText = config.dismissButtonText ?? null;
    this.recoveryTexts = config.recoveryTexts ?? {};

    const registry = options.locators ?? config.registry;
    this.locators = registry.locators;
    this.required = registry.required ?? [];
    this.domVersion = registry.domVersion;
    this.registryVersion = registry.registryVersion ?? null;
    this.fingerprint = registry.fingerprint ?? null;
    this.timeouts = { ...DEFAULT_DOM_CHAT_TIMEOUTS, ...options.timeouts };
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.tabCheckMs = options.tabCheckMs ?? DEFAULT_TAB_CHECK_MS;
    this.requireFingerprint = options.requireFingerprint ?? false;
    this.requireTarget = options.requireTarget ?? false;
    const label = options.targetLabel ?? '';
    // Invalid labels throw here, at construction, so a bad setting never reaches a page.
    this.targetLabel = label.trim().length > 0 ? normalizeTargetLabel(label) : null;
  }

  /** True when this adapter refuses to act unless the open chat is the agreed target. */
  get requiresTarget(): boolean {
    return this.requireTarget;
  }

  async connect(ctx: AdapterContext): Promise<void> {
    this.browser = ctx.browser;
    // The registry injected by the orchestrator wins when it is for this adapter
    // and not empty. Otherwise the built-in registry stays in use.
    if (ctx.locators.adapterId === this.id && Object.keys(ctx.locators.locators).length > 0) {
      this.locators = ctx.locators.locators;
      this.required = ctx.locators.required ?? this.required;
      this.domVersion = ctx.locators.domVersion;
      this.registryVersion = ctx.locators.registryVersion ?? this.registryVersion;
      this.fingerprint = ctx.locators.fingerprint ?? this.fingerprint;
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
    if (probe?.signedOut) {
      throw new HumanInterventionRequiredError(`Log in to ${this.label} yourself, then continue.`, this.id);
    }
    // Safe Target: a wrong or unconfigured chat is a human step, not a degraded page.
    let targetOk = !this.requireTarget;
    let targetDetail: string | undefined;
    if (this.requireTarget && tabOpen && probe) {
      await this.assertTarget();
      targetOk = true;
    } else if (this.requireTarget) {
      targetDetail = 'no chat to check the target against';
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

    // DOM fingerprint: a changed page is a degraded page, checked before any action.
    const current = probe ? this.fingerprintOf(probe) : null;
    const calibrated = this.fingerprint !== null;
    let fingerprintOk: boolean;
    let fingerprintDetail: string | undefined;
    if (!calibrated) {
      fingerprintOk = !this.requireFingerprint;
      fingerprintDetail = 'not calibrated yet (run ops live-check on the manager laptop)';
    } else if (current === null) {
      fingerprintOk = false;
      fingerprintDetail = 'no page to compare';
    } else {
      fingerprintOk = current === this.fingerprint;
      fingerprintDetail = fingerprintOk ? undefined : 'the page no longer matches the calibrated fingerprint';
    }

    return {
      adapterId: this.id,
      adapterVersion: this.version,
      contractVersion: this.contractVersion,
      domVersion: this.domVersion,
      features: {
        ready: tabOpen && missing.length === 0 && !panelIsFailure && fingerprintOk && targetOk,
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
        { name: 'dom-fingerprint', ok: fingerprintOk, detail: fingerprintDetail },
        ...(this.requireTarget ? [{ name: 'safe-target', ok: targetOk, detail: targetDetail }] : []),
      ],
      metadata: {
        locatorsVersion: this.domVersion,
        registryVersion: this.registryVersion,
        fingerprint: current,
        fingerprintCalibrated: calibrated,
        requiredLocators: [...this.required],
        missingLocators: tabOpen ? missing : [...this.required],
        foundLocators: found,
      },
    };
  }

  /**
   * Read-only observation for the manager's live check (schema nova.observe/1).
   * One page probe. Nothing is typed, clicked, focused or changed on the page.
   * Returns flags, counts and fingerprints only, never message text.
   */
  async observe(): Promise<SiteObservation> {
    let tabFound = false;
    let host: string | null = null;
    try {
      await this.ensureTab();
      tabFound = true;
      host = this.hostOfCurrentTab();
    } catch {
      // No tab: reported in the observation.
    }
    const probe = tabFound ? await this.probe().catch(() => null) : null;
    const value = probe ? this.fingerprintOf(probe) : null;
    const calibrated = this.fingerprint !== null;
    const found = probe ? Object.keys(probe.presence).filter((name) => probe.presence[name]) : [];
    return {
      schema: 'nova.observe/1',
      adapter: {
        id: this.id,
        version: this.version,
        registryVersion: this.registryVersion,
        domVersion: this.domVersion,
      },
      tab: { found: tabFound, host },
      page: probe
        ? {
            editor: probe.editor,
            sendButton: probe.sendFound,
            sendEnabled: probe.sendEnabled,
            panelOpen: probe.blocking,
            generating: probe.generating,
            userTurns: probe.userTurns,
            assistantTurns: probe.assistantTurns,
          }
        : null,
      fingerprint: {
        value,
        calibrated,
        matches: calibrated && value !== null ? value === this.fingerprint : null,
      },
      missingRequired: this.required.filter((name) => !found.includes(name)),
      readOnly: true,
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
    // A sign-in page has no editor, so it is checked before the editor is looked for.
    const probe = await this.probe();
    if (probe.signedOut) {
      throw new HumanInterventionRequiredError(`Log in to ${this.label} yourself, then continue.`, this.id);
    }
    // Before focus(): focusing the editor of a wrong chat is already a side effect.
    await this.assertTarget();
    const focus = await this.evalPage<{ found: boolean; length: number }>(this.focusScript());
    if (!focus.found) {
      throw new AdapterDegradedError(`${this.label} editor not found`, this.id, this.domVersion);
    }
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
    if (!containsText(readBack, text)) {
      throw new AdapterDegradedError(`The text did not reach the ${this.label} editor intact`, this.id, this.domVersion);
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
    if (!containsText(draftStillThere, this.draftText)) {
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

    // Re-checked right before the click: the manager may have switched chats since write().
    // Subclasses add their own gate after it (messengers: the human send approval, Commit 12).
    // A refusal in either place happens before the click, so it is reported as
    // "not sent" (Commit 13, open item 45).
    try {
      await this.assertTarget();
      await this.beforeClick(this.draftText);
    } catch (error) {
      if (error instanceof HumanInterventionRequiredError) {
        throw new SendNotSentError(error.message, this.id);
      }
      throw error;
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
    const key = normalize(opts.sentText);
    const reply = await this.waitUntil(async () => {
      const conversation = await this.readConversation();
      if (conversation.generating) {
        return null;
      }
      // Only user and assistant turns take part; the rest of the page does not.
      const turns = conversation.turns.filter((turn) => turn.role === 'user' || turn.role === 'assistant');
      let index = -1;
      turns.forEach((turn, position) => {
        if (turn.role === 'user' && normalize(turn.text).includes(key)) {
          index = position; // the newest matching message wins
        }
      });
      if (index < 0) {
        return null;
      }
      // The reply is the turn right after the message, and every earlier message
      // must already have its answer. If either fails, the pairing is unclear
      // (another message is in flight, or an earlier one was never answered), so
      // nothing is returned: the read times out and the manager decides.
      const next = turns[index + 1];
      if (next?.role !== 'assistant') {
        return null;
      }
      const before = turns.slice(0, index);
      const usersBefore = before.filter((turn) => turn.role === 'user').length;
      const answersBefore = before.filter((turn) => turn.role === 'assistant').length;
      if (usersBefore !== answersBefore) {
        return null;
      }
      const text = next.text.trim();
      return text.length > 0 ? text : null;
    }, opts.timeoutMs);
    // Only the reply to the message currently in flight closes it. An older
    // reply read later must not reset the state of a newer send.
    if (reply !== null && this.state === 'sent' && normalize(opts.sentText) === normalize(this.draftText)) {
      this.state = 'idle';
      this.draftText = '';
    }
    return reply;
  }

  /**
   * Read-only classification of the page (Commit 15 addendum). Order matters:
   * a sign-in page or a Continue control wins over the composer, so a limit
   * screen that still shows the composer is not READY.
   */
  async operationalStatus(): Promise<OperationalStatus> {
    await this.ensureTab();
    const probe = await this.probe();
    if (probe.signedOut) {
      return 'NEEDS_LOGIN';
    }
    const buttons = await this.recoveryButtons();
    if (buttons.continue) {
      return 'LIMIT_REACHED';
    }
    if (probe.presence.rateLimitNotice) {
      return 'RATE_LIMITED';
    }
    if (!probe.editor) {
      return buttons.reconnect || buttons.newChat ? 'NEEDS_NEW_CHAT' : 'DOM_CHANGED';
    }
    // A blocking panel that is not a sign-in or limit state is left to write(),
    // which already reports it as transient or as a human problem.
    return 'READY';
  }

  /** True once the click that sends the message has been attempted in this chat. */
  protected get sendStarted(): boolean {
    return this.state === 'clicking' || this.state === 'sent';
  }

  /** Which recovery controls (by exact text) are on the page. */
  protected async recoveryButtons(): Promise<RecoveryButtons> {
    return this.evalPage<RecoveryButtons>(
      this.script(`
        const buttons = Array.from(document.querySelectorAll(S.recoveryButton || '#nova-none'));
        const R = ${JSON.stringify(this.recoveryTextsLowered())};
        const has = (kind) => R[kind] !== null && buttons.some((el) => flat(el.textContent) === R[kind]);
        return { continue: has('continue'), reconnect: has('reconnect'), newChat: has('newChat') };
      `),
    );
  }

  /** Clicks one recovery control by its exact text. Returns false when it is not on the page. */
  protected async clickRecovery(kind: RecoveryKind): Promise<boolean> {
    return this.evalPage<boolean>(
      this.script(`
        const target = ${JSON.stringify(this.recoveryTextsLowered()[kind] ?? null)};
        if (target === null) return false;
        const button = Array.from(document.querySelectorAll(S.recoveryButton || '#nova-none'))
          .find((el) => flat(el.textContent) === target);
        if (!button) return false;
        button.click();
        return true;
      `),
    );
  }

  /** True when the composer is back within the recovery timeout. */
  protected async waitForComposer(): Promise<boolean> {
    const back = await this.waitUntil(async () => ((await this.probe()).editor ? true : null), this.timeouts.recoverMs);
    return back === true;
  }

  private recoveryTextsLowered(): Record<RecoveryKind, string | null> {
    const lower = (text: string | undefined): string | null =>
      text === undefined || text.trim().length === 0 ? null : text.trim().replace(/\s+/g, ' ').toLowerCase();
    return {
      continue: lower(this.recoveryTexts.continue),
      reconnect: lower(this.recoveryTexts.reconnect),
      newChat: lower(this.recoveryTexts.newChat),
    };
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
        registryVersion: this.registryVersion,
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

  /**
   * Safe Target status of the open chat (Commit 11). Read-only: the page compares
   * the title with the agreed label and returns a yes or no. The title itself
   * is never returned.
   */
  async targetStatus(): Promise<TargetStatus> {
    if (!this.requireTarget) {
      return 'not-required';
    }
    if (this.targetLabel === null) {
      return 'not-configured';
    }
    await this.ensureTab();
    const result = await this.evalPage<{ present: boolean; matches: boolean }>(this.targetScript(this.targetLabel));
    if (!result.present) {
      return 'no-title';
    }
    return result.matches ? 'match' : 'mismatch';
  }

  /**
   * Calibration (Commit 11): how many elements each locator matches, and which
   * locators are required. Numbers and names only, never text. -1 = invalid selector.
   */
  async calibrationProbe(): Promise<{ required: string[]; counts: Record<string, number> }> {
    await this.ensureTab();
    const counts = await this.evalPage<Record<string, number>>(
      this.script(`
        const out = {};
        for (const name of Object.keys(S)) {
          try { out[name] = document.querySelectorAll(S[name]).length; } catch (e) { out[name] = -1; }
        }
        return out;
      `),
    );
    return { required: [...this.required], counts };
  }

  // ------------------------------------------------------------ internals

  /**
   * Runs right before the send click, after the target check. The base class
   * does nothing. Messengers override it to require the human approval (Commit 12).
   */
  protected async beforeClick(_draft: string): Promise<void> {
    // no extra gate for chat sites
  }

  /** Throws unless the open chat is the agreed target. Called before any typing or click. */
  protected async assertTarget(): Promise<void> {
    const status = await this.targetStatus();
    if (status === 'match' || status === 'not-required') {
      return;
    }
    if (status === 'not-configured') {
      throw new HumanInterventionRequiredError(
        `${this.label} has no agreed target chat. Set its target label (see docs/commit-11-notes.md), then continue.`,
        this.id,
      );
    }
    if (status === 'no-title') {
      throw new HumanInterventionRequiredError(
        `Open the agreed ${this.label} chat: this page shows no chat title to check.`,
        this.id,
      );
    }
    throw new HumanInterventionRequiredError(
      `Open the agreed ${this.label} chat before continuing: the open chat is not the target.`,
      this.id,
    );
  }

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

  private hostOfCurrentTab(): string | null {
    return this.currentUrl ? hostOf(this.currentUrl) : null;
  }

  private async findTab(): Promise<void> {
    const tabs = await this.requireBrowser().listTabs();
    const tab = tabs.find((candidate) => isSiteUrl(candidate.url, this.hosts));
    if (!tab) {
      this.tabId = null;
      this.currentUrl = null;
      throw new HumanInterventionRequiredError(this.openHint, this.id);
    }
    this.tabId = tab.id;
    this.currentUrl = tab.url;
    this.tabConfirmedAt = Date.now();
  }

  /**
   * Confirms the tab is still open. The answer is trusted for tabCheckMs, so a
   * long relay does not ask the browser for its tab list on every step. A failed
   * page call resets the trust (see evalPage).
   */
  protected async ensureTab(): Promise<void> {
    if (this.tabId && Date.now() - this.tabConfirmedAt < this.tabCheckMs) {
      return;
    }
    if (this.tabId) {
      const tabs = await this.requireBrowser().listTabs();
      const tab = tabs.find((candidate) => candidate.id === this.tabId && isSiteUrl(candidate.url, this.hosts));
      if (tab) {
        this.currentUrl = tab.url;
        this.tabConfirmedAt = Date.now();
        return;
      }
    }
    await this.findTab();
  }

  private async evalPage<T>(script: string): Promise<T> {
    try {
      return (await this.requireBrowser().evaluate(this.requireTab(), script)) as T;
    } catch (error) {
      // The tab may have gone: the next call checks the tab list again.
      this.tabConfirmedAt = 0;
      throw error;
    }
  }

  private async probe(): Promise<Probe> {
    return this.evalPage<Probe>(this.probeScript());
  }

  protected async readConversation(): Promise<{ turns: Turn[]; generating: boolean }> {
    return this.evalPage<{ turns: Turn[]; generating: boolean }>(this.conversationScript());
  }

  /** Number of user messages that contain the message being sent. */
  private async countMatches(): Promise<number> {
    const key = normalize(this.draftText);
    const conversation = await this.readConversation();
    return conversation.turns.filter((turn) => turn.role === 'user' && normalize(turn.text).includes(key)).length;
  }

  /** Fingerprint from a probe: required locators present, plus the structure of editor and send button. */
  private fingerprintOf(probe: Probe): string | null {
    if (!probe.shape.editor) {
      return null;
    }
    const data = {
      domVersion: this.domVersion,
      requiredPresent: this.required.filter((name) => probe.presence[name]).sort(),
      editor: probe.shape.editor,
      send: probe.shape.send,
    };
    return `fp1:${createHash('sha256').update(JSON.stringify(data)).digest('hex')}`;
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
    return `(() => { const S = ${JSON.stringify(this.locators)}; const D = ${JSON.stringify(this.dismissButtonText === null ? null : this.dismissButtonText.toLowerCase())}; const q = (k) => document.querySelector(S[k]); const flat = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase(); ${body} })()`;
  }

  /** The comparison runs in the page: only `present` and `matches` come back. */
  private targetScript(label: string): string {
    return this.script(`
      const el = S.chatTitle ? q('chatTitle') : null;
      if (!el) return { present: false, matches: false };
      const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim().normalize('NFC');
      return { present: true, matches: norm(el.textContent) === ${JSON.stringify(normalizeTitle(label))} };
    `);
  }

  private probeScript(): string {
    return this.script(`
      const send = q('sendButton');
      const presence = {};
      for (const name of Object.keys(S)) {
        try { presence[name] = !!document.querySelector(S[name]); } catch (e) { presence[name] = false; }
      }
      // Structure only: tag names up to the body, and attribute NAMES that describe the element.
      const KEEP = (n) => n.startsWith('data-') || n === 'role' || n === 'type' || n === 'name';
      const shape = (el) => {
        if (!el) return null;
        const path = [];
        let cur = el.parentElement;
        while (cur && path.length < 4 && cur.tagName !== 'BODY') { path.push(cur.tagName); cur = cur.parentElement; }
        const attrs = Array.from(el.attributes).map((a) => a.name).filter(KEEP).sort();
        return { tag: el.tagName, path, attrs, editable: !!el.isContentEditable };
      };
      return {
        editor: !!q('editor'),
        signedOut: !!(S.signedOut && q('signedOut')),
        blocking: !!q('blockingPanel'),
        dismiss: !!q('dismissPanel'),
        sendFound: !!send,
        sendEnabled: !!send && !send.disabled && send.getAttribute('aria-disabled') !== 'true',
        generating: !!q('stopButton'),
        presence,
        userTurns: document.querySelectorAll(S.userTurn || '#nova-none').length,
        assistantTurns: document.querySelectorAll(S.assistantTurn || '#nova-none').length,
        shape: { editor: shape(q('editor')), send: shape(send) }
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

  /** Clicks the panel's dismiss button; when the site names it, its text must contain that name. */
  private dismissPanelScript(): string {
    return this.script(`
      const candidates = Array.from(document.querySelectorAll(S.dismissPanel));
      const button = D === null
        ? candidates[0]
        : candidates.find((el) => flat(el.textContent).includes(D));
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

/** True when the page text contains the whole expected text (whitespace and case ignored). */
function containsText(haystack: string | null, needle: string): boolean {
  if (haystack === null) {
    return false;
  }
  const key = normalize(needle);
  return key.length > 0 && normalize(haystack).includes(key);
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** True only for the site's own host (or its sub-domain), never for a look-alike. */
export function isSiteUrl(url: string, hosts: readonly string[]): boolean {
  const host = hostOf(url);
  if (host === null) {
    return false;
  }
  return hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}
