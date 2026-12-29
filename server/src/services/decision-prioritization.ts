import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import {
  agents,
  approvals,
  budgetIncidents,
  budgetReservations,
  companies,
  companyDecisionModels,
  companyFastResponses,
  companySecrets,
  decisionInvocations,
  decisions,
  decisionTargetIssues,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  issueThreadInteractions,
  projects,
  userAttentionScores,
  userDecisionBehaviorEvents,
  userDecisionProfiles,
  type Db,
} from "@paperclipai/db";
import {
  aiConnectionMetadataSchema,
  attentionCardType,
  centsToUnits,
  unitsToCents,
  type AttentionItem,
  type AttentionPrioritizationMeta,
  type AttentionPriorityScore,
  type AttentionSourceKind,
  type DecisionRequest,
} from "@paperclipai/shared";
import { withOperationAccountingTransaction } from "./accounting-transaction.js";
import { aiConnectionService } from "./ai-connections.js";
import {
  filterReadableAgentIdsForAttention,
  filterReadableBudgetIncidentsForAttention,
  listReadableAgentNamesForAttention,
} from "./attention-agent-budget-lanes.js";
import { readRunIssueId } from "./attention-source-eligibility.js";
import { approvalReadSqlCondition, issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import { queueBudgetEvaluation } from "./budget-evaluation-work.js";
import { budgetServiceInTransaction } from "./budgets.js";
import { createCostEventInTransaction } from "./costs.js";
import {
  decisionModelService,
  defineDecisionFeature,
} from "./decision-models.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import {
  fastResponseReceipt,
  runTextGenerationProvider,
  type FastResponseOutcome,
} from "./fast-response-provider.js";
import { instanceSettingsService } from "./instance-settings.js";
import { publishLiveEvent } from "./live-events.js";

export const attentionUserPriorityFeature = defineDecisionFeature("attention.user_priority", {
  background: true,
});

export const attentionProfileDistillationFeature = defineDecisionFeature(
  "attention.profile_distillation",
  { background: true },
);

export type DecisionBehaviorAction =
  | "resolved"
  | "claimed"
  | "archived"
  | "snoozed"
  | "transferred"
  | "decide_by_today";

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const MAX_ENQUEUE_PER_READ = 50;
const MAX_COMPANY_SCORES_PER_HOUR = 100;
const MAX_COMPANY_DISTILLATIONS_PER_DAY = 100;
const SCORE_RETRY_DELAY_MS = 30 * 60 * 1000;
const DISTILL_MIN_ACTIONS = 5;
const DISTILL_INTERVAL_MS = MS_PER_DAY;
const DISTILL_WINDOW_MS = 14 * MS_PER_DAY;
const DISTILL_MAX_EVENTS = 40;
const IMMINENT_EXPIRY_MS = 4 * MS_PER_HOUR;
const QUICK_UNBLOCK_THRESHOLD = 0.5;
const SUMMARY_EXCERPT_LIMIT = 1_200;
const TITLE_LIMIT = 200;
const CONFIG_FAILED_ERROR_CODES = [
  "disabled",
  "not_configured",
  "background_disabled",
] as const;

function blockedTaskWeight(item: AttentionItem): number | null {
  return item.sourceKind === "blocker_attention" &&
    item.detail?.kind === "blocker" &&
    typeof item.detail.blockedTaskCount === "number"
    ? item.detail.blockedTaskCount
    : null;
}

const PRIORITY_QUESTIONS: DecisionRequest["questions"] = {
  priority_for_user: {
    type: "score",
    instructions:
      "Given this user's learned priority profile and the decision card, how high-priority is this card for them right now?",
    criteria: [
      "Low priority or noise for this user",
      "Routine item that can wait",
      "Important item the user should review soon",
      "Urgent or high-leverage item for this user right now",
    ],
  },
  quick_unblock: {
    type: "boolean",
    instructions:
      "Can the user resolve this decision in under 30 seconds to unblock waiting agent or team work?",
  },
};

const DISTILL_SYSTEM_PROMPT = [
  "You summarize a user's recent /decisions behavior into a concise plain-English User Priority Profile (120-220 words).",
  "Focus on concrete patterns: what topics, projects, card types, or requesters they act on quickly, claim, or jump ahead to resolve vs. what they archive, snooze, or transfer away.",
  "Stay strictly grounded in the observed actions. Do not invent preferences, do not include raw IDs or secrets, and write in crisp bullet points or 2-3 short sentences.",
].join(" ");

const DEFAULT_SMALL_TEXT_MODELS: Record<string, string> = {
  openai: "gpt-4o-mini",
  openrouter: "openai/gpt-4o-mini",
};

function truncate(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

function scoreKey(sourceKind: string, sourceId: string, changeFingerprint: string) {
  return `${sourceKind}:${sourceId}:${changeFingerprint}`;
}

export function cardChangeFingerprint(item: AttentionItem): string {
  return `${item.retentionVersion}:${item.updatedAt}`;
}

function buildCardSnapshot(item: AttentionItem): Record<string, unknown> {
  let summaryExcerpt: string | null = null;
  if (item.detail) {
    if ("summaryExcerpt" in item.detail && typeof item.detail.summaryExcerpt === "string") {
      summaryExcerpt = item.detail.summaryExcerpt;
    } else if ("promptExcerpt" in item.detail && typeof item.detail.promptExcerpt === "string") {
      summaryExcerpt = item.detail.promptExcerpt;
    } else if ("firstQuestionText" in item.detail && typeof item.detail.firstQuestionText === "string") {
      summaryExcerpt = item.detail.firstQuestionText;
    } else if ("firstTaskTitle" in item.detail && typeof item.detail.firstTaskTitle === "string") {
      summaryExcerpt = item.detail.firstTaskTitle;
    }
  }
  const blockedTaskCount =
    item.detail?.kind === "blocker" ? item.detail.blockedTaskCount : null;
  return {
    cardType: attentionCardType(item),
    sourceKind: item.sourceKind,
    title: truncate(item.subject.title, TITLE_LIMIT),
    whyNow: truncate(item.whyNow, 300),
    project: item.project?.name ?? null,
    requester: item.requester?.name ?? item.originAgentName ?? null,
    audienceReason: item.audience?.reason ?? null,
    required: item.required,
    severity: item.severity,
    blockedTaskCount,
    relatedIssueTitle: truncate(item.relatedIssue?.title, TITLE_LIMIT),
    summaryExcerpt: truncate(summaryExcerpt, SUMMARY_EXCERPT_LIMIT),
  };
}

function endOfUtcDay(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59, 59, 999);
}

function tier0GuardrailRank(item: AttentionItem, now: number): number {
  if (item.stale || item.shelf) return 99;
  if (item.decideBy === "today") return 0;
  if (item.decideBy && /^\d{4}-\d{2}-\d{2}$/.test(item.decideBy)) {
    const deadline = Date.parse(`${item.decideBy}T23:59:59.999Z`);
    if (Number.isFinite(deadline) && deadline <= endOfUtcDay(now)) return 0;
  }
  if (item.expiresAt) {
    const exp = Date.parse(item.expiresAt);
    if (Number.isFinite(exp) && exp - now <= IMMINENT_EXPIRY_MS) return 1;
  }
  if (item.sourceKind === "budget_alert") return 2;
  return 10;
}

/**
 * Pure comparator for `sort=priority`:
 *   Tier 0: Hard guardrails pinned at top (due-today/overdue decideBy, <4h expiry, budget stops).
 *   Tier 1: Active cards sorted by cached Jev `priority.score` desc (+ `quickUnblockProb` tie-break).
 *   Fallback: Unscored items sit at a neutral 1.5 midpoint so critical unscored cards aren't buried.
 *   Bottom: `stale` / `shelf` items always stay demoted.
 */
export function comparePriorityItems(
  left: AttentionItem,
  right: AttentionItem,
  now: number,
  fallbackCompare: (a: AttentionItem, b: AttentionItem) => number,
): number {
  const leftTier = tier0GuardrailRank(left, now);
  const rightTier = tier0GuardrailRank(right, now);
  if (leftTier !== rightTier) return leftTier - rightTier;

  const leftBlocked = blockedTaskWeight(left);
  const rightBlocked = blockedTaskWeight(right);
  const compareWithinBlockerTier = () => {
    const leftWeight = leftBlocked ?? -1;
    const rightWeight = rightBlocked ?? -1;
    if (leftWeight !== rightWeight) {
      return rightWeight - leftWeight;
    }
    return fallbackCompare(left, right);
  };

  if (leftTier < 10 || leftTier === 99) return compareWithinBlockerTier();

  // Fixed buckets guarantee a strict weak ordering (transitive across all inputs).
  // 0.25-wide score buckets (0..12 for 0.0..3.0), then quick-unblock tier (>= 0.6),
  // then exact score, then exact quickUnblockProb, then blocker/fallback tie-break.
  const leftScore = left.priority ? left.priority.score : 1.5;
  const rightScore = right.priority ? right.priority.score : 1.5;
  const leftBucket = Math.round(leftScore * 4);
  const rightBucket = Math.round(rightScore * 4);
  if (leftBucket !== rightBucket) return rightBucket - leftBucket;

  const leftQuick = left.priority ? left.priority.quickUnblockProb : 0;
  const rightQuick = right.priority ? right.priority.quickUnblockProb : 0;
  const leftQuickTier = leftQuick >= 0.6 ? 1 : 0;
  const rightQuickTier = rightQuick >= 0.6 ? 1 : 0;
  if (leftQuickTier !== rightQuickTier) return rightQuickTier - leftQuickTier;

  if (leftScore !== rightScore) return rightScore - leftScore;
  if (leftQuick !== rightQuick) return rightQuick - leftQuick;
  return compareWithinBlockerTier();
}

