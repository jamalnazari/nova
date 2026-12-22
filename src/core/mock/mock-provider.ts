import { CONTRACT_VERSION, type CompletionRequest, type Provider, type ProviderCapability } from '../contracts.js';

/**
 * Scripted provider for tests and the demo. Records what it was asked, so a
 * test can check that Nova calls only the contract, never a concrete API.
 */
export class MockProvider implements Provider {
  readonly id: string;
  readonly version: string;
  readonly contractVersion: string;
  readonly requests: CompletionRequest[] = [];

  constructor(
    private readonly options: { id?: string; version?: string; contractVersion?: string; reply?: string; ok?: boolean } = {},
  ) {
    this.id = options.id ?? 'mock-provider';
    this.version = options.version ?? '0.1.0';
    this.contractVersion = options.contractVersion ?? CONTRACT_VERSION;
  }

  async capabilityCheck(): Promise<ProviderCapability> {
    return {
      providerId: this.id,
      providerVersion: this.version,
      contractVersion: this.contractVersion,
      ok: this.options.ok ?? true,
    };
  }

  async complete(request: CompletionRequest): Promise<{ text: string }> {
    this.requests.push(request);
    return { text: this.options.reply ?? 'ack' };
  }
}
