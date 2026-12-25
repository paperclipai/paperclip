import type {
  AiBillingPolicy,
  CompanyStatus,
  IssueThreadInteractionKind,
  IssueThreadInteractionResolverPolicy,
  PauseReason,
} from "../constants.js";

export interface InteractionResolverKindGovernance {
  defaultPolicy?: IssueThreadInteractionResolverPolicy;
  cap?: IssueThreadInteractionResolverPolicy;
}

export type InteractionResolverGovernance = Partial<
  Record<IssueThreadInteractionKind, InteractionResolverKindGovernance>
>;

export interface ReportingLineHiringPolicy {
  enabled: boolean;
  maxDepth: number;
  maxDirectReports: number;
}

export interface Company {
  id: string;
  name: string;
  description: string | null;
  status: CompanyStatus;
  pauseReason: PauseReason | null;
  pausedAt: Date | null;
  stopReason?: string | null;
  stoppedAt?: Date | null;
  aiBillingPolicy?: AiBillingPolicy;
  issuePrefix: string;
  issueCounter: number;
  budgetMonthlyCents: number;
  spentMonthlyCents: number;
  defaultResponsibleUserId: string | null;
  /**
   * PAP-749 task 1d-lite: the company's default decision owner. When set,
   * ownerless attention cards route to this user's "For you" list; when null
   * they stay in the claimable Unassigned pool. Placement only — it never
   * grants authority, which the resolver policy still gates. Distinct from
   * {@link defaultResponsibleUserId}, which is attribution and is never used
   * to route cards.
   */
  defaultDecisionOwnerUserId: string | null;
  /**
   * PAP-749 task 1d: the budget owner. A budget hard stop also goes to this
   * user's "For you" list, with Raise limit / Keep paused, while the Company
   * view still shows it. `null` leaves the hard stop in Company only.
   * Placement only, like {@link defaultDecisionOwnerUserId}.
   */
  budgetOwnerUserId: string | null;
  requireBoardApprovalForNewAgents: boolean;
  reportingLineHiringPolicy?: ReportingLineHiringPolicy | null;
  interactionResolverGovernance: InteractionResolverGovernance;
  feedbackDataSharingEnabled: boolean;
  feedbackDataSharingConsentAt: Date | null;
  feedbackDataSharingConsentByUserId: string | null;
  feedbackDataSharingTermsVersion: string | null;
  logoAssetId: string | null;
  logoUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CompanyStopUnconfirmedLease {
  leaseId: string;
  provider: string | null;
  providerLeaseId: string | null;
  status: string;
  cleanupStatus: string | null;
  failureReason: string | null;
}

export interface CompanyStopStatus {
  companyId: string;
  companyStatus: CompanyStatus;
  emergencyStopped: boolean;
  pauseReason: PauseReason | null;
  stopReason: string | null;
  stoppedAt: Date | null;
  admissionBlocked: boolean;
  queuedRuns: number;
  scheduledRetryRuns: number;
  activeRuns: number;
  activeBrowserSessions: number;
  activeControllerLeases: number;
  liveProviderSandboxes: number;
  terminationReceipts: number;
  unconfirmedLeaseCount?: number;
  unconfirmedLeases: CompanyStopUnconfirmedLease[];
  verifiedStopped: boolean;
  checkedAt: Date;
}
