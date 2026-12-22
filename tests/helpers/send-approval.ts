import type { SendApprovalPort, SendApprovalRequest } from '../../src/adapters/common/messenger-adapter.js';

/** A test stand-in for the human send approval. It records every request it was asked. */
export interface RecordingApprovalPort extends SendApprovalPort {
  readonly asked: SendApprovalRequest[];
  answer: boolean;
}

export function approvalPort(answer: boolean): RecordingApprovalPort {
  const asked: SendApprovalRequest[] = [];
  const port: RecordingApprovalPort = {
    asked,
    answer,
    async requestSendApproval(request: SendApprovalRequest): Promise<boolean> {
      asked.push(request);
      return port.answer;
    },
  };
  return port;
}
