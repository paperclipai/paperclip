import { and, eq, sql, type SQL } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, decisionTrainingExamples } from "@paperclipai/db";
import type {
  AttentionDetailImage,
  AttentionHeldUpTask,
  AttentionItem,
  AttentionItemDetail,
  IssueThreadInteraction,
} from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import type { AuthorizationActor } from "./authorization.js";
import { isCloudSupportSession } from "./cloud-support-session.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import { presentReviewQuestion } from "./question-interaction-answers.js";
import { interactionsCarryingGoogleWorkspaceAction } from "./tool-access/connections/google-content-retention.js";
import {
  blockingIssueMap,
  issueImageMap,
  loadIssueContextByIds,
  planDocumentMap,
  type BlockingIssueSummary,
  type DeferredIssueContext,
  type IssueSubjectRow,
  type PlanDocumentSummary,
} from "./attention-feed-presentation.js";
import { isPlanDocumentTarget } from "./attention-source-lanes.js";

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TRANSFERRED_BY_CHUNK_SIZE = 200;
const PROVIDER_LIMIT_DISMISSAL_PREFIX = "attention:provider-limit:";


/** The agent of the 1:1 chat a card belongs to, when it belongs to one (PAP-15194). */
function chatAgentIdOf(item: AttentionItem): string | null {
  const value = item.relatedIssue?.metadata?.conversationAgentId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

export const EMPTY_DISMISSAL_MAP: ReadonlyMap<string, unknown> = new Map();

export function hasProviderLimitDismissalKey(dismissals: ReadonlyMap<string, unknown>): boolean {
  for (const key of dismissals.keys()) {
    if (key.startsWith(PROVIDER_LIMIT_DISMISSAL_PREFIX)) return true;
  }
  return false;
}

export function applySummaryEnrichmentFlags(
  items: AttentionItem[],
  summaryEnriched: readonly AttentionItem[],
): AttentionItem[] {
  if (items.length === 0 || summaryEnriched.length === 0) return items;
  let flagsByKey: Map<string, { archivedAt: string | null; snoozedUntil: string | null }> | null = null;
  for (const row of summaryEnriched) {
    if (row.archivedAt == null && row.snoozedUntil == null) continue;
    flagsByKey ??= new Map();
    flagsByKey.set(`${row.sourceKind}:${row.subject.id}`, {
      archivedAt: row.archivedAt ?? null,
      snoozedUntil: row.snoozedUntil ?? null,
    });
  }
  if (!flagsByKey) return items;
  const resolvedFlags = flagsByKey;
  return items.map((item) => {
    const flags = resolvedFlags.get(`${item.sourceKind}:${item.subject.id}`);
    if (!flags) return item;
    return {
      ...item,
      archivedAt: flags.archivedAt,
      snoozedUntil: flags.snoozedUntil,
    };
  });
}

export type InteractionDetailMeta = {
  kind: string;
  payload: Record<string, unknown>;
  issue: Pick<IssueSubjectRow, "title"> | null;
  issueId: string;
};

export type BlockedOwnerMeta = {
  id: string;
  identifier: string | null;
};

export type TransferredByEntry = {
  toUserId: string | null;
  byUserId: string | null;
  at: number;
};

export type AttentionHeldUpLoad = {
  tasks: Map<string, { directCount: number; tasks: AttentionHeldUpTask[] }>;
  totals: Map<string, number>;
};

const EMPTY_HELD_UP: AttentionHeldUpLoad = { tasks: new Map(), totals: new Map() };

export type AttentionPresentationBundle = {
  contextByIssueId: Map<string, DeferredIssueContext>;
  pageImageMap: Map<string, AttentionDetailImage[]>;
  pagePlanDocMap: Map<string, PlanDocumentSummary>;
  pageBlockingMap: Map<string, BlockingIssueSummary>;
  pageHeldUp: AttentionHeldUpLoad;
  agentNameById: Map<string, string>;
  exampleBySource: Map<string, string>;
  hasTrainable: boolean;
  pageInteractionById: Map<string, IssueThreadInteraction>;
  googleRestrictedInteractionIds: Set<string>;
  transferredBySourceId: Map<string, TransferredByEntry>;
};

function attentionItemIssueId(item: AttentionItem): string | null {
  if (item.relatedIssue) return item.relatedIssue.id;
  if (item.subject.kind === "issue") return item.subject.id;
  return null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function toTimestampMs(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

async function loadTransferredByMap(
  db: Db,
  companyId: string,
  items: readonly AttentionItem[],
): Promise<Map<string, TransferredByEntry>> {
  const addressed = items.filter(
    (item) =>
      item.sourceKind === "issue_thread_interaction" &&
      item.audience.kind === "user" &&
      item.audience.reason === "addressee" &&
      item.audience.userId,
  );
  const latest = new Map<string, TransferredByEntry>();
  if (addressed.length === 0) return latest;
  const issueIds = [...new Set(addressed.map(attentionItemIssueId).filter((id): id is string => Boolean(id)))];
  if (issueIds.length === 0) return latest;

  const chunks: string[][] = [];
  for (let i = 0; i < issueIds.length; i += TRANSFERRED_BY_CHUNK_SIZE) {
    chunks.push(issueIds.slice(i, i + TRANSFERRED_BY_CHUNK_SIZE));
  }
  const sourceIdExpr = sql<string | null>`(${activityLog.details} ->> 'sourceId')`;
  const chunkBatches = await Promise.all(
    chunks.map((chunk) =>
      db
        .selectDistinctOn([sourceIdExpr], {
          entityId: activityLog.entityId,
          actorId: activityLog.actorId,
          sourceId: sourceIdExpr,
          transferredToUserId: sql<string | null>`(${activityLog.details} ->> 'transferredToUserId')`,
          transferredByUserId: sql<string | null>`(${activityLog.details} ->> 'transferredByUserId')`,
          createdAt: activityLog.createdAt,
        })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, companyId),
            sql`${activityLog.entityType} = 'issue'`,
            sql`${activityLog.action} = 'attention.transferred'`,
            sql`${activityLog.entityId} = any(${sql.param(chunk)}::text[])`,
            sql`(${activityLog.details} ->> 'sourceId') is not null`,
          ),
        )
        .orderBy(sourceIdExpr, sql`${activityLog.createdAt} desc`),
    ),
  );
  for (const rows of chunkBatches) {
    for (const row of rows) {
      const sourceId = readNonEmptyString(row.sourceId);
      const at = toTimestampMs(row.createdAt);
      if (!sourceId || (latest.get(sourceId)?.at ?? -1) >= at) continue;
      latest.set(sourceId, {
        toUserId: readNonEmptyString(row.transferredToUserId),
        byUserId: readNonEmptyString(row.transferredByUserId) ?? row.actorId,
        at,
      });
    }
  }
  return latest;
}

