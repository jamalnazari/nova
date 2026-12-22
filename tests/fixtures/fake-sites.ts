import { JSDOM } from 'jsdom';

type JsdomDocument = InstanceType<typeof JSDOM>['window']['document'];

import { assertSafeScript } from '../../src/browser/session-guard.js';
import type { BrowserController, Tab } from '../../src/core/contracts.js';

/**
 * One browser with three chat tabs: ChatGPT, Gemini and Arena (Commit 6).
 *
 * Each tab is a jsdom page whose markup matches that site's locator registry
 * (the registry is what the adapter reads). A registry that drifts from the
 * markup makes the adapter fail in the tests, which is the point.
 *
 * Behaviour switches, per site:
 *  - replies: the answers, in order
 *  - mode 'auto' answers each message after replyDelayMs; 'silent' keeps it
 *    unanswered until answer(site) is called (a reply that arrives late)
 *  - rateLimitTimes: the next N send clicks are refused with a rate-limit
 *    notice; nothing is posted and the typed text stays in the editor
 *  - feedbackPanel: after each answer a "Was this task successful?" panel
 *    opens, with a "Keep working" button (Arena)
 */

export type FakeSite = 'chatgpt' | 'gemini' | 'arena' | 'telegram-web' | 'rubika-web' | 'eitaa-web';

/** The three messengers (Commit 10). They are not AI chats: no stop button, no rate-limit notice. */
export const MESSENGER_SITES: readonly FakeSite[] = ['telegram-web', 'rubika-web', 'eitaa-web'];

export interface FakeSiteOptions {
  replies?: string[];
  mode?: 'auto' | 'silent';
  replyDelayMs?: number;
  rateLimitTimes?: number;
  feedbackPanel?: boolean;
  /** Messengers: the tab shows the sign-in page (no composer). */
  signedOut?: boolean;
}

interface SiteProfile {
  tabId: string;
  url: string;
  body: string;
  /** Shown instead of `body` when the site is signed out (messengers only). */
  signedOutBody?: string;
  /** Messengers: the element that shows the open chat's title, and its default text. */
  titleSelector?: string;
  stopMarkup: string;
  turn: (role: 'user' | 'assistant') => { tag: string; attrs: Record<string, string> };
}

const MESSENGER_THREAD = `<main><div id="thread"></div></main><div id="panel-host"></div>`;

/** The chat title the fixture shows by default. Tests that need another chat call setChatTitle. */
export const FIXTURE_CHAT_TITLE = 'NOVA-TEST-CHAT';

