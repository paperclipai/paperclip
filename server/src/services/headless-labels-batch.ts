import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  channels,
  companies,
  issueBatchIdempotencyKeys,
  issueRelations,
  issues,
  projects,
} from "@paperclipai/db";
import {
  applyKvLabelMutation,
  KvLabelMutationSchema,
  validateAndSortBatchPlan,
  type BatchCreatedTaskItem,
  type BatchCreateIssuesResult,
  type BoardEventView,
  type IssueScope,
} from "@paperclipai/shared";
import { badRequest, conflict, unprocessable } from "../errors.js";
import {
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
  assertChannelAccess,
  assertProjectReadAccess,
  enforceHeadlessScopes,
  loadHeadlessIssueView,
  loadHeadlessIssueViews,
  publishCommittedBoardEvent,
  resolveIssueByIdOrIdentifier,
  resolveProjectReference,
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

    let channelPath: string | null = null;
    if (locked.channelId) {
      const [ch] = await tx
        .select()
        .from(channels)
        .where(eq(channels.id, locked.channelId))
        .limit(1);
      if (ch) {
        await assertChannelAccess(tx, ch, actor);
        channelPath = ch.path;
      }
    } else {
      enforceHeadlessScopes(actor, { action: "label" });
    }

    const currentKvLabels = (locked.kvLabels ?? {}) as Record<string, string>;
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

    if (locked.channelId) {
      await tx
        .update(channels)
        .set({ lastActivityAt: now, updatedAt: now })
        .where(eq(channels.id, locked.channelId));
    }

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
          if (extIssue.channelId) {
            const [extChannel] = await tx
              .select()
              .from(channels)
              .where(eq(channels.id, extIssue.channelId))
              .limit(1);
            if (extChannel) {
              await assertChannelAccess(tx, extChannel, actor);
            }
          }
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

    // Atomically allocate issue numbers for the batch
    const now = new Date();
    const [maxRow] = await tx
      .select({
        maxNum: sql<number>`coalesce(max(${issues.issueNumber}), 0)`,
      })
      .from(issues)
      .where(eq(issues.companyId, companyId));
    const currentMax = Number(maxRow?.maxNum ?? 0);

    const [companyRow] = await tx
      .update(companies)
      .set({
        issueCounter: sql`greatest(${companies.issueCounter}, ${currentMax}) + ${plan.tasks.length}`,
        updatedAt: now,
      })
      .where(eq(companies.id, companyId))
      .returning({
        issueCounter: companies.issueCounter,
        issuePrefix: companies.issuePrefix,
      });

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

    // Pre-fetch private project visibility for all referenced projects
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

      const [inserted] = await tx
        .insert(issues)
        .values({
          id: taskIssueId,
          companyId,
          projectId: cfg.projectId,
          channelId: channel?.id ?? null,
          visibility: taskVisibility,
          privacyRootIssueId,
          title: task.title,
          description,
          status: "todo",
          scope,
          priority: task.priority,
          assigneeAgentId: cfg.assigneeAgentId,
          createdByAgentId: actor.agentId,
          createdByUserId: actor.agentId ? null : actor.userId,
          createdByProfile: actor.actorProfile,
          responsibleUserId: actor.responsibleUserId,
          kvLabels: task.labels,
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

      if (task.tagLabels.length > 0) {
        await attachTagLabels(tx, companyId, inserted!.id, task.tagLabels);
      }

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
      );

      pendingEvents.push({
        issueId: inserted!.id,
        identifier,
        key: task.key ?? null,
        type: "task.created",
        isTaskCreated: true,
        payload: {
          key: task.key,
          title: task.title,
          ...(description ? { description: description.slice(0, 4000) } : {}),
          blockedByIssueIds: blockerIds,
        },
      });

      if (!hasOpenBlocker && cfg.assigneeAgentId === null) {
        pendingEvents.push({
          issueId: inserted!.id,
          identifier,
          key: task.key ?? null,
          type: "task.ready",
          payload: { key: task.key },
        });
      }
    }

    if (channel) {
      await tx
        .update(channels)
        .set({ lastActivityAt: now, updatedAt: now })
        .where(eq(channels.id, channel.id));
    }

    for (const evInput of pendingEvents) {
      const evt = await appendBoardEvent(tx, {
        companyId,
        type: evInput.type,
        channelId: channel?.id ?? null,
        channelPath: channel?.path ?? null,
        issueId: evInput.issueId,
        identifier: evInput.identifier,
        actor,
        payload: evInput.payload,
      });
      committedEvents.push(evt);
      cursorByIssueId.set(evInput.issueId, evt.cursor);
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
