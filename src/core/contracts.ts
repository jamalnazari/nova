/**
 * Core contracts for Nova.
 *
 * Design rule (ChatGPT, pre-condition #1): the core must never depend on
 * Playwright. It only knows the interfaces declared in this file, so the
 * browser layer stays a replaceable adapter (mock now, real Chrome later).
 */

export type TaskState =
  | 'CREATED'
  | 'RUNNING'
  | 'WAITING_FOR_USER'
  | 'COMPLETED'
  | 'FAILED';

export const TASK_STATES: readonly TaskState[] = [
  'CREATED',
  'RUNNING',
  'WAITING_FOR_USER',
  'COMPLETED',
  'FAILED',
];

export type AuditEventType =
  | 'TaskCreated'
  | 'MessageQueued'
  | 'AdapterReady'
  | 'MessageSent'
  | 'ReplyReceived'
  | 'RouteCompleted'
  | 'MessageSkipped'
  | 'TaskWaitingForUser'
  | 'TaskCompleted'
  | 'TaskFailed';

export interface AuditEvent {
  id: number;
  taskId: string | null;
  correlationId: string | null;
  type: AuditEventType;
  at: string;
  payload: Record<string, unknown>;
}

export interface Task {
  id: string;
  correlationId: string;
  /** Attempt number for this correlation id. 1 = first run, 2 = manual retry. */
  attempt: number;
  state: TaskState;
  currentStep: number;
  totalSteps: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * draft    - stored, not yet written to the site
 * sent     - sending started; a crash here means "maybe sent", so never resend blindly
 * received - reply stored
 * failed   - send failed after all retries; the manager must confirm before a resend
 */
export type MessageStatus = 'draft' | 'sent' | 'received' | 'failed';

export interface Message {
  id: string;
  taskId: string;
  correlationId: string;
  fromId: string;
  toId: string;
  subject: string;
  body: string;
  reply: string | null;
  contentHash: string;
  status: MessageStatus;
  createdAt: string;
}

export interface RouteStep {
  taskId: string;
  index: number;
  fromId: string;
  toAdapterId: string;
  subject: string;
  body: string;
}

export interface Tab {
  id: string;
  url: string;
  title: string;
}

/** Minimal browser surface the core relies on. Implemented by mocks and by the Playwright adapter. */
export interface BrowserController {
  listTabs(): Promise<Tab[]>;
  evaluate(tabId: string, script: string): Promise<unknown>;
  press(tabId: string, key: string): Promise<void>;
  readText(tabId: string): Promise<string>;
}

/** Locators live outside adapter logic so a DOM change only touches one versioned file. */
export interface LocatorRegistry {
  adapterId: string;
  adapterVersion: string;
  domVersion: string;
  locators: Record<string, string>;
}

export interface CapabilityCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface Capability {
  adapterId: string;
  adapterVersion: string;
  domVersion: string | null;
  features: Record<string, boolean>;
  checks: CapabilityCheck[];
}

/** Everything an adapter is allowed to touch. */
export interface AdapterContext {
  browser: BrowserController;
  locators: LocatorRegistry;
  notify: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/** The shared contract every site adapter implements. */
export interface SiteAdapter {
  readonly id: string;
  readonly version: string;
  connect(ctx: AdapterContext): Promise<void>;
  capabilityCheck(): Promise<Capability>;
  isReady(): Promise<boolean>;
  write(text: string): Promise<void>;
  send(): Promise<void>;
  readLastReply(opts: { timeoutMs: number }): Promise<string | null>;
  recover(): Promise<void>;
}

/** Human-in-the-loop seam. Every send passes through it. */
export interface ApprovalPort {
  requestApproval(info: { adapterId: string; preview: string }): Promise<boolean>;
}

export interface NotificationPort {
  notify(level: 'info' | 'warn' | 'error', message: string): void;
}