/**
 * Deterministic SQL/TS behavioral digest used both as cold-start context and
 * as an automatic fallback when no text-generation LLM is configured or allowed.
 */
export function buildDeterministicProfileDigest(
  events: ReadonlyArray<{
    action: string;
    cardType: string;
    title: string;
    projectName: string | null;
    requesterLabel: string | null;
    skippedAboveCount: number;
  }>,
): string {
  if (events.length === 0) {
    return "No prior decision history yet. Prioritize urgent blockers, required approvals, direct requests, and quick unblocks.";
  }

  const positiveProjects = new Map<string, number>();
  const positiveTypes = new Map<string, number>();
  const positiveRequesters = new Map<string, number>();
  const negativeProjects = new Map<string, number>();
  const negativeTypes = new Map<string, number>();

  const bump = (map: Map<string, number>, key: string | null | undefined, weight = 1) => {
    if (!key) return;
    map.set(key, (map.get(key) ?? 0) + weight);
  };

  for (const ev of events) {
    const isPositive =
      ev.action === "resolved" || ev.action === "claimed" || ev.action === "decide_by_today";
    const isNegative =
      ev.action === "archived" || ev.action === "snoozed" || ev.action === "transferred";
    if (isPositive) {
      const weight = ev.skippedAboveCount > 0 || ev.action === "claimed" ? 2 : 1;
      bump(positiveProjects, ev.projectName, weight);
      bump(positiveTypes, ev.cardType, weight);
      bump(positiveRequesters, ev.requesterLabel, 1);
    } else if (isNegative) {
      bump(negativeProjects, ev.projectName, 1);
      bump(negativeTypes, ev.cardType, 1);
    }
  }

  const top = (map: Map<string, number>, limit = 3) =>
    [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([k, v]) => `${k} (${v}x)`);

  const parts: string[] = [];
  const posProj = top(positiveProjects);
  const posTypes = top(positiveTypes);
  const posReq = top(positiveRequesters);
  if (posProj.length > 0 || posTypes.length > 0) {
    const segments = [
      posProj.length > 0 ? `projects ${posProj.join(", ")}` : null,
      posTypes.length > 0 ? `card types ${posTypes.join(", ")}` : null,
      posReq.length > 0 ? `requests from ${posReq.join(", ")}` : null,
    ].filter(Boolean);
    parts.push(`Frequently acts on or prioritizes: ${segments.join("; ")}.`);
  }

  const negProj = top(negativeProjects);
  const negTypes = top(negativeTypes);
  if (negProj.length > 0 || negTypes.length > 0) {
    const segments = [
      negProj.length > 0 ? `projects ${negProj.join(", ")}` : null,
      negTypes.length > 0 ? `card types ${negTypes.join(", ")}` : null,
    ].filter(Boolean);
    parts.push(`Frequently archives, snoozes, or transfers: ${segments.join("; ")}.`);
  }

  if (parts.length === 0) {
    return "Mixed recent decision activity. Prioritize high-impact blockers, required approvals, and quick unblocks.";
  }
  return parts.join(" ");
}

function formatEventsForDistillationPrompt(
  previousProfile: string | null,
  events: ReadonlyArray<{
    action: string;
    cardType: string;
    title: string;
    projectName: string | null;
    requesterLabel: string | null;
    skippedAboveCount: number;
    latencySeconds: number | null;
  }>,
): string {
  const lines = events.map((ev) => {
    const tags = [
      ev.action,
      ev.cardType,
      ev.projectName ? `project:${ev.projectName}` : null,
      ev.requesterLabel ? `from:${ev.requesterLabel}` : null,
      ev.skippedAboveCount > 0 ? `skipped_above:${ev.skippedAboveCount}` : null,
      ev.latencySeconds != null ? `latency:${ev.latencySeconds}s` : null,
    ].filter(Boolean);
    return `- [${tags.join(" | ")}] ${ev.title}`;
  });
  return [
    previousProfile ? `Previous priority profile:\n${previousProfile}\n` : "Previous priority profile: (none yet)\n",
    `Recent /decisions actions (last 14 days, newest first):\n${lines.join("\n")}`,
    "\nWrite the updated concise User Priority Profile.",
  ].join("\n");
}

export interface DecisionPrioritizationServiceOptions {
  decisionModel?: Pick<ReturnType<typeof decisionModelService>, "decide">;
  aiConnections?: Pick<
    ReturnType<typeof aiConnectionService>,
    "selectDecision" | "selectFastResponse" | "credential"
  >;
  textProvider?: typeof runTextGenerationProvider;
  now?: () => Date;
}

