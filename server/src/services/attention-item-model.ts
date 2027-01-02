import type {
  AttentionAudience,
  AttentionCloseMode,
  AttentionDecisionVerb,
  AttentionFeedView,
  AttentionItem,
  AttentionItemDetail,
  AttentionProjectRef,
  AttentionRequestKind,
  AttentionResolverAudience,
  AttentionSeverity,
  AttentionSourceKind,
  AttentionStale,
  AttentionSubject,
  AttentionWorkspaceRef,
  IssueThreadInteractionEffectiveResolverPolicySource,
  IssueThreadInteractionResolverPolicyProvenance,
} from "@paperclipai/shared";
import { normalizedContentHash } from "@paperclipai/shared/portability-hash";
import { DEFAULT_DECISION_SHELF_DAYS } from "./decision-retention.js";
import type { IssueSubjectRow, IssueSummaryRow } from "./attention-feed-presentation.js";
import {
  isPlanDocumentTarget,
  readRecord,
  type InteractionLaneRow,
} from "./attention-source-lanes.js";
import { canonicalizeStoredResolverPolicy } from "./issue-thread-interaction-resolution.js";

export type DismissalState = {
  kind: "dismiss" | "snooze";
  dismissedAt: Date;
  snoozedUntil: Date | null;
  fingerprint: string | null;
};

export type AttentionAudienceInput = {
  issueId: string | null;
  issueStatus?: string | null;
  addresseeUserId?: string | null;
  requestedByUserId?: string | null;
  ownerUserId?: string | null;
  reviewParticipantUserId?: string | null;
  companyScoped?: boolean;
  escalatesToBudgetOwner?: boolean;
};

export type IssueAudienceContext = {
  conversationUserId: string | null;
  assigneeUserId: string | null;
  instigatorUserId: string | null;
  /**
   * The active person in the chat the task, or its nearest handed-off
   * ancestor, came from (`chat_task_handoffs`; PAP-15194).
   */
  chatHandoffUserId?: string | null;
  issueStatus?: string | null;
  projectOwnerUserId?: string | null;
};

export type AttentionAudienceCompanyConfig = {
  defaultDecisionOwnerUserId?: string | null;
  budgetOwnerUserId?: string | null;
};

export type AttentionChangeBasis = {
  content: unknown;
  since: Date | string;
  required?: boolean;
};

export type CreateAttentionItemInput = Omit<AttentionItem,
  | "id"
  | "dismissalKey"
  | "rank"
  | "dismissal"
  | "audience"
  | "stale"
  | "required"
  | "changeFingerprint"
  | "closeModes"
  | "obligationKey"
  | "obligationLeadId"
  | "project"
  | "workspace"
  | "expiresAt"
  | "ruleKey"
  | "originAgentName"
  | "requester"
  | "queues"
  | "shelf"
  | "retentionDays"
  | "keep"
  | "archivedAt"
  | "retentionVersion"
  | "decideBy"
  | "decideByAttribution"
  | "snoozedUntil"
  | "detail"
  | "trainingExampleId"
> & {
  project?: AttentionProjectRef | null;
  workspace?: AttentionWorkspaceRef | null;
  expiresAt?: string | null;
  ruleKey?: string | null;
  originAgentName?: string | null;
  detail?: AttentionItemDetail | null;
};

export const SEVERITY_RANK: Record<AttentionSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export const SOURCE_RANK: Record<AttentionSourceKind, number> = {
  failed_run: 0,
  recovery_action: 1,
  blocker_attention: 2,
  budget_alert: 3,
  agent_error_alert: 4,
  approval: 5,
  decision: 6,
  issue_thread_interaction: 7,
  review: 8,
  productivity_review: 9,
  join_request: 10,
};

const DAY_MS = 86_400_000;
export const ATTENTION_STALE_AFTER_DAYS = 30;
export const ATTENTION_UNOWNED_ESCALATE_AFTER_DAYS = 7;
const DECISION_STALE_ELAPSED_RATIO = 0.8;
const FINGERPRINT_FOR_VIEWER = "me";
const FINGERPRINT_FOR_OTHER = "other";