const PROFILES: Record<FakeSite, SiteProfile> = {
  chatgpt: {
    tabId: 'tab-chatgpt',
    url: 'https://chatgpt.com/c/fixture',
    body: `<main><div id="thread"></div></main><div id="panel-host"></div>
      <form><div id="composer"><div id="editor" contenteditable="true" class="ProseMirror"></div></div>
      <button type="button" id="send" data-testid="send-button" aria-label="Send" disabled></button></form>`,
    stopMarkup: '<button data-testid="stop-button" aria-label="Stop generating"></button>',
    turn: (role) => ({ tag: 'div', attrs: { 'data-message-author-role': role } }),
  },
  gemini: {
    tabId: 'tab-gemini',
    url: 'https://gemini.google.com/app/fixture',
    body: `<main><div id="thread"></div></main><div id="panel-host"></div>
      <form><rich-textarea><div id="editor" contenteditable="true"></div></rich-textarea>
      <button type="button" id="send" aria-label="ارسال کردن پیام" disabled></button></form>`,
    stopMarkup: '<button aria-label="توقف"></button>',
    turn: (role) => (role === 'user' ? { tag: 'user-query', attrs: {} } : { tag: 'model-response', attrs: {} }),
  },
  arena: {
    tabId: 'tab-arena',
    url: 'https://arena.ai/c/fixture',
    body: `<main><div id="thread"></div></main><div id="panel-host"></div>
      <form><div id="editor" class="tiptap ProseMirror" contenteditable="true"></div>
      <button type="button" id="send" aria-label="Send message" disabled></button></form>`,
    stopMarkup: '<button aria-label="Stop"></button>',
    turn: (role) => ({ tag: 'div', attrs: { 'data-turn-role': role } }),
  },
  'telegram-web': {
    tabId: 'tab-telegram-web',
    url: 'https://web.telegram.org/a/#fixture',
    body: `${MESSENGER_THREAD}
      <header><div class="ChatInfo"><span class="fullName">${FIXTURE_CHAT_TITLE}</span></div></header>
      <form><div id="editor" class="input-message-input" contenteditable="true"></div>
      <button type="button" id="send" class="btn-send" disabled></button></form>`,
    signedOutBody: `<main><div id="auth-pages" class="auth-page">Log in</div></main><div id="thread"></div><div id="panel-host"></div>`,
    stopMarkup: '',
    titleSelector: '.ChatInfo .fullName',
    turn: (role) => ({ tag: 'div', attrs: { class: role === 'user' ? 'message-list-item own' : 'message-list-item' } }),
  },
  'rubika-web': {
    tabId: 'tab-rubika-web',
    url: 'https://web.rubika.ir/fixture',
    body: `${MESSENGER_THREAD}
      <header><div class="chat-header"><span class="chat-title">${FIXTURE_CHAT_TITLE}</span></div></header>
      <form><div id="editor" class="message-input" contenteditable="true"></div>
      <button type="button" id="send" class="send-message" disabled></button></form>`,
    signedOutBody: `<main><div class="login-page">Log in</div></main><div id="thread"></div><div id="panel-host"></div>`,
    stopMarkup: '',
    titleSelector: '.chat-header .chat-title',
    turn: (role) => ({ tag: 'div', attrs: { class: role === 'user' ? 'message-bubble outgoing' : 'message-bubble incoming' } }),
  },
  'eitaa-web': {
    tabId: 'tab-eitaa-web',
    url: 'https://web.eitaa.com/fixture',
    body: `${MESSENGER_THREAD}
      <header><div class="chat-header"><span class="chat-title">${FIXTURE_CHAT_TITLE}</span></div></header>
      <form><div id="editor" class="input-message" contenteditable="true"></div>
      <button type="button" id="send" class="send-btn" disabled></button></form>`,
    signedOutBody: `<main><div class="auth-page">Log in</div></main><div id="thread"></div><div id="panel-host"></div>`,
    stopMarkup: '',
    titleSelector: '.chat-header .chat-title',
    turn: (role) => ({ tag: 'div', attrs: { class: role === 'user' ? 'bubble out' : 'bubble in' } }),
  },
};

/** Recovery screens (Commit 15 addendum). Arena only. */
export type RecoveryScreen = 'limit' | 'reconnect';

interface RecoveryState {
  kind: RecoveryScreen;
  host: HTMLElement;
}

interface SiteState {
  dom: JSDOM;
  options: Required<Omit<FakeSiteOptions, 'replies'>> & { replies: string[] };
  editor: HTMLElement;
  sendButton: HTMLButtonElement;
  thread: HTMLElement;
  panelHost: HTMLElement;
  stop: HTMLElement | null;
  replyIndex: number;
  pending: string[];
  userTexts: string[];
  assistantTexts: string[];
  accepted: number;
  refused: number;
  refusalsLeft: number;
  /** An open recovery screen, if any. */
  recovery: RecoveryState | null;
  /** Where the composer was when a "reconnect" screen removed it. */
  detachedComposer: { parent: Node; next: Node | null } | null;
  clicks: { continue: number; reconnect: number; newChat: number };
}

export class FakeSitesBrowser implements BrowserController {
  private readonly sites = new Map<FakeSite, SiteState>();

  constructor(options: Partial<Record<FakeSite, FakeSiteOptions>> = {}) {
    for (const site of Object.keys(PROFILES) as FakeSite[]) {
      this.sites.set(site, this.createSite(site, options[site] ?? {}));
    }
  }

  // ----------------------------------------------------- BrowserController

  async listTabs(): Promise<Tab[]> {
    return (Object.keys(PROFILES) as FakeSite[]).map((site) => ({
      id: PROFILES[site].tabId,
      url: PROFILES[site].url,
      title: site,
    }));
  }

