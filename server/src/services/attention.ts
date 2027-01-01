import { runsHiddenFromSupportSession, withoutAgentErrorForSupportSession, withoutRecoveryTextForSupportSession } from "./cloud-support-session.js";
import { comparePriorityItems, decisionPrioritizationService } from "./decision-prioritization.js";
import { attachProviderRetryChains, groupProviderLimits, recoveredProviderRuns, providerLimitForHold } from "./attention-provider-limits.js";
import { attentionSummaryClearCauseForLiveEvent, attentionSummaryClearCauseForMutation, mutationChangedNoRows, shouldInvalidateAttentionSummaryForAgentUpdate, shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert, shouldInvalidateAttentionSummaryForHeartbeatRunUpdate, shouldInvalidateAttentionSummaryForLiveEvent, shouldInvalidateAttentionSummaryForWakeupUpdate } from "./attention-live-invalidation.js";
import { ATTENTION_BUDGET_WARNING_PERCENT, readRunIssueId, requiresReviewAttention, terminalBlockerRequiresAttention } from "./attention-source-eligibility.js";
import { firstApprovalIssueId } from "./approval-visibility.js";
import { Param, SQL, StringChunk, Table, getTableName, is, and, asc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  approvals,
  budgetIncidents,
  channelAccessMembers,
  channels,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatGitHubReviews,
  companies,
  chatTaskFollows,
  chatTaskHandoffs,
  companyMemberships,
  decisionBundles,
  decisionRetention,
  decisionTriage,
  decisions,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  inboxDismissals,
  instanceUserRoles,
  issueAccessGrants,
  issueApprovals,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
  joinRequests,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
  statusDecisions,
  toolActionDeliveries,
  userInboxAgentPolicies,
} from "@paperclipai/db";
import { ATTENTION_CLAIMABLE_SOURCE_KINDS, ATTENTION_PERSONAL_VIEWS } from "@paperclipai/shared";
import { normalizedContentHash } from "@paperclipai/shared/portability-hash";
import type {
  AttentionAudience,
  AttentionClaimResult,
  AttentionCloseMode,
  AttentionDecisionVerb,
  AttentionFeed,
  AttentionSummary,
  AttentionTaskIndex,
  AttentionFeedQuery,
  AttentionFeedView,
  AttentionDetailImage,
  AttentionItem,
  AttentionItemDetail,
  AttentionProjectRef,
  AttentionRequestKind,
  AttentionQueueRef,
  AttentionResolverAudience,
  AttentionSeverity,
  AttentionSortMode,
  AttentionSourceKind,
  AttentionStale,
  AttentionSubject,
  AttentionTransferResult,
  AttentionTriageAttribution,
  AttentionViewCounts,
  AttentionWorkspaceRef,
  IssueThreadInteraction,
  IssueThreadInteractionEffectiveResolverPolicySource,
  IssueThreadInteractionResolverPolicyProvenance,
} from "@paperclipai/shared";
import { isAgentStatusInvokable, withoutSqlStatementText, type IssueUnblockDescriptor } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../errors.js";
import {
  BLOCKER_ATTENTION_MAX_DEPTH,
  BLOCKER_ATTENTION_MAX_NODES,
} from "./issues.js";
import { parseIssueExecutionState } from "./issue-execution-policy.js";
import { isProspectiveBlockedTransition } from "./routable-blocked.js";
import {
  approvalReadSqlCondition,
  authorizationService,
  canActorReadApproval,
  issueReadSqlCondition,
  type AuthorizationActor,
} from "./authorization.js";
import { cacheInvalidationBus } from "./cache-invalidation-bus.js";
import {
  subscribeAllCompanyLiveEvents,
  subscribeCompanyResyncSignals,
  subscribeGlobalLiveEvents,
} from "./live-events.js";
import { humanCreatedIssueCondition } from "./issue-participation.js";
import { attentionAlreadyClosedError } from "./attention-already-closed.js";
import { inboxDismissalService } from "./inbox-dismissals.js";
import { assertInteractionRoutingRecipientAllowed } from "./issue-thread-interactions.js";
import { resolvableApprovalStatuses } from "../lib/approval-records.js";
import { evaluateAgentInvokability, type AgentOrgRow } from "./agent-invokability.js";
import { canonicalizeStoredResolverPolicy } from "./issue-thread-interaction-resolution.js";
import {
  decisionRetentionService,
  DEFAULT_DECISION_SHELF_DAYS,
  type DecisionRetentionState,
} from "./decision-retention.js";
import {
  materializeAndReadQueueAndTriage,
  resolveTiedBlockedRootWinners,
  type BlockingIssueSummary,
  type IssueSubjectRow,
  type IssueSummaryRow,
  type PlanDocumentSummary,
  type QueueMembershipRow,
} from "./attention-feed-presentation.js";
import {
  applyAttentionPresentationBundle,
  applySummaryEnrichmentFlags,
  EMPTY_DISMISSAL_MAP,
  hasProviderLimitDismissalKey,
  loadAttentionPresentationBundle,
  type AttentionPresentationBundle,
} from "./attention-post-hydration.js";
import { createAttentionReadTiming, type AttentionReadTiming } from "./attention-read-timing.js";
import {
  PENDING_INTERACTION_STATUSES,
  isPlanDocumentTarget,
  loadAttentionSourceLanes,
  readRecord,
  type BlockedAttentionIssue,
  type InteractionLaneRow,
} from "./attention-source-lanes.js";
import { redactUnreadablePrivateAgentsOnAttentionItems } from "./attention-agent-budget-lanes.js";
import {
  ATTENTION_STALE_AFTER_DAYS,
  ATTENTION_UNOWNED_ESCALATE_AFTER_DAYS,
  SEVERITY_RANK,
  SOURCE_RANK,
  activeDismissalState,
  applyAttentionItemDismissalState,
  attentionChangeFingerprint,
  attentionCloseModes,
  audienceMatchesView,
  buildInteractionItem,
  compareAttentionItems,
  createItem,
  decisionVerbs,
  dismissalCoversChange,
  escalateStaleAudience,
  interactionLabel,
  interactionRequestKind,
  interactionResolverAudience,
  interactionVerbs,
  issueContext,
  issueHref,
  issueSubject,
  itemId,
  readMetadataAgentId,
  readMetadataRequesterUserId,
  resolveAttentionAudience,
  resolveAttentionItemAudienceState,
  resolveAttentionStale,
  timestamp,
  toIso,
  type AttentionAudienceCompanyConfig,
  type AttentionAudienceInput,
  type AttentionChangeBasis,
  type DismissalState,
  type IssueAudienceContext,
} from "./attention-item-model.js";
import { loadTaskQuestions } from "./attention-task-questions.js";
import {
  ATTENTION_READ_CONCURRENCY,
  createStatementLimitedDb,
  enrichAttentionItemsForSummary,
  needsAudienceContextInSummary,
} from "./attention-summary-enrichment.js";
import {
  invalidateAttentionSummaryCache,
  readAttentionTaskIndexWithSwr,
  readSharedAttentionSummaryWithSwr,
  type AttentionSummaryCacheStore,
} from "./attention-summary-cache.js";

export {
  ATTENTION_STALE_AFTER_DAYS,
  ATTENTION_UNOWNED_ESCALATE_AFTER_DAYS,
  attentionChangeFingerprint,
  attentionCloseModes,
  audienceMatchesView,
  dismissalCoversChange,
  escalateStaleAudience,
  interactionLabel,
  interactionResolverAudience,
  invalidateAttentionSummaryCache,
  resolveAttentionAudience,
  resolveAttentionStale,
  type AttentionAudienceCompanyConfig,
  type AttentionAudienceInput,
  type AttentionChangeBasis,
  type IssueAudienceContext,
};

const ATTENTION_SOURCE_KINDS: AttentionSourceKind[] = [
  "approval",
  "decision",
  "issue_thread_interaction",
  "join_request",
  "recovery_action",
  "productivity_review",
  "blocker_attention",
  "review",
  "failed_run",
  "budget_alert",
  "agent_error_alert",
];

const DETAIL_EXCERPT_LENGTH = 160;
const OPEN_DECISION_DEFAULT_LIMIT = 500;
const OPEN_DECISION_MAX_LIMIT = 1_000;
const ATTENTION_PAGE_DEFAULT_LIMIT = 50;
const ATTENTION_PAGE_MAX_LIMIT = 100;
const ATTENTION_GRAPH_QUERY_CHUNK_SIZE = 500;

const SUMMARY_RELEVANT_MUTATION_TABLES: ReadonlySet<unknown> = new Set([
  companies,
  companyMemberships,
  principalPermissionGrants,
  instanceUserRoles,
  projects,
  projectAccessMembers,
  channels,
  channelAccessMembers,
  issueAccessGrants,
  userInboxAgentPolicies,
  inboxDismissals,
  issues,
  issueRelations,
  issueApprovals,
  issueThreadInteractions,
  issueRecoveryActions,
  issueComments,
  approvals,
  decisions,
  decisionBundles,
  decisionRetention,
  decisionTriage,
  joinRequests,
  budgetIncidents,
  agents,
  executionWorkspaces,
  heartbeatRuns,
  heartbeatRunEvents,
  agentWakeupRequests,
  statusDecisions,
  chatEndpoints,
  chatConversations,
  chatDeliveries,
  chatGitHubReviews,
  toolActionDeliveries,
]);

type SummaryMutationHooksTarget = {
  insert?: (table: unknown, ...rest: unknown[]) => unknown;
  update?: (table: unknown, ...rest: unknown[]) => unknown;
  delete?: (table: unknown, ...rest: unknown[]) => unknown;
  transaction?: (callback: (tx: unknown) => unknown, ...rest: unknown[]) => unknown;
};

type SummaryMutationNotify = (companyIds: string[] | null, cause: string) => void;

const hookedSummaryMutationObjects = new WeakSet<object>();

function unwrapDrizzleScalarString(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (value instanceof Param && typeof value.value === "string" && value.value.length > 0) {
    return value.value;
  }
  return null;
}

function isCompanyColumn(table: unknown, col: unknown): boolean {
  if (!col || typeof col !== "object") return false;
  const name = (col as { name?: unknown }).name;
  if (name === "company_id") return true;
  if (col === companies.id || (table === companies && name === "id")) return true;
  return false;
}

function extractRowCompanyId(
  table: unknown,
  row: unknown,
  companyKey = table === companies ? "id" : "companyId",
): string | null {
  if (!row || typeof row !== "object") return null;
  return unwrapDrizzleScalarString((row as Record<string, unknown>)[companyKey]);
}

function extractPayloadCompanyIds(
  table: unknown,
  payload: unknown,
  companyKey = table === companies ? "id" : "companyId",
): string[] | null {
  if (!payload || typeof payload !== "object") return null;
  if (Array.isArray(payload)) {
    if (payload.length === 0) return [];
    const ids = new Set<string>();
    for (const row of payload) {
      const cid = extractRowCompanyId(table, row, companyKey);
      if (!cid) return null;
      ids.add(cid);
    }
    return [...ids];
  }
  const cid = extractRowCompanyId(table, payload, companyKey);
  return cid ? [cid] : null;
}

function extractCompanyIdsFromSqlCondition(
  table: unknown,
  node: unknown,
  depth = 0,
): string[] | null {
  if (!(node instanceof SQL) || depth > 16) return null;
  const chunks = node.queryChunks.filter(
    (chunk) => !(chunk instanceof StringChunk && chunk.value.join("") === ""),
  );
  if (chunks.length === 0) return null;

  if (
    chunks.length === 3 &&
    chunks[0] instanceof StringChunk &&
    chunks[0].value.join("").trim() === "(" &&
    chunks[2] instanceof StringChunk &&
    chunks[2].value.join("").trim() === ")"
  ) {
    return extractCompanyIdsFromSqlCondition(table, chunks[1], depth + 1);
  }

  if (chunks.length === 1 && chunks[0] instanceof SQL) {
    return extractCompanyIdsFromSqlCondition(table, chunks[0], depth + 1);
  }

  const ops = chunks
    .filter((chunk): chunk is StringChunk => chunk instanceof StringChunk)
    .map((chunk) => chunk.value.join("").trim().toLowerCase());
  const subNodes = chunks.filter((chunk) => !(chunk instanceof StringChunk));

  if (ops.length > 0 && subNodes.length === ops.length + 1 && ops.every((op) => op === "and")) {
    const ids = new Set<string>();
    let matched = false;
    for (const sub of subNodes) {
      const subIds = extractCompanyIdsFromSqlCondition(table, sub, depth + 1);
      if (subIds !== null) {
        matched = true;
        for (const id of subIds) ids.add(id);
      }
    }
    return matched ? [...ids] : null;
  }

  if (ops.length > 0 && subNodes.length === ops.length + 1 && ops.every((op) => op === "or")) {
    const ids = new Set<string>();
    for (const sub of subNodes) {
      const subIds = extractCompanyIdsFromSqlCondition(table, sub, depth + 1);
      if (subIds === null) return null;
      for (const id of subIds) ids.add(id);
    }
    return [...ids];
  }

  if (chunks.length === 3 && isCompanyColumn(table, chunks[0]) && chunks[1] instanceof StringChunk) {
    const op = chunks[1].value.join("").trim().toLowerCase();
    const rhs = chunks[2];
    if (op === "=") {
      const id = unwrapDrizzleScalarString(rhs);
      return id ? [id] : null;
    }
    if (op === "in" && Array.isArray(rhs)) {
      if (rhs.length === 0) return [];
      const ids = new Set<string>();
      for (const item of rhs) {
        const id = unwrapDrizzleScalarString(item);
        if (!id) return null;
        ids.add(id);
      }
      return [...ids];
    }
  }

  return null;
}

function resolveMutationBuilderCompanyIds(
  table: unknown,
  method: "insert" | "update" | "delete",
  queryObj: unknown,
): string[] | null {
  const cfg = (queryObj as { config?: { values?: unknown; set?: unknown; where?: unknown } })?.config;
  if (method === "insert") return extractPayloadCompanyIds(table, cfg?.values);
  if (method === "delete") return extractCompanyIdsFromSqlCondition(table, cfg?.where);
  const whereIds = extractCompanyIdsFromSqlCondition(table, cfg?.where);
  const setCid = extractRowCompanyId(table, cfg?.set);
  if (whereIds !== null) {
    return setCid ? [...new Set([...whereIds, setCid])] : whereIds;
  }
  return null;
}

function builderReturningCompanyKey(table: unknown, queryObj: unknown): string | null {
  const fields = (queryObj as { config?: { returningFields?: Record<string, unknown> } })?.config
    ?.returningFields;
  if (!fields || typeof fields !== "object") return null;
  for (const [key, col] of Object.entries(fields)) {
    if (isCompanyColumn(table, col)) return key;
  }
  return null;
}

function hookExecutableSummaryMutation(
  table: unknown,
  method: "insert" | "update" | "delete",
  queryObj: unknown,
  notify: SummaryMutationNotify,
): unknown {
  if (!queryObj || typeof queryObj !== "object" || hookedSummaryMutationObjects.has(queryObj)) {
    return queryObj;
  }
  const tableName = is(table, Table) ? getTableName(table) : undefined;
  const target = queryObj as {
    execute?: (...args: unknown[]) => unknown;
    prepare?: (...args: unknown[]) => unknown;
  };
  if (typeof target.execute === "function") {
    hookedSummaryMutationObjects.add(queryObj);
    const origExecute = target.execute;
    Object.defineProperty(target, "execute", {
      configurable: true,
      writable: true,
      value(this: unknown, ...execArgs: unknown[]) {
        const config = (this as { config?: { set?: unknown; returningFields?: unknown } })?.config;
        const cause = attentionSummaryClearCauseForMutation(tableName, method, config?.set);
        const syncCompanyIds = resolveMutationBuilderCompanyIds(table, method, this);
        const returningKey = syncCompanyIds === null ? builderReturningCompanyKey(table, this) : null;
        return Promise.resolve(origExecute.apply(this, execArgs)).then(
          (result) => {
            if (mutationChangedNoRows(result, Boolean(config?.returningFields))) return result;
            const returnedIds = returningKey !== null && Array.isArray(result)
              ? extractPayloadCompanyIds(table, result, returningKey)
              : null;
            notify(syncCompanyIds ?? returnedIds, cause);
            return result;
          },
          (error) => {
            notify(syncCompanyIds, cause);
            throw error;
          },
        );
      },
    });
  }
  if (typeof target.prepare === "function") {
    const origPrepare = target.prepare;
    Object.defineProperty(target, "prepare", {
      configurable: true,
      writable: true,
      value(this: unknown, ...prepArgs: unknown[]) {
        const prepared = origPrepare.apply(this, prepArgs);
        const config = (this as { config?: { set?: unknown; returningFields?: unknown } })?.config;
        const cause = attentionSummaryClearCauseForMutation(tableName, method, config?.set);
        if (
          prepared &&
          typeof prepared === "object" &&
          !hookedSummaryMutationObjects.has(prepared) &&
          typeof (prepared as { execute?: unknown }).execute === "function"
        ) {
          hookedSummaryMutationObjects.add(prepared);
          const prepTarget = prepared as { execute: (...args: unknown[]) => unknown };
          const origPrepExecute = prepTarget.execute;
          Object.defineProperty(prepTarget, "execute", {
            configurable: true,
            writable: true,
            value(this: unknown, ...execArgs: unknown[]) {
              const params = execArgs[0];
              const cid =
                params && typeof params === "object"
                  ? unwrapDrizzleScalarString((params as Record<string, unknown>).companyId)
                  : null;
              const ids = cid ? [cid] : null;
              return Promise.resolve(origPrepExecute.apply(this, execArgs)).then(
                (result) => {
                  if (!mutationChangedNoRows(result, Boolean(config?.returningFields))) notify(ids, cause);
                  return result;
                },
                (error) => {
                  notify(ids, cause);
                  throw error;
                },
              );
            },
          });
        }
        return prepared;
      },
    });
  }
  return queryObj;
}