export function toIso(value: Date | string | null | undefined): string {
  if (!value) return new Date(0).toISOString();
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function timestamp(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

export function itemId(sourceKind: AttentionSourceKind, dedupKey: string) {
  return `${sourceKind}:${dedupKey}`;
}

export function decisionVerbs(...verbs: AttentionDecisionVerb[]): AttentionDecisionVerb[] {
  return verbs;
}

/** A 1:1 chat opens on its chat route, a task on its task page (PAP-15194). */
export function issueHref(prefix: string, issue: Pick<IssueSubjectRow, "id" | "identifier" | "conversationAgentId" | "conversationProjectId">) {
  if (issue.conversationAgentId && issue.conversationProjectId) {
    return `/${prefix}/projects/${issue.conversationProjectId}?chat=${issue.conversationAgentId}`;
  }
  if (issue.conversationAgentId) return `/${prefix}/chats/${issue.conversationAgentId}`;
  return `/${prefix}/issues/${issue.identifier ?? issue.id}`;
}

/**
 * The task a card belongs to. A chat card links to its spot in the chat
 * (`anchor`, e.g. `interaction-<id>`) and names the chat's agent, which the
 * page hydration fills in as `conversationAgentName`.
 */
export function issueSubject(prefix: string, issue: IssueSubjectRow, chatAnchor?: string | null): AttentionSubject {
  const chatAgentId = issue.conversationAgentId ?? null;
  return {
    kind: "issue",
    id: issue.id,
    companyId: issue.companyId,
    title: issue.title,
    identifier: issue.identifier,
    status: issue.status,
    href: `${issueHref(prefix, issue)}${chatAgentId && chatAnchor ? `#${chatAnchor}` : ""}`,
    metadata: {
      priority: issue.priority,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
      ...(issue.reviewPolicy !== undefined ? { reviewPolicy: issue.reviewPolicy } : {}),
      ...(chatAgentId ? { conversationAgentId: chatAgentId, conversationAgentName: null } : {}),
    },
  };
}

export function issueContext(issue: IssueSummaryRow | IssueSubjectRow | null | undefined) {
  const summary = issue && "project" in issue ? issue : null;
  return {
    project: summary?.project ?? null,
    workspace: summary?.workspace ?? null,
  };
}

export function readMetadataAgentId(item: AttentionItem) {
  const metadata = item.subject.metadata;
  const value = metadata?.originAgentId ?? metadata?.createdByAgentId ?? metadata?.requestedByAgentId
    ?? metadata?.agentId ?? (item.subject.kind === "agent" ? item.subject.id : null);
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function readMetadataRequesterUserId(item: AttentionItem) {
  const metadata = item.subject.metadata;
  const value = metadata?.requestedByUserId ?? metadata?.createdByUserId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function attentionCloseModes(
  sourceKind: AttentionSourceKind,
  subject: Pick<AttentionSubject, "metadata">,
): AttentionCloseMode[] {
  if (sourceKind === "productivity_review") return [];
  const withdrawable = sourceKind === "issue_thread_interaction"
    || sourceKind === "decision"
    || (sourceKind === "approval" && subject.metadata?.type !== "hire_agent");
  return withdrawable ? ["withdraw", "archive", "snooze"] : ["archive", "snooze"];
}

export function createItem(input: CreateAttentionItemInput): AttentionItem {
  return {
    ...input,
    id: itemId(input.sourceKind, input.dedupKey),
    dismissalKey: `attention:${input.dedupKey}`,
    dismissal: null,
    audience: { kind: "pool", userId: null, reason: "none" },
    stale: null,
    required: false,
    changeFingerprint: "",
    closeModes: attentionCloseModes(input.sourceKind, input.subject),
    obligationKey: null,
    obligationLeadId: null,
    project: input.project ?? null,
    workspace: input.workspace ?? null,
    expiresAt: input.expiresAt ?? null,
    ruleKey: input.ruleKey ?? null,
    originAgentName: input.originAgentName ?? null,
    requester: null,
    queues: [],
    shelf: false,
    retentionDays: DEFAULT_DECISION_SHELF_DAYS,
    keep: false,
    archivedAt: null,
    retentionVersion: 0,
    decideBy: null,
    decideByAttribution: null,
    snoozedUntil: null,
    detail: input.detail ?? null,
    trainingExampleId: null,
    resolverAudience: input.resolverAudience ?? null,
    rank: 0,
  };
}

export function compareAttentionItems(left: AttentionItem, right: AttentionItem) {
  const timeDiff = timestamp(right.activityAt) - timestamp(left.activityAt);
  if (timeDiff !== 0) return timeDiff;
  const severityDiff = SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity];
  if (severityDiff !== 0) return severityDiff;
  const sourceDiff = SOURCE_RANK[left.sourceKind] - SOURCE_RANK[right.sourceKind];
  if (sourceDiff !== 0) return sourceDiff;
  return left.dedupKey.localeCompare(right.dedupKey);
}

export function interactionLabel(kind: string) {
  switch (kind) {
    case "request_confirmation":
      return "Confirmation requested";
    case "request_checkbox_confirmation":
      return "Selection confirmation requested";
    case "ask_user_questions":
      return "Questions need answers";
    case "suggest_tasks":
      return "Suggested tasks need a decision";
    case "request_item_verdicts":
      return "Item verdicts need a decision";
    case "request_decision_view":
      return "Interactive review needs a decision";
    default:
      return "Interaction needs a decision";
  }
}

export function interactionVerbs(kind: string, payload: Record<string, unknown>) {
  if (kind === "ask_user_questions") {
    return decisionVerbs({
      id: "respond",
      label: "Respond",
      description: "Submit answers to the pending questions.",
    });
  }
  if (kind === "request_decision_view") {
    const submitLabel = typeof payload.submitLabel === "string" && payload.submitLabel.trim()
      ? payload.submitLabel.trim()
      : "Submit decision";
    return decisionVerbs({
      id: "decision",
      label: submitLabel,
      description: "Submit your structured decision from the interactive review.",
    });
  }
  if (kind === "request_confirmation") {
    const acceptLabel = typeof payload.acceptLabel === "string" && payload.acceptLabel.trim()
      ? payload.acceptLabel.trim()
      : "Confirm";
    const rejectLabel = typeof payload.rejectLabel === "string" && payload.rejectLabel.trim()
      ? payload.rejectLabel.trim()
      : "Decline";
    return decisionVerbs(
      {
        id: "accept",
        label: acceptLabel,
        description: "Accept the pending confirmation.",
      },
      {
        id: "reject",
        label: rejectLabel,
        description: "Decline the pending confirmation.",
      },
    );
  }
  return decisionVerbs(
    {
      id: "accept",
      label: "Accept",
      description: "Accept the pending interaction.",
    },
    {
      id: "reject",
      label: "Reject",
      description: "Reject the pending interaction and provide a reason when required.",
    },
  );
}

export function interactionRequestKind(kind: string, payload: Record<string, unknown>): AttentionRequestKind | null {
  const has = (key: string) => Object.keys(readRecord(payload[key])).length > 0;
  if (kind === "connection_intent") return has("accessRequest") ? "access" : "connection";
  if (kind !== "request_confirmation") return null;
  if (has("toolAction")) return "tool_action";
  if (has("secretProposal")) return "secret";
  if (has("connectionAuthorization")) return "connection";
  const target = readRecord(payload.target);
  if (target.type === "issue_attachment" || (target.type === "issue_document" && target.key !== "plan")) {
    return "deliverable";
  }
  return null;
}

export function interactionResolverAudience(
  row: {
    addresseeAgentId: string | null;
    addresseeUserId?: string | null;
    createdByAgentId: string | null;
    requestedResolverPolicy: string;
    effectiveResolverPolicy: string;
    resolverPolicyProvenance: string | null;
    effectiveResolverPolicySource: string | null;
  },
  agentName: (agentId: string) => string | null,
): AttentionResolverAudience {
  const provenance = (row.resolverPolicyProvenance
    ?? (row.requestedResolverPolicy === "board_only" || row.requestedResolverPolicy === "board_or_agents"
      ? "legacy_inherited_restriction"
      : "inherited")) as IssueThreadInteractionResolverPolicyProvenance;
  return {
    requestedResolverPolicy: canonicalizeStoredResolverPolicy(row.requestedResolverPolicy, provenance),
    effectiveResolverPolicy: canonicalizeStoredResolverPolicy(row.effectiveResolverPolicy, provenance),
    effectiveResolverPolicySource:
      (row.effectiveResolverPolicySource ?? "requested") as IssueThreadInteractionEffectiveResolverPolicySource,
    resolverPolicyProvenance: provenance,
    addresseeAgentId: row.addresseeAgentId,
    addresseeUserId: row.addresseeUserId ?? null,
    addresseeName: row.addresseeAgentId ? agentName(row.addresseeAgentId) : null,
    createdByAgentId: row.createdByAgentId,
    createdByAgentName: row.createdByAgentId ? agentName(row.createdByAgentId) : null,
  };
}

export function buildInteractionItem(params: {
  companyId: string;
  prefix: string;
  interaction: InteractionLaneRow;
  issue: IssueSummaryRow | IssueSubjectRow;
  payload: Record<string, unknown>;
  companyAgentMap: ReadonlyMap<string, { name: string }>;
}): AttentionItem {
  const { companyId, prefix, interaction, issue, payload, companyAgentMap } = params;
  const isPlanTarget = interaction.kind === "request_confirmation" && isPlanDocumentTarget(payload);
  return createItem({
    companyId,
    sourceKind: "issue_thread_interaction",
    subject: {
      kind: "interaction",
      id: interaction.id,
      companyId,
      title: isPlanTarget ? `Plan approval - ${issue.title}` : interaction.title ?? interaction.summary ?? interactionLabel(interaction.kind),
      identifier: null,
      status: interaction.status,
      href: `${issueHref(prefix, issue)}#interaction-${interaction.id}`,
      metadata: {
        kind: interaction.kind,
        issueId: interaction.issueId,
        createdByAgentId: interaction.createdByAgentId,
        createdByUserId: interaction.createdByUserId,
        isPlanTarget,
        targetDocumentKey: isPlanTarget ? "plan" : null,
        requestKind: interactionRequestKind(interaction.kind, payload),
      },
    },
    whyNow: `${interactionLabel(interaction.kind)} on an issue thread.`,
    decisionVerbs: interactionVerbs(interaction.kind, payload),
    inlineResolvable: true,
    entryRule: "issue_thread_interactions.status = 'pending'",
    exitRule: "Interaction resolves, expires, fails, or is cancelled.",
    dedupKey: `interaction:${interaction.id}`,
    severity: "medium",
    activityAt: toIso(interaction.updatedAt),
    createdAt: toIso(interaction.createdAt),
    updatedAt: toIso(interaction.updatedAt),
    relatedIssue: issueSubject(prefix, issue, `interaction-${interaction.id}`),
    ...issueContext(issue),
    detail: null,
    resolverAudience: interactionResolverAudience(
      interaction,
      (agentId) => companyAgentMap.get(agentId)?.name ?? null,
    ),
  });
}

function escalationOwnerAudience(
  ctx: IssueAudienceContext | null,
  companyConfig: AttentionAudienceCompanyConfig,
): AttentionAudience | null {
  if (ctx?.projectOwnerUserId) return { kind: "user", userId: ctx.projectOwnerUserId, reason: "project_owner" };
  if (companyConfig.defaultDecisionOwnerUserId) {
    return { kind: "user", userId: companyConfig.defaultDecisionOwnerUserId, reason: "escalation_owner" };
  }
  return null;
}

export function resolveAttentionAudience(
  input: AttentionAudienceInput,
  ctx: IssueAudienceContext | null,
  companyConfig: AttentionAudienceCompanyConfig = {},
): AttentionAudience {
  if (input.companyScoped) {
    if (input.escalatesToBudgetOwner && companyConfig.budgetOwnerUserId) {
      return { kind: "user", userId: companyConfig.budgetOwnerUserId, reason: "budget_owner", alsoInCompany: true };
    }
    return { kind: "company", userId: null, reason: "none" };
  }
  if (input.addresseeUserId) return { kind: "user", userId: input.addresseeUserId, reason: "addressee" };
  if (input.requestedByUserId) return { kind: "user", userId: input.requestedByUserId, reason: "requester" };
  if (input.ownerUserId) return { kind: "user", userId: input.ownerUserId, reason: "assignee" };
  if (ctx?.conversationUserId) return { kind: "user", userId: ctx.conversationUserId, reason: "conversation" };
  if (input.reviewParticipantUserId) return { kind: "user", userId: input.reviewParticipantUserId, reason: "reviewer" };
  if (ctx?.assigneeUserId) return { kind: "user", userId: ctx.assigneeUserId, reason: "assignee" };
  if (ctx?.instigatorUserId) return { kind: "user", userId: ctx.instigatorUserId, reason: "instigator" };
  if (ctx?.chatHandoffUserId) return { kind: "user", userId: ctx.chatHandoffUserId, reason: "chat_handoff" };
  const escalation = escalationOwnerAudience(ctx, companyConfig);
  if (escalation) return escalation;
  return { kind: "pool", userId: null, reason: "none" };
}

export function audienceMatchesView(
  audience: AttentionAudience,
  view: Exclude<AttentionFeedView, "waiting">,
  userId: string | null | undefined,
): boolean {
  switch (view) {
    case "all":
    case "archived":
      return true;
    case "mine":
      return audience.kind === "user" && audience.userId != null && audience.userId === userId;
    case "unassigned":
      return audience.kind === "pool";
    case "company":
      return audience.kind === "company" || audience.alsoInCompany === true;
  }
}

export function attentionChangeFingerprint(input: {
  sourceKind: AttentionSourceKind;
  content: unknown;
  forViewer: boolean;
}): string {
  const hash = normalizedContentHash({ v: 1, sourceKind: input.sourceKind, content: input.content ?? null })
    .slice("sha256:".length, "sha256:".length + 32);
  return `${hash}.${input.forViewer ? FINGERPRINT_FOR_VIEWER : FINGERPRINT_FOR_OTHER}`;
}

export function dismissalCoversChange(stored: string | null | undefined, current: string): boolean | null {
  if (!stored) return null;
  const [storedHash, storedTarget] = stored.split(".");
  const [currentHash, currentTarget] = current.split(".");
  if (storedHash !== currentHash) return false;
  return !(currentTarget === FINGERPRINT_FOR_VIEWER && storedTarget !== FINGERPRINT_FOR_VIEWER);
}

export function activeDismissalState(
  dismissals: ReadonlyMap<string, DismissalState>,
  item: Pick<AttentionItem, "dismissalKey" | "activityAt" | "changeFingerprint">,
  now: number,
) {
  const dismissal = dismissals.get(item.dismissalKey);
  if (!dismissal) return null;
  const dismissedAt = toIso(dismissal.dismissedAt);
  const snoozedUntil = dismissal.snoozedUntil ? toIso(dismissal.snoozedUntil) : null;
  const covered = dismissalCoversChange(dismissal.fingerprint, item.changeFingerprint);
  const isActive = dismissal.kind === "snooze"
    ? dismissal.snoozedUntil != null && timestamp(dismissal.snoozedUntil) > now && covered !== false
    : covered ?? timestamp(dismissal.dismissedAt) >= timestamp(item.activityAt);
  return {
    kind: dismissal.kind,
    dismissedAt,
    snoozedUntil,
    isActive,
  };
}

export function resolveAttentionStale(input: {
  sourceKind: AttentionSourceKind;
  issueStatus: string | null | undefined;
  since: Date | string;
  createdAt: Date | string;
  expiresAt?: Date | string | null;
  audience: AttentionAudience;
  now: number;
}): AttentionStale | null {
  if (input.issueStatus === "done" || input.issueStatus === "cancelled") return { reason: "issue_closed" };
  if (input.sourceKind === "decision" && input.expiresAt) {
    const created = timestamp(input.createdAt);
    const window = timestamp(input.expiresAt) - created;
    if (window > 0 && input.now - created >= window * DECISION_STALE_ELAPSED_RATIO) {
      return { reason: "decision_expiring" };
    }
  }
  const age = input.now - timestamp(input.since);
  if (age >= ATTENTION_STALE_AFTER_DAYS * DAY_MS) return { reason: "aged" };
  if (input.audience.kind === "pool" && age >= ATTENTION_UNOWNED_ESCALATE_AFTER_DAYS * DAY_MS) {
    return { reason: "unowned" };
  }
  return null;
}

export function escalateStaleAudience(input: {
  audience: AttentionAudience;
  since: Date | string;
  required: boolean;
  now: number;
  companyConfig?: AttentionAudienceCompanyConfig;
  ctx?: IssueAudienceContext | null;
}): AttentionAudience {
  const age = input.now - timestamp(input.since);
  if (input.audience.kind === "pool" && age >= ATTENTION_UNOWNED_ESCALATE_AFTER_DAYS * DAY_MS) {
    return { kind: "company", userId: null, reason: "none" };
  }
  if (input.required && input.audience.kind === "user" && age >= ATTENTION_STALE_AFTER_DAYS * DAY_MS) {
    return escalationOwnerAudience(input.ctx ?? null, input.companyConfig ?? {})
      ?? { kind: "company", userId: null, reason: "none" };
  }
  return input.audience;
}

export function resolveAttentionItemAudienceState(params: {
  item: AttentionItem;
  input: AttentionAudienceInput;
  ctx: IssueAudienceContext | null;
  change: Pick<AttentionChangeBasis, "since" | "required">;
  audienceConfig: AttentionAudienceCompanyConfig;
  userId: string | null | undefined;
  summaryOnly: boolean;
  now: number;
}): boolean {
  const { item, input, ctx, change, audienceConfig, userId, now } = params;
  const audience = resolveAttentionAudience(input, ctx, audienceConfig);
  item.stale = resolveAttentionStale({
    sourceKind: item.sourceKind,
    issueStatus: ctx?.issueStatus ?? input.issueStatus ?? item.relatedIssue?.status
      ?? (item.subject.kind === "issue" ? item.subject.status : null),
    since: change.since,
    createdAt: item.createdAt,
    expiresAt: item.expiresAt,
    audience,
    now,
  });
  item.required = change.required === true;
  item.audience = escalateStaleAudience({
    audience,
    since: change.since,
    required: item.required,
    now,
    companyConfig: audienceConfig,
    ctx,
  });
  if (
    input.addresseeUserId
    && input.addresseeUserId !== userId
    && item.audience.kind === "user"
    && item.audience.userId !== userId
  ) {
    return false;
  }
  return true;
}

export function applyAttentionItemDismissalState(params: {
  item: AttentionItem;
  content: unknown;
  userId: string | null | undefined;
  dismissals: ReadonlyMap<string, DismissalState>;
  now: number;
}): void {
  const { item, content, userId, dismissals, now } = params;
  item.changeFingerprint = attentionChangeFingerprint({
    sourceKind: item.providerLimit ? "recovery_action" : item.sourceKind,
    content: item.providerLimit ? { needsRetry: item.providerLimit.state === "needs_retry" } : content,
    forViewer: item.audience.kind === "user" && item.audience.userId != null && item.audience.userId === userId,
  });
  item.dismissal = activeDismissalState(dismissals, item, now);
}