export function decisionPrioritizationService(
  db: Db,
  options: DecisionPrioritizationServiceOptions = {},
) {
  const decisionModels = options.decisionModel ?? decisionModelService(db);
  const aiConnections = options.aiConnections ?? aiConnectionService(db);
  const textProvider = options.textProvider ?? runTextGenerationProvider;
  const nowFn = options.now ?? (() => new Date());

  async function status(companyId: string): Promise<{
    active: boolean;
    experimentalEnabled: boolean;
    decisionModelReady: boolean;
  }> {
    const [experimental, [dmConfig]] = await Promise.all([
      instanceSettingsService(db).getExperimental(),
      db
        .select({
          enabled: companyDecisionModels.enabled,
          allowBackground: companyDecisionModels.allowBackground,
          connectionId: companyDecisionModels.connectionId,
          grantId: companyDecisionModels.grantId,
        })
        .from(companyDecisionModels)
        .where(eq(companyDecisionModels.companyId, companyId)),
    ]);
    const experimentalEnabled = experimental.enableDecisionPrioritization === true;
    const decisionModelReady = Boolean(
      dmConfig?.enabled && dmConfig.allowBackground && dmConfig.connectionId && dmConfig.grantId,
    );
    return {
      active: experimentalEnabled && decisionModelReady,
      experimentalEnabled,
      decisionModelReady,
    };
  }

  function isConfigFailedScore(row: typeof userAttentionScores.$inferSelect | undefined): boolean {
    return Boolean(
      row &&
      row.status === "failed" &&
      row.retryAfter === null &&
      row.errorCode &&
      (CONFIG_FAILED_ERROR_CODES as readonly string[]).includes(row.errorCode),
    );
  }

  /**
   * Pre-sort read step: checks activation, loads cached Jev scores and profile
   * metadata, and attaches `item.priority` to `items` without writing any card
   * snapshots yet (so snapshots can be captured after presentation enrichment).
   */
  async function attachCachedScoresForRead(
    companyId: string,
    userId: string,
    items: AttentionItem[],
  ): Promise<{
    meta: AttentionPrioritizationMeta;
    needsEnqueueKeys: Set<string>;
    rearmRowIdsByKey: Map<string, string>;
  }> {
    const state = await status(companyId);
    if (!state.active) {
      return {
        meta: {
          ...state,
          profileSource: null,
          profileUpdatedAt: null,
          scoredCount: 0,
          pendingCount: 0,
        },
        needsEnqueueKeys: new Set(),
        rearmRowIdsByKey: new Map(),
      };
    }

    const activeItems = items.filter((item) => !item.stale && !item.shelf);
    const [profileRows, scoreRows] = await Promise.all([
      db
        .select({
          profileSource: userDecisionProfiles.profileSource,
          distilledAt: userDecisionProfiles.distilledAt,
        })
        .from(userDecisionProfiles)
        .where(
          and(
            eq(userDecisionProfiles.companyId, companyId),
            eq(userDecisionProfiles.userId, userId),
          ),
        ),
      activeItems.length > 0
        ? db
            .select()
            .from(userAttentionScores)
            .where(
              and(
                eq(userAttentionScores.companyId, companyId),
                eq(userAttentionScores.userId, userId),
                inArray(
                  userAttentionScores.sourceId,
                  activeItems.map((item) => item.subject.id),
                ),
              ),
            )
        : Promise.resolve([]),
    ]);

    const profile = profileRows[0];
    const scoreByKey = new Map(
      scoreRows.map((row) => [
        scoreKey(row.sourceKind, row.sourceId, row.changeFingerprint),
        row,
      ]),
    );

    let scoredCount = 0;
    let pendingCount = 0;
    const needsEnqueueKeys = new Set<string>();
    const rearmRowIdsByKey = new Map<string, string>();

    for (const item of activeItems) {
      const fp = cardChangeFingerprint(item);
      const key = scoreKey(item.sourceKind, item.subject.id, fp);
      const cached = scoreByKey.get(key);
      if (cached?.status === "scored" && cached.priorityScore != null && cached.scoredAt) {
        const quickProb = cached.quickUnblockProb ?? 0;
        const priority: AttentionPriorityScore = {
          score: cached.priorityScore,
          quickUnblock: quickProb >= QUICK_UNBLOCK_THRESHOLD,
          quickUnblockProb: quickProb,
          scoredAt: cached.scoredAt.toISOString(),
          profileVersion: cached.profileVersion,
        };
        item.priority = priority;
        scoredCount += 1;
      } else if (cached?.status === "pending") {
        pendingCount += 1;
      } else if (isConfigFailedScore(cached)) {
        rearmRowIdsByKey.set(key, cached!.id);
      } else if (!cached) {
        needsEnqueueKeys.add(key);
      }
    }

    return {
      meta: {
        ...state,
        profileSource:
          profile?.profileSource === "llm" || profile?.profileSource === "fallback"
            ? profile.profileSource
            : null,
        profileUpdatedAt: profile?.distilledAt ? profile.distilledAt.toISOString() : null,
        scoredCount,
        pendingCount,
      },
      needsEnqueueKeys,
      rearmRowIdsByKey,
    };
  }

  /**
   * Post-enrichment read step: captures complete card snapshots (with project,
   * requester, interaction details, and blocked-task counts already hydrated)
   * and enqueues unscored or previously config-failed cards inside one
   * transaction, registering delivery notification before writing.
   */
  async function enqueueUnscoredForRead(
    companyId: string,
    userId: string,
    hydratedItems: AttentionItem[],
    attached: {
      meta: AttentionPrioritizationMeta;
      needsEnqueueKeys: Set<string>;
      rearmRowIdsByKey: Map<string, string>;
    },
  ): Promise<AttentionPrioritizationMeta> {
    if (!attached.meta.active) return attached.meta;
    if (attached.needsEnqueueKeys.size === 0 && attached.rearmRowIdsByKey.size === 0) {
      return attached.meta;
    }

    const toInsert: Array<typeof userAttentionScores.$inferInsert> = [];
    const toRearm: Array<{
      id: string;
      cardSnapshot: Record<string, unknown>;
      issueId: string | null;
      projectId: string | null;
    }> = [];
    const seen = new Set<string>();

    for (const item of hydratedItems) {
      if (item.stale || item.shelf) continue;
      const fp = cardChangeFingerprint(item);
      const key = scoreKey(item.sourceKind, item.subject.id, fp);
      if (seen.has(key)) continue;
      seen.add(key);

      if (toInsert.length + toRearm.length >= MAX_ENQUEUE_PER_READ) break;

      const rearmId = attached.rearmRowIdsByKey.get(key);
      if (rearmId) {
        toRearm.push({
          id: rearmId,
          cardSnapshot: buildCardSnapshot(item),
          issueId: item.relatedIssue?.id ?? (item.subject.kind === "issue" ? item.subject.id : null),
          projectId: item.project?.id ?? null,
        });
      } else if (attached.needsEnqueueKeys.has(key)) {
        toInsert.push({
          companyId,
          userId,
          sourceKind: item.sourceKind,
          sourceId: item.subject.id,
          changeFingerprint: fp,
          status: "pending",
          cardSnapshot: buildCardSnapshot(item),
          issueId: item.relatedIssue?.id ?? (item.subject.kind === "issue" ? item.subject.id : null),
          projectId: item.project?.id ?? null,
        });
      }
    }

    if (toInsert.length > 0 || toRearm.length > 0) {
      const now = nowFn();
      await db.transaction(async (tx) => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.decisionPrioritization, companyId);
        if (toInsert.length > 0) {
          await tx
            .insert(userAttentionScores)
            .values(toInsert)
            .onConflictDoNothing({
              target: [
                userAttentionScores.companyId,
                userAttentionScores.userId,
                userAttentionScores.sourceKind,
                userAttentionScores.sourceId,
                userAttentionScores.changeFingerprint,
              ],
            });
        }
        for (const row of toRearm) {
          await tx
            .update(userAttentionScores)
            .set({
              status: "pending",
              errorCode: null,
              retryAfter: null,
              cardSnapshot: row.cardSnapshot,
              issueId: row.issueId,
              projectId: row.projectId,
              updatedAt: now,
            })
            .where(
              and(
                eq(userAttentionScores.id, row.id),
                eq(userAttentionScores.status, "failed"),
                isNull(userAttentionScores.retryAfter),
              ),
            );
        }
      });
    }

    return {
      ...attached.meta,
      pendingCount: attached.meta.pendingCount + toInsert.length + toRearm.length,
    };
  }

  async function attachAndEnqueueForRead(
    companyId: string,
    userId: string,
    items: AttentionItem[],
  ): Promise<AttentionPrioritizationMeta> {
    const attached = await attachCachedScoresForRead(companyId, userId, items);
    return enqueueUnscoredForRead(companyId, userId, items, attached);
  }

  /**
   * Re-arm scores that permanently failed while the Decision Model was disabled
   * or unconfigured, once the company restores a usable Decision Model config.
   */
  async function rearmConfigFailedScores(companyId: string): Promise<number> {
    const state = await status(companyId);
    if (!state.active) return 0;
    const now = nowFn();
    return db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.decisionPrioritization, companyId);
      const updated = await tx
        .update(userAttentionScores)
        .set({
          status: "pending",
          errorCode: null,
          retryAfter: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(userAttentionScores.companyId, companyId),
            eq(userAttentionScores.status, "failed"),
            isNull(userAttentionScores.retryAfter),
            inArray(userAttentionScores.errorCode, [...CONFIG_FAILED_ERROR_CODES]),
          ),
        )
        .returning({ id: userAttentionScores.id });
      return updated.length;
    });
  }

  async function recordBehaviorEvent(input: {
    companyId: string;
    userId: string;
    sourceKind: AttentionSourceKind | string;
    sourceId: string;
    action: DecisionBehaviorAction;
    cardType: string;
    title: string;
    projectName?: string | null;
    requesterLabel?: string | null;
    skippedAboveCount?: number;
    latencySeconds?: number | null;
  }): Promise<void> {
    const state = await status(input.companyId);
    if (!state.experimentalEnabled) return;

    await db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.decisionProfileDistillation, input.companyId);
      await tx.insert(userDecisionBehaviorEvents).values({
        companyId: input.companyId,
        userId: input.userId,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        action: input.action,
        cardType: input.cardType,
        title: truncate(input.title, TITLE_LIMIT) ?? "(untitled)",
        projectName: truncate(input.projectName, 120),
        requesterLabel: truncate(input.requesterLabel, 120),
        skippedAboveCount: Math.max(0, input.skippedAboveCount ?? 0),
        latencySeconds: input.latencySeconds ?? null,
      });
    });
  }

  async function resolveCardMetadata(
    companyId: string,
    sourceKind: AttentionSourceKind | string,
    sourceId: string,
    fallbackTitle?: string | null,
  ): Promise<{
    cardType: string;
    title: string;
    projectName: string | null;
    requesterLabel: string | null;
  }> {
    let title: string | null = null;
    let projectId: string | null = null;
    let requesterAgentId: string | null = null;
    let subjectMetadata: Record<string, unknown> = {};

    if (sourceKind === "issue_thread_interaction") {
      const [row] = await db
        .select({
          kind: issueThreadInteractions.kind,
          title: issueThreadInteractions.title,
          payload: issueThreadInteractions.payload,
          issueId: issueThreadInteractions.issueId,
          createdByAgentId: issueThreadInteractions.createdByAgentId,
        })
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, companyId),
            eq(issueThreadInteractions.id, sourceId),
          ),
        )
        .limit(1);
      if (row) {
        const payload = (row.payload ?? {}) as unknown as Record<string, unknown>;
        const target =
          payload.target && typeof payload.target === "object" && !Array.isArray(payload.target)
            ? (payload.target as Record<string, unknown>)
            : null;
        subjectMetadata = {
          kind: row.kind,
          requestKind: typeof payload.requestKind === "string" ? payload.requestKind : null,
          isPlanTarget: target?.key === "plan",
        };
        title = row.title;
        requesterAgentId = row.createdByAgentId;
        const [issue] = await db
          .select({ title: issues.title, projectId: issues.projectId })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), eq(issues.id, row.issueId)))
          .limit(1);
        if (issue) {
          title = title?.trim() ? title : issue.title;
          projectId = issue.projectId;
        }
      }
    } else if (sourceKind === "approval") {
      const [row] = await db
        .select({
          type: approvals.type,
          payload: approvals.payload,
          requestedByAgentId: approvals.requestedByAgentId,
        })
        .from(approvals)
        .where(and(eq(approvals.companyId, companyId), eq(approvals.id, sourceId)))
        .limit(1);
      if (row) {
        const payload = (row.payload ?? {}) as unknown as Record<string, unknown>;
        title =
          (typeof payload.title === "string" && payload.title) ||
          (typeof payload.name === "string" && payload.name) ||
          (typeof payload.description === "string" && payload.description) ||
          row.type;
        requesterAgentId = row.requestedByAgentId;
      }
    } else if (sourceKind === "decision") {
      const [row] = await db
        .select({
          title: decisions.title,
          originAgentId: decisions.originAgentId,
          originIssueId: decisions.originIssueId,
        })
        .from(decisions)
        .where(and(eq(decisions.companyId, companyId), eq(decisions.id, sourceId)))
        .limit(1);
      if (row) {
        title = row.title;
        requesterAgentId = row.originAgentId;
        const [issue] = await db
          .select({ projectId: issues.projectId })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), eq(issues.id, row.originIssueId)))
          .limit(1);
        projectId = issue?.projectId ?? null;
      }
    } else {
      const [issue] = await db
        .select({
          title: issues.title,
          projectId: issues.projectId,
          assigneeAgentId: issues.assigneeAgentId,
        })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, sourceId)))
        .limit(1);
      if (issue) {
        title = issue.title;
        projectId = issue.projectId;
        requesterAgentId = issue.assigneeAgentId;
      }
    }

    const [projectRow, agentRow] = await Promise.all([
      projectId
        ? db
            .select({ name: projects.name })
            .from(projects)
            .where(and(eq(projects.companyId, companyId), eq(projects.id, projectId)))
            .limit(1)
            .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
      requesterAgentId
        ? db
            .select({ name: agents.name })
            .from(agents)
            .where(and(eq(agents.companyId, companyId), eq(agents.id, requesterAgentId)))
            .limit(1)
            .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
    ]);

    const cardType = attentionCardType({
      sourceKind: sourceKind as AttentionSourceKind,
      subject: {
        kind: "issue",
        id: sourceId,
        companyId,
        title: title ?? fallbackTitle ?? sourceKind,
        identifier: null,
        status: null,
        href: null,
        metadata: subjectMetadata,
      },
    });

    return {
      cardType,
      title: truncate(title ?? fallbackTitle ?? sourceKind, TITLE_LIMIT) ?? "(untitled)",
      projectName: projectRow?.name ?? null,
      requesterLabel: agentRow?.name ?? null,
    };
  }

  /**
   * Record a behavioral learning signal for a card by resolving its real
   * title, semantic `attentionCardType()`, project, and requester from DB.
   * No-ops before any lookup when `enableDecisionPrioritization` is disabled.
   */
  async function recordBehaviorForCard(input: {
    companyId: string;
    userId: string;
    sourceKind: AttentionSourceKind | string;
    sourceId: string;
    action: DecisionBehaviorAction;
    fallbackTitle?: string | null;
    skippedAboveCount?: number;
    latencySeconds?: number | null;
  }): Promise<void> {
    const state = await status(input.companyId);
    if (!state.experimentalEnabled) return;

    const meta = await resolveCardMetadata(
      input.companyId,
      input.sourceKind,
      input.sourceId,
      input.fallbackTitle,
    );

    await db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.decisionProfileDistillation, input.companyId);
      await tx.insert(userDecisionBehaviorEvents).values({
        companyId: input.companyId,
        userId: input.userId,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        action: input.action,
        cardType: meta.cardType,
        title: meta.title,
        projectName: truncate(meta.projectName, 120),
        requesterLabel: truncate(meta.requesterLabel, 120),
        skippedAboveCount: Math.max(0, input.skippedAboveCount ?? 0),
        latencySeconds: input.latencySeconds ?? null,
      });
    });
  }

  async function resetUserProfile(companyId: string, userId: string): Promise<void> {
    const now = nowFn();
    await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(userDecisionProfiles)
        .where(
          and(
            eq(userDecisionProfiles.companyId, companyId),
            eq(userDecisionProfiles.userId, userId),
          ),
        );
      if (existing) {
        await tx
          .update(userDecisionProfiles)
          .set({
            profileText: "",
            profileSource: "fallback",
            profileVersion: existing.profileVersion + 1,
            sourceActionCount: 0,
            resetAt: now,
            updatedAt: now,
          })
          .where(eq(userDecisionProfiles.id, existing.id));
      } else {
        await tx.insert(userDecisionProfiles).values({
          companyId,
          userId,
          profileText: "",
          profileSource: "fallback",
          profileVersion: 1,
          sourceActionCount: 0,
          distilledAt: now,
          resetAt: now,
        });
      }
      await tx
        .delete(userAttentionScores)
        .where(
          and(
            eq(userAttentionScores.companyId, companyId),
            eq(userAttentionScores.userId, userId),
          ),
        );
    });
  }

  /**
   * Loop 2 worker: score pending (or retry-due failed) user_attention_scores rows via Jev.
   * Returns `{ processed, nextRetryAt }` so the sleep-aware coordinator only wakes if needed.
   */
  async function processPendingScores(
    limit = 10,
    signal?: AbortSignal,
  ): Promise<{ processed: number; nextWakeAt: Date | null }> {
    const experimental = await instanceSettingsService(db).getExperimental();
    if (!experimental.enableDecisionPrioritization) {
      return { processed: 0, nextWakeAt: null };
    }

    const now = nowFn();
    const candidates = await db
      .select()
      .from(userAttentionScores)
      .where(
        or(
          eq(userAttentionScores.status, "pending"),
          and(
            eq(userAttentionScores.status, "failed"),
            lte(userAttentionScores.retryAfter, now),
          ),
        ),
      )
      .orderBy(userAttentionScores.createdAt)
      .limit(limit);

    let processed = 0;
    const hourlyCountByCompany = new Map<string, number>();
    const scoredByCompany = new Map<string, number>();

    for (const row of candidates) {
      if (signal?.aborted) break;

      let recentCount = hourlyCountByCompany.get(row.companyId);
      if (recentCount === undefined) {
        const [{ count }] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(decisionInvocations)
          .where(
            and(
              eq(decisionInvocations.companyId, row.companyId),
              eq(decisionInvocations.feature, attentionUserPriorityFeature.id),
              gte(decisionInvocations.startedAt, new Date(now.getTime() - MS_PER_HOUR)),
            ),
          );
        recentCount = count ?? 0;
        hourlyCountByCompany.set(row.companyId, recentCount);
      }

      if (recentCount >= MAX_COMPANY_SCORES_PER_HOUR) {
        await db
          .update(userAttentionScores)
          .set({
            status: "failed",
            errorCode: "rate_limited",
            retryAfter: new Date(now.getTime() + SCORE_RETRY_DELAY_MS),
            updatedAt: now,
          })
          .where(eq(userAttentionScores.id, row.id));
        continue;
      }

      const [profile] = await db
        .select()
        .from(userDecisionProfiles)
        .where(
          and(
            eq(userDecisionProfiles.companyId, row.companyId),
            eq(userDecisionProfiles.userId, row.userId),
          ),
        );

      const profileText =
        profile?.profileText?.trim() ||
        "No learned priority profile yet. Prioritize urgent blockers, required approvals, direct requests, and quick unblocks.";

      const request: DecisionRequest = {
        state: {
          user_priority_profile: profileText,
          decision_card: (row.cardSnapshot ?? {}) as Record<string, string | number | boolean | null>,
        },
        questions: PRIORITY_QUESTIONS,
      };

      const result = await decisionModels.decide(
        {
          companyId: row.companyId,
          feature: attentionUserPriorityFeature,
          actor: { type: "system" },
          issueId: row.issueId ?? undefined,
          projectId: row.projectId ?? undefined,
        },
        request,
        signal,
      );

      const finishedAt = nowFn();
      if (result.status === "succeeded") {
        const priorityAnswer = result.answers.priority_for_user;
        const quickAnswer = result.answers.quick_unblock;
        const priorityScore =
          priorityAnswer?.type === "score" ? priorityAnswer.score : 1.5;
        const quickUnblockProb =
          quickAnswer?.type === "boolean" ? quickAnswer.probability : 0;

        await db
          .update(userAttentionScores)
          .set({
            status: "scored",
            priorityScore,
            quickUnblockProb,
            profileVersion: profile?.profileVersion ?? 0,
            decisionInvocationId: result.invocationId,
            errorCode: null,
            retryAfter: null,
            scoredAt: finishedAt,
            updatedAt: finishedAt,
          })
          .where(eq(userAttentionScores.id, row.id));
        hourlyCountByCompany.set(row.companyId, recentCount + 1);
        scoredByCompany.set(row.companyId, (scoredByCompany.get(row.companyId) ?? 0) + 1);
        processed += 1;
      } else {
        if (result.status === "failed") {
          // Failed provider calls still created a decision_invocations row and count toward the hourly cap.
          hourlyCountByCompany.set(row.companyId, recentCount + 1);
        }
        const errorCode =
          result.status === "unavailable" ? result.reason : result.errorCode;
        const permanent =
          errorCode === "disabled" ||
          errorCode === "not_configured" ||
          errorCode === "background_disabled";
        await db
          .update(userAttentionScores)
          .set({
            status: "failed",
            errorCode,
            retryAfter: permanent ? null : new Date(finishedAt.getTime() + SCORE_RETRY_DELAY_MS),
            updatedAt: finishedAt,
          })
          .where(eq(userAttentionScores.id, row.id));
      }
    }

    for (const [companyId, scoredCount] of scoredByCompany) {
      publishLiveEvent({
        companyId,
        type: "activity.logged",
        payload: {
          actorType: "system",
          actorId: "paperclip-decisions",
          action: "attention.prioritization_scored",
          entityType: "company",
          entityId: companyId,
          details: { scoredCount },
        },
      });
    }

    // Check if there is remaining pending work or a scheduled retry deadline.
    const [nextRetry] = await db
      .select({
        nextPending: sql<Date | null>`min(case when ${userAttentionScores.status} = 'pending' then ${userAttentionScores.createdAt} else null end)`,
        nextRetryAt: sql<Date | null>`min(case when ${userAttentionScores.status} = 'failed' and ${userAttentionScores.retryAfter} is not null then ${userAttentionScores.retryAfter} else null end)`,
      })
      .from(userAttentionScores);

    const nextWakeAt = nextRetry?.nextPending
      ? nowFn()
      : nextRetry?.nextRetryAt
        ? new Date(nextRetry.nextRetryAt)
        : null;

    return { processed, nextWakeAt };
  }

  /**
   * Attempt to synthesize `profile_text` using a small text LLM (via
   * `company_fast_responses` if configured, or the company's Decision Model
   * connection with a cheap mini model) with full Paperclip cost accounting.
   * Returns `null` when unavailable so the caller falls back to deterministic SQL digest.
   */
  async function tryDistillWithSmallLlm(
    companyId: string,
    userId: string,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const [[fastConfig], [dmConfig]] = await Promise.all([
      db
        .select()
        .from(companyFastResponses)
        .where(eq(companyFastResponses.companyId, companyId)),
      db
        .select()
        .from(companyDecisionModels)
        .where(eq(companyDecisionModels.companyId, companyId)),
    ]);

    // Profile learning requires the company's Decision Model to be enabled with background
    // execution allowed — never spend via Fast Responses when Decision Model learning is disabled.
    if (!dmConfig?.enabled || !dmConfig.allowBackground) return null;

    let connectionId: string | null = null;
    let grantId: string | null = null;
    let model: string | null = null;
    let useFastResponse = false;

    if (fastConfig?.enabled && fastConfig.connectionId && fastConfig.grantId && fastConfig.model) {
      connectionId = fastConfig.connectionId;
      grantId = fastConfig.grantId;
      model = fastConfig.model;
      useFastResponse = true;
    } else if (
      dmConfig.connectionId &&
      dmConfig.grantId &&
      dmConfig.provider &&
      DEFAULT_SMALL_TEXT_MODELS[dmConfig.provider]
    ) {
      connectionId = dmConfig.connectionId;
      grantId = dmConfig.grantId;
      model = DEFAULT_SMALL_TEXT_MODELS[dmConfig.provider]!;
    }

    if (!connectionId || !grantId || !model) return null;

    let credential: string;
    let metadata: ReturnType<typeof aiConnectionMetadataSchema.parse>;
    try {
      const selectInput = {
        companyId,
        connectionId,
        grantId,
        userId: null,
        agentId: null,
        sponsoredBackground: true,
      };
      const selected = useFastResponse
        ? await aiConnections.selectFastResponse(selectInput)
        : await aiConnections.selectDecision(selectInput);
      const secretId = selected.grant.credentialSecretRefs.find(
        (ref) => ref.configPath === "ai.credential",
      )?.secretId;
      const [snapshot] = secretId
        ? await db
            .select({ id: companySecrets.id, status: companySecrets.status })
            .from(companySecrets)
            .where(and(eq(companySecrets.companyId, companyId), eq(companySecrets.id, secretId)))
        : [];
      if (!snapshot || snapshot.status !== "active") return null;
      credential = await aiConnections.credential(selected, 0, {
        responsibleUserId: userId,
        actorType: "system",
        actorId: "paperclip-decision-profile",
      });
      metadata = aiConnectionMetadataSchema.parse(selected.connection.config.ai);
    } catch {
      return null;
    }

    // Atomically check company budget admission and reserve funds before calling provider.
    const admission = await withOperationAccountingTransaction(db, companyId, async (tx) => {
      const [company] = await tx
        .select({ status: companies.status })
        .from(companies)
        .where(eq(companies.id, companyId))
        .for("share");
      if (!company || company.status !== "active") return null;
      const { block, policies, observations } = await budgetServiceInTransaction(
        tx,
        [],
      ).evaluateAdmission(companyId, null, {});
      if (block) return null;
      const amount = policies.reduce((max, policy) => {
        const units = centsToUnits(policy.reservationCents);
        return units > max ? units : max;
      }, 0n);
      for (const [index, policy] of policies.entries()) {
        const committed =
          centsToUnits(observations[index]!.ledgerCents) +
          centsToUnits(observations[index]!.effectiveHeldCents);
        if (
          committed >= centsToUnits(policy.amount) ||
          committed + amount > centsToUnits(policy.amount)
        ) {
          return null;
        }
      }
      if (signal?.aborted) return null;
      const invocationId = randomUUID();
      const startedAt = nowFn();
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.accounting, companyId);
      await tx.insert(decisionInvocations).values({
        id: invocationId,
        companyId,
        feature: attentionProfileDistillationFeature.id,
        actorType: "system",
        actorId: "paperclip-decision-profile",
        responsibleUserId: userId,
        agentId: null,
        issueId: null,
        projectId: null,
        runId: null,
        identityContextId: null,
        connectionId,
        grantId,
        provider: metadata.provider,
        model,
        questionTypes: ["text"],
        startedAt,
      });
      await tx.insert(budgetReservations).values({
        companyId,
        decisionInvocationId: invocationId,
        agentId: null,
        projectId: null,
        amountCents: unitsToCents(amount),
        providerStartedAt: startedAt,
      });
      await queueBudgetEvaluation(tx, { companyId, agentId: null, projectId: null });
      return { invocationId, startedAt };
    });
    if (!admission) return null;

    const { invocationId, startedAt } = admission;
    let outcome: FastResponseOutcome;
    let providerThrew = false;
    try {
      outcome = await textProvider({
        metadata,
        credential,
        model,
        system: DISTILL_SYSTEM_PROMPT,
        prompt,
        maxOutputTokens: 320,
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
          : AbortSignal.timeout(30_000),
        accept: (text) => text.trim().length >= 20 && text.trim().length <= 2_000,
      });
    } catch {
      providerThrew = true;
      outcome = {
        errorCode: "provider_failed",
        noProviderWork: true,
        receipt: fastResponseReceipt(),
      };
    }

    // Settle actual cost into the ledger and settle or release the reservation (including on failure).
    // If the provider returned `unpriced` without proving no work ran, keep the reservation held
    // until the charge is known, matching `decisionModelService.settle()`.
    const receipt = outcome.receipt;
    const finishedAt = nowFn();
    await withOperationAccountingTransaction(db, companyId, async (tx, publications) => {
      const releaseHold = Boolean(outcome.noProviderWork) || providerThrew;
      let costEventId: string | null = null;
      if (!releaseHold) {
        const event = await createCostEventInTransaction(
          tx,
          companyId,
          {
            usageKind: "decision",
            responsibleUserId: userId,
            agentId: null,
            issueId: null,
            projectId: null,
            heartbeatRunId: null,
            idempotencyKey: `decision-profile:${invocationId}`,
            provider: metadata.provider,
            biller: metadata.provider,
            billingType: "metered_api",
            model,
            inputTokens: receipt.inputTokens ?? 0,
            cachedInputTokens: 0,
            outputTokens: receipt.outputTokens ?? 0,
            costCents: receipt.costCents ?? "0",
            costStatus: receipt.costStatus,
            providerRequestId: receipt.providerRequestId,
            pricingProvenance: receipt.pricingProvenance,
            occurredAt: startedAt,
          },
          publications,
          { actorType: "system", actorId: "paperclip-decision-profile", agentId: null },
        );
        costEventId = event.id;
      }
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.accounting, companyId);
      await tx
        .update(decisionInvocations)
        .set({
          status: outcome.text
            ? "succeeded"
            : !releaseHold && receipt.costStatus === "unpriced"
              ? "unknown"
              : "failed",
          errorCode: outcome.errorCode ?? null,
          costEventId,
          providerRequestId: receipt.providerRequestId ?? null,
          inputTokens: receipt.inputTokens ?? null,
          outputTokens: receipt.outputTokens ?? null,
          finishedAt,
          durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
        })
        .where(
          and(
            eq(decisionInvocations.companyId, companyId),
            eq(decisionInvocations.id, invocationId),
          ),
        );
      if (releaseHold || receipt.costStatus !== "unpriced") {
        await tx
          .update(budgetReservations)
          .set({
            state: releaseHold ? "released" : "settled",
            settledAt: finishedAt,
          })
          .where(
            and(
              eq(budgetReservations.companyId, companyId),
              eq(budgetReservations.decisionInvocationId, invocationId),
              eq(budgetReservations.state, "held"),
            ),
          );
      }
      await queueBudgetEvaluation(tx, { companyId, agentId: null, projectId: null });
    });

    return outcome.text ? outcome.text.trim() : null;
  }

  /**
   * Loop 1 worker: distill daily textual priority profiles for active users
   * who have ≥5 new behavior events since their last distillation and ≥24h elapsed
   * (or no profile yet).
   */
  async function distillDueProfiles(
    limit = 5,
    signal?: AbortSignal,
  ): Promise<{ distilled: number; nextWakeAt: Date | null }> {
    const experimental = await instanceSettingsService(db).getExperimental();
    if (!experimental.enableDecisionPrioritization) {
      return { distilled: 0, nextWakeAt: null };
    }

    const now = nowFn();
    const windowStart = new Date(now.getTime() - DISTILL_WINDOW_MS);

    // Find (company_id, user_id) pairs with recent behavior events.
    const activePairs = await db
      .select({
        companyId: userDecisionBehaviorEvents.companyId,
        userId: userDecisionBehaviorEvents.userId,
        eventCount: sql<number>`count(*)::int`,
        latestEventAt: sql<Date>`max(${userDecisionBehaviorEvents.createdAt})`,
      })
      .from(userDecisionBehaviorEvents)
      .where(gte(userDecisionBehaviorEvents.createdAt, windowStart))
      .groupBy(userDecisionBehaviorEvents.companyId, userDecisionBehaviorEvents.userId);

    let distilled = 0;
    let nextWakeAt: Date | null = null;
    const companyActiveCache = new Map<string, boolean>();
    const dailyDistillCountByCompany = new Map<string, number>();

    for (const pair of activePairs) {
      if (signal?.aborted) break;

      let companyActive = companyActiveCache.get(pair.companyId);
      if (companyActive === undefined) {
        const [dmConfig] = await db
          .select({
            enabled: companyDecisionModels.enabled,
            allowBackground: companyDecisionModels.allowBackground,
          })
          .from(companyDecisionModels)
          .where(eq(companyDecisionModels.companyId, pair.companyId));
        companyActive = Boolean(dmConfig?.enabled && dmConfig.allowBackground);
        companyActiveCache.set(pair.companyId, companyActive);
      }
      if (!companyActive) continue;

      const [existing] = await db
        .select()
        .from(userDecisionProfiles)
        .where(
          and(
            eq(userDecisionProfiles.companyId, pair.companyId),
            eq(userDecisionProfiles.userId, pair.userId),
          ),
        );

      const cutoff = existing?.resetAt && existing.resetAt > windowStart
        ? existing.resetAt
        : windowStart;

      // Count actions since last distillation (or reset).
      const sinceLast = existing?.distilledAt && existing.profileText.trim().length > 0
        ? (existing.distilledAt > cutoff ? existing.distilledAt : cutoff)
        : cutoff;

      const [{ newActions }] = await db
        .select({ newActions: sql<number>`count(*)::int` })
        .from(userDecisionBehaviorEvents)
        .where(
          and(
            eq(userDecisionBehaviorEvents.companyId, pair.companyId),
            eq(userDecisionBehaviorEvents.userId, pair.userId),
            gte(userDecisionBehaviorEvents.createdAt, sinceLast),
          ),
        );

      if ((newActions ?? 0) < DISTILL_MIN_ACTIONS) continue;

      // If an existing non-empty profile was distilled < 24h ago, schedule a future deadline and skip for now.
      if (existing && existing.profileText.trim().length > 0) {
        const dueAt = new Date(existing.distilledAt.getTime() + DISTILL_INTERVAL_MS);
        if (dueAt > now) {
          if (!nextWakeAt || dueAt < nextWakeAt) nextWakeAt = dueAt;
          continue;
        }
      }

      if (distilled >= limit) {
        // At least one more user is due right now; schedule an immediate continuation pass.
        nextWakeAt = nowFn();
        break;
      }

      // Enforce immutable 24h per-user LLM cooldown and per-company daily LLM cap from
      // `decision_invocations`, so `POST /attention/prioritization/reset` cannot trigger
      // repeated paid profile-distillation LLM calls.
      const distillCooldownCutoff = new Date(now.getTime() - DISTILL_INTERVAL_MS);
      const [recentUserInvocation] = await db
        .select({ startedAt: decisionInvocations.startedAt })
        .from(decisionInvocations)
        .where(
          and(
            eq(decisionInvocations.companyId, pair.companyId),
            eq(decisionInvocations.responsibleUserId, pair.userId),
            eq(decisionInvocations.feature, attentionProfileDistillationFeature.id),
            gte(decisionInvocations.startedAt, distillCooldownCutoff),
          ),
        )
        .orderBy(desc(decisionInvocations.startedAt))
        .limit(1);

      let companyDailyCount = dailyDistillCountByCompany.get(pair.companyId);
      if (companyDailyCount === undefined) {
        const [{ count }] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(decisionInvocations)
          .where(
            and(
              eq(decisionInvocations.companyId, pair.companyId),
              eq(decisionInvocations.feature, attentionProfileDistillationFeature.id),
              gte(decisionInvocations.startedAt, distillCooldownCutoff),
            ),
          );
        companyDailyCount = count ?? 0;
        dailyDistillCountByCompany.set(pair.companyId, companyDailyCount);
      }

      const llmAllowed =
        !recentUserInvocation && companyDailyCount < MAX_COMPANY_DISTILLATIONS_PER_DAY;
      if (recentUserInvocation) {
        const cooldownEndsAt = new Date(
          recentUserInvocation.startedAt.getTime() + DISTILL_INTERVAL_MS,
        );
        if (cooldownEndsAt > now && (!nextWakeAt || cooldownEndsAt < nextWakeAt)) {
          nextWakeAt = cooldownEndsAt;
        }
      }

      const events = await db
        .select({
          action: userDecisionBehaviorEvents.action,
          cardType: userDecisionBehaviorEvents.cardType,
          title: userDecisionBehaviorEvents.title,
          projectName: userDecisionBehaviorEvents.projectName,
          requesterLabel: userDecisionBehaviorEvents.requesterLabel,
          skippedAboveCount: userDecisionBehaviorEvents.skippedAboveCount,
          latencySeconds: userDecisionBehaviorEvents.latencySeconds,
        })
        .from(userDecisionBehaviorEvents)
        .where(
          and(
            eq(userDecisionBehaviorEvents.companyId, pair.companyId),
            eq(userDecisionBehaviorEvents.userId, pair.userId),
            gte(userDecisionBehaviorEvents.createdAt, cutoff),
          ),
        )
        .orderBy(desc(userDecisionBehaviorEvents.createdAt))
        .limit(DISTILL_MAX_EVENTS);

      const prompt = formatEventsForDistillationPrompt(
        existing?.profileText?.trim() || null,
        events,
      );
      const llmText = llmAllowed
        ? await tryDistillWithSmallLlm(pair.companyId, pair.userId, prompt, signal)
        : null;
      if (llmAllowed) {
        dailyDistillCountByCompany.set(pair.companyId, companyDailyCount + 1);
      }
      const profileText = llmText ?? buildDeterministicProfileDigest(events);
      const profileSource: "llm" | "fallback" = llmText ? "llm" : "fallback";
      const completedAt = nowFn();

      if (existing) {
        await db
          .update(userDecisionProfiles)
          .set({
            profileText,
            profileSource,
            profileVersion: existing.profileVersion + 1,
            sourceActionCount: existing.sourceActionCount + (newActions ?? 0),
            distilledAt: completedAt,
            updatedAt: completedAt,
          })
          .where(
            and(
              eq(userDecisionProfiles.id, existing.id),
              eq(userDecisionProfiles.profileVersion, existing.profileVersion),
            ),
          );
      } else {
        await db
          .insert(userDecisionProfiles)
          .values({
            companyId: pair.companyId,
            userId: pair.userId,
            profileText,
            profileSource,
            profileVersion: 1,
            sourceActionCount: newActions ?? 0,
            distilledAt: completedAt,
          })
          .onConflictDoNothing({
            target: [userDecisionProfiles.companyId, userDecisionProfiles.userId],
          });
      }

      distilled += 1;
    }

    return { distilled, nextWakeAt };
  }

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  async function getUserProfile(
    companyId: string,
    userId: string,
    options: { actor?: AuthorizationActor; canReadJoinRequests?: boolean } = {},
  ) {
    const [prioritizationStatus, row] = await Promise.all([
      status(companyId),
      db
        .select({
          profileText: userDecisionProfiles.profileText,
          profileSource: userDecisionProfiles.profileSource,
          profileVersion: userDecisionProfiles.profileVersion,
          sourceActionCount: userDecisionProfiles.sourceActionCount,
          distilledAt: userDecisionProfiles.distilledAt,
          resetAt: userDecisionProfiles.resetAt,
          updatedAt: userDecisionProfiles.updatedAt,
        })
        .from(userDecisionProfiles)
        .where(
          and(
            eq(userDecisionProfiles.companyId, companyId),
            eq(userDecisionProfiles.userId, userId),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);

    if (options.actor?.type !== "agent") {
      return {
        userId,
        status: prioritizationStatus,
        profile: row
          ? {
              profileText: row.profileText,
              profileSource: row.profileSource,
              profileVersion: row.profileVersion,
              sourceActionCount: row.sourceActionCount,
              distilledAt: row.distilledAt?.toISOString() ?? null,
              updatedAt: row.updatedAt.toISOString(),
            }
          : null,
      };
    }

    // Never return the user-wide distilled profile to an agent, because it may
    // summarize private tasks, projects, or requesters the agent cannot read.
    // Instead, build a deterministic digest strictly from behavior events whose
    // underlying sources are readable by this agent.
    const windowStart = new Date(nowFn().getTime() - DISTILL_WINDOW_MS);
    const cutoff = row?.resetAt && row.resetAt > windowStart ? row.resetAt : windowStart;
    const rawEvents = await db
      .select({
        sourceKind: userDecisionBehaviorEvents.sourceKind,
        sourceId: userDecisionBehaviorEvents.sourceId,
        action: userDecisionBehaviorEvents.action,
        cardType: userDecisionBehaviorEvents.cardType,
        title: userDecisionBehaviorEvents.title,
        projectName: userDecisionBehaviorEvents.projectName,
        requesterLabel: userDecisionBehaviorEvents.requesterLabel,
        skippedAboveCount: userDecisionBehaviorEvents.skippedAboveCount,
        latencySeconds: userDecisionBehaviorEvents.latencySeconds,
        createdAt: userDecisionBehaviorEvents.createdAt,
      })
      .from(userDecisionBehaviorEvents)
      .where(
        and(
          eq(userDecisionBehaviorEvents.companyId, companyId),
          eq(userDecisionBehaviorEvents.userId, userId),
          gte(userDecisionBehaviorEvents.createdAt, cutoff),
        ),
      )
      .orderBy(desc(userDecisionBehaviorEvents.createdAt))
      .limit(DISTILL_MAX_EVENTS);

    if (rawEvents.length === 0) {
      return { userId, status: prioritizationStatus, profile: null };
    }

    const interactionIds = [...new Set(
      rawEvents
        .filter((e) => e.sourceKind === "issue_thread_interaction" && UUID_RE.test(e.sourceId))
        .map((e) => e.sourceId),
    )];
    const approvalIds = [...new Set(
      rawEvents
        .filter((e) => e.sourceKind === "approval" && UUID_RE.test(e.sourceId))
        .map((e) => e.sourceId),
    )];
    const decisionIds = [...new Set(
      rawEvents
        .filter((e) => e.sourceKind === "decision" && UUID_RE.test(e.sourceId))
        .map((e) => e.sourceId),
    )];
    const failedRunIds = [...new Set(
      rawEvents
        .filter((e) => e.sourceKind === "failed_run" && UUID_RE.test(e.sourceId))
        .map((e) => e.sourceId),
    )];
    const recoveryActionIds = [...new Set(
      rawEvents
        .filter((e) => e.sourceKind === "recovery_action" && UUID_RE.test(e.sourceId))
        .map((e) => e.sourceId),
    )];
    const agentAlertIds = [...new Set(
      rawEvents
        .filter((e) => e.sourceKind === "agent_error_alert" && UUID_RE.test(e.sourceId))
        .map((e) => e.sourceId),
    )];
    const budgetAlertIds = [...new Set(
      rawEvents
        .filter((e) => e.sourceKind === "budget_alert" && UUID_RE.test(e.sourceId))
        .map((e) => e.sourceId),
    )];
    const directIssueSourceKinds = new Set<string>(["review", "blocker_attention", "productivity_review"]);
    const directIssueIds = [...new Set(
      rawEvents
        .filter((e) => directIssueSourceKinds.has(e.sourceKind) && UUID_RE.test(e.sourceId))
        .map((e) => e.sourceId),
    )];

    const [runRows, recoveryRows, budgetRows] = await Promise.all([
      failedRunIds.length > 0
        ? db
            .select({
              id: heartbeatRuns.id,
              agentId: heartbeatRuns.agentId,
              issueId: heartbeatRuns.issueId,
              nativeIssueId: heartbeatRuns.nativeIssueId,
              contextSnapshot: heartbeatRuns.contextSnapshot,
            })
            .from(heartbeatRuns)
            .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, failedRunIds)))
        : Promise.resolve([]),
      recoveryActionIds.length > 0
        ? db
            .select({
              id: issueRecoveryActions.id,
              sourceIssueId: issueRecoveryActions.sourceIssueId,
              recoveryIssueId: issueRecoveryActions.recoveryIssueId,
            })
            .from(issueRecoveryActions)
            .where(and(eq(issueRecoveryActions.companyId, companyId), inArray(issueRecoveryActions.id, recoveryActionIds)))
        : Promise.resolve([]),
      budgetAlertIds.length > 0
        ? db
            .select({
              id: budgetIncidents.id,
              scopeType: budgetIncidents.scopeType,
              scopeId: budgetIncidents.scopeId,
            })
            .from(budgetIncidents)
            .where(and(eq(budgetIncidents.companyId, companyId), inArray(budgetIncidents.id, budgetAlertIds)))
        : Promise.resolve([]),
    ]);

    const runMetaByRunId = new Map<string, { agentId: string; issueId: string }>();
    for (const run of runRows) {
      const issueId = run.issueId ?? run.nativeIssueId ?? readRunIssueId(run.contextSnapshot);
      if (issueId && UUID_RE.test(issueId)) {
        runMetaByRunId.set(run.id, { agentId: run.agentId, issueId });
      }
    }

    const allIssueIdsToCheck = [
      ...new Set([
        ...directIssueIds,
        ...[...runMetaByRunId.values()].map((r) => r.issueId),
        ...recoveryRows.flatMap((r) =>
          [r.sourceIssueId, r.recoveryIssueId].filter((id): id is string => Boolean(id && UUID_RE.test(id))),
        ),
      ]),
    ];

    const allAgentIdsToCheck = [
      ...new Set([
        ...agentAlertIds,
        ...[...runMetaByRunId.values()].map((r) => r.agentId),
      ]),
    ];

    const needsIssueRead = interactionIds.length > 0 || decisionIds.length > 0 || allIssueIdsToCheck.length > 0;
    const [issueRead, approvalRead] = await Promise.all([
      needsIssueRead ? issueReadSqlCondition(db, options.actor) : Promise.resolve(null),
      approvalIds.length > 0 ? approvalReadSqlCondition(db, options.actor) : Promise.resolve(null),
    ]);

    const [
      readableInteractionRows,
      readableApprovalRows,
      readableDecisionRows,
      readableIssueRows,
      readableAgents,
      readableBudgetRows,
    ] = await Promise.all([
      interactionIds.length > 0
        ? db
            .select({
              id: issueThreadInteractions.id,
              createdByAgentId: issueThreadInteractions.createdByAgentId,
            })
            .from(issueThreadInteractions)
            .innerJoin(
              issues,
              and(
                eq(issues.id, issueThreadInteractions.issueId),
                eq(issues.companyId, issueThreadInteractions.companyId),
              ),
            )
            .where(
              and(
                eq(issueThreadInteractions.companyId, companyId),
                inArray(issueThreadInteractions.id, interactionIds),
                issueRead!,
              ),
            )
        : Promise.resolve([]),
      approvalIds.length > 0
        ? db
            .select({
              id: approvals.id,
              requestedByAgentId: approvals.requestedByAgentId,
            })
            .from(approvals)
            .where(
              and(
                eq(approvals.companyId, companyId),
                inArray(approvals.id, approvalIds),
                approvalRead!,
              ),
            )
        : Promise.resolve([]),
      decisionIds.length > 0
        ? db
            .select({
              id: decisions.id,
              originAgentId: decisions.originAgentId,
            })
            .from(decisions)
            .innerJoin(
              issues,
              and(
                eq(issues.id, decisions.originIssueId),
                eq(issues.companyId, decisions.companyId),
              ),
            )
            .where(
              and(
                eq(decisions.companyId, companyId),
                inArray(decisions.id, decisionIds),
                issueRead!,
                sql`not exists (
                  select 1 from ${decisionTargetIssues} dti
                  inner join ${issues} on ${issues.id} = dti.issue_id and ${issues.companyId} = dti.company_id
                  where dti.decision_id = ${decisions.id}
                    and dti.company_id = ${decisions.companyId}
                    and not (${issueRead!})
                )`,
              ),
            )
        : Promise.resolve([]),
      allIssueIdsToCheck.length > 0
        ? db
            .select({
              id: issues.id,
              assigneeAgentId: issues.assigneeAgentId,
            })
            .from(issues)
            .where(
              and(
                eq(issues.companyId, companyId),
                inArray(issues.id, allIssueIdsToCheck),
                issueRead!,
              ),
            )
        : Promise.resolve([]),
      allAgentIdsToCheck.length > 0
        ? filterReadableAgentIdsForAttention(db, companyId, options.actor, allAgentIdsToCheck)
        : Promise.resolve(new Set<string>()),
      budgetRows.length > 0
        ? filterReadableBudgetIncidentsForAttention(db, companyId, options.actor, budgetRows)
        : Promise.resolve([]),
    ]);

    const readableInteractions = new Set(readableInteractionRows.map((r) => r.id));
    const readableApprovals = new Set(readableApprovalRows.map((r) => r.id));
    const readableDecisions = new Set(readableDecisionRows.map((r) => r.id));
    const readableIssues = new Set(readableIssueRows.map((r) => r.id));
    const interactionRequesterAgentById = new Map(
      readableInteractionRows.map((r) => [r.id, r.createdByAgentId]),
    );
    const approvalRequesterAgentById = new Map(
      readableApprovalRows.map((r) => [r.id, r.requestedByAgentId]),
    );
    const decisionRequesterAgentById = new Map(
      readableDecisionRows.map((r) => [r.id, r.originAgentId]),
    );
    const issueAssigneeAgentById = new Map(
      readableIssueRows.map((r) => [r.id, r.assigneeAgentId]),
    );
    const readableRecoveryActions = new Set(
      recoveryRows
        .filter(
          (r) =>
            readableIssues.has(r.sourceIssueId) &&
            (!r.recoveryIssueId || readableIssues.has(r.recoveryIssueId)),
        )
        .map((r) => r.id),
    );
    const readableBudgetAlerts = new Set(readableBudgetRows.map((b) => b.id));

    const permittedEvents = rawEvents.filter((event) => {
      if (event.sourceKind === "issue_thread_interaction") return readableInteractions.has(event.sourceId);
      if (event.sourceKind === "approval") return readableApprovals.has(event.sourceId);
      if (event.sourceKind === "decision") return readableDecisions.has(event.sourceId);
      if (event.sourceKind === "join_request") return options.canReadJoinRequests === true;
      if (event.sourceKind === "failed_run") {
        const meta = runMetaByRunId.get(event.sourceId);
        return Boolean(meta && readableIssues.has(meta.issueId) && readableAgents.has(meta.agentId));
      }
      if (event.sourceKind === "recovery_action") return readableRecoveryActions.has(event.sourceId);
      if (event.sourceKind === "agent_error_alert") return readableAgents.has(event.sourceId);
      if (event.sourceKind === "budget_alert") return readableBudgetAlerts.has(event.sourceId);
      if (directIssueSourceKinds.has(event.sourceKind)) {
        return readableIssues.has(event.sourceId);
      }
      return false;
    });

    if (permittedEvents.length === 0) {
      return { userId, status: prioritizationStatus, profile: null };
    }

    const resolveRequesterAgentId = (event: (typeof permittedEvents)[number]): string | null => {
      if (event.sourceKind === "issue_thread_interaction") {
        return interactionRequesterAgentById.get(event.sourceId) ?? null;
      }
      if (event.sourceKind === "approval") {
        return approvalRequesterAgentById.get(event.sourceId) ?? null;
      }
      if (event.sourceKind === "decision") {
        return decisionRequesterAgentById.get(event.sourceId) ?? null;
      }
      if (event.sourceKind === "failed_run") {
        return runMetaByRunId.get(event.sourceId)?.agentId ?? null;
      }
      if (event.sourceKind === "agent_error_alert") {
        return event.sourceId;
      }
      if (directIssueSourceKinds.has(event.sourceKind)) {
        return issueAssigneeAgentById.get(event.sourceId) ?? null;
      }
      return null;
    };

    const requesterAgentIds = [
      ...new Set(
        permittedEvents
          .map((event) => resolveRequesterAgentId(event))
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const readableRequesterNames =
      requesterAgentIds.length > 0
        ? await listReadableAgentNamesForAttention(db, companyId, options.actor, requesterAgentIds)
        : new Map<string, string>();

    const sanitizedEvents = permittedEvents.map((event) => {
      const requesterAgentId = resolveRequesterAgentId(event);
      const verifiedName = requesterAgentId ? readableRequesterNames.get(requesterAgentId) ?? null : null;
      return {
        ...event,
        requesterLabel: verifiedName ? truncate(verifiedName, 120) : null,
      };
    });

    return {
      userId,
      status: prioritizationStatus,
      profile: {
        profileText: buildDeterministicProfileDigest(sanitizedEvents),
        profileSource: "scoped",
        profileVersion: row?.profileVersion ?? 0,
        sourceActionCount: sanitizedEvents.length,
        distilledAt: row?.distilledAt?.toISOString() ?? null,
        updatedAt: (row?.updatedAt ?? sanitizedEvents[0]!.createdAt).toISOString(),
      },
    };
  }

  return {
    status,
    getUserProfile,
    attachCachedScoresForRead,
    enqueueUnscoredForRead,
    attachAndEnqueueForRead,
    rearmConfigFailedScores,
    recordBehaviorEvent,
    recordBehaviorForCard,
    resetUserProfile,
    processPendingScores,
    distillDueProfiles,
  };
}

export function registerDecisionPrioritizationWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  db: Db,
) {
  const svc = decisionPrioritizationService(db);
  let nextScoringWakeAt: number | null = null;
  let nextDistillWakeAt: number | null = null;

  const scoringWorker = coordinator.register(DELIVERY_QUEUES.decisionPrioritization, {
    retryMs: 60_000,
    coalesceMs: 250,
    pausePassiveMaintenance: true,
    async run(signal) {
      const { nextWakeAt } = await svc.processPendingScores(10, signal);
      nextScoringWakeAt = nextWakeAt ? nextWakeAt.getTime() : null;
    },
    async hasPending(runAllowed) {
      if (runAllowed === false) return false;
      const experimental = await instanceSettingsService(db).getExperimental();
      if (!experimental.enableDecisionPrioritization) return false;
      const [row] = await db
        .select({ id: userAttentionScores.id })
        .from(userAttentionScores)
        .where(
          or(
            eq(userAttentionScores.status, "pending"),
            and(
              eq(userAttentionScores.status, "failed"),
              lte(userAttentionScores.retryAfter, new Date()),
            ),
          ),
        )
        .limit(1);
      return Boolean(row);
    },
    nextRunAt: () => nextScoringWakeAt,
  });

  const distillationWorker = coordinator.register(DELIVERY_QUEUES.decisionProfileDistillation, {
    retryMs: 5 * 60_000,
    coalesceMs: 1_000,
    pausePassiveMaintenance: true,
    async run(signal) {
      const { nextWakeAt } = await svc.distillDueProfiles(5, signal);
      nextDistillWakeAt = nextWakeAt ? nextWakeAt.getTime() : null;
    },
    async hasPending() {
      return false;
    },
    nextRunAt: () => nextDistillWakeAt,
  });

  return { scoringWorker, distillationWorker };
}
