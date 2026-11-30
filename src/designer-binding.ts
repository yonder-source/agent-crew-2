export type DesignerSessionBinding = {
  requestId: string;
  agentId: string;
  channelId: string;
  accountId: string;
  threadTs: string;
};

export type DesignerThreadBinding = DesignerSessionBinding & {
  repository: string;
  issueNumber: number;
  issueTitle: string;
  issueBodyHash: string;
  startedBy: string;
  status: "active" | "writing" | "confirmed" | "needs-inspection" | "superseded";
  replacementThreadTs?: string;
  replacementPermalink?: string;
  acceptedReplyTs?: string;
  proposal?: { proposalId: string; body: string; bodyHash: string };
  inspectionNote?: string;
  createdAt: string;
  updatedAt: string;
};
