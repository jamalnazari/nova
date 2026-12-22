import {
  PROVIDER_CONTRACT_VERSION,
  type CompletionRequest,
  type CompletionResult,
  type Provider,
  type ProviderCapability,
  type ProviderHealth,
  type ProviderModel,
} from '../contracts.js';

export interface MockProviderOptions {
  id?: string;
  version?: string;
  contractVersion?: string;
  /** Reply when the script is empty. */
  reply?: string;
  ok?: boolean;
  /** Next outcomes in order: a reply text, or an error to throw. Empty means `reply`. */
  script?: Array<string | Error>;
  models?: string[];
}

/**
 * Scripted provider for tests and the demo. Records what it was asked, so a
 * test can check that Nova calls only the contract, never a concrete API.
 */
export class MockProvider implements Provider {
  readonly id: string;
  readonly version: string;
  readonly contractVersion: string;
  readonly requests: CompletionRequest[] = [];
  readonly #script: Array<string | Error>;

  constructor(private readonly options: MockProviderOptions = {}) {
    this.id = options.id ?? 'mock-provider';
    this.version = options.version ?? '0.1.0';
    this.contractVersion = options.contractVersion ?? PROVIDER_CONTRACT_VERSION;
    this.#script = [...(options.script ?? [])];
  }

  async capabilityCheck(): Promise<ProviderCapability> {
    return {
      providerId: this.id,
      providerVersion: this.version,
      contractVersion: this.contractVersion,
      ok: this.options.ok ?? true,
    };
  }

  async generate(request: CompletionRequest): Promise<CompletionResult> {
    this.requests.push(request);
    const next = this.#script.shift();
    if (next instanceof Error) {
      throw next;
    }
    return { text: next ?? this.options.reply ?? 'ack', model: request.model ?? 'mock-model' };
  }

  async *stream(request: CompletionRequest): AsyncGenerator<string> {
    const result = await this.generate(request);
    for (const word of result.text.split(' ')) {
      yield `${word} `;
    }
  }

  async healthCheck(): Promise<ProviderHealth> {
    const ok = this.options.ok ?? true;
    return {
      providerId: this.id,
      ok,
      latencyMs: 0,
      errorCode: ok ? null : 'PROVIDER_REJECTED',
      detail: ok ? 'mock is healthy' : 'mock is down',
    };
  }

  async listModels(): Promise<ProviderModel[]> {
    return (this.options.models ?? ['mock-model']).map((id) => ({ id }));
  }
}