  async evaluate(tabId: string, script: string): Promise<unknown> {
    const state = this.stateFor(tabId);
    assertSafeScript(script);
    return state.dom.window.eval(script) as unknown;
  }

  async press(tabId: string, key: string): Promise<void> {
    this.stateFor(tabId);
    void key;
  }

  async readText(tabId: string): Promise<string> {
    return this.stateFor(tabId).dom.window.document.body.textContent ?? '';
  }

  async insertText(tabId: string, text: string): Promise<void> {
    const state = this.stateFor(tabId);
    state.editor.textContent = `${state.editor.textContent ?? ''}${text}`;
    this.refreshSend(state);
  }

  // ------------------------------------------------------------ test helpers

  /** Texts of the messages the site actually posted (what the manager would see). */
  transcript(site: FakeSite): string[] {
    return [...this.state(site).userTexts];
  }

  /** Answers the site posted, in order. */
  answers(site: FakeSite): string[] {
    return [...this.state(site).assistantTexts];
  }

  /** Send clicks the site accepted (each one posted a message). */
  accepted(site: FakeSite): number {
    return this.state(site).accepted;
  }

  /** Send clicks the site refused with a rate-limit notice. */
  refused(site: FakeSite): number {
    return this.state(site).refused;
  }

  editorText(site: FakeSite): string {
    return this.state(site).editor.textContent ?? '';
  }

  panelOpen(site: FakeSite): boolean {
    return this.state(site).panelHost.querySelector('[role="dialog"]') !== null;
  }

  /** Messengers: changes the open chat's title, as if the manager switched chats. */
  setChatTitle(site: FakeSite, title: string): void {
    const profile = PROFILES[site];
    if (profile.titleSelector === undefined) {
      throw new Error(`${site} has no chat title`);
    }
    const el = this.state(site).dom.window.document.querySelector(profile.titleSelector);
    if (!el) {
      throw new Error(`${site} title element is missing`);
    }
    el.textContent = title;
  }

  /** Makes a messenger tab show its sign-in page (or the composer again). */
  setSignedOut(site: FakeSite, signedOut: boolean): void {
    const state = this.state(site);
    const profile = PROFILES[site];
    if (profile.signedOutBody === undefined) {
      throw new Error(`${site} has no sign-in page`);
    }
    const doc = state.dom.window.document;
    doc.body.innerHTML = signedOut ? (profile.signedOutBody as string) : profile.body;
    state.thread = doc.getElementById('thread') as HTMLElement;
    state.panelHost = doc.getElementById('panel-host') as HTMLElement;
    state.editor = (doc.getElementById('editor') ?? doc.createElement('div')) as HTMLElement;
    state.sendButton = (doc.getElementById('send') ?? doc.createElement('button')) as HTMLButtonElement;
    state.editor.addEventListener('input', () => this.refreshSend(state));
    state.sendButton.addEventListener('click', () => this.onSend(site, state));
  }

  /**
   * Arena: shows a recovery screen, as after an outage or a limit (Commit 15 addendum).
   * "limit": a Continue button; the composer stays. "reconnect": the composer is removed,
   * with Reconnect. "New chat" appears when `newChat` is true. Not a dialog, so it does
   * not count as a blocking panel.
   */
  showRecovery(site: FakeSite, kind: RecoveryScreen, options: { newChat?: boolean } = {}): void {
    const state = this.state(site);
    this.clearRecovery(site);
    const doc = state.dom.window.document;
    const host = doc.createElement('div');
    host.setAttribute('data-nova-recovery', kind);
    const text = doc.createElement('p');
    text.textContent =
      kind === 'limit'
        ? 'You have reached the limit of this conversation.'
        : 'Something went wrong. Reconnect to continue this chat';
    host.appendChild(text);
    if (kind === 'limit') {
      host.appendChild(this.recoveryButton(site, 'Continue', 'continue'));
    } else {
      this.detachComposer(state);
      host.appendChild(this.recoveryButton(site, 'Reconnect', 'reconnect'));
    }
    if (options.newChat ?? true) {
      host.appendChild(this.recoveryButton(site, 'New chat', 'newChat'));
    }
    state.panelHost.appendChild(host);
    state.recovery = { kind, host };
  }