function hookSummaryMutationBuilder(
  table: unknown,
  method: "insert" | "update" | "delete",
  builder: unknown,
  notify: SummaryMutationNotify,
): unknown {
  if (!builder || typeof builder !== "object") return builder;
  if (method === "delete") {
    return hookExecutableSummaryMutation(table, "delete", builder, notify);
  }
  const chainMethods = method === "insert" ? (["values", "select"] as const) : (["set"] as const);
  const target = builder as Record<string, ((...args: unknown[]) => unknown) | undefined>;
  let hookedAny = false;
  for (const chainMethod of chainMethods) {
    const origChain = target[chainMethod];
    if (typeof origChain !== "function") continue;
    hookedAny = true;
    Object.defineProperty(target, chainMethod, {
      configurable: true,
      writable: true,
      value(this: unknown, ...args: unknown[]) {
        const next = origChain.apply(this, args);
        if (table === heartbeatRunEvents && method === "insert" && chainMethod === "values" && !shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert(args[0])) return next;
        if (table === heartbeatRuns && method === "update" && !shouldInvalidateAttentionSummaryForHeartbeatRunUpdate(args[0])) return next;
        if (table === agentWakeupRequests && method === "update" && !shouldInvalidateAttentionSummaryForWakeupUpdate(args[0])) return next;
        if (table === agents && method === "update" && !shouldInvalidateAttentionSummaryForAgentUpdate(args[0])) return next;
        return hookExecutableSummaryMutation(table, method, next, notify);
      },
    });
  }
  if (!hookedAny) return hookExecutableSummaryMutation(table, method, builder, notify);
  return builder;
}

function installMutationMethodsOnTarget(
  targetObj: object,
  notify: SummaryMutationNotify,
): void {
  const target = targetObj as SummaryMutationHooksTarget;
  for (const method of ["insert", "update", "delete"] as const) {
    const orig = target[method];
    if (typeof orig !== "function") continue;
    const bound = orig.bind(targetObj);
    try {
      Object.defineProperty(target, method, {
        configurable: true,
        writable: true,
        value(table: unknown, ...rest: unknown[]) {
          const builder = bound(table, ...rest);
          if (!SUMMARY_RELEVANT_MUTATION_TABLES.has(table)) return builder;
          return hookSummaryMutationBuilder(table, method, builder, notify);
        },
      });
    } catch {
      return;
    }
  }
}

function installAttentionSummaryMutationHooks(db: object, store: AttentionSummaryCacheStore): void {
  if (store.hooked || !Object.isExtensible(db)) return;
  store.hooked = true;
  const target = db as SummaryMutationHooksTarget;

  const notifyRootDb: SummaryMutationNotify = (companyIds, cause) => {
    if (companyIds === null) {
      invalidateAttentionSummaryCache(db, undefined, cause);
    } else {
      for (const cid of companyIds) invalidateAttentionSummaryCache(db, cid, cause);
    }
  };
  installMutationMethodsOnTarget(db, notifyRootDb);

  const origTransaction = target.transaction;
  if (typeof origTransaction === "function") {
    const boundTransaction = origTransaction.bind(db);
    try {
      Object.defineProperty(target, "transaction", {
        configurable: true,
        writable: true,
        value(callback: (tx: unknown) => unknown, ...rest: unknown[]) {
          let touchedSummaryTable = false;
          let hasUnscopedMutation = false;
          const txCompanyIds = new Set<string>();
          const notifyTx: SummaryMutationNotify = (companyIds, cause) => {
            touchedSummaryTable = true;
            if (companyIds === null) {
              hasUnscopedMutation = true;
              invalidateAttentionSummaryCache(db, undefined, cause);
            } else {
              for (const cid of companyIds) {
                txCompanyIds.add(cid);
                invalidateAttentionSummaryCache(db, cid, cause);
              }
            }
          };
          const flushTx = () => {
            if (!touchedSummaryTable) return;
            if (hasUnscopedMutation) {
              invalidateAttentionSummaryCache(db, undefined, "commit");
            } else {
              for (const cid of txCompanyIds) invalidateAttentionSummaryCache(db, cid, "commit");
            }
          };
          const wrapTx = (tx: unknown): unknown => {
            if (
              !tx ||
              typeof tx !== "object" ||
              !Object.isExtensible(tx) ||
              hookedSummaryMutationObjects.has(tx)
            ) {
              return tx;
            }
            hookedSummaryMutationObjects.add(tx);
            installMutationMethodsOnTarget(tx, notifyTx);
            const txTarget = tx as SummaryMutationHooksTarget;
            const origNestedTx = txTarget.transaction;
            if (typeof origNestedTx === "function") {
              const boundNestedTx = origNestedTx.bind(tx);
              try {
                Object.defineProperty(txTarget, "transaction", {
                  configurable: true,
                  writable: true,
                  value(nestedCallback: (nestedTx: unknown) => unknown, ...nestedRest: unknown[]) {
                    return boundNestedTx((nestedTx) => nestedCallback(wrapTx(nestedTx)), ...nestedRest);
                  },
                });
              } catch {
                return tx;
              }
            }
            return tx;
          };

          const result = boundTransaction((tx) => callback(wrapTx(tx)), ...rest);
          return Promise.resolve(result).then(
            (resolved) => {
              flushTx();
              return resolved;
            },
            (error) => {
              flushTx();
              throw error;
            },
          );
        },
      });
    } catch {
      return;
    }
  }
}

subscribeAllCompanyLiveEvents((event) => {
  if (!shouldInvalidateAttentionSummaryForLiveEvent(event)) return;
  invalidateAttentionSummaryCache(undefined, event.companyId, attentionSummaryClearCauseForLiveEvent(event));
});
subscribeGlobalLiveEvents((event) => {
  if (!shouldInvalidateAttentionSummaryForLiveEvent(event)) return;
  invalidateAttentionSummaryCache(undefined, undefined, attentionSummaryClearCauseForLiveEvent(event));
});
subscribeCompanyResyncSignals("*", (signal) => {
  if (signal.companyId === "*") {
    invalidateAttentionSummaryCache(undefined, undefined, "resync");
  } else {
    invalidateAttentionSummaryCache(undefined, signal.companyId, "resync");
  }
});
for (const scope of [
  "company_memberships",
  "principal_permission_grants",
  "instance_user_roles",
  "auth_users",
] as const) {
  cacheInvalidationBus.subscribe(
    scope,
    (event) => {
      if (event.companyId) {
        invalidateAttentionSummaryCache(undefined, event.companyId, `access.${scope}`);
      } else {
        invalidateAttentionSummaryCache(undefined, undefined, `access.${scope}`);
      }
    },
    { includeLocal: true },
  );
}

function chunkValues<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) chunks.push(values.slice(index, index + size));
  return chunks;
}

type AttentionListOptions = AttentionFeedQuery & {
  userId?: string | null;
  includeDismissed?: boolean;
  actor?: AuthorizationActor;
  /** Internal-only escape hatch for callers that need one stable, unpaginated feed snapshot. */
  allowUnscopedAll?: boolean;
  excludeSources?: readonly AttentionSourceKind[];
  /** Count the canonical complete set without card bodies or presentation reads. */
  summaryOnly?: boolean;
  /** Optional request-scoped OTel + Server-Timing collector. */
  timing?: AttentionReadTiming;
  /** Optional precomputed actor read predicate when the caller already built it. */
  precomputedReadCondition?: SQL<boolean>;
};

type AttentionServiceOptions = {
  openDecisionLimit?: number;
  now?: () => number;
};

function emptyCounts(): Record<AttentionSourceKind, number> {
  return Object.fromEntries(ATTENTION_SOURCE_KINDS.map((kind) => [kind, 0])) as Record<AttentionSourceKind, number>;
}

/**
 * Plain text for a card excerpt. Removes markdown syntax only, so characters
 * inside words and numbers stay: "(#2)", "in-review", "snake_case", an email
 * address (PAP-767).
 */
