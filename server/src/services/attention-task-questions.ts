import { and, eq, isNotNull, type SQL } from "drizzle-orm";
import { decisionRetention, decisionTriage, type Db } from "@paperclipai/db";
import type { AttentionItem } from "@paperclipai/shared";
import { evaluateAgentInvokability } from "./agent-invokability.js";
import {
  issueSummaryMap,
  materializeAndReadQueueAndTriage,
  type DeferredIssueContext,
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
} from "./attention-item-model.js";
import {
  EMPTY_DISMISSAL_MAP,
  applyAttentionPresentationBundle,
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
  groupedSourcePredicate,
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
    ? issueSummaryMap(readDb, companyId, candidateIssueIds, options.precomputedReadCondition, true, true, [])
    : readConditionPromise.then((readCondition) =>
        issueSummaryMap(readDb, companyId, candidateIssueIds, readCondition, true, true, []),
      );
  const summaryStubs = feedInteractionRows.map((row) => ({
    sourceKind: "issue_thread_interaction" as const,
    subject: { id: row.id },
  }) as AttentionItem);
  const retentionPredicate = groupedSourcePredicate(
    decisionRetention.sourceKind,
    decisionRetention.sourceId,
    summaryStubs,
  );
  const triagePredicate = groupedSourcePredicate(
    decisionTriage.sourceKind,
    decisionTriage.sourceId,
    summaryStubs,
  );

  const companyAgentRowsPromise = needsCompanyAgents
    ? loadCompanyAgents(readDb, companyId)
    : Promise.resolve([]);
  // Start audience context lookup as soon as readable issues and agent
  // invokability are known, overlapping with company config, dismissals,
  // retention, and triage while never passing unreadable issue IDs.
  const readableContextPromise = Promise.all([fetchedIssuesPromise, companyAgentRowsPromise]).then(
    async ([fetchedIssues, companyAgentRows]) => {
      const companyAgentMap = new Map(companyAgentRows.map((agent) => [agent.id, agent]));
      const invokabilityCache = new Map<string, boolean>();
      const isAgentInvokable = (agentId: string) => {
        const cached = invokabilityCache.get(agentId);
        if (cached !== undefined) return cached;
        const result = evaluateAgentInvokability(companyAgentMap.get(agentId), companyAgentRows).invokable;
        invokabilityCache.set(agentId, result);
        return result;
      };
      const readableInteractionRows = feedInteractionRows.filter(
        (row) =>
          (row.addresseeAgentId === null || !isAgentInvokable(row.addresseeAgentId))
          && fetchedIssues.has(row.issueId),
      );
      if (readableInteractionRows.length === 0) {
        return {
          fetchedIssues,
          companyAgentMap,
          readableInteractionRows,
          audienceContext: new Map<string, IssueAudienceContext>(),
        };
      }
      const readableIssueIds = [...new Set(readableInteractionRows.map((row) => row.issueId))];
      const audienceContext = await deps.resolveIssueAudienceContextMap(readDb, companyId, readableIssueIds);
      return { fetchedIssues, companyAgentMap, readableInteractionRows, audienceContext };
    },
  );

  const [
    readCondition,
    companyConfig,
    dismissals,
    readableContext,
    archivedRows,
    allTriageRows,
  ] = await Promise.all([
    readConditionPromise,
    deps.loadCompanyAttentionConfig(readDb, companyId),
    deps.dismissalByKey(readDb, companyId, options.userId),
    readableContextPromise,
    retentionPredicate
      ? readDb
          .select({
            sourceKind: decisionRetention.sourceKind,
            sourceId: decisionRetention.sourceId,
            archivedAt: decisionRetention.archivedAt,
          })
          .from(decisionRetention)
          .where(and(
            eq(decisionRetention.companyId, companyId),
            isNotNull(decisionRetention.archivedAt),
            retentionPredicate,
          ))
      : Promise.resolve([]),
    triagePredicate
      ? readDb
          .select()
          .from(decisionTriage)
          .where(and(eq(decisionTriage.companyId, companyId), triagePredicate))
      : Promise.resolve([]),
  ]);

  const { fetchedIssues, companyAgentMap, readableInteractionRows, audienceContext } = readableContext;
  if (readableInteractionRows.length === 0) return [];

  const archivedAtByKey = new Map<string, string>();
  for (const row of archivedRows) {
    if (row.archivedAt) {
      archivedAtByKey.set(`${row.sourceKind}:${row.sourceId}`, row.archivedAt.toISOString());
    }
  }
  const triageByKey = new Map<string, typeof decisionTriage.$inferSelect>();
  for (const row of allTriageRows) {
    triageByKey.set(`${row.sourceKind}:${row.sourceId}`, row);
  }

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

  const activeItems = viewMatchedItems
    .map((item) => {
      const key = `${item.sourceKind}:${item.subject.id}`;
      const archivedAt = archivedAtByKey.get(key) ?? null;
      const triage = triageByKey.get(key);
      const snoozedUntil = triage?.snoozedUntil ? triage.snoozedUntil.toISOString() : null;
      if (archivedAt === null && snoozedUntil === null) return item;
      return { ...item, archivedAt, snoozedUntil };
    })
    .filter((item) => isVisibleAttentionQuestion(item, now));
  if (activeItems.length === 0) return [];

  activeItems.sort(compareAttentionItems);

  const activeTriageRows: Array<typeof decisionTriage.$inferSelect> = [];
  const extraAgentIds: string[] = [];
  for (const item of activeItems) {
    const triage = triageByKey.get(`${item.sourceKind}:${item.subject.id}`);
    if (triage) {
      activeTriageRows.push(triage);
      if (triage.setByAgentId) extraAgentIds.push(triage.setByAgentId);
    }
  }
  const preloadedContextByIssueId = new Map<string, DeferredIssueContext>();
  for (const [issueId, issue] of fetchedIssues) {
    preloadedContextByIssueId.set(issueId, {
      companyId: issue.companyId,
      status: issue.status,
      executionWorkspaceId: issue.executionWorkspaceId ?? null,
      project: issue.project,
      workspace: issue.workspace,
    });
  }

  const [{ queueRows, triageRows }, retentionBySource, presentationBundle] = await Promise.all([
    materializeAndReadQueueAndTriage(db, readDb, companyId, activeItems, {
      preloadedTriageRows: activeTriageRows,
    }),
    decisionRetentionService(readDb).syncItems(companyId, activeItems),
    loadAttentionPresentationBundle({
      readDb,
      companyId,
      items: activeItems,
      userId: options.userId,
      actor: options.actor,
      readCondition,
      companyAgentMap,
      contextIssueIdByDedupKey,
      imageIssueIdByDedupKey,
      interactionDetailMetaByDedupKey,
      blockedOwnerByDedupKey: new Map(),
      readMetadataAgentId,
      preloadedContextByIssueId,
      extraAgentIds,
    }),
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