  /**
   * Test hook: the site's rate limit has passed, so its notice goes away. The fake
   * has no clock, so tests call this when their own clock says the limit is over.
   */
  clearRateLimitNotice(site: FakeSite): void {
    this.showRateLimitNotice(this.state(site), false);
  }

  /** Removes the recovery screen and puts the composer back, if it was removed. */
  clearRecovery(site: FakeSite): void {
    const state = this.state(site);
    state.recovery?.host.remove();
    state.recovery = null;
    this.restoreComposer(state);
  }

  /** How many times each recovery control was clicked. */
  recoveryClicks(site: FakeSite): { continue: number; reconnect: number; newChat: number } {
    return { ...this.state(site).clicks };
  }

  setOptions(site: FakeSite, options: FakeSiteOptions): void {
    const state = this.state(site);
    state.options = { ...state.options, ...options, replies: options.replies ?? state.options.replies };
  }

  /** Posts the answers to messages that were held back (mode 'silent'). */
  answer(site: FakeSite): void {
    const state = this.state(site);
    while (state.pending.length > 0) {
      state.pending.shift();
      this.postAnswer(state);
    }
  }

  /**
   * Changes one site's page, as a site update would (Commit 7 drift tests).
   * The change gets the live document; the fake keeps its own references, so
   * changes should move or add nodes, not replace the editor or send button.
   */
  mutate(site: FakeSite, change: (doc: JsdomDocument) => void): void {
    change(this.state(site).dom.window.document);
  }

  // ------------------------------------------------------------ internals

  private state(site: FakeSite): SiteState {
    return this.sites.get(site) as SiteState;
  }

  private stateFor(tabId: string): SiteState {
    for (const site of Object.keys(PROFILES) as FakeSite[]) {
      if (PROFILES[site].tabId === tabId) {
        return this.state(site);
      }
    }
    throw new Error(`Unknown tab ${tabId}`);
  }

  private createSite(site: FakeSite, options: FakeSiteOptions): SiteState {
    const profile = PROFILES[site];
    const signedOut = options.signedOut === true && profile.signedOutBody !== undefined;
    const body = signedOut ? (profile.signedOutBody as string) : profile.body;
    const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, { runScripts: 'outside-only' });
    const doc = dom.window.document;
    const state: SiteState = {
      dom,
      options: {
        replies: options.replies ?? [`${site} reply`],
        mode: options.mode ?? 'auto',
        replyDelayMs: options.replyDelayMs ?? 5,
        rateLimitTimes: options.rateLimitTimes ?? 0,
        feedbackPanel: options.feedbackPanel ?? false,
        signedOut: options.signedOut ?? false,
      },
      // A sign-in page has no composer; detached stand-ins keep the fixture's listeners valid.
      editor: (doc.getElementById('editor') ?? doc.createElement('div')) as HTMLElement,
      sendButton: (doc.getElementById('send') ?? doc.createElement('button')) as HTMLButtonElement,
      thread: doc.getElementById('thread') as HTMLElement,
      panelHost: doc.getElementById('panel-host') as HTMLElement,
      stop: null,
      replyIndex: 0,
      pending: [],
      userTexts: [],
      assistantTexts: [],
      accepted: 0,
      refused: 0,
      refusalsLeft: options.rateLimitTimes ?? 0,
      recovery: null,
      detachedComposer: null,
      clicks: { continue: 0, reconnect: 0, newChat: 0 },
    };
    state.options.rateLimitTimes = options.rateLimitTimes ?? 0;