export function stripMarkdown(value: string) {
  return value
    .replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$)/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    // Block syntax at the start of a line: rules, quotes and list bullets.
    .replace(/^\s*(?:[-*_]\s*){3,}$/gm, " ")
    .replace(/^\s*>+\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    // Emphasis and strikethrough markers around text.
    .replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/(^|[^\w*])[*_](?=\S)([^*_\n]*?\S)[*_](?=[^\w*]|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

function excerpt(value: unknown, maxLength = DETAIL_EXCERPT_LENGTH) {
  if (typeof value !== "string") return null;
  const cleaned = stripMarkdown(value);
  if (!cleaned) return null;
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 1)).trimEnd()}...`;
}

function readArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function readString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function issueImages(imageMap: ReadonlyMap<string, AttentionDetailImage[]>, issueId: string | null | undefined) {
  return issueId ? imageMap.get(issueId) ?? [] : [];
}

function genericDetail(summary: unknown, images: AttentionDetailImage[]): AttentionItemDetail {
  return { kind: "generic", summaryExcerpt: excerpt(summary), images };
}

function approvalDetail(type: string, payload: Record<string, unknown>): AttentionItemDetail {
  return {
    kind: "approval",
    approvalType: type,
    summaryExcerpt: excerpt(payload.summary ?? payload.title ?? payload.recommendedAction),
    images: [],
  };
}

function interactionDetail(input: {
  kind: string;
  payload: Record<string, unknown>;
  issue: Pick<IssueSubjectRow, "title"> | null;
  planDocument: PlanDocumentSummary | null;
  images: AttentionDetailImage[];
}): AttentionItemDetail {
  if (input.kind === "request_confirmation" && isPlanDocumentTarget(input.payload)) {
    return {
      kind: "plan_approval",
      issueTitle: input.issue?.title ?? null,
      planTitle: input.planDocument?.title ?? "Plan",
      summaryExcerpt: excerpt(input.planDocument?.body ?? input.payload.detailsMarkdown ?? input.payload.prompt),
      images: input.images,
    };
  }

  if (input.kind === "ask_user_questions") {
    const questions = readArray(input.payload.questions).map(readRecord);
    return {
      kind: "questions",
      questionCount: questions.length,
      firstQuestionText: readString(questions[0]?.prompt),
      images: input.images,
    };
  }

  if (input.kind === "suggest_tasks") {
    const tasks = readArray(input.payload.tasks).map(readRecord);
    return {
      kind: "suggested_tasks",
      taskCount: tasks.length,
      firstTaskTitle: readString(tasks[0]?.title),
      images: input.images,
    };
  }

  if (input.kind === "request_checkbox_confirmation") {
    return {
      kind: "checkbox_confirmation",
      optionCount: readArray(input.payload.options).length,
      promptExcerpt: excerpt(input.payload.prompt),
      images: input.images,
    };
  }

  if (input.kind === "request_item_verdicts") {
    return {
      kind: "item_verdicts",
      itemCount: readArray(input.payload.items).length,
      promptExcerpt: excerpt(input.payload.prompt),
      images: input.images,
    };
  }

  return {
    kind: "confirmation",
    promptExcerpt: excerpt(input.payload.prompt ?? input.payload.detailsMarkdown),
    isPlanTarget: false,
    images: input.images,
  };
}

function blockedTaskCount(item: AttentionItem) {
  return item.sourceKind === "blocker_attention"
    && item.detail?.kind === "blocker"
    && typeof item.detail.blockedTaskCount === "number"
    ? item.detail.blockedTaskCount
    : null;
}

/** Preserve the selected desk sort for every row slot while ordering blocker
 * rows by the amount of work they hold up. */
function orderBlockedAttentionByWeight(
  items: AttentionItem[],
  fallback: (left: AttentionItem, right: AttentionItem) => number,
) {
  const blockers = items
    .filter((item) => blockedTaskCount(item) !== null)
    .sort((left, right) => {
      const weightDiff = (blockedTaskCount(right) ?? 0) - (blockedTaskCount(left) ?? 0);
      return weightDiff !== 0 ? weightDiff : fallback(left, right);
    });
  if (blockers.length < 2) return items;

  let blockerIndex = 0;
  return items.map((item) => blockedTaskCount(item) === null ? item : blockers[blockerIndex++]!);
}

function sourceKey(sourceKind: AttentionSourceKind, sourceId: string) {
  return `${sourceKind}:${sourceId}`;
}

function itemSourceKey(item: AttentionItem) {
  return sourceKey(item.sourceKind, item.subject.id);
}

function startOfUtcDay(now: number) {
  const value = new Date(now);
  return Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate());
}

function endOfUtcDay(now: number) {
  return startOfUtcDay(now) + 24 * 60 * 60 * 1_000 - 1;
}

function endOfUtcWeek(now: number) {
  const start = startOfUtcDay(now);
  const weekday = new Date(start).getUTCDay();
  // Use an ISO-style Monday-Sunday week. Sunday (0) is already the last
  // day of the current week; every other day advances only to that Sunday.
  const daysUntilSunday = weekday === 0 ? 0 : 7 - weekday;
  return start + (daysUntilSunday + 1) * 24 * 60 * 60 * 1_000 - 1;
}

function decideOrder(item: AttentionItem, now: number): [number, number] {
  if (item.decideBy === "today") return [0, endOfUtcDay(now)];
  if (item.decideBy === "this_week") return [0, endOfUtcWeek(now)];
  if (item.decideBy && /^\d{4}-\d{2}-\d{2}$/.test(item.decideBy)) {
    const deadline = Date.parse(`${item.decideBy}T23:59:59.999Z`);
    if (Number.isFinite(deadline)) return [0, deadline];
  }
  if (item.decideBy === "whenever") return [1, Number.MAX_SAFE_INTEGER];
  return [2, Number.MAX_SAFE_INTEGER];
}

function compareDecideItems(left: AttentionItem, right: AttentionItem, now: number) {
  const [leftBucket, leftDeadline] = decideOrder(left, now);
  const [rightBucket, rightDeadline] = decideOrder(right, now);
  if (leftBucket !== rightBucket) return leftBucket - rightBucket;
  if (leftDeadline !== rightDeadline) return leftDeadline - rightDeadline;

  const leftExpiry = left.expiresAt ? timestamp(left.expiresAt) : Number.MAX_SAFE_INTEGER;
  const rightExpiry = right.expiresAt ? timestamp(right.expiresAt) : Number.MAX_SAFE_INTEGER;
  if (leftExpiry !== rightExpiry) return leftExpiry - rightExpiry;

  const severityDiff = SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity];
  if (severityDiff !== 0) return severityDiff;
  return compareAttentionItems(left, right);
}

function encodeCursor(sort: AttentionSortMode, item: AttentionItem) {
  return Buffer.from(JSON.stringify({ v: 1, sort, id: item.id }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string, sort: AttentionSortMode) {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    if (decoded.v !== 1 || decoded.sort !== sort || typeof decoded.id !== "string" || !decoded.id) {
      throw new Error("invalid cursor shape");
    }
    return decoded.id;
  } catch {
    throw badRequest("Invalid attention cursor");
  }
}

function parseActivityBoundary(value: string | undefined, field: "activitySince" | "activityUntil") {
  if (value === undefined) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw badRequest(`${field} must be an ISO timestamp`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw badRequest(`${field} must be an ISO timestamp`);
  return parsed;
}

async function enrichAttentionItems(
  db: Db,
  companyId: string,
  items: AttentionItem[],
  now: number,
  preloaded: {
    queueRows: QueueMembershipRow[];
    triageRows: Array<typeof decisionTriage.$inferSelect>;
    retentionBySource?: Map<string, DecisionRetentionState>;
  },
) {
  if (items.length === 0) return items;
  const { queueRows, triageRows } = preloaded;
  const queuesBySource = new Map<string, AttentionQueueRef[]>();
  const retentionDaysBySource = new Map<string, number[]>();
  for (const row of queueRows) {
    const key = sourceKey(row.sourceKind as AttentionSourceKind, row.sourceId);
    const queues = queuesBySource.get(key) ?? [];
    queues.push({ key: row.key, title: row.title });
    queuesBySource.set(key, queues);
    if (row.retentionDays != null) {
      const values = retentionDaysBySource.get(key) ?? [];
      values.push(row.retentionDays);
      retentionDaysBySource.set(key, values);
    }
  }
  const triageBySource = new Map(triageRows.map((row) => [
    sourceKey(row.sourceKind as AttentionSourceKind, row.sourceId),
    row,
  ]));

  // Agent names and requester labels are hydrated only for the visible page
  // during the presentation phase; keep queue, triage, and retention fields here.
  const enriched = items.map((item) => {
    const triage = triageBySource.get(itemSourceKey(item));
    const decideBy = triage?.decideBy === "date" ? triage.decideByDate : triage?.decideBy ?? null;
    const decideByAttribution: AttentionTriageAttribution | null = triage ? {
      type: triage.setByType as AttentionTriageAttribution["type"],
      agentId: triage.setByAgentId ?? null,
      agentName: null,
      userId: triage.setByUserId ?? null,
      runId: triage.setByRunId ?? null,
      responsibleUserId: triage.responsibleUserId ?? null,
      updatedAt: toIso(triage.updatedAt),
    } : null;
    const requesterUserId = readMetadataRequesterUserId(item);
    return {
      ...item,
      originAgentName: null,
      requester: requesterUserId ? { kind: "user" as const, id: requesterUserId, name: null } : null,
      queues: queuesBySource.get(itemSourceKey(item)) ?? [],
      decideBy,
      decideByAttribution,
      snoozedUntil: triage?.snoozedUntil ? toIso(triage.snoozedUntil) : null,
    };
  });
  const retentionBySource =
    preloaded.retentionBySource ?? await decisionRetentionService(db).syncItems(companyId, enriched);
  return enriched.map((item) => {
    const key = itemSourceKey(item);
    const retention = retentionBySource.get(key);
    const overrides = retentionDaysBySource.get(key) ?? [];
    const retentionDays = overrides.length > 0 ? Math.min(...overrides) : DEFAULT_DECISION_SHELF_DAYS;
    return {
      ...item,
      shelf: timestamp(item.activityAt) <= now - retentionDays * 86_400_000,
      retentionDays,
      keep: retention?.keep ?? false,
      archivedAt: retention?.archivedAt ? toIso(retention.archivedAt) : null,
      retentionVersion: retention?.version ?? 0,
    };
  });
}

function betterDuplicate(left: AttentionItem, right: AttentionItem) {
  return compareAttentionItems(left, right) <= 0 ? left : right;
}

export function approvalTitle(type: string, payload: Record<string, unknown>) {
  const title = typeof payload.title === "string" ? payload.title.trim() : "";
  if (title) return title;
  const summary = typeof payload.summary === "string" ? payload.summary.trim() : "";
  if (summary) return summary;
  return type.replaceAll("_", " ");
}

function budgetObservedPercent(amountObserved: number, amountLimit: number) {
  return amountLimit > 0 ? Math.round((amountObserved / amountLimit) * 10_000) / 100 : 0;
}

/**
 * Company-level facts the feed needs once per request: the issue prefix for
 * href building and the company's active escalation owners for the audience
 * post-pass (default decision owner and budget owner). A removed or inactive
 * owner resolves to null so cards move to the next step instead of hiding on a
 * list nobody reads.
 */
export async function loadCompanyAttentionConfig(db: Db, companyId: string) {
  // Read-only select: replay it if the database connection drops or the
  // connect attempt times out.
  const row = await retryIdempotentDatabaseOperation(() => db
    .select({
      issuePrefix: companies.issuePrefix,
      defaultDecisionOwnerUserId: sql<string | null>`case when ${companies.defaultDecisionOwnerUserId} is not null and exists (
        select 1 from ${companyMemberships} cm
        where cm.company_id = ${companyId}
          and cm.principal_type = 'user'
          and cm.principal_id = ${companies.defaultDecisionOwnerUserId}
          and cm.status = 'active'
      ) then ${companies.defaultDecisionOwnerUserId} else null end`,
      budgetOwnerUserId: sql<string | null>`case when ${companies.budgetOwnerUserId} is not null and exists (
        select 1 from ${companyMemberships} cm
        where cm.company_id = ${companyId}
          and cm.principal_type = 'user'
          and cm.principal_id = ${companies.budgetOwnerUserId}
          and cm.status = 'active'
      ) then ${companies.budgetOwnerUserId} else null end`,
    })
    .from(companies)
    .where(eq(companies.id, companyId))
    .then((rows) => rows[0] ?? null));
  return {
    prefix: row?.issuePrefix ?? "PAP",
    defaultDecisionOwnerUserId: row?.defaultDecisionOwnerUserId ?? null,
    budgetOwnerUserId: row?.budgetOwnerUserId ?? null,
  };
}

export async function dismissalByKey(db: Db, companyId: string, userId: string | null | undefined) {
  if (!userId) return new Map<string, DismissalState>();
  // Read-only select: replay it if the database connection drops or the
  // connect attempt times out.
  const rows = await retryIdempotentDatabaseOperation(() => db
    .select({
      itemKey: inboxDismissals.itemKey,
      kind: inboxDismissals.kind,
      dismissedAt: inboxDismissals.dismissedAt,
      snoozedUntil: inboxDismissals.snoozedUntil,
      fingerprint: inboxDismissals.fingerprint,
    })
    .from(inboxDismissals)
    .where(and(eq(inboxDismissals.companyId, companyId), eq(inboxDismissals.userId, userId))));
  return new Map(rows.map((row) => [row.itemKey, {
    kind: row.kind,
    dismissedAt: row.dismissedAt,
    snoozedUntil: row.snoozedUntil,
    fingerprint: row.fingerprint,
  }]));
}

type BlockedWorkEdge = {
  fromIssueId: string | null;
  issueId: string;
};

/**
 * Counts open work held behind each blocker. The walk starts with explicit
 * dependents, then follows both further dependency edges and issue children.
 * Per-root visited sets make corrupt cycles harmless; the blocker analyzer's
 * existing traversal caps bound unusually large graphs.
 */
/** Open work transitively blocked by each blocker, as issue-id sets. */
async function blockedWorkMap(db: Db, companyId: string, blockerIssueIds: string[]) {
  const rootIds = [...new Set(blockerIssueIds)];
  const seenByRoot = new Map(rootIds.map((rootId) => [rootId, new Set<string>()]));
  if (rootIds.length === 0) return seenByRoot;

  const loadEdges = async (fromIssueIds: string[], includeChildren: boolean) => {
    const rows: BlockedWorkEdge[] = [];
    for (const chunk of chunkValues(fromIssueIds, ATTENTION_GRAPH_QUERY_CHUNK_SIZE)) {
      const dependentRowsPromise: Promise<BlockedWorkEdge[]> = db
        .select({
          fromIssueId: issueRelations.issueId,
          issueId: issues.id,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
        .where(and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.type, "blocks"),
          inArray(issueRelations.issueId, chunk),
          eq(issues.companyId, companyId),
          isNull(issues.hiddenAt),
          notInArray(issues.status, ["done", "cancelled"]),
        ));
      const childRowsPromise: Promise<BlockedWorkEdge[]> = includeChildren
        ? db
          .select({
            fromIssueId: issues.parentId,
            issueId: issues.id,
          })
          .from(issues)
          .where(and(
            eq(issues.companyId, companyId),
            inArray(issues.parentId, chunk),
            isNull(issues.hiddenAt),
            notInArray(issues.status, ["done", "cancelled"]),
          ))
        : Promise.resolve([]);
      const [dependentRows, childRows] = await Promise.all([dependentRowsPromise, childRowsPromise]);
      rows.push(...dependentRows, ...childRows);
    }
    return rows;
  };

  let rootsByFrontierId = new Map<string, Set<string>>();
  for (const edge of await loadEdges(rootIds, false)) {
    if (!edge.fromIssueId || edge.issueId === edge.fromIssueId) continue;
    const seen = seenByRoot.get(edge.fromIssueId);
    if (!seen || seen.size >= BLOCKER_ATTENTION_MAX_NODES || seen.has(edge.issueId)) continue;
    seen.add(edge.issueId);
    const roots = rootsByFrontierId.get(edge.issueId) ?? new Set<string>();
    roots.add(edge.fromIssueId);
    rootsByFrontierId.set(edge.issueId, roots);
  }

  for (let depth = 1; rootsByFrontierId.size > 0 && depth < BLOCKER_ATTENTION_MAX_DEPTH; depth += 1) {
    const nextRootsByFrontierId = new Map<string, Set<string>>();
    const edges = await loadEdges([...rootsByFrontierId.keys()], true);
    for (const edge of edges) {
      if (!edge.fromIssueId) continue;
      const roots = rootsByFrontierId.get(edge.fromIssueId);
      if (!roots) continue;
      for (const rootId of roots) {
        if (edge.issueId === rootId) continue;
        const seen = seenByRoot.get(rootId);
        if (!seen || seen.size >= BLOCKER_ATTENTION_MAX_NODES || seen.has(edge.issueId)) continue;
        seen.add(edge.issueId);
        const nextRoots = nextRootsByFrontierId.get(edge.issueId) ?? new Set<string>();
        nextRoots.add(rootId);
        nextRootsByFrontierId.set(edge.issueId, nextRoots);
      }
    }
    rootsByFrontierId = nextRootsByFrontierId;
  }

  return seenByRoot;
}

/**
 * The task that blocks `issue` — never `issue` itself.
 *
 * Both blocker_attention call sites used to fall back to the blocked task's own
 * identity when no `blocks` relation was loaded, so every such row reported
 * "PAP-23 — Blocked by PAP-23". The UI renders that as a real dependency, which
 * tells an operator nothing and reads as a bug.
 *
 * Order: the loaded `blocks` relation, then an identifier sampled by
 * blockerAttention, and otherwise nothing — a null lets the row fall back to
 * its `whyNow` line, which is honest about not knowing the blocker.
 */
type TerminalBlockerAgent = { name: string; status: string };
type TerminalBlockerFacts = {
  status: string;
  monitorNextCheckAt: Date | null;
  ownerNotified: boolean;
  assigneeAgent: TerminalBlockerAgent | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  unblockAction: string | null;
  unblockOwner: { kind: "agent"; agent: TerminalBlockerAgent | null } | { kind: "board" } | { kind: "user"; userId: string } | null;
};

/**
 * What a human needs in order to act on a terminal blocker: its status,
 * assignee, and the unblock step its owner recorded. A card that only says
 * "needs human attention" leaves the operator guessing why it was raised.
 * Facts are read through the viewer's read condition, like the card subject.
 */
async function terminalBlockerFactsMap(db: Db, companyId: string, issueIds: string[], readCondition: SQL<boolean>) {
  const facts = new Map<string, TerminalBlockerFacts>();
  const ids = [...new Set(issueIds)];
  if (ids.length === 0) return facts;
  const rows: Array<{
    id: string;
    status: string;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
    unblockDescriptor: IssueUnblockDescriptor | null;
    monitorNextCheckAt: Date | null;
    blockedOwnerNotifiedAt: Date | null;
  }> = [];
  for (const chunk of chunkValues(ids, ATTENTION_GRAPH_QUERY_CHUNK_SIZE)) {
    rows.push(...await db
      .select({
        id: issues.id,
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        unblockDescriptor: issues.unblockDescriptor,
        monitorNextCheckAt: issues.monitorNextCheckAt,
        blockedOwnerNotifiedAt: issues.blockedOwnerNotifiedAt,
      })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, chunk), readCondition)));
  }
  const ownerAgentId = (row: (typeof rows)[number]) => {
    const owner = row.status === "blocked" ? row.unblockDescriptor?.owner : null;
    return owner && typeof owner === "object" && "agentId" in owner ? owner.agentId : null;
  };
  const agentIds = [...new Set(rows.flatMap((row) => [row.assigneeAgentId, ownerAgentId(row)])
    .filter((id): id is string => Boolean(id)))];
  const agentById = new Map<string, TerminalBlockerAgent>();
  for (const chunk of chunkValues(agentIds, ATTENTION_GRAPH_QUERY_CHUNK_SIZE)) {
    const agentRows = await db
      .select({ id: agents.id, name: agents.name, status: agents.status })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, chunk)));
    for (const agent of agentRows) agentById.set(agent.id, { name: agent.name, status: agent.status });
  }
  for (const row of rows) {
    const descriptor = row.status === "blocked" ? row.unblockDescriptor : null;
    const owner = descriptor?.owner;
    const agentOwnerId = ownerAgentId(row);
    facts.set(row.id, {
      status: row.status,
      monitorNextCheckAt: row.monitorNextCheckAt,
      ownerNotified: row.blockedOwnerNotifiedAt !== null,
      assigneeAgentId: row.assigneeAgentId,
      assigneeAgent: row.assigneeAgentId ? agentById.get(row.assigneeAgentId) ?? null : null,
      assigneeUserId: row.assigneeUserId,
      unblockAction: descriptor?.action?.trim() || null,
      unblockOwner: !owner ? null
        : owner === "board" ? { kind: "board" }
        : agentOwnerId ? { kind: "agent", agent: agentById.get(agentOwnerId) ?? null }
        : "userId" in owner ? { kind: "user", userId: owner.userId }
        : null,
    });
  }
  return facts;
}

function sentence(text: string) {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function terminalBlockerAgentLabel(agent: TerminalBlockerAgent | null) {
  if (!agent) return "a missing agent";
  return isAgentStatusInvokable(agent.status) ? agent.name : `${agent.name} (${agent.status})`;
}

const TERMINAL_BLOCKER_UNASSIGNED_CAUSE = "Has no assignee.";

function terminalBlockerCause(facts: TerminalBlockerFacts | undefined, now: number) {
  if (!facts) return "No live owner, run, or wake path.";
  switch (facts.status) {
    case "blocked": {
      const owner = facts.unblockOwner;
      if (owner?.kind === "agent" && owner.agent && isAgentStatusInvokable(owner.agent.status) && !facts.ownerNotified) {
        return `Blocked; its unblock owner ${owner.agent.name} has not been sent the request.`;
      }
      return "Blocked with no open blocker, pending request, or invokable unblock owner.";
    }
    case "cancelled":
      return "Cancelled while open work still depends on it.";
    case "in_review":
      // Only claim facts this card checked: a saved future monitor is named,
      // not denied.
      return facts.monitorNextCheckAt && facts.monitorNextCheckAt.getTime() > now
        ? `In review with no active run; its monitor is next due ${facts.monitorNextCheckAt.toISOString()}.`
        : "In review with no active run or scheduled monitor.";
    case "backlog":
      return "Parked in backlog.";
  }
  if (!facts.assigneeAgentId && !facts.assigneeUserId) return TERMINAL_BLOCKER_UNASSIGNED_CAUSE;
  if (facts.assigneeAgentId && (!facts.assigneeAgent || !isAgentStatusInvokable(facts.assigneeAgent.status))) {
    return `Assignee ${terminalBlockerAgentLabel(facts.assigneeAgent)} cannot be woken.`;
  }
  return `${facts.status.replaceAll("_", " ").replace(/^\w/, (c) => c.toUpperCase())} with no active run or queued wake.`;
}

function terminalBlockerOwnerLine(facts: TerminalBlockerFacts | undefined, viewerUserId: string | null | undefined) {
  if (!facts) return null;
  if (facts.unblockAction) {
    const owner = facts.unblockOwner;
    const ownerLabel = !owner ? null
      : owner.kind === "board" ? "board"
      : owner.kind === "agent" ? terminalBlockerAgentLabel(owner.agent)
      : owner.userId === viewerUserId ? "you" : "an assigned user";
    return ownerLabel
      ? `Unblock step (${ownerLabel}): ${sentence(facts.unblockAction)}`
      : `Unblock step: ${sentence(facts.unblockAction)}`;
  }
  if (facts.assigneeAgentId) return `Owner: ${terminalBlockerAgentLabel(facts.assigneeAgent)}.`;
  if (facts.assigneeUserId) return `Owner: ${facts.assigneeUserId === viewerUserId ? "you" : "an assigned user"}.`;
  return "Owner: none.";
}

function resolveBlockingIssue(
  issue: { id: string; identifier: string | null },
  fromRelation: BlockingIssueSummary | undefined,
  sampledIdentifier?: string | null,
): BlockingIssueSummary | null {
  // A self-referential relation row would be corrupt data; treat it as unknown.
  if (fromRelation && fromRelation.id !== issue.id) return fromRelation;
  if (sampledIdentifier && sampledIdentifier !== issue.identifier && sampledIdentifier !== issue.id) {
    return { id: null, identifier: sampledIdentifier, title: null };
  }
  return null;
}

/**
 * Raw audience inputs a single source branch already has in hand. The resolver
 * reads these plus the per-issue context; it deliberately has no field for
 * `responsibleUserId`, the routine creator, a connected account, the agent
 * owner, or a manual routine starter, so it is structurally impossible to route
 * a card by any of them (PAP-749 plan §1, Rule 2).
 */
export const MAX_INSTIGATOR_CHAIN_DEPTH = 50;

export type AttentionObligationHint = { key: string; anchor: boolean };

/** Lower leads: the card that carries the one action for its obligation. */
function obligationLeadRank(item: AttentionItem) {
  switch (item.sourceKind) {
    // A budget hard stop answers its override approval: Raise limit approves
    // it and Keep paused rejects it (`budgets.resolveIncident`; PAP-768).
    case "budget_alert":
      return 0;
    case "approval":
      return 1;
    // The failed run carries the working action (Retry) for the task it blocks.
    case "failed_run":
      return 2;
    case "blocker_attention":
      return item.dedupKey.startsWith("blocked-owner:") ? 3 : 4;
    default:
      return 5;
  }
}

/**
 * Join the cards that are one obligation (PAP-749 plan §2, Rule 11) and pick
 * the lead: a budget hard stop over its override approval (PAP-768), else the
 * approval, else the failed run that caused the block, else the blocked task.
 * Every member keeps its own record (the server keeps all the evidence); the
 * members share one placement, so the obligation shows in one view and counts
 * once. A failed run, a company alert that is not a required gate, goes with
 * the work it blocks, to that person. A hard stop keeps its own placement: the
 * budget owner, else Company. Mutates `items`.
 */
export function assignAttentionObligations(
  items: AttentionItem[],
  hintByDedupKey: ReadonlyMap<string, AttentionObligationHint>,
) {
  const groups = new Map<string, { members: AttentionItem[]; anchored: boolean }>();
  for (const item of items) {
    const hint = hintByDedupKey.get(item.dedupKey);
    if (!hint) continue;
    const group = groups.get(hint.key) ?? { members: [], anchored: false };
    group.members.push(item);
    group.anchored ||= hint.anchor;
    groups.set(hint.key, group);
  }
  for (const [key, group] of groups) {
    if (!group.anchored || group.members.length < 2) continue;
    const [lead, ...evidence] = [...group.members].sort((left, right) =>
      obligationLeadRank(left) - obligationLeadRank(right) || compareAttentionItems(left, right));
    const audience = lead!.audience.kind === "company" && !lead!.required && lead!.sourceKind !== "budget_alert"
      ? evidence.find((member) => member.audience.kind === "user")?.audience ?? lead!.audience
      : lead!.audience;
    for (const member of group.members) {
      member.obligationKey = key;
      member.obligationLeadId = lead!.id;
      member.audience = audience;
    }
  }
}

function isObligationEvidence(item: AttentionItem) {
  return item.obligationLeadId != null && item.obligationLeadId !== item.id;
}

/**
 * Put each obligation's evidence right after its lead, in the lead's place, so
 * a page keeps them together. Evidence whose lead is not in `items` stays put.
 */
function keepObligationsTogether(items: AttentionItem[]) {
  const evidenceByLeadId = new Map<string, AttentionItem[]>();
  for (const item of items) {
    if (!isObligationEvidence(item)) continue;
    evidenceByLeadId.set(item.obligationLeadId!, [...(evidenceByLeadId.get(item.obligationLeadId!) ?? []), item]);
  }
  if (evidenceByLeadId.size === 0) return items;
  const ids = new Set(items.map((item) => item.id));
  const ordered: AttentionItem[] = [];
  for (const item of items) {
    if (isObligationEvidence(item) && ids.has(item.obligationLeadId!)) continue;
    ordered.push(item, ...(evidenceByLeadId.get(item.id) ?? []));
  }
  return ordered;
}

/**
 * Load the per-issue audience context for `startIssueIds`: the chat user and
 * human assignee of each start issue, plus the instigator found by walking the
 * parent chain to the nearest human-created ancestor. The human-created test is
 * the shared {@link humanCreatedIssueCondition} predicate (no copy), so this
 * never attributes agent- or routine-created work to a person.
 */
export async function resolveIssueAudienceContextMap(
  db: Db,
  companyId: string,
  startIssueIds: Array<string | null | undefined>,
): Promise<Map<string, IssueAudienceContext>> {
  const starts = [...new Set(startIssueIds.filter((value): value is string => Boolean(value)))];
  if (starts.length === 0) return new Map();

  type ChainNode = { parentId: string | null; instigatorSelf: string | null };
  const chain = new Map<string, ChainNode>();
  const starterContext = new Map<string, {
    conversationUserId: string | null;
    assigneeUserId: string | null;
    issueStatus: string;
    projectOwnerUserId: string | null;
  }>();

  const parent1 = alias(issues, "audience_parent_1");
  const parent2 = alias(issues, "audience_parent_2");
  const human0 = humanCreatedIssueCondition(issues);
  const human1 = humanCreatedIssueCondition(parent1);
  const human2 = humanCreatedIssueCondition(parent2);

  const applyChainRow = (
    id: string,
    parentId: string | null,
    createdByUserId: string | null,
    humanCreated: boolean,
    nextFrontier?: string[],
  ) => {
    chain.set(id, {
      parentId,
      instigatorSelf: humanCreated ? createdByUserId : null,
    });
    if (nextFrontier && !humanCreated && parentId) {
      nextFrontier.push(parentId);
    }
  };

  // Load depths 0, 1, and 2 plus each start issue's active project decision
  // owner in one query per chunk (running chunks concurrently under `db`'s cap).
  // Almost all task hierarchies resolve within two hops; deeper agent-only
  // chains fall through to the bounded frontier loop below.
  let frontier: string[] = [];
  const initialRowBatches = await Promise.all(
    chunkValues(starts, 1_000).map((chunk) =>
      db
        .select({
          id: issues.id,
          parentId: issues.parentId,
          status: issues.status,
          conversationUserId: issues.conversationUserId,
          assigneeUserId: issues.assigneeUserId,
          createdByUserId: issues.createdByUserId,
          humanCreated: human0,
          projectOwnerUserId: sql<string | null>`case when ${projects.decisionOwnerUserId} is not null and exists (
            select 1 from ${companyMemberships} cm
            where cm.company_id = ${companyId}
              and cm.principal_type = 'user'
              and cm.principal_id = ${projects.decisionOwnerUserId}
              and cm.status = 'active'
          ) then ${projects.decisionOwnerUserId} else null end`,
          p1Id: parent1.id,
          p1ParentId: parent1.parentId,
          p1CreatedByUserId: parent1.createdByUserId,
          p1HumanCreated: human1,
          p2Id: parent2.id,
          p2ParentId: parent2.parentId,
          p2CreatedByUserId: parent2.createdByUserId,
          p2HumanCreated: human2,
        })
        .from(issues)
        .leftJoin(projects, and(eq(projects.companyId, companyId), eq(projects.id, issues.projectId)))
        .leftJoin(parent1, and(
          eq(parent1.companyId, companyId),
          eq(parent1.id, issues.parentId),
          sql`not ${human0}`,
        ))
        .leftJoin(parent2, and(
          eq(parent2.companyId, companyId),
          eq(parent2.id, parent1.parentId),
          sql`not ${human1}`,
        ))
        .where(and(eq(issues.companyId, companyId), sql`${issues.id} = any(${sql.param(chunk)}::uuid[])`)),
    ),
  );
  for (const initialRows of initialRowBatches) {
    for (const row of initialRows) {
      applyChainRow(row.id, row.parentId, row.createdByUserId, row.humanCreated);
      starterContext.set(row.id, {
        conversationUserId: row.conversationUserId,
        assigneeUserId: row.assigneeUserId,
        issueStatus: row.status,
        projectOwnerUserId: row.projectOwnerUserId,
      });
      if (row.p1Id) {
        applyChainRow(row.p1Id, row.p1ParentId, row.p1CreatedByUserId, row.p1HumanCreated);
      }
      if (row.p2Id) {
        applyChainRow(row.p2Id, row.p2ParentId, row.p2CreatedByUserId, row.p2HumanCreated, frontier);
      }
    }
  }

  for (let depth = 3; depth <= MAX_INSTIGATOR_CHAIN_DEPTH && frontier.length > 0; depth += 1) {
    const need = [...new Set(frontier)].filter((id) => !chain.has(id));
    if (need.length === 0) break;
    const nextFrontier: string[] = [];
    const depthRowBatches = await Promise.all(
      chunkValues(need, 1_000).map((chunk) =>
        db
          .select({
            id: issues.id,
            parentId: issues.parentId,
            createdByUserId: issues.createdByUserId,
            humanCreated: humanCreatedIssueCondition(),
          })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), sql`${issues.id} = any(${sql.param(chunk)}::uuid[])`)),
      ),
    );
    for (const rows of depthRowBatches) {
      for (const row of rows) {
        applyChainRow(row.id, row.parentId, row.createdByUserId, row.humanCreated, nextFrontier);
      }
    }
    frontier = nextFrontier;
  }

  const instigatorByStart = new Map<string, string | null>();
  const agentOnlyPathByStart = new Map<string, string[]>();
  for (const start of starts) {
    let cursor: string | null = start;
    let instigatorUserId: string | null = null;
    const path: string[] = [];
    for (let steps = 0; cursor && steps <= MAX_INSTIGATOR_CHAIN_DEPTH; steps += 1) {
      const node = chain.get(cursor);
      if (!node) break;
      if (node.instigatorSelf) {
        instigatorUserId = node.instigatorSelf;
        break;
      }
      path.push(cursor);
      cursor = node.parentId;
    }
    instigatorByStart.set(start, instigatorUserId);
    if (!instigatorUserId && path.length > 0) agentOnlyPathByStart.set(start, path);
  }

  // A task an agent created from a chat has no human creator. Its nearest
  // handed-off ancestor names the chat, and the chat names its person
  // (PAP-15194). Only an active member counts, like a project owner.
  const handoffTaskIds = [...new Set([...agentOnlyPathByStart.values()].flat())];
  const chatUserByTaskId = new Map<string, string>();
  if (handoffTaskIds.length > 0) {
    const chat = alias(issues, "audience_handoff_chat");
    const chunks = chunkValues(handoffTaskIds, 1_000);
    const handoffBatches = await Promise.all([chatTaskHandoffs, chatTaskFollows].flatMap((links) =>
      chunks.map((chunk) =>
        db
          .select({ taskId: links.taskId, userId: chat.conversationUserId })
          .from(links)
          .innerJoin(chat, and(
            eq(chat.id, links.conversationId),
            eq(chat.companyId, companyId),
            isNotNull(chat.conversationAgentId),
          ))
          .innerJoin(companyMemberships, and(
            eq(companyMemberships.companyId, companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, chat.conversationUserId),
            eq(companyMemberships.status, "active"),
          ))
          .where(and(
            eq(links.companyId, companyId),
            sql`${links.taskId} = any(${sql.param(chunk)}::uuid[])`,
            links === chatTaskFollows ? eq(links.origin, "created") : undefined,
          )),
      ),
    ));
    for (const rows of handoffBatches) {
      for (const row of rows) if (row.userId) chatUserByTaskId.set(row.taskId, row.userId);
    }
  }

  const result = new Map<string, IssueAudienceContext>();
  for (const start of starts) {
    const instigatorUserId = instigatorByStart.get(start) ?? null;
    const handoffPath = agentOnlyPathByStart.get(start) ?? [];
    const chatHandoffUserId = handoffPath.map((id) => chatUserByTaskId.get(id)).find(Boolean) ?? null;
    const context = starterContext.get(start);
    result.set(start, {
      conversationUserId: context?.conversationUserId ?? null,
      assigneeUserId: context?.assigneeUserId ?? null,
      instigatorUserId,
      chatHandoffUserId,
      issueStatus: context?.issueStatus ?? null,
      projectOwnerUserId: context?.projectOwnerUserId ?? null,
    });
  }
  return result;
}

/** The task is locked first, as in resolution, before locking its interaction.
 * Read access and mutation authority are rechecked against that task snapshot. */
async function lockAttentionRoutingSource(db: Db, companyId: string, sourceId: string, actor: AuthorizationActor) {
  if (actor.type !== "board" || !actor.userId) throw forbidden("A signed-in user is required to route a request.");
  const readCondition = await issueReadSqlCondition(db, actor);
  const [observed] = await db.select({ issueId: issues.id,
    addresseeUserId: issueThreadInteractions.addresseeUserId, addresseeAgentId: issueThreadInteractions.addresseeAgentId,
  }).from(issueThreadInteractions).innerJoin(issues, eq(issues.id, issueThreadInteractions.issueId)).where(and(
    eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.id, sourceId), eq(issues.companyId, companyId), readCondition,
  )).limit(1);
  if (!observed) throw notFound("Card not found");
  const [issue] = await db.select().from(issues).where(and(
    eq(issues.id, observed.issueId), eq(issues.companyId, companyId), readCondition,
  )).for("update");
  if (!issue) throw notFound("Card not found");
  const write = await authorizationService(db).decide({ actor, action: "issue:mutate", resource: { ...issue, type: "issue", issueId: issue.id } });
  if (!write.allowed) throw forbidden("Issue write access is required to route a request.");
  const [interaction] = await db.select().from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, issue.id), eq(issueThreadInteractions.id, sourceId),
  )).for("update");
  if (!interaction) throw notFound("Card not found");
  return { issue, interaction, observed };
}

export function attentionService(db: Db, serviceOptions: AttentionServiceOptions = {}) {
  const rootDb = db;
  const openDecisionLimit = Math.min(
    Math.max(Math.trunc(serviceOptions.openDecisionLimit ?? OPEN_DECISION_DEFAULT_LIMIT), 1),
    OPEN_DECISION_MAX_LIMIT,
  );
  async function list(companyId: string, options: AttentionListOptions = {}): Promise<AttentionFeed> {
      if (options.all && !options.queue && !options.allowUnscopedAll) {
        throw badRequest("all requires a queue filter");
      }
      const includeDismissed = options.includeDismissed === true;
      const now = serviceOptions.now?.() ?? Date.now();
      const summaryOnly = options.summaryOnly === true;
      const includeQueues = !summaryOnly || Boolean(options.queue?.trim());
      const view: AttentionFeedView = options.view ?? "all";
      const timing = options.timing ?? createAttentionReadTiming();
      const readMode = summaryOnly ? "task_index" : "feed";

      return timing.run(
        {
          "attention.read.mode": readMode,
          "attention.read.view": view,
          "attention.read.all": options.all === true,
          "attention.read.include_queues": includeQueues,
        },
        async (setRootAttrs) => {
      // Cap concurrent SQL statements across all overlapping lanes (including
      // nested `issueService.listReviewAttention` and `listBlockerAttention`
      // fanouts) so one attention read stays strictly within its pool budget.
      const readDb = createStatementLimitedDb(db, ATTENTION_READ_CONCURRENCY);

      // Wave 0: actor read condition, company config, and viewer dismissals are
      // independent; fetch in one wave before fanning out the source lanes.
      const [readCondition, approvalReadCondition, companyConfig, dismissals] = await timing.time(
        "bootstrap",
        () =>
          Promise.all([
            options.precomputedReadCondition
              ? Promise.resolve(options.precomputedReadCondition)
              : options.actor
                ? issueReadSqlCondition(readDb, options.actor)
                : Promise.resolve(sql<boolean>`true`),
            options.actor && !options.excludeSources?.includes("approval")
              ? approvalReadSqlCondition(readDb, options.actor)
              : Promise.resolve(undefined),
            loadCompanyAttentionConfig(readDb, companyId),
            dismissalByKey(readDb, companyId, options.userId),
          ]),
      );
      const prefix = companyConfig.prefix;
      const collected: AttentionItem[] = [];
      // Raw audience inputs and important-change facts captured per item during
      // collection, keyed by dedup key, then resolved once after dedup.
      // Presentation-only references are also tracked by dedup key so project,
      // workspace, attachment, plan-doc, and blocking-issue hydration only runs
      // for the final visible page after view filtering and pagination.
      const audienceInputByDedupKey = new Map<string, AttentionAudienceInput>();
      const changeBasisByDedupKey = new Map<string, AttentionChangeBasis>();
      const obligationHintByDedupKey = new Map<string, AttentionObligationHint>();
      const contextIssueIdByDedupKey = new Map<string, string>();
      const imageIssueIdByDedupKey = new Map<string, string>();
      const interactionDetailMetaByDedupKey = new Map<string, {
        kind: string;
        payload: Record<string, unknown>;
        issueId: string;
        issue: Pick<IssueSubjectRow, "title"> | null;
      }>();
      const blockedOwnerByDedupKey = new Map<string, { id: string; identifier: string | null }>();
      const terminalBlockerStateByDedupKey = new Map<string, "stalled" | "needs_attention">();
      // Blocked issues that resolved to each terminal blocker. A child blocks
      // its blocked parent, which the relation-only work walk below does not
      // follow, so the count is the union of both sets.
      const blockedRootIdsByTerminal = new Map<string, Set<string>>();

      const add = (
        item: AttentionItem,
        audienceInput: AttentionAudienceInput,
        change: AttentionChangeBasis,
        obligation?: AttentionObligationHint | null,
      ) => {
        audienceInputByDedupKey.set(item.dedupKey, audienceInput);
        changeBasisByDedupKey.set(item.dedupKey, change);
        if (obligation) obligationHintByDedupKey.set(item.dedupKey, obligation);
        collected.push(item);
      };

      const includeApprovals = !options.excludeSources?.includes("approval");
      const includeAllSources = true;
      const includeJoins = !options.excludeSources?.includes("join_request");

      const {
        pre: {
          recoveryRows,
          reviewRows,
          companyAgentMap,
          visibleInteractionRows,
          pendingApprovalByIssueId,
          holdRuns,
        },
        pendingApprovals,
        openDecisions,
        bundleRows,
        pendingJoins,
        blockedIssues,
        blockedRowById,
        usedFastBlockedOrder,
        blockerAttentionOf,
        scheduledByRun,
        survivingFailedRows,
        openBudgetIncidents,
        erroredAgents,
        reviewRowById,
        fetchedIssues,
        reviewAttentionByIssueId,
      } = await loadAttentionSourceLanes({
        readDb,
        cacheDb: db,
        companyId,
        actor: options.actor,
        readCondition,
        approvalReadCondition,
        dismissals,
        timing,
        summaryOnly,
        includeQueues,
        includeApprovals,
        includeAllSources,
        includeJoins,
        all: options.all,
        openDecisionLimit,
      });

      const getExecutionIssue = (issueId: string | null | undefined): IssueSummaryRow | IssueSubjectRow | null => {
        if (!issueId) return null;
        const row = fetchedIssues.get(issueId);
        if (row) return row.conversationAgentId == null ? row : null;
        return reviewRowById.get(issueId) ?? blockedRowById.get(issueId) ?? null;
      };
      const getInteractionIssue = (issueId: string): IssueSummaryRow | IssueSubjectRow | null =>
        fetchedIssues.get(issueId) ?? reviewRowById.get(issueId) ?? blockedRowById.get(issueId) ?? null;
      // A request the agent asks in a 1:1 chat (a question, an approval, or a
      // decision) is a card for the chat's person, like the same request on a
      // task (PAP-15194). Run, recovery, blocker, and review cards still skip chats.
      const getRequestIssue = (issueId: string | null | undefined): IssueSummaryRow | IssueSubjectRow | null =>
        issueId ? getInteractionIssue(issueId) : null;

      if (includeApprovals) {
        for (const approval of pendingApprovals) {
          const linkedIssueId = approval.linkedIssueId ?? null;
          const linkedIssue = getRequestIssue(linkedIssueId);
          if (linkedIssueId && !linkedIssue) continue;
          const chatIssue = linkedIssue?.conversationAgentId ? linkedIssue : null;
          const dedupKey = `approval:${approval.id}`;
          const title = approvalTitle(approval.type, approval.payload);
          add(createItem({
            companyId,
            sourceKind: "approval",
            subject: {
              kind: "approval",
              id: approval.id,
              companyId,
              title,
              identifier: null,
              status: approval.status,
              href: `/${prefix}/approvals/${approval.id}`,
              metadata: {
                type: approval.type,
                requestedByAgentId: approval.requestedByAgentId,
                requestedByUserId: approval.requestedByUserId,
                issueId: approval.linkedIssueId ?? null,
              },
            },
            whyNow: "Approval is pending a user decision.",
            decisionVerbs: decisionVerbs(
              { id: "approve", label: "Approve", description: "Approve the request." },
              { id: "reject", label: "Reject", description: "Reject the request." },
              { id: "request_revision", label: "Request revision", description: "Send the request back for changes." },
            ),
            // Every approval, board approvals included, is answered on the card (PAP-775).
            inlineResolvable: true,
            entryRule: "approvals.status = 'pending'",
            exitRule: "Approval leaves pending status.",
            dedupKey,
            severity: "medium",
            activityAt: toIso(approval.updatedAt),
            createdAt: toIso(approval.createdAt),
            updatedAt: toIso(approval.updatedAt),
            relatedIssue: chatIssue ? issueSubject(prefix, chatIssue) : null,
            detail: approvalDetail(approval.type, approval.payload),
          }), { issueId: linkedIssueId, requestedByUserId: approval.requestedByUserId }, {
            // `updatedAt` moves only when the request (re)enters pending, e.g. a
            // resubmission with a revised proposal; comments do not touch it.
            content: approval.changeContent,
            since: approval.updatedAt,
            required: true,
          }, { key: `approval:${approval.id}`, anchor: true });
        }
      }

      for (const interaction of visibleInteractionRows) {
        const issue = getInteractionIssue(interaction.issueId);
        if (!issue) continue;
        const payload = readRecord(interaction.payload);
        const item = buildInteractionItem({
          companyId,
          prefix,
          interaction,
          issue,
          payload,
          companyAgentMap,
        });
        if (!summaryOnly) {
          contextIssueIdByDedupKey.set(item.dedupKey, interaction.issueId);
          imageIssueIdByDedupKey.set(item.dedupKey, interaction.issueId);
          interactionDetailMetaByDedupKey.set(item.dedupKey, {
            kind: interaction.kind,
            payload,
            issueId: interaction.issueId,
            issue,
          });
        }
        add(item, { issueId: interaction.issueId, addresseeUserId: interaction.addresseeUserId }, {
          content: interaction.changeContent,
          since: interaction.createdAt,
          required: interaction.required,
        });
      }

      if (includeAllSources) {
        const bundleTitleMap = new Map(bundleRows.map((row) => [row.id, row.title]));
        for (const decision of openDecisions) {
          const issue = getRequestIssue(decision.originIssueId);
          if (decision.originIssueId && !issue) continue;
          const dedupKey = `decision:${decision.id}`;
          if (!summaryOnly && issue) {
            contextIssueIdByDedupKey.set(dedupKey, issue.id);
          }
          add(createItem({
            companyId,
            sourceKind: "decision",
            subject: {
              kind: "decision",
              id: decision.id,
              companyId,
              title: decision.title,
              identifier: null,
              status: decision.status,
              href: `/${prefix}/decisions?decisionId=${decision.id}`,
              metadata: {
                originIssueId: decision.originIssueId,
                originAgentId: decision.originAgentId,
                bundleId: decision.bundleId,
                bundleTitle: decision.bundleId ? bundleTitleMap.get(decision.bundleId) ?? null : null,
              },
            },
            whyNow: "An agent decision is waiting for a user response.",
            decisionVerbs: decisionVerbs({ id: "decide", label: "Review", description: "Review and choose an option." }),
            inlineResolvable: true,
            entryRule: "decisions.status = 'open'",
            exitRule: "Decision is decided, expired, or cancelled.",
            dedupKey,
            severity: "medium",
            expiresAt: decision.expiresAt ? toIso(decision.expiresAt) : null,
            ruleKey: decision.ruleKey,
            activityAt: toIso(decision.updatedAt),
            createdAt: toIso(decision.createdAt),
            updatedAt: toIso(decision.updatedAt),
            relatedIssue: issue ? issueSubject(prefix, issue, `decision-${decision.id}`) : null,
            ...issueContext(issue),
            detail: { kind: "generic", summaryExcerpt: decision.body.slice(0, DETAIL_EXCERPT_LENGTH), images: [] },
          }), { issueId: decision.originIssueId }, {
            content: decision.changeContent,
            since: decision.createdAt,
          });
        }

        if (includeJoins) {
          for (const join of pendingJoins) {
            const label = join.requestType === "agent"
              ? join.agentName ?? "Agent join request"
              : join.requestEmailSnapshot ?? join.requestingUserId ?? "Human join request";
            const dedupKey = `join:${join.id}`;
            add(createItem({
              companyId,
              sourceKind: "join_request",
              subject: {
                kind: "join_request",
                id: join.id,
                companyId,
                title: label,
                identifier: null,
                status: join.status,
                href: `/${prefix}/settings/access`,
                metadata: {
                  requestType: join.requestType,
                  requestingUserId: join.requestingUserId,
                  adapterType: join.adapterType,
                },
              },
              whyNow: "Join request is pending approval.",
              decisionVerbs: decisionVerbs(
                { id: "approve", label: "Approve", description: "Approve this join request." },
                { id: "reject", label: "Reject", description: "Reject this join request." },
              ),
              inlineResolvable: true,
              entryRule: "join_requests.status = 'pending_approval'",
              exitRule: "Join request is approved or rejected.",
              dedupKey,
              severity: "medium",
              activityAt: toIso(join.updatedAt),
              createdAt: toIso(join.createdAt),
              updatedAt: toIso(join.updatedAt),
              relatedIssue: null,
              detail: genericDetail(label, []),
            }), { issueId: null, companyScoped: true }, {
              content: { requestType: join.requestType },
              since: join.createdAt,
            });
          }
        }

        for (const recovery of recoveryRows) {
          const shownNextAction = withoutRecoveryTextForSupportSession(options.actor, recovery).nextAction;
          const sourceIssue = getExecutionIssue(recovery.sourceIssueId);
          if (!sourceIssue) continue;
          const isProviderLimit = recovery.cause === "native_provider_usage_limit";
          if (isProviderLimit && ["done", "cancelled"].includes(sourceIssue.status)) continue;
          const run = isProviderLimit ? holdRuns.get(String(recovery.evidence?.runId)) : undefined;
          if (run?.taskId === sourceIssue.id && run.resumed) continue;
          const providerLimit = run?.taskId === sourceIssue.id
            ? providerLimitForHold(run, recovery.evidence, recovery.nextAction) : undefined;
          const queuedRetry = run && scheduledByRun.get(run.runId);
          if (providerLimit && queuedRetry) {
            providerLimit.state = queuedRetry.state;
            providerLimit.retryAt = queuedRetry.retryAt;
          }
          const recoveryIssue = recovery.recoveryIssueId ? getExecutionIssue(recovery.recoveryIssueId) : null;
          const dedupKey = `recovery:${recovery.kind}:${recovery.sourceIssueId}:${recovery.cause}:${recovery.fingerprint}`;
          if (!summaryOnly) {
            contextIssueIdByDedupKey.set(dedupKey, recovery.sourceIssueId);
            imageIssueIdByDedupKey.set(dedupKey, recovery.sourceIssueId);
          }
          add(createItem({
            companyId,
            sourceKind: "recovery_action",
            providerLimit,
            subject: {
              kind: "recovery_action",
              id: recovery.id,
              companyId,
              title: shownNextAction,
              identifier: null,
              status: recovery.status,
              href: recoveryIssue ? issueHref(prefix, recoveryIssue) : sourceIssue ? issueHref(prefix, sourceIssue) : null,
              metadata: {
                kind: recovery.kind,
                cause: recovery.cause,
                ownerType: recovery.ownerType,
                ownerUserId: recovery.ownerUserId,
                sourceIssueId: recovery.sourceIssueId,
                recoveryIssueId: recovery.recoveryIssueId,
              },
            },
            whyNow: recovery.status === "escalated"
              ? "Recovery action escalated to a human owner."
              : "Recovery action is assigned to a human owner.",
            // PAP-749 Rule 7: resolving, reassigning or cancelling a recovery
            // also sets the task's next status, so the card links to the recovery
            // control on the task instead of offering verbs it cannot complete.
            decisionVerbs: decisionVerbs(
              { id: "open_recovery", label: "Open recovery", description: "Resolve, reassign or cancel this recovery on its task." },
            ),
            inlineResolvable: false,
            entryRule: "issue_recovery_actions.status in ('active','escalated') and owner_type in ('user','board')",
            exitRule: "Recovery action resolves, is cancelled, or moves back to an agent/system owner.",
            dedupKey,
            severity: recovery.status === "escalated" ? "high" : "medium",
            activityAt: toIso(recovery.updatedAt),
            createdAt: toIso(recovery.createdAt),
            updatedAt: toIso(recovery.updatedAt),
            relatedIssue: sourceIssue ? issueSubject(prefix, sourceIssue) : null,
            ...issueContext(sourceIssue),
            detail: genericDetail(shownNextAction, []),
          }), {
            issueId: recovery.sourceIssueId,
            ownerUserId: recovery.ownerType === "user" ? recovery.ownerUserId : null,
            companyScoped: recovery.ownerType === "board" && !providerLimit,
          }, {
            // Escalation and a new next action are important; retry attempts
            // that only move `updatedAt` are not.
            content: { status: recovery.status, nextAction: recovery.nextAction },
            since: recovery.createdAt,
          });
        }

        const terminalCandidates = new Map<string, {
          issue: BlockedAttentionIssue;
          issueSummary: IssueSummaryRow | IssueSubjectRow | null;
          terminalSummary: IssueSummaryRow | IssueSubjectRow;
          state: "stalled" | "needs_attention";
        }>();
        const tiedTerminalCandidates = new Map<string, Array<{
          issue: BlockedAttentionIssue;
          issueSummary: IssueSummaryRow | IssueSubjectRow | null;
          terminalSummary: IssueSummaryRow | IssueSubjectRow;
          state: "stalled" | "needs_attention";
        }>>();

        for (const issue of blockedIssues) {
          const descriptor = issue.unblockDescriptor;
          const humanOwnerMatches = descriptor?.owner === "board"
            || (descriptor?.owner && "userId" in descriptor.owner && descriptor.owner.userId === options.userId);
          if (descriptor && humanOwnerMatches && isProspectiveBlockedTransition(issue)) {
            const issueSummary = getExecutionIssue(issue.id);
            const ownerDedupKey = `blocked-owner:${issue.id}:${issue.blockedTransitionAt.toISOString()}`;
            if (!summaryOnly) {
              if (issueSummary) contextIssueIdByDedupKey.set(ownerDedupKey, issueSummary.id);
              imageIssueIdByDedupKey.set(ownerDedupKey, issue.id);
              blockedOwnerByDedupKey.set(ownerDedupKey, { id: issue.id, identifier: issue.identifier });
            }
            add(createItem({
              companyId,
              sourceKind: "blocker_attention",
              subject: issueSubject(prefix, issueSummary ?? issue),
              whyNow: descriptor.action,
              decisionVerbs: decisionVerbs(
                { id: "unblock", label: "Unblock", description: descriptor.action },
                { id: "reassign", label: "Reassign", description: "Route this blocked issue to another owner." },
              ),
              inlineResolvable: false,
              entryRule: "blocked issue has a human-owned unblockDescriptor",
              exitRule: "Issue leaves blocked status.",
              dedupKey: ownerDedupKey,
              severity: "high",
              activityAt: toIso(issue.blockedTransitionAt),
              createdAt: toIso(issue.createdAt),
              updatedAt: toIso(issue.updatedAt),
              relatedIssue: null,
              ...issueContext(issueSummary),
              detail: {
                kind: "blocker",
                blockingIssue: null,
                images: [],
              },
            }), {
              issueId: issue.id,
              // A named user owner receives the card; a "board" owner falls through
              // to the issue chain (PAP-749 plan §1, "Other sources").
              ownerUserId: descriptor.owner && typeof descriptor.owner === "object" && "userId" in descriptor.owner
                ? descriptor.owner.userId
                : null,
            }, {
              content: { action: descriptor.action },
              since: issue.blockedTransitionAt,
            }, { key: `blocked:${issue.id}`, anchor: true });
          }
          const blockerAttention = blockerAttentionOf(issue);
          if (!terminalBlockerRequiresAttention(blockerAttention)) continue;
          const issueSummary = getExecutionIssue(issue.id);
          const terminalIssueId = blockerAttention.terminalBlockerIssueId ?? issue.id;
          const terminalSummary = getExecutionIssue(terminalIssueId)
            ?? (terminalIssueId === issue.id ? issueSummary ?? issue : null);
          if (!terminalSummary) continue;
          const candidateEntry = {
            issue,
            issueSummary,
            terminalSummary,
            state: blockerAttention.state,
          };
          if (terminalIssueId !== issue.id) {
            const roots = blockedRootIdsByTerminal.get(terminalIssueId) ?? new Set<string>();
            roots.add(issue.id);
            blockedRootIdsByTerminal.set(terminalIssueId, roots);
          }
          const current = terminalCandidates.get(terminalIssueId);
          if (!current || issue.updatedAt > current.issue.updatedAt) {
            terminalCandidates.set(terminalIssueId, candidateEntry);
            tiedTerminalCandidates.delete(terminalIssueId);
          } else if (
            usedFastBlockedOrder
            && issue.updatedAt.getTime() === current.issue.updatedAt.getTime()
          ) {
            const tied = tiedTerminalCandidates.get(terminalIssueId) ?? [current];
            tied.push(candidateEntry);
            tiedTerminalCandidates.set(terminalIssueId, tied);
          }
        }

        if (tiedTerminalCandidates.size > 0) {
          const tiedGroups = new Map(
            [...tiedTerminalCandidates.entries()].map(([terminalIssueId, entries]) => [
              terminalIssueId,
              entries.map((entry) => entry.issue),
            ]),
          );
          const winners = await resolveTiedBlockedRootWinners(readDb, companyId, tiedGroups);
          for (const [terminalIssueId, winner] of winners) {
            const match = tiedTerminalCandidates.get(terminalIssueId)?.find((entry) => entry.issue.id === winner.id);
            if (match) terminalCandidates.set(terminalIssueId, match);
          }
        }

        for (const [terminalIssueId, candidate] of terminalCandidates) {
          const dedupKey = `blocker:${terminalIssueId}`;
          if (!summaryOnly) {
            contextIssueIdByDedupKey.set(dedupKey, terminalIssueId);
            imageIssueIdByDedupKey.set(dedupKey, terminalIssueId);
            terminalBlockerStateByDedupKey.set(dedupKey, candidate.state);
          }
          add(createItem({
            companyId,
            sourceKind: "blocker_attention",
            subject: issueSubject(prefix, candidate.terminalSummary),
            whyNow: candidate.state === "needs_attention"
              ? "Blocks 0 tasks and needs human attention."
              : "Blocks 0 tasks; choose the next owner or action.",
            decisionVerbs: decisionVerbs(
              { id: "unblock", label: "Unblock", description: "Repair or replace the stalled blocker path." },
              { id: "reassign", label: "Reassign", description: "Assign the stalled blocker to a live owner." },
              { id: "nudge", label: "Nudge", description: "Wake or prompt the current owner." },
            ),
            inlineResolvable: false,
            entryRule: `terminal blocker has a non-live blockerAttention.state = '${candidate.state}'`,
            exitRule: "The blocking tree becomes live or no open work remains blocked.",
            dedupKey,
            severity: "high",
            activityAt: toIso(candidate.terminalSummary.updatedAt),
            createdAt: toIso(candidate.terminalSummary.createdAt),
            updatedAt: toIso(candidate.terminalSummary.updatedAt),
            relatedIssue: candidate.issueSummary ? issueSubject(prefix, candidate.issueSummary) : null,
            ...issueContext(candidate.terminalSummary),
            detail: {
              kind: "blocker",
              blockingIssue: null,
              blockedTaskCount: 0,
              images: [],
            },
          }), { issueId: terminalIssueId }, {
            content: { state: candidate.state },
            since: candidate.terminalSummary.updatedAt,
          }, { key: `blocked:${terminalIssueId}`, anchor: true });
        }

        for (const review of reviewRows) {
          const state = parseIssueExecutionState(review.executionState);
          const currentParticipant = state?.status === "pending" ? state.currentParticipant : null;
          const hasHumanParticipant = currentParticipant?.type === "user";
          const pendingApprovalId = pendingApprovalByIssueId.get(review.id) ?? null;
          const reviewAttention = reviewAttentionByIssueId.get(review.id);
          const stalled = reviewAttention?.state === "stalled";
          if (!requiresReviewAttention({ hasHumanParticipant, hasUserAssignee: Boolean(review.assigneeUserId),
            hasPendingApproval: Boolean(pendingApprovalId), stalled })) continue;
          const issue = summaryOnly ? review : getExecutionIssue(review.id);
          if (!issue) continue;
          const dedupKey = `review:${review.id}`;
          if (!summaryOnly) {
            contextIssueIdByDedupKey.set(dedupKey, review.id);
            imageIssueIdByDedupKey.set(dedupKey, review.id);
          }
          // A stalled review carries no interaction/approval/monitor to open, so
          // it is resolved in-row with the three review verbs (PAP-16080 §4.4).
          // Covered reviews still deep-link — their real action lives elsewhere
          // (the pending interaction/approval card, a monitor, a live run).
          const reviewSubject = issueSubject(prefix, issue);
          add(createItem({
            companyId,
            sourceKind: "review",
            subject: stalled
              ? { ...reviewSubject, metadata: { ...reviewSubject.metadata, reviewAttentionState: "stalled" } }
              : reviewSubject,
            whyNow: stalled
              ? "Issue is in review without a maintained reviewer, interaction, approval, monitor, run, wake, or recovery path."
              : pendingApprovalId
              ? "Issue is in review with a linked pending approval."
              : hasHumanParticipant
                ? "Issue is in review and the current execution participant is a user."
                : "Issue is in review and assigned to a user.",
            decisionVerbs: stalled
              ? decisionVerbs(
                  { id: "choose_review_path", label: "Choose review path", description: "Add a reviewer or waiting path, return the issue to work, or accept it." },
                  { id: "request_changes", label: "Request changes", description: "Return the issue to the assignee with changes requested." },
                )
              : decisionVerbs(
                  { id: "approve", label: "Approve", description: "Approve the review and advance the issue." },
                  { id: "request_changes", label: "Request changes", description: "Return the issue to the assignee with changes requested." },
                ),
            inlineResolvable: stalled,
            entryRule: stalled
              ? "issues.status = 'in_review' and reviewAttention.state = 'stalled'."
              : "issues.status = 'in_review' and human reviewer, user assignee, or linked pending approval exists.",
            exitRule: "Issue leaves in_review or the human review path resolves.",
            dedupKey,
            severity: stalled ? "high" : "medium",
            activityAt: toIso(review.updatedAt),
            createdAt: toIso(review.createdAt),
            updatedAt: toIso(review.updatedAt),
            relatedIssue: null,
            ...issueContext(issue),
            detail: genericDetail(review.title, []),
          }), {
            issueId: review.id,
            reviewParticipantUserId: currentParticipant?.type === "user" ? currentParticipant.userId : null,
          }, {
            // A new review round (stage or decision) or a newly linked approval
            // is important; the reviewer is audience, not content.
            content: {
              stalled,
              pendingApprovalId,
              stageId: state?.currentStageId ?? null,
              lastDecisionId: state?.lastDecisionId ?? null,
            },
            since: review.updatedAt,
            // Rule 11: the in-review state of a task that waits on its approval is
            // the approval's obligation. A configured human review stage is an
            // independent quality gate and keeps its own card.
          }, pendingApprovalId && !hasHumanParticipant && !stalled
            ? { key: `approval:${pendingApprovalId}`, anchor: false }
            : null);
        }

        const hiddenRuns = await runsHiddenFromSupportSession(readDb, options.actor, companyId, survivingFailedRows.map((run) => run.id));
        for (const row of survivingFailedRows) {
          const run = hiddenRuns.has(row.id) ? { ...row, error: null, exhaustionMessage: null } : row;
          const issueId = run.boundTaskId ?? readRunIssueId(run.contextSnapshot);
          const scheduledLimit = scheduledByRun.get(run.id);
          const issue = issueId ? getExecutionIssue(issueId) : null;
          if (issueId && (!issue || ["done", "cancelled"].includes(issue.status))) continue;
          const providerLimit = scheduledLimit ?? ("providerRetryAt" in run && issueId && run.providerLimited
            ? providerLimitForHold({ runId: run.id, agentId: run.agentId, agentName: run.agentName, account: run.account, taskId: issueId },
              { providerLimitResetAt: run.providerRetryAt }, "") : undefined);
          const dedupKey = `run:${run.id}`;
          if (!summaryOnly && issueId) {
            if (issue) contextIssueIdByDedupKey.set(dedupKey, issue.id);
            imageIssueIdByDedupKey.set(dedupKey, issueId);
          }
          add(createItem({
            companyId,
            sourceKind: "failed_run",
            providerLimit,
            subject: {
              kind: "run",
              id: run.id,
              companyId,
              title: `${run.agentName} run ${run.status}`,
              identifier: null,
              status: run.status,
              href: `/${prefix}/agents/${run.agentId}/runs/${run.id}`,
              metadata: {
                agentId: run.agentId,
                agentName: run.agentName,
                issueId,
                errorCode: run.errorCode,
                error: run.error ? withoutSqlStatementText(run.error) : run.error,
                retryExhaustedReason: run.exhaustionMessage,
              },
            },
            whyNow: "Run failed after automatic retries were exhausted.",
            // PAP-749 Rule 7: offer only what works. Retry uses the task retry
            // (POST /issues/:id/retry); reassigning happens on the task; hiding
            // the card is "Archive for me" in the Close… menu.
            decisionVerbs: issueId
              ? decisionVerbs(
                  { id: "retry", label: "Retry", description: "Retry the task's failed run." },
                  { id: "inspect", label: "Open run", description: "Open the run log to see why it failed." },
                )
              : decisionVerbs(
                  { id: "inspect", label: "Open run", description: "Open the run log to see why it failed." },
                ),
            inlineResolvable: Boolean(issueId),
            entryRule: "latest failed/timed_out run has a Bounded retry exhausted lifecycle event.",
            exitRule: "A newer run exists for the same issue/agent pair or the row is dismissed.",
            dedupKey,
            severity: "high",
            activityAt: toIso(run.finishedAt ?? run.updatedAt ?? run.createdAt),
            createdAt: toIso(run.createdAt),
            updatedAt: toIso(run.updatedAt),
            relatedIssue: issue ? issueSubject(prefix, issue) : null,
            ...issueContext(issue),
            detail: {
              kind: "failed_run",
              agentName: run.agentName,
              // Rows saved before SQL text was kept out of run errors still carry it.
              failureReasonExcerpt: excerpt((run.error ? withoutSqlStatementText(run.error) : null) ?? run.exhaustionMessage ?? run.errorCode),
              images: [],
            },
          }), { issueId, companyScoped: !providerLimit }, {
            // Each failed run is its own card; nothing about it changes later.
            content: null,
            since: run.finishedAt ?? run.updatedAt ?? run.createdAt,
            // Rule 11: a failed run joins the card for the task it blocks, if any.
          }, issueId && !providerLimit ? { key: `blocked:${issueId}`, anchor: false } : null);
        }

        for (const incident of openBudgetIncidents) {
          const observedPercent = budgetObservedPercent(incident.amountObserved, incident.amountLimit);
          if (incident.thresholdType !== "hard" && observedPercent < ATTENTION_BUDGET_WARNING_PERCENT) continue;
          const dedupKey = `budget:${incident.policyId}:${toIso(incident.windowStart)}:${incident.thresholdType}`;
          add(createItem({
            companyId,
            sourceKind: "budget_alert",
            subject: {
              kind: "budget_incident",
              id: incident.id,
              companyId,
              title: `${incident.scopeName} budget ${incident.thresholdType === "hard" ? "hard stop" : "warning"}`,
              identifier: null,
              status: incident.status,
              href: `/${prefix}/costs`,
              metadata: {
                policyId: incident.policyId,
                scopeType: incident.scopeType,
                scopeId: incident.scopeId,
                thresholdType: incident.thresholdType,
                amountObserved: incident.amountObserved,
                amountLimit: incident.amountLimit,
                observedPercent,
                approvalId: incident.approvalId,
                approvalStatus: incident.approvalStatus,
              },
            },
            whyNow: incident.thresholdType === "hard"
              ? "Budget hard stop was reached."
              : "Budget crossed the 85% warning threshold.",
            decisionVerbs: decisionVerbs(
              { id: "raise_budget_and_resume", label: "Raise limit", description: "Raise the budget limit and resume paused work." },
              { id: "keep_paused", label: "Keep paused", description: "Dismiss or keep the budget stop in place." },
            ),
            inlineResolvable: true,
            entryRule: "open budget incident is hard, or soft with observed spend >= 85% of limit.",
            exitRule: "Budget incident is resolved or dismissed.",
            dedupKey,
            severity: incident.thresholdType === "hard" ? "high" : "medium",
            activityAt: toIso(incident.updatedAt),
            createdAt: toIso(incident.createdAt),
            updatedAt: toIso(incident.updatedAt),
            relatedIssue: null,
            detail: {
              kind: "budget",
              observedPercent,
              amountObserved: incident.amountObserved,
              amountLimit: incident.amountLimit,
              images: [],
            },
          }), {
            issueId: null,
            companyScoped: true,
            // A hard stop pauses work, so the budget owner also gets it (task 1d).
            escalatesToBudgetOwner: incident.thresholdType === "hard",
          }, {
            // Spend creeping upward inside one incident is not a new choice.
            content: { status: incident.status },
            since: incident.createdAt,
            // Rule 11 (PAP-768): the hard stop and its override approval are one
            // card. The stop leads; the approval, which has no owner of its own,
            // is its evidence and leaves Unassigned.
          }, incident.thresholdType === "hard" && incident.approvalId
            ? { key: `approval:${incident.approvalId}`, anchor: true }
            : null);
        }

        const knownLimitRuns = new Set(collected.flatMap(item => item.providerLimit ? [item.providerLimit.runId] : []));
        const unresolvedErrors = erroredAgents.flatMap(agent => agent.lastRunId && !knownLimitRuns.has(agent.lastRunId)
          ? [agent.lastRunId] : []);
        for (const run of await recoveredProviderRuns(readDb, companyId, unresolvedErrors, readCondition)) knownLimitRuns.add(run.id);
        for (const agent of erroredAgents) {
          const shownError = withoutAgentErrorForSupportSession(options.actor, agent).errorReason;
          if (agent.lastRunId && knownLimitRuns.has(agent.lastRunId) && agent.lastError && agent.errorReason
            && (agent.errorReason === agent.lastError || agent.errorReason === agent.lastError.slice(0, 499) + "…")) continue;
          const dedupKey = `agent_error:${agent.id}`;
          add(createItem({
            companyId,
            sourceKind: "agent_error_alert",
            subject: {
              kind: "agent",
              id: agent.id,
              companyId,
              title: agent.name,
              identifier: null,
              status: agent.status,
              href: `/${prefix}/agents/${agent.id}`,
              metadata: { role: agent.role, errorReason: shownError },
            },
            whyNow: "Agent is in error status and needs operator action or dismissal.",
            // PAP-749 Rule 7: the fix happens on the agent page; hiding the alert
            // is "Archive for me" in the Close… menu.
            decisionVerbs: decisionVerbs(
              { id: "inspect", label: "Inspect", description: "Inspect the agent error." },
            ),
            inlineResolvable: false,
            entryRule: "agents.status = 'error'",
            exitRule: "Agent leaves error status or the row is dismissed.",
            dedupKey,
            severity: "high",
            activityAt: toIso(agent.updatedAt),
            createdAt: toIso(agent.createdAt),
            updatedAt: toIso(agent.updatedAt),
            relatedIssue: null,
            detail: {
              kind: "agent_error",
              agentName: agent.name,
              failureReasonExcerpt: excerpt(shownError),
              images: [],
            },
          }), { issueId: null, companyScoped: true }, {
            content: { errorReason: agent.errorReason },
            since: agent.updatedAt,
          });
        }
      }

      const providerTasks = new Set(collected.flatMap(item => item.providerLimit && item.relatedIssue ? [item.relatedIssue.id] : []));
      const deduped = new Map<string, AttentionItem>();
      for (const item of collected) {
        // The active hold already explains this terminal task's stalled path. An
        // explicit unblock request has its own key and stays independently actionable.
        if (item.sourceKind === "blocker_attention" && item.dedupKey === `blocker:${item.subject.id}`
          && providerTasks.has(item.subject.id)) continue;
        const current = deduped.get(item.dedupKey);
        deduped.set(item.dedupKey, current ? betterDuplicate(current, item) : item);
      }

      // Resolve each surviving item's audience exactly once (PAP-749 plan §1,
      // Rule 2). The instigator step walks the parent chain, so batch the
      // per-issue context lookup across every item rather than per source.
      const dedupedItems = [...deduped.values()];
      const summaryEnrichmentPromise = dedupedItems.length > 0
        ? enrichAttentionItemsForSummary(readDb, companyId, dedupedItems, now)
        : Promise.resolve(dedupedItems);
      void summaryEnrichmentPromise.catch(() => undefined);

      const currentItems = await timing.time("audience", async () => {
        const audienceContextIssueIds = dedupedItems.flatMap((item) => {
          const input = audienceInputByDedupKey.get(item.dedupKey) ?? { issueId: null };
          if (!input.issueId) return [];
          if (summaryOnly) {
            const change = changeBasisByDedupKey.get(item.dedupKey) ?? { content: null, since: item.createdAt };
            if (!needsAudienceContextInSummary(input, change, now, ATTENTION_STALE_AFTER_DAYS)) return [];
          }
          return [input.issueId];
        });
        const hasProviderLimitDismissal = hasProviderLimitDismissalKey(dismissals);
        const hasRetryChainItems = dedupedItems.some((item) => item.providerLimit?.grouping === "retry_chain");
        const audienceContextPromise = resolveIssueAudienceContextMap(
          readDb,
          companyId,
          audienceContextIssueIds,
        );
        const earlyRetryChainsPromise = !hasProviderLimitDismissal && hasRetryChainItems
          ? attachProviderRetryChains(readDb, companyId, dedupedItems, EMPTY_DISMISSAL_MAP)
          : Promise.resolve(new Map<string, string>());
        const [audienceContext, earlyLegacyLimitDismissals] = await Promise.all([
          audienceContextPromise,
          earlyRetryChainsPromise,
        ]);
        const audienceConfig: AttentionAudienceCompanyConfig = {
          defaultDecisionOwnerUserId: companyConfig.defaultDecisionOwnerUserId,
          budgetOwnerUserId: companyConfig.budgetOwnerUserId,
        };
        const resolvedItems: AttentionItem[] = [];
        for (const item of dedupedItems) {
          const input = audienceInputByDedupKey.get(item.dedupKey) ?? { issueId: null };
          const ctx = input.issueId ? audienceContext.get(input.issueId) ?? null : null;
          const change = changeBasisByDedupKey.get(item.dedupKey) ?? { content: null, since: item.createdAt };
          const keepForViewer = resolveAttentionItemAudienceState({
            item,
            input,
            ctx,
            change,
            audienceConfig,
            userId: options.userId,
            summaryOnly,
            now,
          });
          if (!keepForViewer) continue;
          resolvedItems.push(item);
        }
        // Rule 11: one card for each obligation. Members share one placement, so
        // the fingerprint below reads the obligation's audience.
        assignAttentionObligations(resolvedItems, obligationHintByDedupKey);
        const legacyLimitDismissals = hasProviderLimitDismissal && hasRetryChainItems
          ? await attachProviderRetryChains(readDb, companyId, resolvedItems, dismissals)
          : earlyLegacyLimitDismissals;
        groupProviderLimits(resolvedItems, legacyLimitDismissals);
        for (const item of resolvedItems) {
          if (summaryOnly && !dismissals.has(item.dismissalKey)) continue;
          const change = changeBasisByDedupKey.get(item.dedupKey) ?? { content: null, since: item.createdAt };
          applyAttentionItemDismissalState({
            item,
            content: change.content,
            userId: options.userId,
            dismissals,
            now,
          });
        }
        return resolvedItems;
      });

      const activitySince = parseActivityBoundary(options.activitySince, "activitySince");
      const activityUntil = parseActivityBoundary(options.activityUntil, "activityUntil");
      if (activitySince != null && activityUntil != null && activitySince > activityUntil) {
        throw badRequest("activitySince must be before or equal to activityUntil");
      }
      const queueKey = options.queue?.trim() || null;
      const hiddenForViewer = (item: AttentionItem) => item.dismissal?.isActive === true;
      const automatic = (item: AttentionItem) => Boolean(item.providerLimit && item.providerLimit.state !== "needs_retry");
      const waitingForViewer = (item: AttentionItem) => hiddenForViewer(item)
        ? item.dismissal?.kind === "snooze"
        : automatic(item) && (item.audience.kind !== "user" || item.audience.userId === options.userId);

      const collectedItems = currentItems.sort(compareAttentionItems);
      let waitingCount = 0;
      let nextSnoozeAt: string | null = null;
      const viewCounts: AttentionViewCounts = { mine: 0, unassigned: 0, company: 0, archived: 0, all: 0 };
      let eagerBlockedWorkCountsPromise: Promise<Map<string, Set<string>>> | null = null;

      const visibleItems = await timing.time("enrichment", async (setEnrichAttrs) => {
        const summaryItems = applySummaryEnrichmentFlags(collectedItems, await summaryEnrichmentPromise);
        // Rule 11: evidence shows and hides with its lead, so archiving, snoozing
        // or filtering the one card never leaves part of the obligation behind.
        const summaryById = new Map(summaryItems.map((item) => [item.id, item]));
        const summaryLeadOf = (item: AttentionItem) =>
          isObligationEvidence(item) ? summaryById.get(item.obligationLeadId!) ?? item : item;

        // One count per view for the switch, the Unassigned banner and the shared
        // badge. Counted before the view, date and queue
        // filters and pagination, so every surface reads the same numbers. The
        // three audience views and Everyone skip the cards this person archived
        // or snoozed; the Archived tab counts exactly those. Only For
        // you is the badge. Each obligation counts once, as its lead.
        for (const item of summaryItems) {
          if (summaryLeadOf(item) !== item) continue;
          if (item.archivedAt) continue;
          if (item.snoozedUntil && timestamp(item.snoozedUntil) > now) continue;
          if (waitingForViewer(item)) waitingCount++;
          if (hiddenForViewer(item)) {
            viewCounts.archived += 1;
            const until = item.dismissal?.snoozedUntil;
            if (until && (!nextSnoozeAt || until < nextSnoozeAt)) nextSnoozeAt = until;
            continue;
          }
          if (automatic(item)) continue;
          for (const countedView of ATTENTION_PERSONAL_VIEWS) {
            if (countedView === "archived") continue;
            if (audienceMatchesView(item.audience, countedView, options.userId)) viewCounts[countedView] += 1;
          }
        }

        const viewMatchedItems = summaryItems.filter((member) => {
          const item = summaryLeadOf(member);
          if (view === "waiting") {
            if (!waitingForViewer(item)) return false;
          } else if (view === "archived") {
            if (!hiddenForViewer(item)) return false;
          } else {
            if (view !== "all" && !audienceMatchesView(item.audience, view, options.userId)) return false;
            if (!includeDismissed && (hiddenForViewer(item) || automatic(item))) return false;
          }
          if (options.archived === true ? !item.archivedAt : Boolean(item.archivedAt)) return false;
          if (!includeDismissed && item.snoozedUntil && timestamp(item.snoozedUntil) > now) return false;
          const activity = timestamp(item.activityAt);
          if (activitySince != null && activity < activitySince) return false;
          if (activityUntil != null && activity > activityUntil) return false;
          return true;
        });

        if (!includeQueues) {
          return viewMatchedItems;
        }

        if (viewMatchedItems.length === 0) {
          setEnrichAttrs({ "attention.read.queue_materialized": false });
          return viewMatchedItems;
        }

        if (!summaryOnly && !queueKey) {
          const eagerTerminalBlockerIds = viewMatchedItems.flatMap((item) =>
            item.sourceKind === "blocker_attention" && terminalBlockerStateByDedupKey.has(item.dedupKey)
              ? [item.subject.id]
              : [],
          );
          if (eagerTerminalBlockerIds.length > 0) {
            eagerBlockedWorkCountsPromise = timing.time("blocked_work_counts", () =>
              blockedWorkMap(readDb, companyId, eagerTerminalBlockerIds),
            );
            void eagerBlockedWorkCountsPromise.catch(() => undefined);
          }
        }

        const [{ queueRows, triageRows, materialized }, retentionBySource] = await Promise.all([
          materializeAndReadQueueAndTriage(db, readDb, companyId, viewMatchedItems),
          decisionRetentionService(readDb).syncItems(companyId, viewMatchedItems),
        ]);
        setEnrichAttrs({ "attention.read.queue_materialized": materialized });
        // Defer agent-name presentation hydration to the final visible page.
        const enrichedCandidates = await enrichAttentionItems(
          readDb,
          companyId,
          viewMatchedItems,
          now,
          { queueRows, triageRows, retentionBySource },
        );
        const enrichedById = new Map(enrichedCandidates.map((item) => [item.id, item]));
        const enrichedLeadOf = (item: AttentionItem) =>
          isObligationEvidence(item) ? enrichedById.get(item.obligationLeadId!) ?? item : item;
        return enrichedCandidates.filter((member) => {
          const item = enrichedLeadOf(member);
          if (options.archived === true ? !item.archivedAt : Boolean(item.archivedAt)) return false;
          if (!includeDismissed && item.snoozedUntil && timestamp(item.snoozedUntil) > now) return false;
          if (queueKey && !item.queues.some((queue) => queue.key === queueKey)) return false;
          return true;
        });
      });

      const countsBySourceKind = emptyCounts();
      for (const item of visibleItems) countsBySourceKind[item.sourceKind] += 1;

      const waiting = { ...(waitingCount ? { waitingCount } : {}), ...(nextSnoozeAt ? { nextSnoozeAt } : {}) };
      const summary: AttentionSummary = { companyId, ...waiting, generatedAt: new Date().toISOString(), totalCount: visibleItems.length, deskBadgeCount: viewCounts.mine, viewCounts, countsBySourceKind };
      if (summaryOnly) {
        setRootAttrs({
          "attention.read.total_count": summary.totalCount,
          "attention.read.item_count": visibleItems.length,
        });
        return { ...summary, nextCursor: null, items: visibleItems };
      }

      const requestedSort = options.sort;
      if (requestedSort !== undefined && requestedSort !== "activity" && requestedSort !== "decide" && requestedSort !== "priority") {
        throw badRequest("sort must be 'activity', 'decide', or 'priority'");
      }
      const prioritizationSvc = options.userId && (requestedSort === "priority" || options.view === "mine")
        ? decisionPrioritizationService(db)
        : null;
      const attachedPrioritization = prioritizationSvc
        ? await timing.time("prioritization", () =>
            prioritizationSvc.attachCachedScoresForRead(companyId, options.userId!, visibleItems),
          )
        : undefined;
      let prioritization = attachedPrioritization?.meta;
      const sort: AttentionSortMode = requestedSort
        ?? (options.view === "mine" && prioritization?.active ? "priority" : "activity");
      let effectiveLimit = ATTENTION_PAGE_DEFAULT_LIMIT;
      if (options.all) {
        if (options.cursor || options.limit !== undefined) {
          throw badRequest("all cannot be combined with cursor or limit");
        }
      } else {
        effectiveLimit = options.limit ?? ATTENTION_PAGE_DEFAULT_LIMIT;
        if (!Number.isInteger(effectiveLimit) || effectiveLimit < 1 || effectiveLimit > ATTENTION_PAGE_MAX_LIMIT) {
          throw badRequest(`limit must be an integer between 1 and ${ATTENTION_PAGE_MAX_LIMIT}`);
        }
      }

      const loadPresentationFor = (targetItems: readonly AttentionItem[]) =>
        timing.time("presentation", () =>
          loadAttentionPresentationBundle({
            readDb,
            companyId,
            items: targetItems,
            userId: options.userId,
            actor: options.actor,
            readCondition,
            companyAgentMap,
            contextIssueIdByDedupKey,
            imageIssueIdByDedupKey,
            interactionDetailMetaByDedupKey,
            blockedOwnerByDedupKey,
            readMetadataAgentId,
          }),
        );

      // Compute blocked-work weights only for terminal blockers that survived
      // view/archive/snooze/date/queue filtering, before ranking by weight.
      const visibleTerminalBlockerIds = visibleItems.flatMap((item) =>
        item.sourceKind === "blocker_attention" && terminalBlockerStateByDedupKey.has(item.dedupKey)
          ? [item.subject.id]
          : [],
      );
      let overlappedPresentationBundle: AttentionPresentationBundle | null = null;
      if (visibleTerminalBlockerIds.length > 0) {
        const terminalFactsPromise = terminalBlockerFactsMap(readDb, companyId, visibleTerminalBlockerIds, readCondition);
        void terminalFactsPromise.catch(() => undefined);
        let blockedWork: Map<string, Set<string>>;
        if (eagerBlockedWorkCountsPromise) {
          blockedWork = await eagerBlockedWorkCountsPromise;
        } else {
          const pageSetKnownBeforeSort =
            options.all === true || (!options.cursor && visibleItems.length <= effectiveLimit);
          const blockedCountsPromise = timing.time("blocked_work_counts", () =>
            blockedWorkMap(readDb, companyId, visibleTerminalBlockerIds),
          );
          if (pageSetKnownBeforeSort && visibleItems.length > 0) {
            [blockedWork, overlappedPresentationBundle] = await Promise.all([
              blockedCountsPromise,
              loadPresentationFor(visibleItems),
            ]);
          } else {
            blockedWork = await blockedCountsPromise;
          }
        }
        const terminalFacts = await terminalFactsPromise;
        for (const item of visibleItems) {
          const state = terminalBlockerStateByDedupKey.get(item.dedupKey);
          if (!state || item.sourceKind !== "blocker_attention") continue;
          const blockedTaskCount = new Set([
            ...(blockedWork.get(item.subject.id) ?? []),
            ...(blockedRootIdsByTerminal.get(item.subject.id) ?? []),
          ]).size;
          const taskLabel = blockedTaskCount === 1 ? "task" : "tasks";
          const facts = terminalFacts.get(item.subject.id);
          const ownerLine = terminalBlockerOwnerLine(facts, options.userId);
          const cause = terminalBlockerCause(facts, now);
          // Say why the card exists (cause), who owns the next step and what it
          // is, then how much work waits on it.
          item.whyNow = [
            cause,
            cause === TERMINAL_BLOCKER_UNASSIGNED_CAUSE && ownerLine === "Owner: none." ? null : ownerLine,
            `Blocks ${blockedTaskCount} ${taskLabel}.`,
          ].filter(Boolean).join(" ");
          const unblockAction = facts?.unblockAction;
          if (unblockAction) {
            item.decisionVerbs = item.decisionVerbs.map((verb) =>
              verb.id === "unblock" ? { ...verb, description: unblockAction } : verb);
          }
          if (item.detail?.kind === "blocker") {
            item.detail = { ...item.detail, blockedTaskCount };
          }
        }
      }

      const selectedComparator = sort === "decide"
        ? (left: AttentionItem, right: AttentionItem) => compareDecideItems(left, right, now)
        : sort === "priority"
          ? (left: AttentionItem, right: AttentionItem) => comparePriorityItems(left, right, now, compareAttentionItems)
          : compareAttentionItems;
      const sortedItems = visibleItems.sort(selectedComparator);
      // In priority mode, blocker weight is already applied within each priority
      // tier inside `comparePriorityItems` so an undated heavy blocker cannot
      // displace a due-today/imminent Tier 0 guardrail.
      const blockerOrdered = sort === "priority"
        ? sortedItems
        : orderBlockedAttentionByWeight(sortedItems, selectedComparator);
      const rankedItems = keepObligationsTogether(blockerOrdered)
        .map((item, index) => ({ ...item, rank: index + 1 }));
      let items: AttentionItem[];
      let nextCursor: string | null;
      if (options.all) {
        items = rankedItems;
        nextCursor = null;
      } else {
        let pageStart = 0;
        if (options.cursor) {
          const cursorItemId = decodeCursor(options.cursor, sort);
          const cursorIndex = rankedItems.findIndex((item) => item.id === cursorItemId);
          if (cursorIndex < 0) throw badRequest("Attention cursor no longer matches the filtered feed");
          pageStart = cursorIndex + 1;
        }
        items = rankedItems.slice(pageStart, pageStart + effectiveLimit);
        const hasNextPage = pageStart + items.length < rankedItems.length;
        nextCursor = hasNextPage && items.length > 0 ? encodeCursor(sort, items[items.length - 1]!) : null;
      }

      // Hydrate presentation-only metadata (project/workspace, attachments,
      // plan documents, blocking-issue banners, agent names, transfer actors,
      // inline thread interactions, and training examples) only for the final
      // returned page in one wave.
      if (items.length > 0) {
        const presentationBundle = overlappedPresentationBundle ?? await loadPresentationFor(items);
        applyAttentionPresentationBundle({
          items,
          bundle: presentationBundle,
          userId: options.userId,
          contextIssueIdByDedupKey,
          imageIssueIdByDedupKey,
          interactionDetailMetaByDedupKey,
          blockedOwnerByDedupKey,
          interactionDetail,
          resolveBlockingIssue,
          issueImages,
          readMetadataAgentId,
          readMetadataRequesterUserId,
        });
        if (options.actor) {
          await redactUnreadablePrivateAgentsOnAttentionItems(readDb, companyId, options.actor, items);
        }
      }

      if (prioritizationSvc && attachedPrioritization && options.userId && items.length > 0 && options.actor?.type !== "agent") {
        prioritization = await timing.time("prioritization", () =>
          prioritizationSvc.enqueueUnscoredForRead(companyId, options.userId!, items, attachedPrioritization),
        );
      }

      setRootAttrs({
        "attention.read.total_count": rankedItems.length,
        "attention.read.item_count": items.length,
      });
      return {
        companyId,
        generatedAt: new Date().toISOString(),
        totalCount: rankedItems.length,
        ...waiting,
        // The badge is the "For you" count. It has no day boundary: an open
        // card stays in it until a person answers it.
        deskBadgeCount: viewCounts.mine,
        viewCounts,
        nextCursor,
        countsBySourceKind,
        items,
        ...(prioritization ? { prioritization } : {}),
      };
        },
      );

  }

  type SharedAttentionReadOptions = Pick<AttentionListOptions, "userId" | "actor" | "timing" | "excludeSources">;

  async function loadColdTaskIndex(
    companyId: string,
    options: SharedAttentionReadOptions,
    { background }: { background: boolean },
  ): Promise<AttentionTaskIndex> {
    const { items, nextCursor: _cursor, ...summary } = await list(companyId, {
      ...options,
      timing: background ? undefined : options.timing,
      all: true,
      allowUnscopedAll: true,
      summaryOnly: true,
    });
    const taskIds = [
      ...new Set(
        items.flatMap((item) =>
          item.relatedIssue
            ? [item.relatedIssue.id]
            : item.subject.kind === "issue"
              ? [item.subject.id]
              : [],
        ),
      ),
    ];
    return { ...summary, taskIds };
  }

  return {
    list: (companyId: string, options: AttentionListOptions = {}) => list(companyId, options),
    taskQuestions: (
      companyId: string,
      issueIds: readonly string[],
      options: { actor: AuthorizationActor; userId: string; precomputedReadCondition?: SQL<boolean> },
    ): Promise<AttentionItem[]> =>
      loadTaskQuestions(
        db,
        companyId,
        issueIds,
        options,
        serviceOptions.now?.() ?? Date.now(),
        {
          loadCompanyAttentionConfig,
          dismissalByKey,
          resolveIssueAudienceContextMap,
          enrichAttentionItems,
          interactionDetail,
          resolveBlockingIssue,
          issueImages,
        },
      ),
    summary: async (companyId: string, options: SharedAttentionReadOptions = {}): Promise<AttentionSummary> => {
      const runWithCache = () =>
        readSharedAttentionSummaryWithSwr({
          db: rootDb,
          companyId,
          options,
          now: serviceOptions.now,
          onStoreCreate: installAttentionSummaryMutationHooks,
          onForegroundLoad: (clearCauses) => options.timing?.noteCleared(clearCauses),
          loadColdTaskIndex: (callOptions) => loadColdTaskIndex(companyId, options, callOptions),
        });
      const timing = options.timing;
      if (!timing) {
        return runWithCache();
      }
      return timing.run(
        {
          "attention.read.mode": "summary",
          "attention.read.view": "all",
          "attention.read.all": true,
          "attention.read.include_queues": false,
        },
        async (setRootAttrs) => {
          const summary = await runWithCache();
          setRootAttrs({
            "attention.read.mode": "summary",
            "attention.read.total_count": summary.totalCount,
            "attention.read.item_count": summary.totalCount,
          });
          return summary;
        },
      );
    },
    taskIndex: async (companyId: string, options: SharedAttentionReadOptions = {}): Promise<AttentionTaskIndex> => {
      const runWithCache = () =>
        readAttentionTaskIndexWithSwr({
          db: rootDb,
          companyId,
          options,
          now: serviceOptions.now,
          onStoreCreate: installAttentionSummaryMutationHooks,
          onForegroundLoad: (clearCauses) => options.timing?.noteCleared(clearCauses),
          loadColdTaskIndex: (callOptions) => loadColdTaskIndex(companyId, options, callOptions),
        });
      const timing = options.timing;
      if (!timing) {
        return runWithCache();
      }
      return timing.run(
        {
          "attention.read.mode": "task_index",
          "attention.read.view": "all",
          "attention.read.all": true,
          "attention.read.include_queues": false,
        },
        async (setRootAttrs) => {
          const taskIndex = await runWithCache();
          setRootAttrs({
            "attention.read.mode": "task_index",
            "attention.read.total_count": taskIndex.totalCount,
            "attention.read.item_count": taskIndex.totalCount,
          });
          return taskIndex;
        },
      );
    },

    /**
     * Claim an ownerless card (PAP-749 plan §1, Rule 3). The claimer becomes the
     * addressee, so the card leaves the Unassigned pool of every other person
     * and moves to the claimer's "For you". This changes placement only: the
     * resolver policy still decides who may answer. Only sources with an
     * addressee field can store a claim; the caller writes the activity entry.
     */
    claim: async (
      companyId: string,
      input: { sourceKind: string; sourceId: string; userId: string; actor: AuthorizationActor },
    ): Promise<AttentionClaimResult & { issueId: string; previousAddresseeAgentId: string | null }> => {
      if (!(ATTENTION_CLAIMABLE_SOURCE_KINDS as readonly string[]).includes(input.sourceKind)) {
        throw unprocessable("This card has no addressee to claim. Open it to act on it.");
      }
      if (input.userId !== input.actor.userId) throw forbidden("A claim must name the signed-in user.");
      return db.transaction(async tx => {
        const db = tx as unknown as Db;
        const { issue, interaction } = await lockAttentionRoutingSource(db, companyId, input.sourceId, input.actor);
        const row = { ...interaction, issueStatus: issue.status, executionPolicy: issue.executionPolicy,
          assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId,
          conversationAgentId: issue.conversationAgentId, conversationUserId: issue.conversationUserId };
        const result = {
          sourceKind: "issue_thread_interaction" as const,
          sourceId: row.id,
          issueId: row.issueId,
          claimedByUserId: input.userId,
        };
        if (!(PENDING_INTERACTION_STATUSES as readonly string[]).includes(row.status)) {
          throw attentionAlreadyClosedError({ sourceKind: "issue_thread_interaction", sourceId: row.id, ...row });
        }
        if (row.addresseeUserId === input.userId) {
          return { ...result, alreadyClaimed: true, previousAddresseeAgentId: null };
        }
        if (row.addresseeUserId) {
          throw conflict("This card is already for another person", { addresseeUserId: row.addresseeUserId });
        }
        const contexts = await resolveIssueAudienceContextMap(db, companyId, [row.issueId]);
        const config = await loadCompanyAttentionConfig(db, companyId);
        const audience = resolveAttentionAudience({ issueId: row.issueId, addresseeUserId: row.addresseeUserId }, contexts.get(row.issueId) ?? null, config);
        if (audience.kind === "user") {
          throw conflict("This card already has an owner", { addresseeUserId: audience.userId });
        }
        if (row.addresseeAgentId) {
          // A request to an agent that can still run stays with that agent; only
          // a stuck agent's request reaches the pool (plan §1, special conditions).
          const companyAgentRows: AgentOrgRow[] = await db
            .select({ id: agents.id, companyId: agents.companyId, name: agents.name, reportsTo: agents.reportsTo, status: agents.status })
            .from(agents)
            .where(eq(agents.companyId, companyId));
          const addressee = companyAgentRows.find((agent) => agent.id === row.addresseeAgentId);
          if (evaluateAgentInvokability(addressee, companyAgentRows).invokable) {
            throw conflict("This request is for an agent that can still answer it");
          }
        }
        await assertInteractionRoutingRecipientAllowed(db, issue, interaction, input.userId);
        // An interaction names an agent or a user, never both, so the claim
        // replaces a stuck agent addressee. The status and empty-addressee guard
        // make two simultaneous claims resolve to one winner.
        const [updated] = await db
          .update(issueThreadInteractions)
          .set({ addresseeUserId: input.userId, addresseeAgentId: null, updatedAt: new Date() })
          .where(and(
            eq(issueThreadInteractions.companyId, companyId),
            eq(issueThreadInteractions.id, row.id),
            inArray(issueThreadInteractions.status, [...PENDING_INTERACTION_STATUSES]),
            isNull(issueThreadInteractions.addresseeUserId),
          ))
          .returning({ id: issueThreadInteractions.id });
        if (!updated) {
          const closed = await attentionService(db, serviceOptions).alreadyClosedError(companyId, {
            sourceKind: "issue_thread_interaction", sourceId: row.id, actor: input.actor,
          });
          throw closed ?? conflict("Someone else claimed this card first");
        }
        return { ...result, alreadyClaimed: false, previousAddresseeAgentId: row.addresseeAgentId };
      }).then((claimResult) => {
        invalidateAttentionSummaryCache(rootDb, companyId);
        return claimResult;
      });
    },

    /**
     * Archive or snooze a card for one person (PAP-749 plan §2, Rule 6). The
     * source stays open and teammates still see the card. The card is looked up
     * in this person's own feed, so the dismissal key and change fingerprint
     * are the ones the list compares; a card the person cannot see is 404.
     */
    hideForUser: async (
      companyId: string,
      input: {
        sourceKind: AttentionSourceKind;
        sourceId: string;
        userId: string;
        actor: AuthorizationActor;
        mode: "archive" | "snooze";
        until?: string | null;
        fingerprint?: string | null;
      },
    ) => {
      const feed = await attentionService(db, serviceOptions).list(companyId, {
        userId: input.userId,
        actor: input.actor,
        view: "all",
        all: true,
        allowUnscopedAll: true,
        includeDismissed: true,
      });
      const requested = feed.items.find((entry) => entry.sourceKind === input.sourceKind && entry.subject.id === input.sourceId);
      const item = requested?.obligationLeadId && requested.obligationLeadId !== requested.id
        ? feed.items.find(entry => entry.id === requested.obligationLeadId) ?? requested
        : requested;
      if (!item) {
        const state = await sourceCloseState(db, companyId, input.sourceKind, input.sourceId, input.actor);
        if (state && !state.open) throw attentionAlreadyClosedError({ sourceKind: input.sourceKind, sourceId: input.sourceId, ...state });
        throw notFound("Card not found");
      }
      if (!item.closeModes.includes(input.mode)) {
        throw unprocessable("This card cannot be hidden.", { code: "attention_close_mode_unsupported", closeModes: item.closeModes });
      }
      // The version the person saw; the card returns when its content differs.
      const fingerprint = item.providerLimit || item.id === requested?.id
        ? input.fingerprint ?? item.changeFingerprint : item.changeFingerprint;
      const dismissals = inboxDismissalService(db);
      const dismissal = input.mode === "snooze"
        ? await dismissals.snooze(companyId, input.userId, item.dismissalKey, new Date(input.until!), new Date(), fingerprint)
        : await dismissals.dismiss(companyId, input.userId, item.dismissalKey, new Date(), fingerprint);
      invalidateAttentionSummaryCache(rootDb, companyId);
      return {
        issueId: attentionItemIssueId(item),
        itemKey: dismissal.itemKey,
        fingerprint: dismissal.fingerprint,
        until: dismissal.snoozedUntil ? dismissal.snoozedUntil.toISOString() : null,
      };
    },

    /**
     * Find and check the source that "Withdraw request" closes (PAP-749 plan §2,
     * Rule 6): an interaction (withdraw), a decision (cancel) or an approval
     * (cancel). The caller runs the owner's withdraw flow, which tells the
     * agent. 422 for cards with no request to withdraw, 404 when the person
     * cannot read the source, 409 when someone already answered it.
     */
    withdrawTarget: async (
      companyId: string,
      input: { sourceKind: AttentionSourceKind; sourceId: string; actor: AuthorizationActor },
    ): Promise<
      | { sourceKind: "issue_thread_interaction"; issueId: string; issue: { id: string; companyId: string; status: string; assigneeAgentId: string | null } }
      | { sourceKind: "approval"; issueId: string | null }
      | { sourceKind: "decision"; issueId: string }
    > => {
      if (!WITHDRAWABLE_SOURCE_KINDS.has(input.sourceKind)) {
        throw unprocessable(WITHDRAW_UNSUPPORTED_TEXT[input.sourceKind] ?? "This card has no request to withdraw.", {
          code: "attention_close_mode_unsupported",
          closeModes: attentionCloseModes(input.sourceKind, { metadata: undefined }),
        });
      }
      const state = await sourceCloseState(db, companyId, input.sourceKind, input.sourceId, input.actor);
      if (!state) throw notFound("Card not found");
      if (input.sourceKind === "approval" && state.approvalType === "hire_agent") {
        throw unprocessable("Reject this hire request instead of withdrawing it.", {
          code: "attention_close_mode_unsupported",
          closeModes: attentionCloseModes("approval", { metadata: { type: "hire_agent" } }),
        });
      }
      if (!state.open) throw attentionAlreadyClosedError({ sourceKind: input.sourceKind, sourceId: input.sourceId, ...state });
      if (input.sourceKind === "issue_thread_interaction") {
        return { sourceKind: "issue_thread_interaction", issueId: state.issue!.id, issue: state.issue! };
      }
      if (input.sourceKind === "decision") return { sourceKind: "decision", issueId: state.issueId! };
      return { sourceKind: "approval", issueId: state.issueId };
    },

    /** The 409 for a source someone else closed first, or `null` while it is open. */
    alreadyClosedError: async (
      companyId: string,
      input: { sourceKind: AttentionSourceKind; sourceId: string; actor: AuthorizationActor },
    ) => {
      const state = await sourceCloseState(db, companyId, input.sourceKind, input.sourceId, input.actor);
      return state && !state.open
        ? attentionAlreadyClosedError({ sourceKind: input.sourceKind, sourceId: input.sourceId, ...state })
        : null;
    },

    /**
     * Transfer a card to a different person, "Route to @x" (PAP-749 plan §2,
     * Rule 6). Like Claim, it stores the person as the addressee, so the card
     * moves to their "For you" and only they may answer it. Only its current
     * addressee or a routing administrator may change an addressed request;
     * the new owner must satisfy its own resolver and review rules. The caller
     * writes the activity entry.
     */
    transfer: async (
      companyId: string,
      input: { sourceKind: string; sourceId: string; toUserId: string; actor: AuthorizationActor },
    ): Promise<AttentionTransferResult & { issueId: string; previousAddresseeAgentId: string | null }> => {
      if (!(ATTENTION_CLAIMABLE_SOURCE_KINDS as readonly string[]).includes(input.sourceKind)) {
        throw unprocessable("This card has no addressee to transfer. Open it to act on it.");
      }
      return db.transaction(async tx => {
        const db = tx as unknown as Db;
        const { issue, interaction, observed } = await lockAttentionRoutingSource(db, companyId, input.sourceId, input.actor);
        const row = { ...interaction, issueStatus: issue.status, executionPolicy: issue.executionPolicy,
          assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId,
          conversationAgentId: issue.conversationAgentId, conversationUserId: issue.conversationUserId };
        const result = {
          sourceKind: "issue_thread_interaction" as const,
          sourceId: row.id,
          issueId: row.issueId,
          transferredToUserId: input.toUserId,
          previousAddresseeUserId: row.addresseeUserId,
        };
        if (!(PENDING_INTERACTION_STATUSES as readonly string[]).includes(row.status)) {
          throw attentionAlreadyClosedError({ sourceKind: "issue_thread_interaction", sourceId: row.id, ...row });
        }
        if (row.addresseeUserId === input.toUserId) {
          return { ...result, alreadyTransferred: true, previousAddresseeAgentId: null };
        }
        if (row.addresseeUserId !== observed.addresseeUserId || row.addresseeAgentId !== observed.addresseeAgentId) {
          throw conflict("Someone else routed this card first");
        }
        if (row.addresseeUserId && row.addresseeUserId !== input.actor.userId) {
          const admin = await authorizationService(db).decide({ actor: input.actor, action: "attention:route", resource: { type: "company", companyId } });
          if (!admin.allowed) throw forbidden("Only the addressed user or a routing administrator can transfer this request.");
        }
        if (row.kind === "ask_user_questions" && row.conversationAgentId && row.conversationUserId) {
          // Chat ownership is server-owned: a chat question stays with its owner.
          throw unprocessable("A chat question stays with the person in the chat.", {
            code: "interaction_chat_addressee_mismatch",
          });
        }
        if (row.addresseeAgentId) {
          // A request to an agent that can still run stays with that agent.
          const companyAgentRows: AgentOrgRow[] = await db
            .select({ id: agents.id, companyId: agents.companyId, name: agents.name, reportsTo: agents.reportsTo, status: agents.status })
            .from(agents)
            .where(eq(agents.companyId, companyId));
          const addressee = companyAgentRows.find((agent) => agent.id === row.addresseeAgentId);
          if (evaluateAgentInvokability(addressee, companyAgentRows).invokable) {
            throw conflict("This request is for an agent that can still answer it");
          }
        }
        const recipientRead = await issueReadSqlCondition(db, { type: "board", userId: input.toUserId });
        const [readableTask] = await db.select({ id: issues.id }).from(issues).where(and(
          eq(issues.companyId, companyId), eq(issues.id, row.issueId), recipientRead,
        )).limit(1);
        if (!readableTask) throw unprocessable("This person cannot access the task.");
        await assertInteractionRoutingRecipientAllowed(db, issue, interaction, input.toUserId);
        // Compare-and-set on the addressee seen above, so two people routing the
        // same card at once resolve to one winner instead of a silent overwrite.
        const [updated] = await db
          .update(issueThreadInteractions)
          .set({ addresseeUserId: input.toUserId, addresseeAgentId: null, updatedAt: new Date() })
          .where(and(
            eq(issueThreadInteractions.companyId, companyId),
            eq(issueThreadInteractions.id, row.id),
            inArray(issueThreadInteractions.status, [...PENDING_INTERACTION_STATUSES]),
            row.addresseeUserId === null
              ? isNull(issueThreadInteractions.addresseeUserId)
              : eq(issueThreadInteractions.addresseeUserId, row.addresseeUserId),
          ))
          .returning({ id: issueThreadInteractions.id });
        if (!updated) {
          const closed = await attentionService(db, serviceOptions).alreadyClosedError(companyId, {
            sourceKind: "issue_thread_interaction", sourceId: row.id, actor: input.actor,
          });
          throw closed ?? conflict("Someone else routed this card first");
        }
        return { ...result, alreadyTransferred: false, previousAddresseeAgentId: row.addresseeAgentId };
      }).then((transferResult) => {
        invalidateAttentionSummaryCache(rootDb, companyId);
        return transferResult;
      });
    },
  };
}

const WITHDRAWABLE_SOURCE_KINDS: ReadonlySet<AttentionSourceKind> = new Set<AttentionSourceKind>([
  "issue_thread_interaction",
  "decision",
  "approval",
]);

/** Where to go instead, for cards with no request to withdraw (PAP-749 Rules 6-7). */
const WITHDRAW_UNSUPPORTED_TEXT: Partial<Record<AttentionSourceKind, string>> = {
  budget_alert: "Budget cards are not withdrawn. Raise the limit or keep it paused, or archive the card for yourself.",
  recovery_action: "Cancel this recovery on its task, where you also choose the task's next status.",
  failed_run: "A failed run is not a request. Retry the task, or archive the card for yourself.",
  agent_error_alert: "Fix the agent on its page, or archive the alert for yourself.",
  review: "Approve the review or request changes, or archive the card for yourself.",
  blocker_attention: "Unblock the task on its page, or archive the card for yourself.",
  join_request: "Approve or reject the join request, or archive the card for yourself.",
};

function attentionItemIssueId(item: AttentionItem): string | null {
  if (item.relatedIssue) return item.relatedIssue.id;
  if (item.subject.kind === "issue") return item.subject.id;
  const metadataIssueId = item.subject.metadata?.issueId ?? item.subject.metadata?.sourceIssueId;
  return typeof metadataIssueId === "string" ? metadataIssueId : null;
}

type SourceCloseState = {
  open: boolean;
  status: string;
  resolvedByUserId: string | null;
  resolvedByAgentId: string | null;
  resolvedAt: Date | null;
  issueId: string | null;
  issue?: { id: string; companyId: string; status: string; assigneeAgentId: string | null };
  approvalType?: string;
};

/**
 * Open/closed state of a withdrawable source, read under the person's read
 * rules: `null` when it does not exist or they cannot read it. Used for the
 * 409 "Already answered by @x" (PAP-749 plan §2, special conditions).
 */
async function sourceCloseState(
  db: Db,
  companyId: string,
  sourceKind: AttentionSourceKind,
  sourceId: string,
  actor: AuthorizationActor,
): Promise<SourceCloseState | null> {
  if (sourceKind === "issue_thread_interaction") {
    const readCondition = await issueReadSqlCondition(db, actor);
    const [row] = await db
      .select({
        status: issueThreadInteractions.status,
        resolvedByUserId: issueThreadInteractions.resolvedByUserId,
        resolvedByAgentId: issueThreadInteractions.resolvedByAgentId,
        resolvedAt: issueThreadInteractions.resolvedAt,
        issueId: issues.id,
        issueStatus: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
      })
      .from(issueThreadInteractions)
      .innerJoin(issues, eq(issues.id, issueThreadInteractions.issueId))
      .where(and(
        eq(issueThreadInteractions.companyId, companyId),
        eq(issueThreadInteractions.id, sourceId),
        eq(issues.companyId, companyId),
        readCondition,
      ))
      .limit(1);
    if (!row) return null;
    return {
      open: (PENDING_INTERACTION_STATUSES as readonly string[]).includes(row.status),
      status: row.status,
      resolvedByUserId: row.resolvedByUserId,
      resolvedByAgentId: row.resolvedByAgentId,
      resolvedAt: row.resolvedAt,
      issueId: row.issueId,
      issue: { id: row.issueId, companyId, status: row.issueStatus, assigneeAgentId: row.assigneeAgentId },
    };
  }
  if (sourceKind === "approval") {
    const [row] = await db
      .select({
        id: approvals.id,
        type: approvals.type,
        status: approvals.status,
        decidedByUserId: approvals.decidedByUserId,
        decidedAt: approvals.decidedAt,
        issueId: firstApprovalIssueId(),
      })
      .from(approvals)
      .where(and(eq(approvals.companyId, companyId), eq(approvals.id, sourceId)))
      .limit(1);
    if (!row || !(await canActorReadApproval(db, actor, row.id))) return null;
    return {
      open: (resolvableApprovalStatuses as readonly string[]).includes(row.status),
      status: row.status,
      resolvedByUserId: row.decidedByUserId,
      resolvedByAgentId: null,
      resolvedAt: row.decidedAt,
      issueId: row.issueId ?? null,
      approvalType: row.type,
    };
  }
  if (sourceKind === "decision") {
    const readCondition = await issueReadSqlCondition(db, actor);
    const [row] = await db
      .select({
        status: decisions.status,
        decidedByUserId: decisions.decidedByUserId,
        decidedAt: decisions.decidedAt,
        updatedAt: decisions.updatedAt,
        issueId: issues.id,
      })
      .from(decisions)
      .innerJoin(issues, and(eq(issues.id, decisions.originIssueId), eq(issues.companyId, companyId)))
      .where(and(eq(decisions.companyId, companyId), eq(decisions.id, sourceId), readCondition))
      .limit(1);
    if (!row) return null;
    return {
      open: row.status === "open",
      status: row.status,
      resolvedByUserId: row.decidedByUserId,
      resolvedByAgentId: null,
      resolvedAt: row.decidedAt ?? (row.status === "open" ? null : row.updatedAt),
      issueId: row.issueId,
    };
  }
  return null;
}
