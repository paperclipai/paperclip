import type { SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { decisionTriage } from "@paperclipai/db";
import type {
  AttentionAudience,
  AttentionDecisionVerb,
  AttentionItem,
  AttentionRequestKind,
  AttentionResolverAudience,
  AttentionSourceKind,
  AttentionStale,
  IssueThreadInteractionEffectiveResolverPolicySource,
  IssueThreadInteractionResolverPolicyProvenance,
} from "@paperclipai/shared";
import { evaluateAgentInvokability } from "./agent-invokability.js";
import {
  issueSummaryMap,
  materializeAndReadQueueAndTriage,
  type IssueSubjectRow,
  type IssueSummaryRow,
  type QueueMembershipRow,
} from "./attention-feed-presentation.js";
import {
  EMPTY_DISMISSAL_MAP,
  applyAttentionPresentationBundle,
  applySummaryEnrichmentFlags,
  loadAttentionPresentationBundle,
  type InteractionDetailMeta,
} from "./attention-post-hydration.js";
import { createAttentionReadTiming } from "./attention-read-timing.js";
import { enrichAttentionItemsForSummary } from "./attention-summary-enrichment.js";
import {
  loadCompanyAgents,
  loadInteractionLane,
  readRecord,
  type InteractionLaneRow,
} from "./attention-source-lanes.js";
import { issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import { decisionRetentionService, type DecisionRetentionState } from "./decision-retention.js";
import { canonicalizeStoredResolverPolicy } from "./issue-thread-interaction-resolution.js";

function decisionVerbs(...verbs: AttentionDecisionVerb[]): AttentionDecisionVerb[] {
  return verbs;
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

export type TaskQuestionAttentionDeps<TDismissal, TAudienceCtx> = {
  createReadDb: (db: Db) => Db;
  loadCompanyAttentionConfig: (db: Db, companyId: string) => Promise<{
    prefix: string;
    defaultDecisionOwnerUserId: string | null;
    budgetOwnerUserId: string | null;
  }>;
  dismissalByKey: (db: Db, companyId: string, userId: string | null | undefined) => Promise<Map<string, TDismissal>>;
  resolveIssueAudienceContextMap: (
    db: Db,
    companyId: string,
    startIssueIds: Array<string | null | undefined>,
  ) => Promise<Map<string, TAudienceCtx>>;
  resolveAttentionAudience: (
    input: { issueId: string | null; addresseeUserId?: string | null },
    ctx: TAudienceCtx | null,
    companyConfig: { defaultDecisionOwnerUserId?: string | null; budgetOwnerUserId?: string | null },
  ) => AttentionAudience;
  resolveAttentionStale: (input: {
    sourceKind: AttentionSourceKind;
    issueStatus: string | null | undefined;
    since: Date | string;
    createdAt: Date | string;
    expiresAt?: Date | string | null;
    audience: AttentionAudience;
    now: number;
  }) => AttentionStale | null;
  escalateStaleAudience: (input: {
    audience: AttentionAudience;
    since: Date | string;
    required: boolean;
    now: number;
    companyConfig?: { defaultDecisionOwnerUserId?: string | null; budgetOwnerUserId?: string | null };
    ctx?: TAudienceCtx | null;
  }) => AttentionAudience;
  attentionChangeFingerprint: (input: {
    sourceKind: AttentionSourceKind;
    content: unknown;
    forViewer: boolean;
  }) => string;
  activeDismissalState: (
    dismissals: ReadonlyMap<string, TDismissal>,
    item: Pick<AttentionItem, "dismissalKey" | "activityAt" | "changeFingerprint">,
    now: number,
  ) => AttentionItem["dismissal"];
  compareAttentionItems: (left: AttentionItem, right: AttentionItem) => number;
  buildInteractionItem: (params: {
    companyId: string;
    prefix: string;
    interaction: InteractionLaneRow;
    issue: IssueSummaryRow | IssueSubjectRow;
    payload: Record<string, unknown>;
    companyAgentMap: ReadonlyMap<string, { name: string }>;
  }) => AttentionItem;
  enrichAttentionItems: (
    db: Db,
    companyId: string,
    items: AttentionItem[],
    now: number,
    preloaded: {
      queueRows: QueueMembershipRow[];
      triageRows: Array<typeof decisionTriage.$inferSelect>;
      retentionBySource?: Map<string, DecisionRetentionState>;
    },
  ) => Promise<AttentionItem[]>;
  interactionDetail: Parameters<typeof applyAttentionPresentationBundle>[0]["interactionDetail"];
  resolveBlockingIssue: Parameters<typeof applyAttentionPresentationBundle>[0]["resolveBlockingIssue"];
  issueImages: Parameters<typeof applyAttentionPresentationBundle>[0]["issueImages"];
  readMetadataAgentId: Parameters<typeof applyAttentionPresentationBundle>[0]["readMetadataAgentId"];
  readMetadataRequesterUserId: Parameters<typeof applyAttentionPresentationBundle>[0]["readMetadataRequesterUserId"];
  timestamp: (value: Date | string | null | undefined) => number;
};

export function resolveAttentionItemAudienceState<TAudienceInput extends { issueId: string | null; addresseeUserId?: string | null }, TAudienceCtx extends { issueStatus?: string | null }>(params: {
  item: AttentionItem;
  input: TAudienceInput;
  ctx: TAudienceCtx | null;
  change: { since: Date | string; required?: boolean };
  audienceConfig: { defaultDecisionOwnerUserId?: string | null; budgetOwnerUserId?: string | null };
  userId: string | null | undefined;
  summaryOnly: boolean;
  now: number;
  resolveAttentionAudience: (
    input: TAudienceInput,
    ctx: TAudienceCtx | null,
    companyConfig: { defaultDecisionOwnerUserId?: string | null; budgetOwnerUserId?: string | null },
  ) => AttentionAudience;
  resolveAttentionStale: (input: {
    sourceKind: AttentionSourceKind;
    issueStatus: string | null | undefined;
    since: Date | string;
    createdAt: Date | string;
    expiresAt?: Date | string | null;
    audience: AttentionAudience;
    now: number;
  }) => AttentionStale | null;
  escalateStaleAudience: (input: {
    audience: AttentionAudience;
    since: Date | string;
    required: boolean;
    now: number;
    companyConfig?: { defaultDecisionOwnerUserId?: string | null; budgetOwnerUserId?: string | null };
    ctx?: TAudienceCtx | null;
  }) => AttentionAudience;
}): boolean {
  const {
    item,
    input,
    ctx,
    change,
    audienceConfig,
    userId,
    summaryOnly,
    now,
    resolveAttentionAudience,
    resolveAttentionStale,
    escalateStaleAudience,
  } = params;
  const audience = resolveAttentionAudience(input, ctx, audienceConfig);
  item.stale = summaryOnly
    ? null
    : resolveAttentionStale({
        sourceKind: item.sourceKind,
        issueStatus: ctx?.issueStatus,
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

export function applyAttentionItemDismissalState<TDismissal>(params: {
  item: AttentionItem;
  content: unknown;
  userId: string | null | undefined;
  dismissals: ReadonlyMap<string, TDismissal>;
  now: number;
  attentionChangeFingerprint: (input: {
    sourceKind: AttentionSourceKind;
    content: unknown;
    forViewer: boolean;
  }) => string;
  activeDismissalState: (
    dismissals: ReadonlyMap<string, TDismissal>,
    item: Pick<AttentionItem, "dismissalKey" | "activityAt" | "changeFingerprint">,
    now: number,
  ) => AttentionItem["dismissal"];
}): void {
  const { item, content, userId, dismissals, now, attentionChangeFingerprint, activeDismissalState } = params;
  item.changeFingerprint = attentionChangeFingerprint({
    sourceKind: item.providerLimit ? "recovery_action" : item.sourceKind,
    content: item.providerLimit ? { needsRetry: item.providerLimit.state === "needs_retry" } : content,
    forViewer: item.audience.kind === "user" && item.audience.userId != null && item.audience.userId === userId,
  });
  item.dismissal = activeDismissalState(dismissals, item, now);
}

function isVisibleAttentionQuestion(
  item: Pick<AttentionItem, "archivedAt" | "snoozedUntil">,
  now: number,
  timestamp: (value: Date | string | null | undefined) => number,
): boolean {
  if (Boolean(item.archivedAt)) return false;
  if (item.snoozedUntil && timestamp(item.snoozedUntil) > now) return false;
  return true;
}

export async function loadTaskQuestions<TDismissal, TAudienceCtx extends { issueStatus?: string | null }>(
  db: Db,
  companyId: string,
  issueIds: readonly string[],
  options: { actor: AuthorizationActor; userId: string; precomputedReadCondition?: SQL<boolean> },
  now: number,
  deps: TaskQuestionAttentionDeps<TDismissal, TAudienceCtx>,
): Promise<AttentionItem[]> {
  if (issueIds.length === 0) return [];

  const readDb = deps.createReadDb(db);
  const timing = createAttentionReadTiming();
  const { feedInteractionRows } = await loadInteractionLane({
    readDb,
    companyId,
    summaryOnly: false,
    includeQueues: true,
    dismissals: EMPTY_DISMISSAL_MAP,
    questionIssueIds: issueIds,
    timing,
  });
  if (feedInteractionRows.length === 0) return [];

  const candidateIssueIds = [...new Set(feedInteractionRows.map((row) => row.issueId))];
  const needsCompanyAgents = feedInteractionRows.some((row) =>
    row.addresseeAgentId !== null
    || row.createdByAgentId !== null
    || canonicalizeStoredResolverPolicy(row.effectiveResolverPolicy, row.resolverPolicyProvenance) === "not_creator",
  );
  const readConditionPromise = options.precomputedReadCondition
    ? Promise.resolve(options.precomputedReadCondition)
    : issueReadSqlCondition(readDb, options.actor);
  const fetchedIssuesPromise = options.precomputedReadCondition
    ? issueSummaryMap(readDb, companyId, candidateIssueIds, options.precomputedReadCondition, true, false, [])
    : readConditionPromise.then((readCondition) =>
        issueSummaryMap(readDb, companyId, candidateIssueIds, readCondition, true, false, []),
      );

  const summaryStubs = feedInteractionRows.map((row) => ({
    sourceKind: "issue_thread_interaction" as const,
    subject: { id: row.id },
  }) as AttentionItem);

  const [readCondition, companyConfig, dismissals, companyAgentRows, fetchedIssues, audienceContext, summaryEnriched] = await Promise.all([
    readConditionPromise,
    deps.loadCompanyAttentionConfig(readDb, companyId),
    deps.dismissalByKey(readDb, companyId, options.userId),
    needsCompanyAgents ? loadCompanyAgents(readDb, companyId) : Promise.resolve([]),
    fetchedIssuesPromise,
    deps.resolveIssueAudienceContextMap(readDb, companyId, candidateIssueIds),
    enrichAttentionItemsForSummary(readDb, companyId, summaryStubs, now),
  ]);

  const companyAgentMap = new Map(companyAgentRows.map((agent) => [agent.id, agent]));
  const invokabilityCache = new Map<string, boolean>();
  const isAgentInvokable = (agentId: string) => {
    const cached = invokabilityCache.get(agentId);
    if (cached !== undefined) return cached;
    const result = evaluateAgentInvokability(companyAgentMap.get(agentId), companyAgentRows).invokable;
    invokabilityCache.set(agentId, result);
    return result;
  };
  const visibleInteractionRows = feedInteractionRows.filter((row) =>
    row.addresseeAgentId === null || !isAgentInvokable(row.addresseeAgentId),
  );
  if (visibleInteractionRows.length === 0) return [];

  const audienceConfig = {
    defaultDecisionOwnerUserId: companyConfig.defaultDecisionOwnerUserId,
    budgetOwnerUserId: companyConfig.budgetOwnerUserId,
  };
  const contextIssueIdByDedupKey = new Map<string, string>();
  const imageIssueIdByDedupKey = new Map<string, string>();
  const interactionDetailMetaByDedupKey = new Map<string, InteractionDetailMeta>();
  const viewMatchedItems: AttentionItem[] = [];

  for (const interaction of visibleInteractionRows) {
    const issue = fetchedIssues.get(interaction.issueId) ?? null;
    if (!issue) continue;
    const payload = readRecord(interaction.payload);
    const item = deps.buildInteractionItem({
      companyId,
      prefix: companyConfig.prefix,
      interaction,
      issue,
      payload,
      companyAgentMap,
    });
    const ctx = audienceContext.get(interaction.issueId) ?? null;
    const keepForViewer = resolveAttentionItemAudienceState({
      item,
      input: { issueId: interaction.issueId, addresseeUserId: interaction.addresseeUserId },
      ctx,
      change: { since: interaction.createdAt, required: interaction.required },
      audienceConfig,
      userId: options.userId,
      summaryOnly: false,
      now,
      resolveAttentionAudience: deps.resolveAttentionAudience,
      resolveAttentionStale: deps.resolveAttentionStale,
      escalateStaleAudience: deps.escalateStaleAudience,
    });
    if (!keepForViewer) continue;
    applyAttentionItemDismissalState({
      item,
      content: interaction.changeContent,
      userId: options.userId,
      dismissals,
      now,
      attentionChangeFingerprint: deps.attentionChangeFingerprint,
      activeDismissalState: deps.activeDismissalState,
    });
    if (item.dismissal?.isActive === true) continue;

    contextIssueIdByDedupKey.set(item.dedupKey, interaction.issueId);
    imageIssueIdByDedupKey.set(item.dedupKey, interaction.issueId);
    interactionDetailMetaByDedupKey.set(item.dedupKey, {
      kind: interaction.kind,
      payload,
      issueId: interaction.issueId,
      issue,
    });
    viewMatchedItems.push(item);
  }

  if (viewMatchedItems.length === 0) return [];

  const activeItems = applySummaryEnrichmentFlags(viewMatchedItems, summaryEnriched).filter((item) =>
    isVisibleAttentionQuestion(item, now, deps.timestamp),
  );
  if (activeItems.length === 0) return [];

  activeItems.sort(deps.compareAttentionItems);

  const [{ queueRows, triageRows }, retentionBySource] = await Promise.all([
    materializeAndReadQueueAndTriage(db, readDb, companyId, activeItems),
    decisionRetentionService(readDb).syncItems(companyId, activeItems),
  ]);
  const enrichedCandidates = await deps.enrichAttentionItems(
    readDb,
    companyId,
    activeItems,
    now,
    { queueRows, triageRows, retentionBySource },
  );
  const visibleItems = enrichedCandidates.filter((item) =>
    isVisibleAttentionQuestion(item, now, deps.timestamp),
  );
  if (visibleItems.length === 0) return [];

  const items = visibleItems
    .sort(deps.compareAttentionItems)
    .map((item, index) => ({ ...item, rank: index + 1 }));

  const presentationBundle = await loadAttentionPresentationBundle({
    readDb,
    companyId,
    items,
    userId: options.userId,
    actor: options.actor,
    readCondition,
    companyAgentMap,
    contextIssueIdByDedupKey,
    imageIssueIdByDedupKey,
    interactionDetailMetaByDedupKey,
    blockedOwnerByDedupKey: new Map(),
    readMetadataAgentId: deps.readMetadataAgentId,
  });
  applyAttentionPresentationBundle({
    items,
    bundle: presentationBundle,
    userId: options.userId,
    contextIssueIdByDedupKey,
    imageIssueIdByDedupKey,
    interactionDetailMetaByDedupKey,
    blockedOwnerByDedupKey: new Map(),
    interactionDetail: deps.interactionDetail,
    resolveBlockingIssue: deps.resolveBlockingIssue,
    issueImages: deps.issueImages,
    readMetadataAgentId: deps.readMetadataAgentId,
    readMetadataRequesterUserId: deps.readMetadataRequesterUserId,
  });

  return items;
}
