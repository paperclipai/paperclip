import type { Request } from "express";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import {
  issues,
  userAttentionScores,
  userDecisionBehaviorEvents,
  userDecisionProfileRuns,
  userDecisionProfiles,
  type Db,
} from "@paperclipai/db";
import type {
  DecisionPrioritizationGuidance,
  DecisionPrioritizationRunEntry,
} from "@paperclipai/shared";
import { issueReadSqlCondition } from "./authorization.js";
import { decisionPrioritizationService } from "./decision-prioritization.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";

const DISTILL_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const DISTILL_MIN_ACTIONS = 5;

function normalizeProfileSource(
  value: string | null | undefined,
): "llm" | "fallback" | "manual" | null {
  if (value === "llm" || value === "fallback" || value === "manual") return value;
  return null;
}

export function decisionPrioritizationGuidanceService(db: Db) {
  const prioritization = decisionPrioritizationService(db);

  async function getGuidance(
    companyId: string,
    userId: string,
  ): Promise<DecisionPrioritizationGuidance> {
    const [state, [profile]] = await Promise.all([
      prioritization.status(companyId),
      db
        .select()
        .from(userDecisionProfiles)
        .where(
          and(
            eq(userDecisionProfiles.companyId, companyId),
            eq(userDecisionProfiles.userId, userId),
          ),
        ),
    ]);

    const windowStart = new Date(Date.now() - DISTILL_WINDOW_MS);
    const cutoff = profile?.resetAt && profile.resetAt > windowStart ? profile.resetAt : windowStart;
    const [{ actionCount }] = await db
      .select({ actionCount: sql<number>`count(*)::int` })
      .from(userDecisionBehaviorEvents)
      .where(
        and(
          eq(userDecisionBehaviorEvents.companyId, companyId),
          eq(userDecisionBehaviorEvents.userId, userId),
          gte(userDecisionBehaviorEvents.createdAt, cutoff),
        ),
      );

    return {
      ...state,
      profileText: profile?.profileText ?? "",
      profileSource: normalizeProfileSource(profile?.profileSource),
      profileVersion: profile?.profileVersion ?? 0,
      recordedActionCount: actionCount ?? 0,
      minActionsRequired: DISTILL_MIN_ACTIONS,
      updatedAt: profile?.updatedAt ? profile.updatedAt.toISOString() : null,
    };
  }

  async function updateGuidance(
    companyId: string,
    userId: string,
    profileText: string,
  ): Promise<DecisionPrioritizationGuidance> {
    const now = new Date();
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
            profileText,
            profileSource: "manual",
            profileVersion: existing.profileVersion + 1,
            updatedAt: now,
          })
          .where(eq(userDecisionProfiles.id, existing.id));
      } else {
        await tx.insert(userDecisionProfiles).values({
          companyId,
          userId,
          profileText,
          profileSource: "manual",
          profileVersion: 1,
          sourceActionCount: 0,
          distilledAt: now,
          updatedAt: now,
        });
      }

      // Mark existing cached scores for this user pending so the background
      // worker re-scores their cards against the updated guidance.
      const rearmed = await tx
        .update(userAttentionScores)
        .set({
          status: "pending",
          priorityScore: null,
          quickUnblockProb: null,
          errorCode: null,
          retryAfter: null,
          scoredAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(userAttentionScores.companyId, companyId),
            eq(userAttentionScores.userId, userId),
          ),
        )
        .returning({ id: userAttentionScores.id });

      if (rearmed.length > 0) {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.decisionPrioritization, companyId);
      }
    });

    return getGuidance(companyId, userId);
  }

  async function listRuns(
    companyId: string,
    userId: string,
    actor: Request["actor"],
    limit = 40,
  ): Promise<DecisionPrioritizationRunEntry[]> {
    const clampedLimit = Math.max(1, Math.min(100, limit));
    const [miningRows, scoringRows, readAccess] = await Promise.all([
      db
        .select()
        .from(userDecisionProfileRuns)
        .where(
          and(
            eq(userDecisionProfileRuns.companyId, companyId),
            eq(userDecisionProfileRuns.userId, userId),
          ),
        )
        .orderBy(desc(userDecisionProfileRuns.createdAt))
        .limit(clampedLimit),
      db
        .select()
        .from(userAttentionScores)
        .where(
          and(
            eq(userAttentionScores.companyId, companyId),
            eq(userAttentionScores.userId, userId),
          ),
        )
        .orderBy(desc(userAttentionScores.updatedAt))
        .limit(clampedLimit),
      issueReadSqlCondition(db, actor),
    ]);

    const issueIds = [
      ...new Set(
        scoringRows
          .map((row) => row.issueId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];
    const accessibleIssues = new Map<string, string | null>();
    if (issueIds.length > 0) {
      const issueRows = await db
        .select({ id: issues.id, identifier: issues.identifier })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), inArray(issues.id, issueIds), readAccess));
      for (const row of issueRows) {
        accessibleIssues.set(row.id, row.identifier ?? null);
      }
    }

    const miningEntries: DecisionPrioritizationRunEntry[] = miningRows.map((row) => ({
      id: row.id,
      kind: "mining",
      status:
        row.status === "succeeded" || row.status === "fallback" || row.status === "failed"
          ? row.status
          : "succeeded",
      title: `Profile mining · v${row.profileVersion}`,
      createdAt: row.createdAt.toISOString(),
      decisionInvocationId: row.decisionInvocationId ?? null,
      profileVersion: row.profileVersion,
      previousProfileText: row.previousProfileText ?? null,
      profileText: row.profileText ?? null,
      issueId: null,
      issueIdentifier: null,
      priorityScore: null,
      quickUnblockProb: null,
      errorCode: row.errorCode ?? null,
    }));

    // Enforce current task-read access: omit any scoring entry tied to a task
    // the requesting actor can no longer read.
    const scoringEntries: DecisionPrioritizationRunEntry[] = scoringRows
      .filter((row) => !row.issueId || accessibleIssues.has(row.issueId))
      .map((row) => {
        const snapshot = row.cardSnapshot ?? {};
        const snapshotTitle =
          typeof snapshot.title === "string" && snapshot.title.trim().length > 0
            ? snapshot.title.trim()
            : `${row.sourceKind} decision`;
        const identifier = row.issueId ? accessibleIssues.get(row.issueId) ?? null : null;
        const status: DecisionPrioritizationRunEntry["status"] =
          row.status === "scored" || row.status === "succeeded"
            ? "succeeded"
            : row.status === "failed"
              ? "failed"
              : "pending";
        const timestamp = row.scoredAt ?? row.updatedAt ?? row.createdAt;
        return {
          id: row.id,
          kind: "scoring",
          status,
          title: identifier ? `${identifier} · ${snapshotTitle}` : snapshotTitle,
          createdAt: timestamp.toISOString(),
          decisionInvocationId: row.decisionInvocationId ?? null,
          profileVersion: row.profileVersion || null,
          previousProfileText: null,
          profileText: null,
          issueId: row.issueId ?? null,
          issueIdentifier: identifier,
          priorityScore: row.priorityScore ?? null,
          quickUnblockProb: row.quickUnblockProb ?? null,
          errorCode: row.errorCode ?? null,
        };
      });

    return [...miningEntries, ...scoringEntries]
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, clampedLimit);
  }

  return {
    getGuidance,
    updateGuidance,
    listRuns,
  };
}