    state.editor.addEventListener('input', () => this.refreshSend(state));
    state.sendButton.addEventListener('click', () => this.onSend(site, state));
    return state;
  }

  private refreshSend(state: SiteState): void {
    const hasText = (state.editor.textContent ?? '').trim().length > 0;
    state.sendButton.disabled = !hasText;
  }

  private onSend(site: FakeSite, state: SiteState): void {
    if (state.sendButton.disabled) {
      return;
    }
    if (state.refusalsLeft > 0) {
      // Refused: the site shows a notice and keeps the typed text.
      state.refusalsLeft -= 1;
      state.refused += 1;
      this.showRateLimitNotice(state, true);
      return;
    }
    this.showRateLimitNotice(state, false);

    const text = state.editor.textContent ?? '';
    state.accepted += 1;
    state.userTexts.push(text);
    this.appendTurn(site, state, 'user', text);
    state.editor.textContent = '';
    state.sendButton.disabled = true;
    this.showStop(site, state, true);

    state.pending.push(text);
    if (state.options.mode === 'auto') {
      setTimeout(() => {
        if (state.options.mode === 'auto') {
          this.answer(site);
        }
      }, state.options.replyDelayMs);
    }
  }

  private postAnswer(state: SiteState): void {
    const replies = state.options.replies;
    const reply = replies[Math.min(state.replyIndex, replies.length - 1)] ?? 'reply';
    state.replyIndex += 1;
    state.assistantTexts.push(reply);
    this.appendTurn(this.siteOf(state), state, 'assistant', reply);
    this.showStop(this.siteOf(state), state, false);
    if (state.options.feedbackPanel) {
      this.openFeedbackPanel(state);
    }
  }

  private siteOf(state: SiteState): FakeSite {
    for (const site of Object.keys(PROFILES) as FakeSite[]) {
      if (this.sites.get(site) === state) {
        return site;
      }
    }
    throw new Error('unknown site state');
  }

  private appendTurn(site: FakeSite, state: SiteState, role: 'user' | 'assistant', text: string): void {
    const doc = state.dom.window.document;
    const { tag, attrs } = PROFILES[site].turn(role);
    const el = doc.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) {
      el.setAttribute(name, value);
    }
    el.textContent = text;
    state.thread.appendChild(el);
  }

  private showStop(site: FakeSite, state: SiteState, on: boolean): void {
    if (PROFILES[site].stopMarkup === '') {
      return; // messengers have no stop button
    }
    const doc = state.dom.window.document;
    if (on && !state.stop) {
      const holder = doc.createElement('div');
      holder.innerHTML = PROFILES[site].stopMarkup;
      const button = holder.firstElementChild as HTMLElement;
      doc.querySelector('form')?.appendChild(button);
      state.stop = button;
    }
    if (!on && state.stop) {
      state.stop.remove();
      state.stop = null;
    }
  }

  private showRateLimitNotice(state: SiteState, on: boolean): void {
    const doc = state.dom.window.document;
    const existing = doc.querySelector('[data-testid="rate-limit-notice"]');
    if (on && !existing) {
      const notice = doc.createElement('div');
      notice.setAttribute('data-testid', 'rate-limit-notice');
      notice.textContent = 'Too many requests';
      state.panelHost.appendChild(notice);
    }
    if (!on && existing) {
      existing.remove();
    }
  }

  private recoveryButton(site: FakeSite, label: string, kind: keyof SiteState['clicks']): HTMLButtonElement {
    const state = this.state(site);
    const button = state.dom.window.document.createElement('button');
    button.textContent = label;
    button.addEventListener('click', () => {
      state.clicks[kind] += 1;
      if (kind === 'newChat') {
        // A new chat starts empty: the old turns are gone.
        state.thread.textContent = '';
      }
      this.clearRecovery(site);
    });
    return button;
  }

  private detachComposer(state: SiteState): void {
    const editor = state.editor;
    if (editor.parentNode && !state.detachedComposer) {
      state.detachedComposer = { parent: editor.parentNode, next: editor.nextSibling };
      editor.remove();
    }
  }

  private restoreComposer(state: SiteState): void {
    const place = state.detachedComposer;
    if (!place) {
      return;
    }
    const next = place.next && place.next.parentNode === place.parent ? place.next : null;
    place.parent.insertBefore(state.editor, next);
    state.detachedComposer = null;
  }

  private openFeedbackPanel(state: SiteState): void {
    const doc = state.dom.window.document;
    const dialog = doc.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.textContent = 'Was this task successful?';
    const keep = doc.createElement('button');
    keep.textContent = 'Keep working';
    keep.addEventListener('click', () => dialog.remove());
    dialog.appendChild(keep);
    state.panelHost.appendChild(dialog);
  }
}
