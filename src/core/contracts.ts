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
  | 'TaskFailed'
  | 'TaskStateChanged'
  | 'TaskQueued'
  | 'TaskLeased'
  | 'TaskParked'
  | 'TaskResumed'
  | 'NoticeSent'
  | 'ResendApproved'
  | 'ResendUsed'
  | 'EmergencyStop'
  | 'EmergencyStopCleared'
  | 'SendApproved'
  | 'SendUsed'
  | 'SendRequested'
  | 'SendRequestApproved'
  | 'SendRequestRejected'
  | 'SendRequestConsumed'
  | 'SendRequestExpired';

/**
 * Why a task stopped before its end. The three kinds are the ones the manager
 * is notified about (Commit 5). The kind decides what the queue does next:
 *  - WAITING_FOR_USER: parked until the manager resumes it.
 *  - RATE_LIMITED: parked and retried by the queue at `retryAfterMs`.
 *  - HUMAN_APPROVAL_REQUIRED: parked until the manager approves (send or resend).
 */
export type PauseKind = 'WAITING_FOR_USER' | 'RATE_LIMITED' | 'HUMAN_APPROVAL_REQUIRED';

export interface PauseInfo {
  kind: PauseKind;
  reason: string;
  retryAfterMs?: number;
}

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
  /** Runs a read-only or adapter-owned script. Scripts never contain user text. */
  evaluate(tabId: string, script: string): Promise<unknown>;
  press(tabId: string, key: string): Promise<void>;
  readText(tabId: string): Promise<string>;
  /**
   * Types text as the keyboard would, into the focused element. Message text
   * goes through here, never through a script, so it cannot inject code.
   */
  insertText(tabId: string, text: string): Promise<void>;
}

/** Locators live outside adapter logic so a DOM change only touches one versioned file. */
export interface LocatorRegistry {
  adapterId: string;
  adapterVersion: string;
  /** Version of the site's DOM the registry was calibrated against. */
  domVersion: string;
  /**
   * Version of this selector set (Commit 7). Independent of the adapter's code
   * version: a selector change bumps this, a code change does not have to.
   */
  registryVersion?: string;
  /**
   * Expected DOM fingerprint, recorded from a real page with the live-check
   * command. Missing or null means not calibrated yet. A different fingerprint
   * is a DOM change: the adapter reports it as degraded before any action.
   */
  fingerprint?: string | null;
  /** Selector name -> CSS selector. */
  locators: Record<string, string>;
  /** Locator names that must exist for the page to count as ready. */
  required?: readonly string[];
  /** Non-selector values the adapter needs (attribute names, for example). */
  attributes?: Record<string, string>;
}

export interface CapabilityCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

/**
 * Version of the shared SiteAdapter contract. An adapter built against another
 * contract version is refused before any message is written (Commit 2, ChatGPT
 * condition: versioning).
 *
 * 2.0.0 (Commit 16): breaking. `operationalStatus()` and `recover()` are required
 * members of SiteAdapter (Commit 15 addendum). Every in-repo adapter, the mock and
 * the browser controller read this constant, so they move together.
 * PROVIDER_CONTRACT_VERSION is separate and unchanged.
 */
export const CONTRACT_VERSION = '2.0.0';

/**
 * What the capability check saw, as names only (never page text). Lets the
 * manager and the logs tell a DOM drift apart from a plain connection problem.
 */
export interface CapabilityMetadata {
  locatorsVersion: string | null;
  requiredLocators: string[];
  missingLocators: string[];
  foundLocators: string[];
  /** Commit 7: the selector-set version and the DOM fingerprint, when the adapter has them. */
  registryVersion?: string | null;
  fingerprint?: string | null;
  fingerprintCalibrated?: boolean;
}

export interface Capability {
  adapterId: string;
  adapterVersion: string;
  contractVersion: string;
  domVersion: string | null;
  features: Record<string, boolean>;
  checks: CapabilityCheck[];
  metadata?: CapabilityMetadata;
}

