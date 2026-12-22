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

export type FakeSite = 'chatgpt' | 'gemini' | 'arena';

export interface FakeSiteOptions {
  replies?: string[];
  mode?: 'auto' | 'silent';
  replyDelayMs?: number;
  rateLimitTimes?: number;
  feedbackPanel?: boolean;
}

interface SiteProfile {
  tabId: string;
  url: string;
  body: string;
  stopMarkup: string;
  turn: (role: 'user' | 'assistant') => { tag: string; attrs: Record<string, string> };
}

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
};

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
    const dom = new JSDOM(`<!doctype html><html><body>${profile.body}</body></html>`, { runScripts: 'outside-only' });
    const doc = dom.window.document;
    const state: SiteState = {
      dom,
      options: {
        replies: options.replies ?? [`${site} reply`],
        mode: options.mode ?? 'auto',
        replyDelayMs: options.replyDelayMs ?? 5,
        rateLimitTimes: options.rateLimitTimes ?? 0,
        feedbackPanel: options.feedbackPanel ?? false,
      },
      editor: doc.getElementById('editor') as HTMLElement,
      sendButton: doc.getElementById('send') as HTMLButtonElement,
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
