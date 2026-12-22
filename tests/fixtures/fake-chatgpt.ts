import { JSDOM } from 'jsdom';

import { assertSafeScript } from '../../src/browser/session-guard.js';
import type { BrowserController, Tab } from '../../src/core/contracts.js';
import { TransientError } from '../../src/core/errors.js';

/**
 * A ChatGPT-shaped page in jsdom (Commit 4 fixture). The adapter's real
 * scripts run against this DOM, so selector and logic bugs show up in tests
 * without touching a real account.
 *
 * Behaviour switches let a test reproduce a specific failure:
 *  - stuckSend: the send button stays disabled until an input event arrives
 *  - replyDelayMs: how long the assistant takes to answer (0 = never)
 *  - loseResponseOnce: the click happens, then the call reports a timeout
 *  - dropClickOnce: the call reports a timeout and the click never happens
 *  - panel / panelCloses: a blocking dialog, and whether its Close button works
 *  - editorDelayMs: the editor appears late (DOM delay)
 */
export interface FakeChatGptOptions {
  stuckSend?: boolean;
  replyDelayMs?: number;
  replies?: string[];
  loseResponseOnce?: boolean;
  dropClickOnce?: boolean;
  panel?: boolean;
  panelCloses?: boolean;
  editorDelayMs?: number;
  /** Existing conversation before the test starts. */
  history?: { role: 'user' | 'assistant'; text: string }[];
  tabUrl?: string;
}

export class FakeChatGptBrowser implements BrowserController {
  readonly dom: JSDOM;
  readonly scripts: string[] = [];
  clicks = 0;
  pressed: string[] = [];
  private wakes = 0;
  private replyIndex = 0;
  private faultsLeft = { lose: 0, drop: 0 };
  private readonly editor: HTMLElement;
  private readonly sendButton: HTMLButtonElement;
  private stopButton: HTMLButtonElement | null = null;
  private readonly thread: HTMLElement;
  private readonly tabUrl: string;
  private readonly tabId = 'tab-chatgpt';
  private readonly options: FakeChatGptOptions;

  constructor(options: FakeChatGptOptions = {}) {
    this.options = options;
    this.tabUrl = options.tabUrl ?? 'https://chatgpt.com/c/fixture';
    this.faultsLeft = { lose: options.loseResponseOnce ? 1 : 0, drop: options.dropClickOnce ? 1 : 0 };
    this.dom = new JSDOM(
      `<!doctype html><html><body>
        <main><div id="thread"></div></main>
        <div id="panel-host"></div>
        <form>
          <div id="composer">
            <div id="prompt-textarea" contenteditable="true" class="ProseMirror"></div>
          </div>
          <button id="send" data-testid="send-button" aria-label="Send" disabled></button>
        </form>
      </body></html>`,
      { runScripts: 'outside-only' },
    );
    const doc = this.dom.window.document;
    this.thread = doc.getElementById('thread') as HTMLElement;
    this.editor = doc.getElementById('prompt-textarea') as HTMLElement;
    this.sendButton = doc.getElementById('send') as HTMLButtonElement;

    for (const entry of options.history ?? []) {
      this.appendTurn(entry.role, entry.text);
    }
    if (options.panel) {
      this.openPanel();
    }
    if (options.editorDelayMs && options.editorDelayMs > 0) {
      this.editor.remove();
      setTimeout(() => {
        doc.getElementById('composer')?.prepend(this.editor);
      }, options.editorDelayMs);
    }

    // Any input event is a wake-up: the page re-checks the send button.
    this.editor.addEventListener('input', () => {
      this.wakes += 1;
      this.refreshSendButton();
    });
    this.sendButton.addEventListener('click', () => this.onSendClick());
  }

  // ----------------------------------------------------- BrowserController

  async listTabs(): Promise<Tab[]> {
    return [{ id: this.tabId, url: this.tabUrl, title: 'ChatGPT' }];
  }

