import type { ApprovalPort } from './contracts.js';

/**
 * Human-in-the-loop ports.
 * The orchestrator never sends anything without asking one of these.
 */

export class AutoApprove implements ApprovalPort {
  async requestApproval(): Promise<boolean> {
    return true;
  }
}

export class DenyApprove implements ApprovalPort {
  async requestApproval(): Promise<boolean> {
    return false;
  }
}

/** Records what was asked for - used in tests and in the local UI later. */
export class RecordingApproval implements ApprovalPort {
  readonly requests: { adapterId: string; preview: string }[] = [];
  private readonly answer: boolean;

  constructor(answer = true) {
    this.answer = answer;
  }

  async requestApproval(info: {
    adapterId: string;
    preview: string;
  }): Promise<boolean> {
    this.requests.push(info);
    return this.answer;
  }
}