export async function loadAttentionPresentationBundle(params: {
  readDb: Db;
  companyId: string;
  items: readonly AttentionItem[];
  userId?: string | null;
  actor?: AuthorizationActor;
  readCondition: SQL<boolean>;
  companyAgentMap: ReadonlyMap<string, { name: string }>;
  contextIssueIdByDedupKey: ReadonlyMap<string, string>;
  imageIssueIdByDedupKey: ReadonlyMap<string, string>;
  interactionDetailMetaByDedupKey: ReadonlyMap<string, InteractionDetailMeta>;
  blockedOwnerByDedupKey: ReadonlyMap<string, BlockedOwnerMeta>;
  readMetadataAgentId: (item: AttentionItem) => string | null;
  loadHeldUp?: (blockedIssueIds: string[]) => Promise<AttentionHeldUpLoad>;
  preloadedContextByIssueId?: Map<string, DeferredIssueContext>;
  extraAgentIds?: readonly string[];
}): Promise<AttentionPresentationBundle> {
  const {
    readDb,
    companyId,
    items,
    userId,
    actor,
    readCondition,
    companyAgentMap,
    contextIssueIdByDedupKey,
    imageIssueIdByDedupKey,
    interactionDetailMetaByDedupKey,
    blockedOwnerByDedupKey,
    readMetadataAgentId,
    loadHeldUp,
    preloadedContextByIssueId,
    extraAgentIds,
  } = params;

  const pageContextIssueIds: string[] = [];
  const pageImageIssueIds: string[] = [];
  const pagePlanDocIssueIds: string[] = [];
  const pageBlockedOwnerIssueIds: string[] = [];
  const pageAgentIds: string[] = [];
  const pageInteractionIds: string[] = [];
  const trainableApprovals: string[] = [];
  const trainableInteractions: string[] = [];

  for (const item of items) {
    const contextIssueId = contextIssueIdByDedupKey.get(item.dedupKey);
    if (contextIssueId) pageContextIssueIds.push(contextIssueId);
    const imageIssueId = imageIssueIdByDedupKey.get(item.dedupKey);
    if (imageIssueId) pageImageIssueIds.push(imageIssueId);
    const interactionMeta = interactionDetailMetaByDedupKey.get(item.dedupKey);
    if (
      interactionMeta &&
      interactionMeta.kind === "request_confirmation" &&
      isPlanDocumentTarget(interactionMeta.payload)
    ) {
      pagePlanDocIssueIds.push(interactionMeta.issueId);
    }
    const blockedOwner = blockedOwnerByDedupKey.get(item.dedupKey);
    if (blockedOwner) pageBlockedOwnerIssueIds.push(blockedOwner.id);
    const originAgentId = readMetadataAgentId(item);
    if (originAgentId) pageAgentIds.push(originAgentId);
    if (item.decideByAttribution?.agentId) pageAgentIds.push(item.decideByAttribution.agentId);
    const chatAgentId = chatAgentIdOf(item);
    if (chatAgentId) pageAgentIds.push(chatAgentId);
    if (item.sourceKind === "issue_thread_interaction") {
      pageInteractionIds.push(item.subject.id);
    }
    if (userId && UUID_RE.test(item.subject.id)) {
      if (item.sourceKind === "approval") {
        trainableApprovals.push(item.subject.id);
      } else if (item.sourceKind === "issue_thread_interaction") {
        trainableInteractions.push(item.subject.id);
      }
    }
  }

  const uniqueTrainableApprovals = [...new Set(trainableApprovals)];
  const uniqueTrainableInteractions = [...new Set(trainableInteractions)];
  const queryTrainingExamplesForKind = (
    sourceKind: "approval" | "interaction",
    sourceIds: readonly string[],
    targetUserId: string,
  ) =>
    readDb
      .select({
        id: decisionTrainingExamples.id,
        sourceKind: decisionTrainingExamples.sourceKind,
        sourceId: decisionTrainingExamples.sourceId,
      })
      .from(decisionTrainingExamples)
      .where(
        and(
          eq(decisionTrainingExamples.companyId, companyId),
          eq(decisionTrainingExamples.sourceKind, sourceKind),
          inUuidArray(decisionTrainingExamples.sourceId, sourceIds),
          eq(decisionTrainingExamples.createdByUserId, targetUserId),
        ),
      );
  const loadTrainingExamples = (): Promise<Array<{ id: string; sourceKind: string; sourceId: string }>> => {
    if (!userId) return Promise.resolve([]);
    if (uniqueTrainableApprovals.length > 0 && uniqueTrainableInteractions.length > 0) {
      return unionAll(
        queryTrainingExamplesForKind("approval", uniqueTrainableApprovals, userId),
        queryTrainingExamplesForKind("interaction", uniqueTrainableInteractions, userId),
      );
    }
    if (uniqueTrainableApprovals.length > 0) {
      return queryTrainingExamplesForKind("approval", uniqueTrainableApprovals, userId);
    }
    if (uniqueTrainableInteractions.length > 0) {
      return queryTrainingExamplesForKind("interaction", uniqueTrainableInteractions, userId);
    }
    return Promise.resolve([]);
  };

  const uniqueAgentIds = [...new Set([...pageAgentIds, ...(extraAgentIds ?? [])])];
  const preloadedAgentNames = new Map<string, string>();
  const missingAgentIds: string[] = [];
  for (const agentId of uniqueAgentIds) {
    const known = companyAgentMap.get(agentId);
    if (known) preloadedAgentNames.set(agentId, known.name);
    else missingAgentIds.push(agentId);
  }

  const supportSession = isCloudSupportSession(actor);
  const contextByIssueIdPromise = preloadedContextByIssueId
    ? Promise.resolve(preloadedContextByIssueId)
    : pageContextIssueIds.length > 0
      ? loadIssueContextByIds(readDb, companyId, pageContextIssueIds, readCondition, { alreadyReadChecked: true })
      : Promise.resolve(new Map<string, DeferredIssueContext>());

  const [
    contextByIssueId,
    pageImageMap,
    pagePlanDocMap,
    pageBlockingMap,
    pageHeldUp,
    agentNameById,
    examples,
    pageInteractionById,
    googleRestrictedInteractionIds,
    transferredBySourceId,
  ] = await Promise.all([
    contextByIssueIdPromise,
    pageImageIssueIds.length > 0
      ? issueImageMap(readDb, companyId, pageImageIssueIds)
      : Promise.resolve(new Map<string, AttentionDetailImage[]>()),
    pagePlanDocIssueIds.length > 0
      ? planDocumentMap(readDb, companyId, pagePlanDocIssueIds)
      : Promise.resolve(new Map<string, PlanDocumentSummary>()),
    pageBlockedOwnerIssueIds.length > 0
      ? blockingIssueMap(readDb, companyId, pageBlockedOwnerIssueIds, readCondition)
      : Promise.resolve(new Map<string, BlockingIssueSummary>()),
    // What each human unblock card holds up: the first few tasks by name
    // and how much open work waits behind them. Both are card text.
    pageBlockedOwnerIssueIds.length > 0 && loadHeldUp
      ? loadHeldUp(pageBlockedOwnerIssueIds)
      : Promise.resolve(EMPTY_HELD_UP),
    missingAgentIds.length > 0
      ? readDb
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inUuidArray(agents.id, missingAgentIds)))
          .then((rows) => {
            for (const row of rows) preloadedAgentNames.set(row.id, row.name);
            return preloadedAgentNames;
          })
      : Promise.resolve(preloadedAgentNames),
    loadTrainingExamples(),
    pageInteractionIds.length > 0
      ? issueThreadInteractionService(readDb).listByIds(companyId, pageInteractionIds, {
          preloadedIssuesById: contextByIssueIdPromise,
        })
      : Promise.resolve(new Map<string, IssueThreadInteraction>()),
    pageInteractionIds.length > 0 && supportSession
      ? interactionsCarryingGoogleWorkspaceAction(readDb, companyId, pageInteractionIds)
      : Promise.resolve(new Set<string>()),
    loadTransferredByMap(readDb, companyId, items),
  ]);

  return {
    contextByIssueId,
    pageImageMap,
    pagePlanDocMap,
    pageBlockingMap,
    pageHeldUp,
    agentNameById,
    exampleBySource: new Map(examples.map((row) => [`${row.sourceKind}:${row.sourceId}`, row.id])),
    hasTrainable: trainableApprovals.length > 0 || trainableInteractions.length > 0,
    pageInteractionById,
    googleRestrictedInteractionIds,
    transferredBySourceId,
  };
}

