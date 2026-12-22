import type { BrowserController, Tab } from '../contracts.js';

/**
 * Mock browser controller: the Commit 1 stand-in for Chrome.
 * The real Playwright/CDP adapter lands in Commit 3; until then the core can
 * be exercised end to end without a browser.
 */
export interface MockTab extends Tab {
  text: string;
}

export class MockBrowserController implements BrowserController {
  readonly tabs: MockTab[] = [];

  constructor(tabs: MockTab[] = []) {
    this.tabs.push(...tabs);
  }

  async listTabs(): Promise<Tab[]> {
    return this.tabs.map(({ id, url, title }) => ({ id, url, title }));
  }

  async evaluate(tabId: string, script: string): Promise<unknown> {
    const tab = this.requireTab(tabId);
    return { tabId, script, text: tab.text };
  }

  async press(tabId: string, key: string): Promise<void> {
    const tab = this.requireTab(tabId);
    tab.text += `\n[pressed:${key}]`;
  }

  async readText(tabId: string): Promise<string> {
    return this.requireTab(tabId).text;
  }

  async insertText(tabId: string, text: string): Promise<void> {
    this.requireTab(tabId).text += text;
  }

  private requireTab(tabId: string): MockTab {
    const tab = this.tabs.find((candidate) => candidate.id === tabId);
    if (!tab) {
      throw new Error(`Unknown tab: ${tabId}`);
    }
    return tab;
  }
}
