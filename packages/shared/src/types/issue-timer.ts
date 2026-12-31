export const ISSUE_TIMER_STATUSES = ["scheduled", "fired", "cancelled"] as const;
export type IssueTimerStatus = (typeof ISSUE_TIMER_STATUSES)[number];

export interface IssueTimer {
  id: string;
  companyId: string;
  issueId: string;
  status: IssueTimerStatus;
  fireAt: string;
  timezone: string | null;
  label: string;
  prompt: string;
  idempotencyKey: string | null;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  createdByRunId: string | null;
  firedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
}
