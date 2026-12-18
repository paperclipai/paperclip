import type { SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { decisionTriage } from "@paperclipai/db";
import type { AttentionItem } from "@paperclipai/shared";
import { evaluateAgentInvokability } from "./agent-invokability.js";
import {
  issueSummaryMap,
  materializeAndReadQueueAndTriage,
  type QueueMembershipRow,
} from "./attention-feed-presentation.js";
import {
  applyAttentionItemDismissalState,
  buildInteractionItem,
  compareAttentionItems,
  readMetadataAgentId,
  readMetadataRequesterUserId,
  resolveAttentionItemAudienceState,
  timestamp,
  type DismissalState,
  type IssueAudienceContext,
} from "./attention-interaction-items.js";
import {
  EMPTY_DISMISSAL_MAP,
  applyAttentionPresentationBundle,
  applySummaryEnrichmentFlags,
  loadAttentionPresentationBundle,
  type InteractionDetailMeta,
} from "./attention-post-hydration.js";
import { createAttentionReadTiming } from "./attention-read-timing.js";
import {
  loadCompanyAgents,
  loadInteractionLane,
  readRecord,
} from "./attention-source-lanes.js";
import {
  ATTENTION_READ_CONCURRENCY,
  createStatementLimitedDb,
  enrichAttentionItemsForSummary,
} from "./attention-summary-enrichment.js";
import { issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import { decisionRetentionService, type DecisionRetentionState } from "./decision-retention.js";
import { canonicalizeStoredResolverPolicy } from "./issue-thread-interaction-resolution.js";

export type TaskQuestionAttentionDeps = {
  loadCompanyAttentionConfig: (db: Db, companyId: string) => Promise<{
    prefix: string;
    defaultDecisionOwnerUserId: string | null;
    budgetOwnerUserId: string | null;
  }>;
  dismissalByKey: (db: Db, companyId: string, userId: string | null | undefined) => Promise<Map<string, DismissalState>>;
  resolveIssueAudienceContextMap: (
    db: Db,
    companyId: string,
    startIssueIds: Array<string | null | undefined>,
  ) => Promise<Map<string, IssueAudienceContext>>;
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
};

function isVisibleAttentionQuestion(
  item: Pick<AttentionItem, "archivedAt" | "snoozedUntil">,
  now: number,
): boolean {
  if (Boolean(item.archivedAt)) return false;
  if (item.snoozedUntil && timestamp(item.snoozedUntil) > now) return false;
  return true;
}

export async function loadTaskQuestions(
  db: Db,
  companyId: string,
  issueIds: readonly string[],
  options: { actor: AuthorizationActor; userId: string; precomputedReadCondition?: SQL<boolean> },
  now: number,
  deps: TaskQuestionAttentionDeps,
): Promise<AttentionItem[]> {
  if (issueIds.length === 0) return [];

  const readDb = createStatementLimitedDb(db, ATTENTION_READ_CONCURRENCY);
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

  const [readCondition, companyConfig, dismissals, companyAgentRows, fetchedIssues, summaryEnriched] = await Promise.all([
    readConditionPromise,
    deps.loadCompanyAttentionConfig(readDb, companyId),
    deps.dismissalByKey(readDb, companyId, options.userId),
    needsCompanyAgents ? loadCompanyAgents(readDb, companyId) : Promise.resolve([]),
    fetchedIssuesPromise,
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
  const readableInteractionRows = feedInteractionRows.filter((row) =>
    (row.addresseeAgentId === null || !isAgentInvokable(row.addresseeAgentId))
    && fetchedIssues.has(row.issueId),
  );
  if (readableInteractionRows.length === 0) return [];

  const readableIssueIds = [...new Set(readableInteractionRows.map((row) => row.issueId))];
  const audienceContext = await deps.resolveIssueAudienceContextMap(readDb, companyId, readableIssueIds);

  const audienceConfig = {
    defaultDecisionOwnerUserId: companyConfig.defaultDecisionOwnerUserId,
    budgetOwnerUserId: companyConfig.budgetOwnerUserId,
  };
  const contextIssueIdByDedupKey = new Map<string, string>();
  const imageIssueIdByDedupKey = new Map<string, string>();
  const interactionDetailMetaByDedupKey = new Map<string, InteractionDetailMeta>();
  const viewMatchedItems: AttentionItem[] = [];

  for (const interaction of readableInteractionRows) {
    const issue = fetchedIssues.get(interaction.issueId);
    if (!issue) continue;
    const payload = readRecord(interaction.payload);
    const item = buildInteractionItem({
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
    });
    if (!keepForViewer) continue;
    applyAttentionItemDismissalState({
      item,
      content: interaction.changeContent,
      userId: options.userId,
      dismissals,
      now,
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
    isVisibleAttentionQuestion(item, now),
  );
  if (activeItems.length === 0) return [];

  activeItems.sort(compareAttentionItems);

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
  const visibleItems = enrichedCandidates.filter((item) => isVisibleAttentionQuestion(item, now));
  if (visibleItems.length === 0) return [];

  const items = visibleItems
    .sort(compareAttentionItems)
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
    readMetadataAgentId,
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
    readMetadataAgentId,
    readMetadataRequesterUserId,
  });

  return items;
}
