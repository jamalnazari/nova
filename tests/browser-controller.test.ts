import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AdapterDegradedError, SessionGuardError, TransientError } from '../src/core/errors.js';
import {
  type CdpBrowser,
  type CdpPage,
  PlaywrightBrowserController,
} from '../src/browser/playwright-browser-controller.js';
import { CONTRACT_VERSION } from '../src/core/contracts.js';

/** A fake Chrome with the same shape as the playwright-core subset we use. */
class FakePage implements CdpPage {
  closed = false;
  readonly evaluations: string[] = [];
  readonly pressed: string[] = [];
  failNext: Error | null = null;
  typed: string[] = [];
  keyboard = {
    press: async (key: string) => {
      this.pressed.push(key);
    },
    insertText: async (text: string) => {
      this.typed.push(text);
    },
  };

  constructor(
    private currentUrl: string,
    private readonly pageTitle: string,
    readonly text: string,
  ) {}

  url(): string {
    return this.currentUrl;
  }
  async title(): Promise<string> {
    return this.pageTitle;
  }
  isClosed(): boolean {
    return this.closed;
  }
  async evaluate(expression: string): Promise<unknown> {
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = null;
      throw error;
    }
    this.evaluations.push(expression);
    if (expression.includes('innerText')) {
      return this.text;
    }
    return `ran:${expression}`;
  }
}

class FakeBrowser implements CdpBrowser {
  connected = true;
  private readonly handlers: (() => void)[] = [];
  constructor(readonly pages: FakePage[]) {}

  contexts() {
    return [{ pages: () => this.pages }];
  }
  isConnected(): boolean {
    return this.connected;
  }
  version(): string {
    return 'Chrome/999.0.0.0';
  }
  on(_event: 'disconnected', handler: () => void): unknown {
    this.handlers.push(handler);
    return this;
  }
  drop(): void {
    this.connected = false;
    for (const handler of this.handlers) {
      handler();
    }
  }
}

function harness(pages: FakePage[], options: { allowedHosts?: string[]; failConnect?: boolean } = {}) {
  let browser = new FakeBrowser(pages);
  const connects = { count: 0 };
  const controller = new PlaywrightBrowserController({
    endpoint: 'http://127.0.0.1:9222',
    allowedHosts: options.allowedHosts ?? ['example.com'],
    connector: async () => {
      connects.count += 1;
      if (options.failConnect) {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9222 (token=abc)');
      }
      browser = new FakeBrowser(pages);
      return browser;
    },
  });
  return { controller, connects, browser: () => browser };
}

const exampleTab = () => new FakePage('https://example.com/docs/page?token=secret#frag', 'Example', 'line 1\nline 2');
const otherTab = () => new FakePage('https://bank.example.org/account', 'Bank', 'balance 0');

// ------------------------------------------------------------- endpoint

test('only a local CDP endpoint is accepted', () => {
  for (const endpoint of ['http://127.0.0.1:9222', 'http://localhost:9222', 'ws://localhost:9222/devtools/browser/x']) {
    assert.doesNotThrow(() => new PlaywrightBrowserController({ endpoint, allowedHosts: [] }));
  }
  for (const endpoint of ['http://10.0.0.5:9222', 'https://example.com', 'ftp://127.0.0.1', 'not a url']) {
    assert.throws(
      () => new PlaywrightBrowserController({ endpoint, allowedHosts: [] }),
      SessionGuardError,
      endpoint,
    );
  }
});

test('a failed connection gives a generic message and never echoes the endpoint or its token', async () => {
  const { controller } = harness([], { failConnect: true });
  await assert.rejects(controller.connect(), (error: unknown) => {
    assert.ok(error instanceof AdapterDegradedError);
    assert.ok(!error.message.includes('token='));
    assert.ok(!error.message.includes('9222'));
    assert.ok(error.message.includes('remote-debugging-port'));
    return true;
  });
});

test('connecting twice reuses the live connection', async () => {
  const { controller, connects } = harness([exampleTab()]);
  await controller.connect();
  await controller.connect();
  await controller.listTabs();
  assert.equal(connects.count, 1);
});

// ------------------------------------------------------------- tabs

test('listTabs gives stable ids and strips query strings and fragments', async () => {
  const page = exampleTab();
  const { controller } = harness([page, otherTab()]);
  const first = await controller.listTabs();
  const second = await controller.listTabs();

  assert.deepEqual(
    first.map((tab) => tab.id),
    second.map((tab) => tab.id),
  );
  assert.equal(first[0]?.url, 'https://example.com/docs/page');
  assert.ok(!JSON.stringify(first).includes('secret'));
  assert.equal(first[0]?.title, 'Example');
});

