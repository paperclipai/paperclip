import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { credentialSafeTaskTitle } from "./task-title-secrets.js";
import {
  channels,
  companies,
  issueBatchIdempotencyKeys,
  issueLabels,
  issueRelations,
  issues,
  labels,
  primeDatabaseWorkTransactionId,
  projects,
} from "@paperclipai/db";
import {
  applyKvLabelMutation,
  effectiveLabelCatalogKey,
  extractTagLabelsFromKvLabels,
  isReservedKvLabelKey,
  KvLabelMutationSchema,
  mergeLegacyLabelsIntoKvLabels,
  validateAndSortBatchPlan,
  type BatchCreatedTaskItem,
  type BatchCreateIssuesResult,
  type BoardEventView,
  type IssueScope,
} from "@paperclipai/shared";
import { badRequest, conflict, unprocessable } from "../errors.js";
import {
  createActivityDetailsRedactor,
  logActivity,
  publishActivity,
  type ActivityPublication,
} from "./activity-log.js";
import {
  attachTagLabels,
  ensureChannel,
  resolveAssigneeAgent,
} from "./headless-channels.js";
import {
  appendBoardEvent,
  appendBoardEvents,
  assertIssueChannelScopeAccess,
  assertProjectReadAccess,
  buildNextIssueCounterSql,
  enforceHeadlessScopes,
  loadHeadlessIssueViews,
  publishCommittedBoardEvent,
  resolveIssueByIdOrIdentifier,
  resolveProjectReference,
  touchChannelsLastActivity,
  type HeadlessActorContext,
} from "./headless-common.js";
import {
  assertSchemaExists,
  formatBlocksAsFencedJson,
  validateSchemaBlocks,
} from "./headless-schemas.js";

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const v = obj[key];
      if (v !== undefined) {
        sorted[key] = canonicalizeValue(v);
      }
    }
    return sorted;
  }
  return value;
}

function hashCanonicalRequest(rawInput: unknown): string {
  const canonical = JSON.stringify(canonicalizeValue(rawInput));
  return createHash("sha256").update(canonical).digest("hex");
}

function assertNoReservedLabelKeys(rawMutation: unknown): void {
  if (!rawMutation || typeof rawMutation !== "object") return;
  const mut = rawMutation as Record<string, unknown>;
  if (mut.set && typeof mut.set === "object" && !Array.isArray(mut.set)) {
    for (const key of Object.keys(mut.set)) {
      if (key.startsWith("paperclip.")) {
        throw badRequest("Label keys starting with 'paperclip.' are reserved", {
          error: "reserved_label",
          code: "reserved_label",
          key,
        });
      }
    }
  }
  if (Array.isArray(mut.unset)) {
    for (const key of mut.unset) {
      if (typeof key === "string" && key.startsWith("paperclip.")) {
        throw badRequest("Label keys starting with 'paperclip.' are reserved", {
          error: "reserved_label",
          code: "reserved_label",
          key,
        });
      }
    }
  }
}