  async evaluate(tabId: string, script: string): Promise<unknown> {
    this.requireTab(tabId);
    assertSafeScript(script);
    this.scripts.push(script);
    const isClick = script.includes('.click()');
    if (isClick && this.faultsLeft.drop > 0) {
      this.faultsLeft.drop -= 1;
      throw new TransientError('Timeout 30000ms exceeded while waiting for the page');
    }
    const result = this.dom.window.eval(script) as unknown;
    if (isClick && this.faultsLeft.lose > 0) {
      this.faultsLeft.lose -= 1;
      throw new TransientError('Timeout 30000ms exceeded while waiting for the page');
    }
    return result;
  }

  async press(tabId: string, key: string): Promise<void> {
    this.requireTab(tabId);
    this.pressed.push(key);
  }

  async readText(tabId: string): Promise<string> {
    this.requireTab(tabId);
    return this.dom.window.document.body.textContent ?? '';
  }

  async insertText(tabId: string, text: string): Promise<void> {
    this.requireTab(tabId);
    this.editor.textContent = `${this.editor.textContent ?? ''}${text}`;
    if (!this.options.stuckSend) {
      this.refreshSendButton();
    }
  }

  // ------------------------------------------------------- test helpers

  /** Turns that are on the page, in order. */
  turns(): { role: string; text: string }[] {
    return Array.from(
      this.dom.window.document.querySelectorAll('[data-message-author-role]'),
    ).map((el) => ({
      role: el.getAttribute('data-message-author-role') ?? '',
      text: el.textContent ?? '',
    }));
  }

  userTurns(): string[] {
    return this.turns()
      .filter((turn) => turn.role === 'user')
      .map((turn) => turn.text);
  }

  editorText(): string {
    return this.editor.textContent ?? '';
  }

  setEditorText(text: string): void {
    this.editor.textContent = text;
    this.refreshSendButton();
  }

  // -------------------------------------------------------- page behaviour

  private requireTab(tabId: string): void {
    if (tabId !== this.tabId) {
      throw new Error(`Unknown tab ${tabId}`);
    }
  }

  private appendTurn(role: 'user' | 'assistant', text: string): void {
    const doc = this.dom.window.document;
    const el = doc.createElement('div');
    el.setAttribute('data-message-author-role', role);
    el.textContent = text;
    this.thread.appendChild(el);
  }

  private refreshSendButton(): void {
    const hasText = (this.editor.textContent ?? '').trim().length > 0;
    const awake = !this.options.stuckSend || this.wakes > 0;
    this.sendButton.disabled = !(hasText && awake);
  }

  private onSendClick(): void {
    if (this.sendButton.disabled) {
      return;
    }
    this.clicks += 1;
    const text = this.editor.textContent ?? '';
    this.appendTurn('user', text);
    this.editor.textContent = '';
    this.sendButton.disabled = true;

    const delay = this.options.replyDelayMs ?? 10;
    if (delay <= 0) {
      return; // never answers
    }
    // Like the real page: the Stop button exists only while the answer is generated.
    this.showStop(true);
    setTimeout(() => {
      const replies = this.options.replies ?? ['fixture reply'];
      const reply = replies[Math.min(this.replyIndex, replies.length - 1)] ?? 'fixture reply';
      this.replyIndex += 1;
      this.appendTurn('assistant', reply);
      this.showStop(false);
    }, delay);
  }

  private showStop(on: boolean): void {
    const doc = this.dom.window.document;
    if (on && !this.stopButton) {
      const button = doc.createElement('button') as HTMLButtonElement;
      button.setAttribute('data-testid', 'stop-button');
      button.setAttribute('aria-label', 'Stop generating');
      doc.querySelector('form')?.appendChild(button);
      this.stopButton = button;
    }
    if (!on && this.stopButton) {
      this.stopButton.remove();
      this.stopButton = null;
    }
  }

  private openPanel(): void {
    const doc = this.dom.window.document;
    const dialog = doc.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const close = doc.createElement('button');
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', () => {
      if (this.options.panelCloses !== false) {
        dialog.remove();
      }
    });
    dialog.appendChild(close);
    doc.getElementById('panel-host')?.appendChild(dialog);
  }

  /** Number of input events the page has received (recovery tests check this). */
  wakeCount(): number {
    return this.wakes;
  }
}