test('a closed tab disappears, and its old id is refused', async () => {
  const page = exampleTab();
  const { controller } = harness([page]);
  const [tab] = await controller.listTabs();
  page.closed = true;

  assert.deepEqual(await controller.listTabs(), []);
  await assert.rejects(controller.readText(tab!.id), AdapterDegradedError);
});

// ------------------------------------------------------------- content

test('readText returns the page text of an allowlisted tab', async () => {
  const { controller } = harness([exampleTab()]);
  const [tab] = await controller.listTabs();
  assert.equal(await controller.readText(tab!.id), 'line 1\nline 2');
});

test('a tab outside the allowlist is never read', async () => {
  const bank = otherTab();
  const { controller } = harness([bank]);
  const [tab] = await controller.listTabs();

  await assert.rejects(controller.readText(tab!.id), SessionGuardError);
  assert.equal(bank.evaluations.length, 0);
});

test('scripts that touch cookies, storage or the network are refused before they run', async () => {
  const page = exampleTab();
  const { controller } = harness([page]);
  const [tab] = await controller.listTabs();

  for (const script of [
    'document.cookie',
    'localStorage.getItem("k")',
    'sessionStorage.length',
    'fetch("https://evil.example")',
    'new XMLHttpRequest()',
    'new WebSocket("wss://x")',
    'navigator.credentials.get({})',
  ]) {
    await assert.rejects(controller.evaluate(tab!.id, script), SessionGuardError, script);
  }
  assert.equal(page.evaluations.length, 0);
});

test('an allowed read-only script runs on an allowlisted tab', async () => {
  const page = exampleTab();
  const { controller } = harness([page]);
  const [tab] = await controller.listTabs();

  assert.equal(await controller.evaluate(tab!.id, 'document.title'), 'ran:document.title');
  assert.deepEqual(page.evaluations, ['document.title']);
});

test('press sends a key only to an allowlisted tab', async () => {
  const page = exampleTab();
  const bank = otherTab();
  const { controller } = harness([page, bank]);
  const [allowed, forbidden] = await controller.listTabs();

  await controller.press(allowed!.id, 'End');
  assert.deepEqual(page.pressed, ['End']);
  await assert.rejects(controller.press(forbidden!.id, 'Enter'), SessionGuardError);
  assert.deepEqual(bank.pressed, []);
});

test('the same page reads the same way before and after a reconnect', async () => {
  const page = exampleTab();
  const { controller, browser } = harness([page]);
  const [tab] = await controller.listTabs();
  assert.equal(await controller.readText(tab!.id), 'line 1\nline 2');

  browser().drop();
  // Reconnect happens inside the call; the fake returns the same pages again.
  const [again] = await controller.listTabs();
  assert.equal(again?.url, 'https://example.com/docs/page');
});

// ------------------------------------------------------------- failures

test('a dropped connection is reported as AdapterDegraded, and the next call reconnects', async () => {
  const page = exampleTab();
  const { controller, connects } = harness([page]);
  const [tab] = await controller.listTabs();

  page.failNext = new Error('Target page, context or browser has been closed');
  await assert.rejects(controller.readText(tab!.id), AdapterDegradedError);

  await controller.readText(tab!.id);
  assert.equal(connects.count, 2);
});

test('a browser that disconnects is noticed and reconnected on the next call', async () => {
  const { controller, connects, browser } = harness([exampleTab()]);
  await controller.listTabs();
  browser().drop();

  const tabs = await controller.listTabs();
  assert.equal(tabs.length, 1);
  assert.equal(connects.count, 2);
});

test('a timeout is transient, not a broken page', async () => {
  const page = exampleTab();
  const { controller } = harness([page]);
  const [tab] = await controller.listTabs();

  page.failNext = Object.assign(new Error('Timeout 30000ms exceeded'), { name: 'TimeoutError' });
  await assert.rejects(controller.readText(tab!.id), TransientError);
});

// ------------------------------------------------------------- capability

test('capabilityCheck reports versions and counts, never page content or URLs', async () => {
  const { controller } = harness([exampleTab(), otherTab()], { allowedHosts: ['example.com'] });
  const before = await controller.capabilityCheck();
  assert.equal(before.connected, false);

  await controller.listTabs();
  const report = await controller.capabilityCheck();
  assert.equal(report.connected, true);
  assert.equal(report.contractVersion, CONTRACT_VERSION);
  assert.equal(report.browserVersion, 'Chrome/999.0.0.0');
  assert.equal(report.tabCount, 2);
  assert.equal(report.allowedHostCount, 1);
  assert.ok(!JSON.stringify(report).includes('example.com'));
});

test('repeated failed connections keep reporting AdapterDegraded', async () => {
  const { controller } = harness([], { failConnect: true });
  await assert.rejects(controller.listTabs(), AdapterDegradedError);
  await assert.rejects(controller.listTabs(), AdapterDegradedError);
});
