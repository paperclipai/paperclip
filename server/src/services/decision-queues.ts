import { pullRequestSeedProductCondition } from "./decision-queue-seed-rules.js";
import { decisionPrioritizationService } from "./decision-prioritization.js";
import { notifyApprovalQueueWork } from "./approval-work-notifications.js";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  decisionQueueItems,
  decisionQueues,
  decisionTriage,
  decisionTriageEvents,
  issueWorkProducts,
  teams,
} from "@paperclipai/db";
import type {
  AttentionItem,
  AttentionSourceKind,
  DecisionQueue,
  DecisionQueueItem,
  DecisionQueueSeedRule,
  DecisionTriage,
} from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { conflict, notFound, unprocessable } from "../errors.js";
import { logActivitiesBatch, logActivity } from "./activity-log.js";
import type { AuthorizationActor } from "./authorization.js";
import { getEffectiveActorTeamIds } from "./authorization-read-scope.js";
import { currentDecisionQueuesReadTiming } from "./decision-queues-timing.js";
import {
  canReadDecisionSource,
  decisionSourceKey,
  resolveReadableDecisionSourceKeys,
} from "./decision-source-visibility.js";

export { canReadDecisionSource } from "./decision-source-visibility.js";

export type DecisionMutationActor = {
  actorType: "agent" | "user" | "system";
  actorId: string;
  agentId: string | null;
  userId: string | null;
  runId: string | null;
  agentApiKeyId: string | null;
  responsibleUserId: string | null;
};

export type DecisionQueueSeedSource = {
  sourceKind: AttentionSourceKind;
  sourceId: string;
  issueId: string | null;
  isPlanTarget?: boolean;
  interactionKind?: string;
};

type SeedDefinition = {
  key: string;
  title: string;
  description: string;
  rules: DecisionQueueSeedRule[];
};

export const DECISION_QUEUE_SEEDS: readonly SeedDefinition[] = [
  {
    key: "prs",
    title: "PRs",
    description: "Pull-request and merge decisions detected from issue work products.",
    rules: [{
      key: "issue-pull-request-work-product",
      signal: "issue_has_pull_request_work_product",
      description: "Attention items whose issue has a pull_request work product.",
    }],
  },
  {
    key: "plans",
    title: "Plans",
    description: "Plan revisions waiting for confirmation.",
    rules: [{
      key: "plan-document-confirmation",
      signal: "plan_document_confirmation",
      description: "Pending request_confirmation interactions bound to the issue's plan document.",
    }],
  },
  {
    key: "questions",
    title: "Questions",
    description: "Structured questions waiting for a user response.",
    rules: [{
      key: "ask-user-questions",
      signal: "ask_user_questions",
      description: "Pending ask_user_questions interactions.",
    }],
  },
] as const;

const SYSTEM_ACTOR: DecisionMutationActor = {
  actorType: "system",
  actorId: "decision_queue_seed",
  agentId: null,
  userId: null,
  runId: null,
  agentApiKeyId: null,
  responsibleUserId: null,
};

function creatorColumns(actor: DecisionMutationActor) {
  return {
    createdByType: actor.actorType,
    createdByAgentId: actor.agentId,
    createdByUserId: actor.userId,
    createdByRunId: actor.runId,
    createdByAgentApiKeyId: actor.agentApiKeyId,
  };
}

function addedByColumns(actor: DecisionMutationActor) {
  return {
    addedByType: actor.actorType,
    addedByAgentId: actor.agentId,
    addedByUserId: actor.userId,
    addedByRunId: actor.runId,
    addedByAgentApiKeyId: actor.agentApiKeyId,
  };
}

function eventActorColumns(actor: DecisionMutationActor) {
  return {
    actorType: actor.actorType,
    actorAgentId: actor.agentId,
    actorUserId: actor.userId,
    actorRunId: actor.runId,
    agentApiKeyId: actor.agentApiKeyId,
    responsibleUserId: actor.responsibleUserId,
  };
}

