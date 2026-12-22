import { CONTRACT_VERSION, type BrowserController, type Tab } from '../core/contracts.js';
import { AdapterDegradedError, NovaError, TransientError } from '../core/errors.js';
import {
  assertAllowedTab,
  assertLocalEndpoint,
  assertSafeScript,
  redactUrl,
} from './session-guard.js';

/**
 * Browser controller that drives the user's installed Chrome over CDP
 * (Commit 3). It is the only place that knows about playwright-core; the core
 * sees the BrowserController interface and nothing else.
 *
 * It never launches a browser, never closes the manager's Chrome, never reads
 * cookies or storage, and never sends a message by itself.
 */

export const CONTROLLER_VERSION = '0.1.0';

/** The subset of the Playwright API used here. Tests supply a fake with the same shape. */
export interface CdpPage {
  url(): string;
  title(): Promise<string>;
  isClosed(): boolean;
  evaluate(expression: string): Promise<unknown>;
  keyboard: {
    press(key: string): Promise<void>;
    insertText(text: string): Promise<void>;
  };
}

export interface CdpBrowser {
  contexts(): { pages(): CdpPage[] }[];
  isConnected(): boolean;
  version(): string;
  on(event: 'disconnected', handler: () => void): unknown;
}

export type CdpConnector = (endpoint: string, timeoutMs: number) => Promise<CdpBrowser>;

export interface PlaywrightBrowserOptions {
  endpoint: string;
  /** Hosts whose tabs may be read or acted on, e.g. ["chatgpt.com"]. Required, may be empty. */
  allowedHosts: readonly string[];
  connectTimeoutMs?: number;
  connector?: CdpConnector;
}

/** Read-only report for `capabilityCheck()`: versions and state, no page content. */
export interface BrowserCapability {
  controllerVersion: string;
  contractVersion: string;
  connected: boolean;
  browserVersion: string | null;
  tabCount: number;
  allowedHostCount: number;
}

/** Fixed read-only script. Never built from caller input. */
const READ_TEXT_SCRIPT = "document.body ? document.body.innerText : ''";

const CONNECTION_LOST = /Target (page, context or browser )?has been closed|Browser has been closed|Connection closed|disconnected|ECONNREFUSED|WebSocket error/i;

export class PlaywrightBrowserController implements BrowserController {
  private browser: CdpBrowser | null = null;
  private connectPromise: Promise<void> | null = null;
  /** Bumped by disconnect(), so a connection that finishes late is dropped. */
  private generation = 0;
  private disconnected = false;
  private readonly tabIds = new WeakMap<CdpPage, string>();
  private nextTabNumber = 1;
  private readonly connector: CdpConnector;
  private readonly connectTimeoutMs: number;

  constructor(private readonly options: PlaywrightBrowserOptions) {
    assertLocalEndpoint(options.endpoint);
    this.connector = options.connector ?? defaultConnector;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
  }

  /**
   * Attaches to Chrome. A live connection is reused, and concurrent callers
   * share one in-flight attempt (connectPromise), so Chrome is never attached twice.
   */
  async connect(): Promise<void> {
    if (this.isLive()) {
      return;
    }
    if (!this.connectPromise) {
      this.connectPromise = this.openConnection().finally(() => {
        this.connectPromise = null;
      });
    }
    return this.connectPromise;
  }

  /** Drops the reference only. The manager's Chrome keeps running. */
  disconnect(): void {
    this.generation += 1;
    this.browser = null;
    this.disconnected = false;
  }

  private async openConnection(): Promise<void> {
    const generation = this.generation;
    let browser: CdpBrowser;
    try {
      browser = await this.connector(this.options.endpoint, this.connectTimeoutMs);
    } catch {
      // The raw error may echo the endpoint; the message stays generic.
      throw new AdapterDegradedError(
        'Cannot reach Chrome over CDP. Start Chrome with --remote-debugging-port and a dedicated profile.',
      );
    }
    if (generation !== this.generation) {
      // disconnect() ran while we were connecting: do not keep this connection.
      return;
    }
    this.disconnected = false;
    browser.on('disconnected', () => {
      this.disconnected = true;
    });
    this.browser = browser;
  }