export async function mutateIssueKvLabels(
  db: Db,
  issueRef: string,
  actor: HeadlessActorContext,
  rawMutation: unknown,
): Promise<{ id: string; kvLabels: Record<string, string>; cursor: string }> {
  enforceHeadlessScopes(actor, { action: "label" });
  assertNoReservedLabelKeys(rawMutation);

  const parsed = KvLabelMutationSchema.safeParse(rawMutation);
  if (!parsed.success) {
    throw badRequest(
      parsed.error.issues
        .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
        .join("; "),
      {
        error: "validation_error",
        code: "validation_error",
        issues: parsed.error.issues,
      },
    );
  }

  const target = await resolveIssueByIdOrIdentifier(db, issueRef, actor.companyId);

  const publications: ActivityPublication[] = [];
  let committedEvent!: BoardEventView;

  const result = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(issues)
      .where(and(eq(issues.id, target.id), eq(issues.companyId, actor.companyId)))
      .for("update");

    if (!locked) {
      throw conflict("Issue disappeared during transaction");
    }

    const { channelPath } = await assertIssueChannelScopeAccess(tx, locked, actor);
    if (!locked.channelId) {
      enforceHeadlessScopes(actor, { action: "label" });
    }

    const existingLegacyRows = await tx
      .select({
        labelId: labels.id,
        name: labels.name,
        labelKey: labels.labelKey,
        labelValue: labels.labelValue,
      })
      .from(issueLabels)
      .innerJoin(labels, eq(issueLabels.labelId, labels.id))
      .where(
        and(
          eq(issueLabels.issueId, locked.id),
          eq(issueLabels.companyId, actor.companyId),
        ),
      );

    const currentKvLabels = mergeLegacyLabelsIntoKvLabels(
      (locked.kvLabels ?? {}) as Record<string, string>,
      existingLegacyRows,
    );
    const applied = applyKvLabelMutation(currentKvLabels, parsed.data);
    if (!applied.ok) {
      throw conflict("Label Compare-And-Swap precondition failed", {
        error: "label_conflict",
        code: "label_conflict",
        conflictingKeys: applied.conflictingKeys,
        currentLabels: currentKvLabels,
      });
    }

    const now = new Date();
    await tx
      .update(issues)
      .set({
        kvLabels: applied.labels,
        updatedAt: now,
      })
      .where(eq(issues.id, locked.id));

    // Keep legacy `issue_labels` consistent when empty-string tags are added, upgraded, or removed.
    const nextTagKeys = Object.entries(applied.labels)
      .filter(([k, v]) => !isReservedKvLabelKey(k) && v === "")
      .map(([k]) => k);
    if (existingLegacyRows.length > 0 || nextTagKeys.length > 0) {
      const companyLabelRows = await tx
        .select({
          id: labels.id,
          name: labels.name,
          labelKey: labels.labelKey,
          labelValue: labels.labelValue,
        })
        .from(labels)
        .where(eq(labels.companyId, actor.companyId));
      const matchedLabelIds = new Set<string>();
      for (const tagKey of nextTagKeys) {
        const match = companyLabelRows.find(
          (row) =>
            (row.labelValue === null || row.labelValue === "") &&
            effectiveLabelCatalogKey(row) === tagKey,
        );
        if (match) matchedLabelIds.add(match.id);
      }
      await tx.delete(issueLabels).where(eq(issueLabels.issueId, locked.id));
      if (matchedLabelIds.size > 0) {
        await tx.insert(issueLabels).values(
          Array.from(matchedLabelIds).map((labelId) => ({
            issueId: locked.id,
            labelId,
            companyId: actor.companyId,
          })),
        );
      }
    }

    await touchChannelsLastActivity(tx, [locked.channelId], now);

    await logActivity(
      tx as unknown as Db,
      {
        companyId: actor.companyId,
        actorType: actor.principalType === "agent" ? "agent" : "user",
        actorId:
          actor.principalType === "agent"
            ? actor.agentId!
            : (actor.userId ?? "local-board"),
        agentId: actor.agentId,
        issueId: locked.id,
        responsibleUserIdOverride: actor.responsibleUserId,
        action: "issue.kv_labels_updated",
        entityType: "issue",
        entityId: locked.id,
        details: {
          previous: currentKvLabels,
          current: applied.labels,
        },
      },
      publications,
    );

    committedEvent = await appendBoardEvent(tx, {
      companyId: actor.companyId,
      type: "labels.changed",
      channelId: locked.channelId,
      channelPath,
      issueId: locked.id,
      identifier: locked.identifier ?? locked.id,
      actor,
      payload: {
        previous: currentKvLabels,
        current: applied.labels,
      },
    });

    return {
      id: locked.id,
      kvLabels: applied.labels,
      cursor: committedEvent.cursor,
    };
  });

  for (const pub of publications) {
    publishActivity(pub);
  }
  publishCommittedBoardEvent(committedEvent);

  return result;
}