function toQueue(row: typeof decisionQueues.$inferSelect, itemCount: number): DecisionQueue {
  return {
    id: row.id,
    companyId: row.companyId,
    key: row.key,
    title: row.title,
    description: row.description ?? null,
    ownerTeamId: row.ownerTeamId ?? null,
    visibility: (row.visibility as "open" | "private") ?? "open",
    createdByType: row.createdByType as DecisionQueue["createdByType"],
    createdByAgentId: row.createdByAgentId ?? null,
    createdByUserId: row.createdByUserId ?? null,
    createdByRunId: row.createdByRunId ?? null,
    retentionDays: row.retentionDays ?? null,
    seedRules: row.seedRules ?? [],
    seedRulesEnabled: row.seedRulesEnabled,
    itemCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toQueueItem(row: typeof decisionQueueItems.$inferSelect): DecisionQueueItem {
  return {
    id: row.id,
    companyId: row.companyId,
    queueId: row.queueId,
    sourceKind: row.sourceKind as AttentionSourceKind,
    sourceId: row.sourceId,
    addedByType: row.addedByType as DecisionQueueItem["addedByType"],
    addedByAgentId: row.addedByAgentId ?? null,
    addedByUserId: row.addedByUserId ?? null,
    addedByRunId: row.addedByRunId ?? null,
    responsibleUserId: row.responsibleUserId ?? null,
    createdAt: row.createdAt,
  };
}

function toTriage(row: typeof decisionTriage.$inferSelect): DecisionTriage {
  return {
    id: row.id,
    companyId: row.companyId,
    sourceKind: row.sourceKind as AttentionSourceKind,
    sourceId: row.sourceId,
    decideBy: row.decideBy === "date" ? row.decideByDate : row.decideBy,
    snoozedUntil: row.snoozedUntil ?? null,
    setByType: row.setByType as DecisionTriage["setByType"],
    setByAgentId: row.setByAgentId ?? null,
    setByUserId: row.setByUserId ?? null,
    setByRunId: row.setByRunId ?? null,
    responsibleUserId: row.responsibleUserId ?? null,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function requireSourceRead(
  db: Db,
  actor: AuthorizationActor,
  companyId: string,
  sourceKind: AttentionSourceKind,
  sourceId: string,
) {
  if (!(await canReadDecisionSource(db, actor, companyId, sourceKind, sourceId))) {
    throw notFound("Attention source not found");
  }
}

async function recordActivity(
  db: Db,
  actor: DecisionMutationActor,
  input: { companyId: string; action: string; entityType: string; entityId: string; details?: Record<string, unknown> },
) {
  await logActivity(db, {
    companyId: input.companyId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    agentId: actor.agentId,
    runId: actor.runId,
    agentApiKeyId: actor.agentApiKeyId,
    responsibleUserIdOverride: actor.responsibleUserId,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    details: input.details ?? null,
  });
}

function itemIssueId(item: AttentionItem) {
  if (item.subject.kind === "issue") return item.subject.id;
  const related = item.relatedIssue?.kind === "issue" ? item.relatedIssue.id : null;
  if (related) return related;
  const metadataIssueId = item.subject.metadata?.issueId ?? item.subject.metadata?.originIssueId;
  return typeof metadataIssueId === "string" ? metadataIssueId : null;
}

export function decisionQueueService(db: Db) {
  async function getQueue(companyId: string, key: string) {
    return db.select().from(decisionQueues)
      .where(and(eq(decisionQueues.companyId, companyId), eq(decisionQueues.key, key)))
      .then((rows) => rows[0] ?? null);
  }

  async function assertValidOwnerTeam(companyId: string, ownerTeamId: string | null | undefined) {
    if (!ownerTeamId) return;
    const [teamRow] = await db
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.companyId, companyId), eq(teams.id, ownerTeamId), isNull(teams.archivedAt)))
      .limit(1);
    if (!teamRow) throw unprocessable("Owner team not found in company");
  }

  async function canActorAccessQueue(
    companyId: string,
    queue: Pick<typeof decisionQueues.$inferSelect, "visibility" | "ownerTeamId" | "createdByUserId" | "createdByAgentId">,
    authActor: AuthorizationActor,
  ): Promise<boolean> {
    if (queue.visibility !== "private") return true;
    if (queue.ownerTeamId) {
      const teamIds = await getEffectiveActorTeamIds(db, companyId, authActor);
      return teamIds.includes(queue.ownerTeamId);
    }
    if (authActor.type === "agent" && authActor.agentId) {
      return queue.createdByAgentId === authActor.agentId;
    }
    if (authActor.type === "board" && authActor.userId) {
      return queue.createdByUserId === authActor.userId;
    }
    return false;
  }

  async function lockQueue(database: Db, companyId: string, id: string) {
    const [queue] = await database.select({ id: decisionQueues.id }).from(decisionQueues)
      .where(and(eq(decisionQueues.companyId, companyId), eq(decisionQueues.id, id))).for("update");
    if (!queue) throw notFound("Decision queue not found");
  }

  async function visibleItems(companyId: string, queueId: string, authActor: AuthorizationActor) {
    const timing = currentDecisionQueuesReadTiming();
    const timePhase = <T>(phase: "items" | "visibility", read: () => Promise<T>) =>
      timing ? timing.time(phase, read) : read();

    const rows = await timePhase("items", () =>
      db.select().from(decisionQueueItems)
        .where(and(eq(decisionQueueItems.companyId, companyId), eq(decisionQueueItems.queueId, queueId)))
        .orderBy(desc(decisionQueueItems.createdAt), desc(decisionQueueItems.id)),
    );
    if (rows.length === 0) return [];

    const readableKeys = await timePhase("visibility", () =>
      resolveReadableDecisionSourceKeys(
        db,
        authActor,
        companyId,
        rows.map((row) => ({
          sourceKind: row.sourceKind as AttentionSourceKind,
          sourceId: row.sourceId,
        })),
      ),
    );
    const visible = rows
      .filter((row) => readableKeys.has(decisionSourceKey(row.sourceKind as AttentionSourceKind, row.sourceId)))
      .map(toQueueItem);
    timing?.setAttributes({
      "decision_queues.item_count": rows.length,
      "decision_queues.visible_count": visible.length,
    });
    return visible;
  }

  async function materializeSeedSources(companyId: string, items: DecisionQueueSeedSource[]) {
    if (items.length === 0) return;
    const issueIds = [...new Set(items.map(item => item.issueId).filter((id): id is string => Boolean(id)))];
    const prIssueIds = new Set(issueIds.length === 0 ? [] : await db
      .select({ issueId: issueWorkProducts.issueId })
      .from(issueWorkProducts)
      .where(and(
        pullRequestSeedProductCondition(companyId),
        inUuidArray(issueWorkProducts.issueId, issueIds),
      )).then((rows) => rows.map((row) => row.issueId)));

    const matches = new Map<string, DecisionQueueSeedSource[]>();
    for (const item of items) {
      if (prIssueIds.has(item.issueId ?? "")) {
        matches.set("prs", [...(matches.get("prs") ?? []), item]);
      }
      if (item.sourceKind === "issue_thread_interaction" && item.isPlanTarget === true) {
        matches.set("plans", [...(matches.get("plans") ?? []), item]);
      }
      if (item.sourceKind === "issue_thread_interaction" && item.interactionKind === "ask_user_questions") {
        matches.set("questions", [...(matches.get("questions") ?? []), item]);
      }
    }

    for (const seed of DECISION_QUEUE_SEEDS) {
      const matchingItems = matches.get(seed.key) ?? [];
      if (matchingItems.length === 0) continue;
      await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        const insertedQueue = await txDb.insert(decisionQueues).values({
          companyId,
          key: seed.key,
          title: seed.title,
          description: seed.description,
          createdByType: "system",
          seedRules: seed.rules,
          seedRulesEnabled: true,
        }).onConflictDoNothing({ target: [decisionQueues.companyId, decisionQueues.key] }).returning();
        const queue = insertedQueue[0] ?? await txDb.select().from(decisionQueues)
          .where(and(eq(decisionQueues.companyId, companyId), eq(decisionQueues.key, seed.key)))
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!queue || !queue.seedRulesEnabled) return;
        if (insertedQueue[0]) {
          await txDb.insert(decisionTriageEvents).values({
            companyId,
            queueId: queue.id,
            action: "queue.seeded",
            ...eventActorColumns(SYSTEM_ACTOR),
            details: { key: seed.key, rules: seed.rules.map((rule) => rule.key) },
          });
          await recordActivity(txDb, SYSTEM_ACTOR, {
            companyId,
            action: "decision_queue.seeded",
            entityType: "decision_queue",
            entityId: queue.id,
            details: { key: seed.key },
          });
        }
        let insertedAnyItem = false;
        for (let offset = 0; offset < matchingItems.length; offset += 500) {
          const inserted = await txDb.insert(decisionQueueItems).values(matchingItems.slice(offset, offset + 500).map(item => ({
            companyId,
            queueId: queue.id,
            sourceKind: item.sourceKind,
            sourceId: item.sourceId,
            addedByType: "system",
          }))).onConflictDoNothing({
            target: [decisionQueueItems.queueId, decisionQueueItems.sourceKind, decisionQueueItems.sourceId],
          }).returning();
          if (inserted.length === 0) continue;
          insertedAnyItem = true;
          await txDb.insert(decisionTriageEvents).values(
            inserted.map((item) => ({
              companyId,
              queueId: queue.id,
              sourceKind: item.sourceKind,
              sourceId: item.sourceId,
              action: "queue_item.seeded",
              ...eventActorColumns(SYSTEM_ACTOR),
              details: { seedKey: seed.key },
            })),
          );
          await logActivitiesBatch(
            txDb,
            inserted.map((item) => ({
              companyId,
              actorType: SYSTEM_ACTOR.actorType,
              actorId: SYSTEM_ACTOR.actorId,
              agentId: SYSTEM_ACTOR.agentId,
              runId: SYSTEM_ACTOR.runId,
              agentApiKeyId: SYSTEM_ACTOR.agentApiKeyId,
              responsibleUserIdOverride: SYSTEM_ACTOR.responsibleUserId,
              action: "decision_queue_item.seeded",
              entityType: "decision_queue",
              entityId: queue.id,
              details: { sourceKind: item.sourceKind, sourceId: item.sourceId, seedKey: seed.key },
            })),
          );
        }
        if (insertedAnyItem) {
          await txDb.update(decisionQueues).set({ updatedAt: new Date() })
            .where(and(eq(decisionQueues.companyId, companyId), eq(decisionQueues.id, queue.id)));
        }
      });
    }
  }

  return {
    getByKey: getQueue,

    create: async (input: {
      companyId: string;
      key: string;
      title: string;
      description?: string | null;
      ownerTeamId?: string | null;
      visibility?: "open" | "private";
      retentionDays?: number | null;
      authActor: AuthorizationActor;
      actor: DecisionMutationActor;
    }) => {
      await assertValidOwnerTeam(input.companyId, input.ownerTeamId);
      const result = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        if (input.key === "prs") await notifyApprovalQueueWork(txDb, input.companyId);
        const inserted = await txDb.insert(decisionQueues).values({
          companyId: input.companyId,
          key: input.key,
          title: input.title,
          description: input.description ?? null,
          ownerTeamId: input.ownerTeamId ?? null,
          visibility: input.visibility ?? "open",
          retentionDays: input.retentionDays ?? null,
          ...creatorColumns(input.actor),
        }).onConflictDoNothing({ target: [decisionQueues.companyId, decisionQueues.key] }).returning();
        const row = inserted[0] ?? await txDb.select().from(decisionQueues)
          .where(and(eq(decisionQueues.companyId, input.companyId), eq(decisionQueues.key, input.key)))
          .then((rows) => rows[0] ?? null);
        if (!row) throw new Error("Decision queue create did not return a row");
        if (inserted[0]) {
          await txDb.insert(decisionTriageEvents).values({
            companyId: input.companyId,
            queueId: row.id,
            action: "queue.created",
            ...eventActorColumns(input.actor),
            details: { key: row.key },
          });
          await recordActivity(txDb, input.actor, {
            companyId: input.companyId,
            action: "decision_queue.created",
            entityType: "decision_queue",
            entityId: row.id,
            details: { key: row.key },
          });
        }
        return { row, created: Boolean(inserted[0]) };
      });
      if (!result.created) {
        const accessible = await canActorAccessQueue(input.companyId, result.row, input.authActor);
        if (!accessible) {
          throw conflict("A decision queue with this key already exists");
        }
      }
      const itemCount = result.created
        ? 0
        : (await visibleItems(input.companyId, result.row.id, input.authActor)).length;
      return { queue: toQueue(result.row, itemCount), created: result.created };
    },

    list: async (companyId: string, authActor: AuthorizationActor, options?: { breakGlass?: boolean }) => {
      const timing = currentDecisionQueuesReadTiming();
      const timePhase = <T>(phase: "queues" | "items" | "visibility", read: () => Promise<T>) =>
        timing ? timing.time(phase, read) : read();

      const rows = await timePhase("queues", () =>
        db.select().from(decisionQueues)
          .where(eq(decisionQueues.companyId, companyId))
          .orderBy(desc(decisionQueues.updatedAt), desc(decisionQueues.id)),
      );
      if (rows.length === 0) {
        timing?.setAttributes({
          "decision_queues.queue_count": 0,
          "decision_queues.item_count": 0,
          "decision_queues.visible_count": 0,
        });
        return [];
      }

      let teamIdsPromise: Promise<string[]> | null = null;
      const accessibleQueues: Array<typeof decisionQueues.$inferSelect> = [];
      for (const row of rows) {
        if (options?.breakGlass || row.visibility !== "private") {
          accessibleQueues.push(row);
          continue;
        }
        if (row.ownerTeamId) {
          teamIdsPromise ??= getEffectiveActorTeamIds(db, companyId, authActor);
          const teamIds = await teamIdsPromise;
          if (teamIds.includes(row.ownerTeamId)) accessibleQueues.push(row);
          continue;
        }
        if (await canActorAccessQueue(companyId, row, authActor)) {
          accessibleQueues.push(row);
        }
      }

      if (accessibleQueues.length === 0) {
        timing?.setAttributes({
          "decision_queues.queue_count": 0,
          "decision_queues.item_count": 0,
          "decision_queues.visible_count": 0,
        });
        return [];
      }

      const queueIds = accessibleQueues.map((row) => row.id);
      const itemRows = await timePhase("items", async () => {
        const loaded: Array<{ queueId: string; sourceKind: string; sourceId: string }> = [];
        for (let offset = 0; offset < queueIds.length; offset += 500) {
          const batch = await db
            .select({
              queueId: decisionQueueItems.queueId,
              sourceKind: decisionQueueItems.sourceKind,
              sourceId: decisionQueueItems.sourceId,
            })
            .from(decisionQueueItems)
            .where(
              and(
                eq(decisionQueueItems.companyId, companyId),
                inArray(decisionQueueItems.queueId, queueIds.slice(offset, offset + 500)),
              ),
            );
          loaded.push(...batch);
        }
        return loaded;
      });

      const readableKeys = await timePhase("visibility", () =>
        resolveReadableDecisionSourceKeys(
          db,
          authActor,
          companyId,
          itemRows.map((item) => ({
            sourceKind: item.sourceKind as AttentionSourceKind,
            sourceId: item.sourceId,
          })),
        ),
      );

      const countsByQueueId = new Map<string, number>();
      let visibleTotal = 0;
      for (const item of itemRows) {
        if (readableKeys.has(decisionSourceKey(item.sourceKind as AttentionSourceKind, item.sourceId))) {
          countsByQueueId.set(item.queueId, (countsByQueueId.get(item.queueId) ?? 0) + 1);
          visibleTotal += 1;
        }
      }

      timing?.setAttributes({
        "decision_queues.queue_count": accessibleQueues.length,
        "decision_queues.item_count": itemRows.length,
        "decision_queues.visible_count": visibleTotal,
      });

      return accessibleQueues.map((row) => toQueue(row, countsByQueueId.get(row.id) ?? 0));
    },

    update: async (input: {
      companyId: string;
      key: string;
      patch: {
        title?: string;
        description?: string | null;
        ownerTeamId?: string | null;
        visibility?: "open" | "private";
        retentionDays?: number | null;
        seedRulesEnabled?: boolean;
      };
      authActor: AuthorizationActor;
      actor: DecisionMutationActor;
      breakGlass?: boolean;
    }) => {
      const existing = await getQueue(input.companyId, input.key);
      if (!existing) throw notFound("Decision queue not found");
      if (!input.breakGlass && !(await canActorAccessQueue(input.companyId, existing, input.authActor))) {
        throw notFound("Decision queue not found");
      }
      await assertValidOwnerTeam(input.companyId, input.patch.ownerTeamId);
      const row = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        if (input.key === "prs") await notifyApprovalQueueWork(txDb, input.companyId);
        const updated = await txDb.update(decisionQueues).set({ ...input.patch, updatedAt: new Date() })
          .where(and(eq(decisionQueues.companyId, input.companyId), eq(decisionQueues.key, input.key)))
          .returning().then((rows) => rows[0] ?? null);
        if (!updated) throw notFound("Decision queue not found");
        await txDb.insert(decisionTriageEvents).values({
          companyId: input.companyId,
          queueId: updated.id,
          action: "queue.updated",
          ...eventActorColumns(input.actor),
          details: { fields: Object.keys(input.patch) },
        });
        await recordActivity(txDb, input.actor, {
          companyId: input.companyId,
          action: "decision_queue.updated",
          entityType: "decision_queue",
          entityId: updated.id,
          details: { key: updated.key, fields: Object.keys(input.patch) },
        });
        return updated;
      });
      return toQueue(row, (await visibleItems(input.companyId, row.id, input.authActor)).length);
    },

    listItems: async (
      companyId: string,
      key: string,
      authActor: AuthorizationActor,
      options?: { breakGlass?: boolean },
    ) => {
      const queue = await getQueue(companyId, key);
      if (!queue) throw notFound("Decision queue not found");
      if (!options?.breakGlass && !(await canActorAccessQueue(companyId, queue, authActor))) {
        throw notFound("Decision queue not found");
      }
      return visibleItems(companyId, queue.id, authActor);
    },

    addItem: async (input: {
      companyId: string;
      key: string;
      sourceKind: AttentionSourceKind;
      sourceId: string;
      authActor: AuthorizationActor;
      actor: DecisionMutationActor;
      breakGlass?: boolean;
    }) => {
      const queue = await getQueue(input.companyId, input.key);
      if (!queue) throw notFound("Decision queue not found");
      if (!input.breakGlass && !(await canActorAccessQueue(input.companyId, queue, input.authActor))) {
        throw notFound("Decision queue not found");
      }
      await requireSourceRead(db, input.authActor, input.companyId, input.sourceKind, input.sourceId);
      return db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await lockQueue(txDb, input.companyId, queue.id);
        const inserted = await txDb.insert(decisionQueueItems).values({
          companyId: input.companyId,
          queueId: queue.id,
          sourceKind: input.sourceKind,
          sourceId: input.sourceId,
          responsibleUserId: input.actor.responsibleUserId,
          ...addedByColumns(input.actor),
        }).onConflictDoNothing({
          target: [decisionQueueItems.queueId, decisionQueueItems.sourceKind, decisionQueueItems.sourceId],
        }).returning();
        const row = inserted[0] ?? await txDb.select().from(decisionQueueItems).where(and(
          eq(decisionQueueItems.queueId, queue.id),
          eq(decisionQueueItems.sourceKind, input.sourceKind),
          eq(decisionQueueItems.sourceId, input.sourceId),
        )).then((rows) => rows[0] ?? null);
        if (!row) throw new Error("Decision queue item create did not return a row");
        if (inserted[0]) {
          await txDb.update(decisionQueues).set({ updatedAt: new Date() })
            .where(and(eq(decisionQueues.id, queue.id), eq(decisionQueues.companyId, input.companyId)));
          await txDb.insert(decisionTriageEvents).values({
            companyId: input.companyId,
            queueId: queue.id,
            sourceKind: input.sourceKind,
            sourceId: input.sourceId,
            action: "queue_item.added",
            ...eventActorColumns(input.actor),
          });
          await recordActivity(txDb, input.actor, {
            companyId: input.companyId,
            action: "decision_queue_item.added",
            entityType: "decision_queue",
            entityId: queue.id,
            details: { sourceKind: input.sourceKind, sourceId: input.sourceId },
          });
        }
        return { item: toQueueItem(row), created: Boolean(inserted[0]) };
      });
    },

    removeItem: async (input: {
      companyId: string;
      key: string;
      sourceKind: AttentionSourceKind;
      sourceId: string;
      reason?: string;
      authActor: AuthorizationActor;
      actor: DecisionMutationActor;
      breakGlass?: boolean;
    }) => {
      const queue = await getQueue(input.companyId, input.key);
      if (!queue) throw notFound("Decision queue not found");
      if (!input.breakGlass && !(await canActorAccessQueue(input.companyId, queue, input.authActor))) {
        throw notFound("Decision queue not found");
      }
      const sourceReadable = await canReadDecisionSource(
        db,
        input.authActor,
        input.companyId,
        input.sourceKind,
        input.sourceId,
      );
      // Board operators may clean up an existing sidecar after its source has
      // disappeared. Agents still need source-level read authority so removal
      // cannot be used to probe hidden membership.
      if (!sourceReadable && input.authActor.type !== "board") {
        throw notFound("Attention source not found");
      }
      return db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await lockQueue(txDb, input.companyId, queue.id);
        if (input.key === "prs" && input.sourceKind === "approval") await notifyApprovalQueueWork(txDb, input.companyId);
        const removed = await txDb.delete(decisionQueueItems).where(and(
          eq(decisionQueueItems.companyId, input.companyId),
          eq(decisionQueueItems.queueId, queue.id),
          eq(decisionQueueItems.sourceKind, input.sourceKind),
          eq(decisionQueueItems.sourceId, input.sourceId),
        )).returning().then((rows) => rows[0] ?? null);
        if (!removed) throw notFound("Decision queue item not found");
        await txDb.update(decisionQueues).set({ updatedAt: new Date() })
          .where(and(eq(decisionQueues.id, queue.id), eq(decisionQueues.companyId, input.companyId)));
        await txDb.insert(decisionTriageEvents).values({
          companyId: input.companyId,
          queueId: queue.id,
          sourceKind: input.sourceKind,
          sourceId: input.sourceId,
          action: "queue_item.removed",
          details: input.reason ? { reason: input.reason } : {},
          ...eventActorColumns(input.actor),
        });
        await recordActivity(txDb, input.actor, {
          companyId: input.companyId,
          action: "decision_queue_item.removed",
          entityType: "decision_queue",
          entityId: queue.id,
          details: {
            sourceKind: input.sourceKind,
            sourceId: input.sourceId,
            ...(input.reason ? { reason: input.reason } : {}),
          },
        });
        return toQueueItem(removed);
      });
    },

    getTriage: async (
      companyId: string,
      sourceKind: AttentionSourceKind,
      sourceId: string,
      authActor: AuthorizationActor,
    ) => {
      await requireSourceRead(db, authActor, companyId, sourceKind, sourceId);
      const row = await db.select().from(decisionTriage).where(and(
        eq(decisionTriage.companyId, companyId),
        eq(decisionTriage.sourceKind, sourceKind),
        eq(decisionTriage.sourceId, sourceId),
      )).then((rows) => rows[0] ?? null);
      return row ? toTriage(row) : null;
    },

    updateTriage: async (input: {
      companyId: string;
      sourceKind: AttentionSourceKind;
      sourceId: string;
      decideBy?: string | null;
      snoozedUntil?: string | null;
      authActor: AuthorizationActor;
      actor: DecisionMutationActor;
    }) => {
      await requireSourceRead(db, input.authActor, input.companyId, input.sourceKind, input.sourceId);
      const triage = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        const lockKey = `decision-triage:${input.companyId}:${input.sourceKind}:${input.sourceId}`;
        await txDb.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
        const current = await txDb.select().from(decisionTriage).where(and(
          eq(decisionTriage.companyId, input.companyId),
          eq(decisionTriage.sourceKind, input.sourceKind),
          eq(decisionTriage.sourceId, input.sourceId),
        )).then((rows) => rows[0] ?? null);
        const decideByDate = input.decideBy && /^\d{4}-\d{2}-\d{2}$/.test(input.decideBy) ? input.decideBy : null;
        const decideBy = input.decideBy === undefined
          ? current?.decideBy ?? null
          : decideByDate ? "date" : input.decideBy;
        const finalDecideByDate = input.decideBy === undefined ? current?.decideByDate ?? null : decideByDate;
        const snoozedUntil = input.snoozedUntil === undefined
          ? current?.snoozedUntil ?? null
          : input.snoozedUntil === null ? null : new Date(input.snoozedUntil);
        if (snoozedUntil && snoozedUntil.getTime() > Date.now() + 5 * 366 * 24 * 60 * 60 * 1_000) {
          throw unprocessable("snoozedUntil must be within five years");
        }
        const now = new Date();
        const values = {
          decideBy,
          decideByDate: finalDecideByDate,
          snoozedUntil,
          setByType: input.actor.actorType as "agent" | "user",
          setByAgentId: input.actor.agentId,
          setByUserId: input.actor.userId,
          setByRunId: input.actor.runId,
          setByAgentApiKeyId: input.actor.agentApiKeyId,
          responsibleUserId: input.actor.responsibleUserId,
          version: (current?.version ?? 0) + 1,
          updatedAt: now,
        };
        const row = await txDb.insert(decisionTriage).values({
          companyId: input.companyId,
          sourceKind: input.sourceKind,
          sourceId: input.sourceId,
          ...values,
        }).onConflictDoUpdate({
          target: [decisionTriage.companyId, decisionTriage.sourceKind, decisionTriage.sourceId],
          set: values,
        }).returning().then((rows) => rows[0]!);
        await txDb.insert(decisionTriageEvents).values({
          companyId: input.companyId,
          sourceKind: input.sourceKind,
          sourceId: input.sourceId,
          action: "triage.updated",
          ...eventActorColumns(input.actor),
          details: {
            previousDecideBy: current ? toTriage(current).decideBy : null,
            decideBy: toTriage(row).decideBy,
            previousSnoozedUntil: current?.snoozedUntil?.toISOString() ?? null,
            snoozedUntil: row.snoozedUntil?.toISOString() ?? null,
            version: row.version,
          },
        });
        await recordActivity(txDb, input.actor, {
          companyId: input.companyId,
          action: "decision_triage.updated",
          entityType: "attention_source",
          entityId: `${input.sourceKind}:${input.sourceId}`,
          details: { sourceKind: input.sourceKind, sourceId: input.sourceId, version: row.version },
        });
        return toTriage(row);
      });
      if (input.actor.actorType === "user" && input.actor.userId) {
        const isTodayOrPast =
          input.decideBy === "today" ||
          (Boolean(input.decideBy && /^\d{4}-\d{2}-\d{2}$/.test(input.decideBy)) &&
            Date.parse(`${input.decideBy}T23:59:59.999Z`) <=
              Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate(), 23, 59, 59, 999));
        if (isTodayOrPast) {
          void decisionPrioritizationService(db)
            .recordBehaviorForCard({
              companyId: input.companyId,
              userId: input.actor.userId,
              sourceKind: input.sourceKind,
              sourceId: input.sourceId,
              action: "decide_by_today",
            })
            .catch(() => {});
        } else if (input.snoozedUntil) {
          void decisionPrioritizationService(db)
            .recordBehaviorForCard({
              companyId: input.companyId,
              userId: input.actor.userId,
              sourceKind: input.sourceKind,
              sourceId: input.sourceId,
              action: "snoozed",
            })
            .catch(() => {});
        }
      }
      return triage;
    },

    materializeSeedSources,
    materializeSeededQueues: (companyId: string, items: AttentionItem[]) => materializeSeedSources(companyId, items.map(item => ({
      sourceKind: item.sourceKind,
      sourceId: item.subject.id,
      issueId: itemIssueId(item),
      isPlanTarget: item.subject.metadata?.isPlanTarget === true,
      interactionKind: typeof item.subject.metadata?.kind === "string" ? item.subject.metadata.kind : undefined,
    }))),
  };
}