  async capabilityCheck(): Promise<BrowserCapability> {
    const connected = this.isLive();
    const tabs = connected ? this.openPages() : [];
    return {
      controllerVersion: CONTROLLER_VERSION,
      contractVersion: CONTRACT_VERSION,
      connected,
      browserVersion: connected && this.browser ? this.browser.version() : null,
      tabCount: tabs.length,
      allowedHostCount: this.options.allowedHosts.length,
    };
  }

  async listTabs(): Promise<Tab[]> {
    await this.ensureConnected();
    const pages = this.openPages();
    return Promise.all(
      pages.map(async (page) => ({
        id: this.idFor(page),
        url: redactUrl(page.url()),
        title: await this.safeTitle(page),
      })),
    );
  }

  async readText(tabId: string): Promise<string> {
    const page = await this.resolveTab(tabId, 'read');
    const text = await this.run(() => page.evaluate(READ_TEXT_SCRIPT));
    return typeof text === 'string' ? text : '';
  }

  async evaluate(tabId: string, script: string): Promise<unknown> {
    assertSafeScript(script);
    const page = await this.resolveTab(tabId, 'evaluate');
    return this.run(() => page.evaluate(script));
  }

  async press(tabId: string, key: string): Promise<void> {
    const page = await this.resolveTab(tabId, 'press');
    await this.run(() => page.keyboard.press(key));
  }

  async insertText(tabId: string, text: string): Promise<void> {
    const page = await this.resolveTab(tabId, 'insert');
    await this.run(() => page.keyboard.insertText(text));
  }

  // ------------------------------------------------------------ internals

  private isLive(): boolean {
    return this.browser !== null && !this.disconnected && this.browser.isConnected();
  }

  private async ensureConnected(): Promise<void> {
    if (!this.isLive()) {
      await this.connect();
    }
  }

  private openPages(): CdpPage[] {
    if (!this.browser) {
      return [];
    }
    return this.browser
      .contexts()
      .flatMap((context) => context.pages())
      .filter((page) => !page.isClosed());
  }

  private idFor(page: CdpPage): string {
    let id = this.tabIds.get(page);
    if (!id) {
      id = `tab-${this.nextTabNumber}`;
      this.nextTabNumber += 1;
      this.tabIds.set(page, id);
    }
    return id;
  }

  private async resolveTab(tabId: string, action: 'read' | 'evaluate' | 'press' | 'insert'): Promise<CdpPage> {
    await this.ensureConnected();
    const page = this.openPages().find((candidate) => this.idFor(candidate) === tabId);
    if (!page) {
      throw new AdapterDegradedError(`Tab ${tabId} is no longer open; list tabs again`);
    }
    assertAllowedTab(page.url(), this.options.allowedHosts, action);
    return page;
  }

  private async safeTitle(page: CdpPage): Promise<string> {
    try {
      return await page.title();
    } catch {
      return '';
    }
  }

  /** Maps Playwright failures onto Nova's standard errors. */
  private async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof NovaError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (CONNECTION_LOST.test(message)) {
        this.disconnected = true;
        throw new AdapterDegradedError('Browser connection was lost during the operation');
      }
      if (error instanceof Error && (error.name === 'TimeoutError' || /Timeout/i.test(message))) {
        throw new TransientError('Browser operation timed out');
      }
      throw error;
    }
  }
}

/** Default connector: playwright-core over CDP. Imported lazily so tests never load it. */
const defaultConnector: CdpConnector = async (endpoint, timeoutMs) => {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.connectOverCDP(endpoint, { timeout: timeoutMs });
  return browser as unknown as CdpBrowser;
};