export async function createBatchIssuesPlan(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
): Promise<BatchCreateIssuesResult> {
  const plan = validateAndSortBatchPlan(rawInput);
  if (!plan.ok) {
    const { ok: _ok, message: _msg, ...planDetails } = plan;
    throw unprocessable(plan.message, {
      error: plan.code,
      ...planDetails,
    });
  }

  enforceHeadlessScopes(actor, {
    action: "tasks.create",
    channelPath: plan.channel,
  });

  const requestHash = hashCanonicalRequest(rawInput);
  const activityRedactor = await createActivityDetailsRedactor(db);
  const publications: ActivityPublication[] = [];
  const committedEvents: BoardEventView[] = [];

  const result = await db.transaction(async (tx) => {
    if (plan.idempotencyKey) {
      // Serialize concurrent requests sharing the same (companyId, idempotencyKey)
      // before reading or writing any tasks so losers never commit duplicates.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${companyId}), hashtext(${plan.idempotencyKey}))`,
      );
      const [existingIdemp] = await tx
        .select()
        .from(issueBatchIdempotencyKeys)
        .where(
          and(
            eq(issueBatchIdempotencyKeys.companyId, companyId),
            eq(issueBatchIdempotencyKeys.idempotencyKey, plan.idempotencyKey),
          ),
        )
        .limit(1);

      if (existingIdemp) {
        if (existingIdemp.requestHash === requestHash) {
          return {
            ...(existingIdemp.responsePayload as unknown as BatchCreateIssuesResult),
            idempotentReplay: true,
          };
        }
        throw conflict("Idempotency key already used with a different plan payload", {
          error: "idempotency_conflict",
          code: "idempotency_conflict",
          idempotencyKey: plan.idempotencyKey,
        });
      }
    }

    const channel = plan.channel
      ? await ensureChannel(tx, companyId, actor, { path: plan.channel })
      : null;

    let planDefaultProjectId: string | null = channel?.defaultProjectId ?? null;
    if (plan.projectId !== undefined) {
      planDefaultProjectId =
        plan.projectId === null
          ? null
          : await resolveProjectReference(tx, companyId, plan.projectId, actor);
    } else if (planDefaultProjectId) {
      await assertProjectReadAccess(tx, companyId, planDefaultProjectId, actor);
    }

    // Pre-resolve external dependencies
    const externalIssueByRef = new Map<string, typeof issues.$inferSelect>();
    for (const task of plan.tasks) {
      for (const extRef of task.externalNeeds) {
        if (!externalIssueByRef.has(extRef)) {
          const extIssue = await resolveIssueByIdOrIdentifier(
            tx,
            extRef,
            companyId,
          );
          await assertIssueChannelScopeAccess(tx, extIssue, actor);
          externalIssueByRef.set(extRef, extIssue);
        }
      }
    }

    // Validate blocks, resultSchema, projectId, and assignees for all tasks before writing
    const resolvedTaskConfigs: Array<{
      projectId: string | null;
      assigneeAgentId: string | null;
      resultSchemaRef: string | null;
    }> = [];

    for (const task of plan.tasks) {
      await validateSchemaBlocks(tx, companyId, task.blocks);
      const resultSchemaRef = task.resultSchema
        ? await assertSchemaExists(tx, companyId, task.resultSchema)
        : null;

      let taskProjectId = planDefaultProjectId;
      if (task.projectId === null) {
        taskProjectId = null;
      } else if (task.projectId !== undefined) {
        taskProjectId = await resolveProjectReference(
          tx,
          companyId,
          task.projectId,
          actor,
        );
      }

      const assigneeAgentId = await resolveAssigneeAgent(tx, companyId, {
        assigneeAgentId: task.assigneeAgentId,
        for: task.for,
      });

      resolvedTaskConfigs.push({
        projectId: taskProjectId,
        assigneeAgentId,
        resultSchemaRef,
      });
    }

    const referencedProjectIds = Array.from(
      new Set(
        resolvedTaskConfigs
          .map((c) => c.projectId)
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const privateProjectIds = new Set<string>();
    if (referencedProjectIds.length > 0) {
      const projRows = await tx
        .select({ id: projects.id, visibility: projects.visibility })
        .from(projects)
        .where(
          and(
            eq(projects.companyId, companyId),
            inArray(projects.id, referencedProjectIds),
          ),
        );
      for (const p of projRows) {
        if (p.visibility === "private") privateProjectIds.add(p.id);
      }
    }

    const now = new Date();
    const nextBatchCounterExpr = buildNextIssueCounterSql(
      companyId,
      plan.tasks.length,
    );

    const [companyRow] = await tx
      .update(companies)
      .set({
        issueCounter: nextBatchCounterExpr,
        updatedAt: now,
      })
      .where(eq(companies.id, companyId))
      .returning({
        issueCounter: companies.issueCounter,
        issuePrefix: companies.issuePrefix,
        xid: sql<string>`pg_current_xact_id()::text`,
      });

    if (companyRow?.xid) {
      primeDatabaseWorkTransactionId(tx, companyRow.xid);
    }

    const firstIssueNumber = companyRow!.issueCounter - plan.tasks.length + 1;

    const createdByKey = new Map<string, typeof issues.$inferSelect>();
    const createdRows: Array<typeof issues.$inferSelect> = [];
    const pendingEvents: Array<{
      issueId: string;
      identifier: string;
      key: string | null;
      type: "task.created" | "task.ready";
      payload: Record<string, unknown>;
      isTaskCreated?: boolean;
    }> = [];
    const cursorByIssueId = new Map<string, string>();
    const keyByIssueId = new Map<string, string | null>();

    for (let i = 0; i < plan.tasks.length; i += 1) {
      const task = plan.tasks[i]!;
      const cfg = resolvedTaskConfigs[i]!;
      const issueNumber = firstIssueNumber + i;
      const identifier = `${companyRow!.issuePrefix}-${issueNumber}`;
      const scope: IssueScope =
        (task.board ?? plan.board) ? "board" : channel ? "channel" : "board";
      const description =
        task.description !== null
          ? task.description
          : task.blocks.length > 0
            ? formatBlocksAsFencedJson(task.blocks)
            : null;
      const taskVisibility: "open" | "private" =
        channel?.visibility === "private" ||
        (cfg.projectId !== null && privateProjectIds.has(cfg.projectId))
          ? "private"
          : "open";
      const taskIssueId = randomUUID();
      const privacyRootIssueId = taskVisibility === "private" ? taskIssueId : null;

      const unifiedBatchTaskKv = mergeLegacyLabelsIntoKvLabels(
        task.labels,
        task.tagLabels.map((name) => ({ name })),
      );

      const [inserted] = await tx
        .insert(issues)
        .values({
          id: taskIssueId,
          companyId,
          projectId: cfg.projectId,
          channelId: channel?.id ?? null,
          visibility: taskVisibility,
          privacyRootIssueId,
          title: credentialSafeTaskTitle(task.title),
          description,
          status: "todo",
          scope,
          priority: task.priority,
          assigneeAgentId: cfg.assigneeAgentId,
          createdByAgentId: actor.agentId,
          createdByUserId: actor.agentId ? null : actor.userId,
          createdByProfile: actor.actorProfile,
          responsibleUserId: actor.responsibleUserId,
          kvLabels: unifiedBatchTaskKv,
          schemaBlocks: task.blocks,
          resultSchemaRef: cfg.resultSchemaRef,
          issueNumber,
          identifier,
          originKind: "manual",
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      createdRows.push(inserted!);
      keyByIssueId.set(inserted!.id, task.key);
      if (task.key) {
        createdByKey.set(task.key, inserted!);
      }

      const rawAttachedTagNames =
        task.tagLabels.length > 0
          ? await attachTagLabels(tx, companyId, inserted!.id, task.tagLabels)
          : [];
      const attachedTagNames = extractTagLabelsFromKvLabels(
        unifiedBatchTaskKv,
        rawAttachedTagNames,
      );

      const blockerIds: string[] = [];
      let hasOpenBlocker = false;

      for (const localKey of task.localNeeds) {
        const blocker = createdByKey.get(localKey)!;
        blockerIds.push(blocker.id);
        hasOpenBlocker = true;
      }
      for (const extRef of task.externalNeeds) {
        const ext = externalIssueByRef.get(extRef)!;
        if (!blockerIds.includes(ext.id)) {
          blockerIds.push(ext.id);
        }
        if (ext.status !== "done" && ext.status !== "cancelled") {
          hasOpenBlocker = true;
        }
      }

      if (blockerIds.length > 0) {
        await tx
          .insert(issueRelations)
          .values(
            blockerIds.map((blockerId) => ({
              companyId,
              issueId: blockerId,
              relatedIssueId: inserted!.id,
              type: "blocks" as const,
              createdByAgentId: actor.agentId,
              createdByUserId: actor.agentId ? null : actor.userId,
            })),
          )
          .onConflictDoNothing({
            target: [
              issueRelations.companyId,
              issueRelations.issueId,
              issueRelations.relatedIssueId,
              issueRelations.type,
            ],
          });
      }

      await logActivity(
        tx as unknown as Db,
        {
          companyId,
          actorType: actor.principalType === "agent" ? "agent" : "user",
          actorId:
            actor.principalType === "agent"
              ? actor.agentId!
              : (actor.userId ?? "local-board"),
          agentId: actor.agentId,
          issueId: inserted!.id,
          responsibleUserIdOverride: actor.responsibleUserId,
          action: "issue.created",
          entityType: "issue",
          entityId: inserted!.id,
          details: {
            identifier,
            channel: channel?.path ?? null,
            batchKey: task.key,
            blockedByIssueIds: blockerIds,
          },
        },
        publications,
        { redactor: activityRedactor },
      );

      pendingEvents.push({
        issueId: inserted!.id,
        identifier,
        key: task.key ?? null,
        type: "task.created",
        isTaskCreated: true,
        payload: {
          key: task.key,
          title: credentialSafeTaskTitle(task.title),
          ...(description ? { description: description.slice(0, 4000) } : {}),
          labels: unifiedBatchTaskKv,
          kvLabels: unifiedBatchTaskKv,
          tagLabels: attachedTagNames,
          blockedByIssueIds: blockerIds,
        },
      });

      if (!hasOpenBlocker && cfg.assigneeAgentId === null) {
        pendingEvents.push({
          issueId: inserted!.id,
          identifier,
          key: task.key ?? null,
          type: "task.ready",
          payload: {
            key: task.key,
            kvLabels: unifiedBatchTaskKv,
            tagLabels: attachedTagNames,
          },
        });
      }
    }

    await touchChannelsLastActivity(tx, [channel?.id], now);

    const appendedBatchEvents = await appendBoardEvents(
      tx,
      pendingEvents.map((evInput) => ({
        companyId,
        type: evInput.type,
        channelId: channel?.id ?? null,
        channelPath: channel?.path ?? null,
        issueId: evInput.issueId,
        identifier: evInput.identifier,
        actor,
        payload: evInput.payload,
      })),
    );
    for (let i = 0; i < appendedBatchEvents.length; i += 1) {
      const evt = appendedBatchEvents[i]!;
      committedEvents.push(evt);
      cursorByIssueId.set(pendingEvents[i]!.issueId, evt.cursor);
    }

    const issueViews = await loadHeadlessIssueViews(tx, createdRows);
    const items: BatchCreatedTaskItem[] = issueViews.map((issueView) => {
      const cursor = cursorByIssueId.get(issueView.id) ?? issueView.cursor;
      return {
        key: keyByIssueId.get(issueView.id) ?? null,
        id: issueView.id,
        identifier: issueView.identifier,
        cursor,
        issue: {
          ...issueView,
          cursor,
        },
      };
    });

    const latestCursor =
      committedEvents[committedEvents.length - 1]?.cursor ?? "evt_0";
    const batchResult: BatchCreateIssuesResult = {
      tasks: items,
      cursor: latestCursor,
      idempotentReplay: false,
    };

    if (plan.idempotencyKey) {
      const [insertedKey] = await tx
        .insert(issueBatchIdempotencyKeys)
        .values({
          companyId,
          idempotencyKey: plan.idempotencyKey,
          requestHash,
          responsePayload: batchResult as unknown as Record<string, unknown>,
        })
        .onConflictDoNothing({
          target: [
            issueBatchIdempotencyKeys.companyId,
            issueBatchIdempotencyKeys.idempotencyKey,
          ],
        })
        .returning();

      if (!insertedKey) {
        const [raced] = await tx
          .select()
          .from(issueBatchIdempotencyKeys)
          .where(
            and(
              eq(issueBatchIdempotencyKeys.companyId, companyId),
              eq(issueBatchIdempotencyKeys.idempotencyKey, plan.idempotencyKey),
            ),
          )
          .limit(1);
        if (raced && raced.requestHash === requestHash) {
          return {
            ...(raced.responsePayload as unknown as BatchCreateIssuesResult),
            idempotentReplay: true,
          };
        }
        throw conflict(
          "Idempotency key already used with a different plan payload",
          {
            error: "idempotency_conflict",
            code: "idempotency_conflict",
            idempotencyKey: plan.idempotencyKey,
          },
        );
      }
    }

    return batchResult;
  });

  if (!result.idempotentReplay) {
    for (const pub of publications) {
      publishActivity(pub);
    }
    for (const evt of committedEvents) {
      publishCommittedBoardEvent(evt);
    }
  }

  return result;
}