export function applyAttentionPresentationBundle(params: {
  items: AttentionItem[];
  bundle: AttentionPresentationBundle;
  userId?: string | null;
  contextIssueIdByDedupKey: ReadonlyMap<string, string>;
  imageIssueIdByDedupKey: ReadonlyMap<string, string>;
  interactionDetailMetaByDedupKey: ReadonlyMap<string, InteractionDetailMeta>;
  blockedOwnerByDedupKey: ReadonlyMap<string, BlockedOwnerMeta>;
  interactionDetail: (input: {
    kind: string;
    payload: Record<string, unknown>;
    issue: Pick<IssueSubjectRow, "title"> | null;
    planDocument: PlanDocumentSummary | null;
    images: AttentionDetailImage[];
  }) => AttentionItemDetail;
  resolveBlockingIssue: (
    owner: BlockedOwnerMeta,
    summary: BlockingIssueSummary | undefined,
  ) => BlockingIssueSummary | null;
  issueImages: (
    imageMap: ReadonlyMap<string, AttentionDetailImage[]>,
    issueId: string | null | undefined,
  ) => AttentionDetailImage[];
  readMetadataAgentId: (item: AttentionItem) => string | null;
  readMetadataRequesterUserId: (item: AttentionItem) => string | null;
}): void {
  const {
    items,
    bundle,
    userId,
    contextIssueIdByDedupKey,
    imageIssueIdByDedupKey,
    interactionDetailMetaByDedupKey,
    blockedOwnerByDedupKey,
    interactionDetail,
    resolveBlockingIssue,
    issueImages,
    readMetadataAgentId,
    readMetadataRequesterUserId,
  } = params;

  for (const item of items) {
    const contextIssueId = contextIssueIdByDedupKey.get(item.dedupKey);
    if (contextIssueId) {
      const ctx = bundle.contextByIssueId.get(contextIssueId);
      if (ctx) {
        item.project = ctx.project;
        item.workspace = ctx.workspace;
      }
    }
    const interactionMeta = interactionDetailMetaByDedupKey.get(item.dedupKey);
    if (interactionMeta) {
      item.detail = interactionDetail({
        kind: interactionMeta.kind,
        payload: interactionMeta.payload,
        issue: interactionMeta.issue,
        planDocument: bundle.pagePlanDocMap.get(interactionMeta.issueId) ?? null,
        images: issueImages(bundle.pageImageMap, interactionMeta.issueId),
      });
    } else {
      const blockedOwner = blockedOwnerByDedupKey.get(item.dedupKey);
      if (blockedOwner && item.detail?.kind === "blocker") {
        item.detail = {
          ...item.detail,
          blockingIssue: resolveBlockingIssue(blockedOwner, bundle.pageBlockingMap.get(blockedOwner.id)),
          heldUpTasks: bundle.pageHeldUp.tasks.get(blockedOwner.id)?.tasks ?? [],
          heldUpDirectCount: bundle.pageHeldUp.tasks.get(blockedOwner.id)?.directCount ?? 0,
          heldUpTotalCount: bundle.pageHeldUp.totals.get(blockedOwner.id) ?? 0,
          images: issueImages(bundle.pageImageMap, blockedOwner.id),
        };
      } else {
        const imageIssueId = imageIssueIdByDedupKey.get(item.dedupKey);
        if (imageIssueId && item.detail) {
          item.detail = { ...item.detail, images: issueImages(bundle.pageImageMap, imageIssueId) };
        }
      }
    }
    if (
      item.sourceKind === "issue_thread_interaction" &&
      !bundle.googleRestrictedInteractionIds.has(item.subject.id)
    ) {
      const hydrated = bundle.pageInteractionById.get(item.subject.id);
      if (hydrated) {
        item.interaction = presentReviewQuestion(hydrated);
      }
    }
    if (
      item.sourceKind === "issue_thread_interaction" &&
      item.audience.kind === "user" &&
      item.audience.reason === "addressee" &&
      item.audience.userId
    ) {
      const transfer = bundle.transferredBySourceId.get(item.subject.id);
      if (transfer?.byUserId && transfer.toUserId === item.audience.userId && transfer.byUserId !== transfer.toUserId) {
        item.audience = { ...item.audience, transferredByUserId: transfer.byUserId };
      }
    }
    const originAgentId = readMetadataAgentId(item);
    const requesterUserId = readMetadataRequesterUserId(item);
    const originAgentName = originAgentId ? bundle.agentNameById.get(originAgentId) ?? null : null;
    item.originAgentName = originAgentName;
    item.requester =
      originAgentId && originAgentName
        ? { kind: "agent" as const, id: originAgentId, name: originAgentName }
        : requesterUserId
          ? { kind: "user" as const, id: requesterUserId, name: null }
          : null;
    const chatAgentId = chatAgentIdOf(item);
    if (chatAgentId && item.relatedIssue) {
      item.relatedIssue = {
        ...item.relatedIssue,
        metadata: { ...item.relatedIssue.metadata, conversationAgentName: bundle.agentNameById.get(chatAgentId) ?? null },
      };
    }
    if (item.decideByAttribution?.agentId) {
      item.decideByAttribution = {
        ...item.decideByAttribution,
        agentName: bundle.agentNameById.get(item.decideByAttribution.agentId) ?? null,
      };
    }
    if (userId && bundle.hasTrainable) {
      const sourceKind =
        item.sourceKind === "approval"
          ? "approval"
          : item.sourceKind === "issue_thread_interaction"
            ? "interaction"
            : null;
      item.trainingExampleId = sourceKind
        ? bundle.exampleBySource.get(`${sourceKind}:${item.subject.id}`) ?? null
        : null;
    }
  }
}