/** Everything an adapter is allowed to touch. */
export interface AdapterContext {
  browser: BrowserController;
  locators: LocatorRegistry;
  notify: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/**
 * The shared contract every chat-site adapter implements (ChatGPT, Gemini,
 * Arena, mocks). It knows only chat: contacts live in ContactAdapter.
 *
 * Errors: throw AdapterDegradedError when the page no longer matches the
 * locators, RateLimitedError when the site throttles, and
 * HumanInterventionRequiredError when only a person can continue.
 */
/**
 * Operational status of a site tab (Commit 15 addendum). Read-only. The
 * Orchestrator checks it before every write and send, so the page is classified
 * before anything is typed or clicked:
 *  - READY: the composer is there; proceed.
 *  - LIMIT_REACHED: the site stopped the conversation and offers Continue.
 *  - NEEDS_NEW_CHAT: the conversation cannot continue; a reconnect or a new chat is needed.
 *  - NEEDS_LOGIN: the site shows its sign-in page; the manager must sign in.
 *  - DOM_CHANGED: a required element is missing and no known recovery control shows.
 *  - RATE_LIMITED: the site shows its rate-limit notice.
 */
export const OPERATIONAL_STATUSES = [
  'READY',
  'LIMIT_REACHED',
  'NEEDS_NEW_CHAT',
  'NEEDS_LOGIN',
  'DOM_CHANGED',
  'RATE_LIMITED',
] as const;

export type OperationalStatus = (typeof OPERATIONAL_STATUSES)[number];

export interface SiteAdapter {
  readonly id: string;
  /** Adapter implementation version (bumped when its code or locators change). */
  readonly version: string;
  /** Version of the shared contract this adapter implements (see CONTRACT_VERSION). */
  readonly contractVersion: string;
  connect(ctx: AdapterContext): Promise<void>;
  /** Read-only: inspects the page, never writes or sends. */
  capabilityCheck(): Promise<Capability>;
  /** Read-only: classifies the page for the Orchestrator's gate (see OperationalStatus). */
  operationalStatus(): Promise<OperationalStatus>;
  isReady(): Promise<boolean>;
  write(text: string): Promise<void>;
  send(): Promise<void>;
  /**
   * Waits for the reply to `sentText`. The adapter must answer the reply that
   * follows that exact message, never an older one; without `sentText` it
   * returns null. Returns null on timeout.
   */
  readLastReply(opts: { timeoutMs: number; sentText?: string }): Promise<string | null>;
  /** Puts the page back into a known state after a failed write or send. Never sends. */
  recover(): Promise<void>;
  /** Read-only snapshot for logs and support. Contains counts and flags, never message text. */
  diagnose(): Promise<Record<string, unknown>>;
}

/**
 * Version of the Provider contract only (Commit 9). Kept apart from
 * CONTRACT_VERSION so a Provider change does not force every site adapter to
 * move. Bump it when the Provider shape changes.
 */
export const PROVIDER_CONTRACT_VERSION = '1.0.0';

/**
 * Model provider used by Nova itself (for example, to draft text). Separate
 * from site adapters: a provider is an API, a site adapter drives a web page.
 * Replaceable: the Orchestrator never imports a concrete provider.
 */
export interface ProviderCapability {
  providerId: string;
  providerVersion: string;
  contractVersion: string;
  ok: boolean;
  detail?: string;
}

export interface CompletionRequest {
  prompt: string;
  system?: string;
  /** Timeout for one call to the provider (one attempt). The registry's retries are separate. */
  timeoutMs: number;
  /** Model id. Defaults to the provider's configured model. */
  model?: string;
  maxTokens?: number;
}

export interface CompletionResult {
  text: string;
  /** Model that answered, when the provider reports it. */
  model?: string;
}

export interface ProviderModel {
  id: string;
}

export interface ProviderHealth {
  providerId: string;
  ok: boolean;
  latencyMs: number;
  /** Error code of the failure (see ERROR_CODES), or null when ok. Never a message with secrets. */
  errorCode: string | null;
  /** Short, redacted explanation for the manager. */
  detail: string;
}

/**
 * What every model provider implements. Failures are thrown as NovaErrors
 * (see errors.ts): RateLimitedError for 429, TransientError for timeouts and
 * 5xx, ProviderAuthError for a rejected key, ProviderRejectedError for a bad
 * request. `generate` is a read-only API call; it never sends anything to a
 * site.
 */
export interface Provider {
  readonly id: string;
  readonly version: string;
  readonly contractVersion: string;
  capabilityCheck(): Promise<ProviderCapability>;
  generate(request: CompletionRequest): Promise<CompletionResult>;
  /** Token chunks in order. Providers that do not stream throw ProviderNotImplementedError on first use. */
  stream(request: CompletionRequest): AsyncIterable<string>;
  /** Live check: one list call, never a completion. Never throws; reports the result. */
  healthCheck(opts?: { timeoutMs?: number }): Promise<ProviderHealth>;
  listModels(opts?: { timeoutMs?: number }): Promise<ProviderModel[]>;
}

/**
 * Contacts are a different concern from chat. Contract only in v0.1; no
 * implementation ships until v0.2. Contact data is personal: it is never
 * written to a text log or sent to a model (see redact.ts).
 */
export interface ContactInput {
  name: string;
  phone: string;
}

export type ContactStatus = 'added' | 'not_registered' | 'already_exists' | 'error';

export interface ContactResult {
  phone: string;
  name: string;
  status: ContactStatus;
  errorMessage?: string;
}

export interface ContactCapability {
  adapterId: string;
  adapterVersion: string;
  contractVersion: string;
  ok: boolean;
  detail?: string;
}

export interface ContactAdapter {
  readonly id: string;
  readonly version: string;
  readonly contractVersion: string;
  capabilityCheck(): Promise<ContactCapability>;
  addContact(contact: ContactInput): Promise<ContactResult>;
}

/** Workflow contract: what the rest of Nova needs from the Orchestrator. */
export interface RelayHop {
  /** Id of the site adapter that receives the message. */
  toAdapterId: string;
  /** Message body. `{{prev}}` is replaced with the previous hop's reply. */
  body: string;
  subject?: string;
  /** Id of the sender, defaults to the orchestrator. */
  fromId?: string;
}

export interface CreateTaskOptions {
  correlationId?: string;
  subject?: string;
}

export interface RunResult {
  taskId: string;
  state: TaskState;
  hops: number;
  sent: number;
  skipped: number;
  error: string | null;
  /** Set when state is WAITING_FOR_USER: why, and when a retry is due. */
  pause: PauseInfo | null;
}

export interface WorkflowEngine {
  createTask(hops: RelayHop[], options?: CreateTaskOptions): Promise<Task>;
  run(taskId: string): Promise<RunResult>;
  retry(taskId: string): Promise<Task>;
}

/** Human-in-the-loop seam. Every send passes through it. */
export interface ApprovalPort {
  requestApproval(info: { adapterId: string; preview: string }): Promise<boolean>;
}

export interface NotificationPort {
  notify(level: 'info' | 'warn' | 'error', message: string): void;
}
