import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agents,
  boardEvents,
  channels,
  companies,
  issueComments,
  issueLabels,
  issueRelations,
  issues,
  issueThreadInteractions,
  labels,
  projects,
  scheduledBoardPosts,
} from "@paperclipai/db";
import {
  boardEventTypeSchema,
  deriveAgentUrlKey,
  formatEventCursor,
  isUuidLike,
  matchesLabelFilter,
  normalizeChannelPath,
  normalizeIssueIdentifier,
  OneLineAskSchema,
  OneLineConfirmSchema,
  parseDurationMs,
  parseEventCursor,
  parseLabelFilterExpr,
  parseSchemaRef,
  SchedulePostSchema,
  splitMessageIntoTitleAndDescription,
  type AskUserQuestionsPayload,
  type AskUserQuestionsResult,
  type BoardEventType,
  type BoardEventView,
  type InteractionView,
  type IssueThreadInteractionPayload,
  type IssueThreadInteractionResult,
  type LabelFilterExpr,
  type RequestConfirmationPayload,
  type RequestConfirmationResult,
  type SchemaBlock,
  type ScheduleView,
} from "@paperclipai/shared";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { ensureChannel } from "./headless-channels.js";
import { heartbeatService } from "./heartbeat.js";
import { logger } from "../middleware/logger.js";
import {
  allowsUnchanneledScope,
  appendBoardEvent,
  assertChannelAccess,
  buildAuthActorFromHeadless,
  canAccessChannel,
  enforceHeadlessScopes,
  getLatestCompanyEventCursor,
  publishCommittedBoardEvent,
  resolveIssueByIdOrIdentifier,
  subscribeCompanyBoardEvents,
  type DbOrTx,
  type HeadlessActorContext,
} from "./headless-common.js";
import { extractClaimToken, verifyClaimToken } from "./headless-task-queue.js";

const ISSUE_REF_RE = /^[A-Z][A-Z0-9]*-\d+$/i;

function isIssueReferenceTarget(target: string): boolean {
  const trimmed = target.trim();
  return isUuidLike(trimmed) || ISSUE_REF_RE.test(trimmed);
}

export const ResolveInteractionInputSchema = z
  .object({
    note: z.string().optional(),
    reason: z.string().optional(),
    answer: z.string().optional(),
    interactionId: z.string().uuid().optional(),
  })
  .strict();

export interface BoardEventFilterInput {
  channel?: string;
  issueId?: string;
  event?: BoardEventType[];
  label?: string[];
  mentions?: string;
  schema?: string;
  after?: string;
}

export interface ParsedBoardEventFilters {
  afterSeq: number;
  hasExplicitAfter: boolean;
  channelNorm: { path: string; isSubtreePrefix: boolean } | null;
  issueUuid: string | null;
  issueIdentifierUpper: string | null;
  eventTypes: Set<BoardEventType> | null;
  labelExprs: LabelFilterExpr[];
  mentionsName: string | null;
  schemaFilter: { name: string; version: number | null } | null;
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isChannelAllowedByScopes(
  actor: HeadlessActorContext,
  channelPath: string,
): boolean {
  try {
    enforceHeadlessScopes(actor, { channelPath });
    return true;
  } catch {
    return false;
  }
}

function serializeInteractionRow(
  row: typeof issueThreadInteractions.$inferSelect,
  identifier: string,
  cursor: string,
): InteractionView {
  const kind =
    row.kind === "request_confirmation"
      ? "request_confirmation"
      : "ask_user_questions";
  let prompt = row.title ?? "";
  let choices: string[] | undefined;

  if (kind === "ask_user_questions") {
    const payload = row.payload as AskUserQuestionsPayload;
    const firstQ = payload?.questions?.[0];
    if (firstQ?.prompt) {
      prompt = firstQ.prompt;
    }
    const optionLabels = (firstQ?.options ?? []).map((o) => o.label).filter(Boolean);
    if (optionLabels.length > 0) {
      choices = optionLabels;
    }
  } else {
    const payload = row.payload as RequestConfirmationPayload;
    if (payload?.prompt) {
      prompt = payload.prompt;
    }
  }

  let answer: string | null | undefined;
  let note: string | null | undefined;
  if (row.result) {
    if (kind === "ask_user_questions") {
      const res = row.result as AskUserQuestionsResult;
      answer = res.summaryMarkdown ?? res.answers?.[0]?.otherText ?? res.reason ?? null;
      note = res.reason ?? null;
    } else {
      const res = row.result as RequestConfirmationResult;
      note = res.reason ?? null;
    }
  }

  return {
    id: row.id,
    issueId: row.issueId,
    identifier,
    kind,
    status: row.status as InteractionView["status"],
    prompt,
    ...(choices ? { choices } : {}),
    resolverPolicy: row.effectiveResolverPolicy as InteractionView["resolverPolicy"],
    continuationPolicy: row.continuationPolicy,
    ...(answer !== undefined ? { answer } : {}),
    ...(note !== undefined ? { note } : {}),
    cursor,
    createdAt: row.createdAt.toISOString(),
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
  };
}

function serializeScheduleRow(
  row: typeof scheduledBoardPosts.$inferSelect,
  cursor?: string,
): ScheduleView {
  return {
    id: row.id,
    companyId: row.companyId,
    target: row.target,
    message: row.message,
    nextRunAt: row.nextRunAt.toISOString(),
    intervalMs: row.intervalMs ?? null,
    untilAt: row.untilAt ? row.untilAt.toISOString() : null,
    post: row.postOnly,
    status: row.status,
    ...(cursor ? { cursor } : {}),
    createdAt: row.createdAt.toISOString(),
  };
}

async function resolveAddresseeAgentId(
  dbOrTx: DbOrTx,
  companyId: string,
  agentRef: string,
): Promise<string> {
  const trimmed = agentRef.trim();
  if (isUuidLike(trimmed)) {
    const [row] = await dbOrTx
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          eq(agents.companyId, companyId),
          eq(agents.id, trimmed),
          ne(agents.status, "terminated"),
        ),
      );
    if (!row) {
      throw notFound(`Agent '${agentRef}' not found`);
    }
    return row.id;
  }

  const companyAgents = await dbOrTx
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated")));

  const lower = trimmed.replace(/^@/, "").toLowerCase();
  const match = companyAgents.find(
    (a) =>
      a.name.trim().toLowerCase() === lower ||
      deriveAgentUrlKey(a.name, a.id).toLowerCase() === lower,
  );
  if (!match) {
    throw notFound(`Agent '${agentRef}' not found`);
  }
  return match.id;
}

export async function askOnIssue(
  db: Db,
  issueId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
  headerToken?: string,
): Promise<InteractionView> {
  const input = OneLineAskSchema.parse(rawInput ?? {});
  const token = extractClaimToken(input.claimToken, headerToken);

  const committed = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT id FROM issues WHERE id = ${issueId} AND company_id = ${actor.companyId} FOR UPDATE`,
    );
    const [issue] = await tx
      .select()
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, actor.companyId)));
    if (!issue) {
      throw notFound("Issue not found");
    }

    let targetChannel: typeof channels.$inferSelect | null = null;
    if (issue.channelId) {
      const [ch] = await tx
        .select()
        .from(channels)
        .where(eq(channels.id, issue.channelId));
      if (ch) {
        targetChannel = ch;
        await assertChannelAccess(tx, ch, actor);
      }
    }

    if (input.idempotencyKey) {
      const [existing] = await tx
        .select()
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.idempotencyKey, input.idempotencyKey),
          ),
        )
        .limit(1);
      if (existing) {
        const cursor = await getLatestCompanyEventCursor(tx, issue.companyId);
        return {
          events: [] as BoardEventView[],
          view: serializeInteractionRow(
            existing,
            issue.identifier ?? issue.id,
            cursor,
          ),
        };
      }
    }

    if (issue.claimTokenHash !== null) {
      const epochMatches =
        input.claimEpoch === undefined || Number(issue.claimEpoch ?? 0) === input.claimEpoch;
      if (!token || !verifyClaimToken(issue.claimTokenHash, token) || !epochMatches) {
        throw conflict("claim_lost", {
          code: "claim_lost",
          currentEpoch: Number(issue.claimEpoch ?? 0),
          status: issue.status,
        });
      }
    } else if (token !== undefined) {
      throw conflict("claim_lost", {
        code: "claim_lost",
        currentEpoch: Number(issue.claimEpoch ?? 0),
        status: issue.status,
      });
    }

    const addresseeAgentId = input.agent
      ? await resolveAddresseeAgentId(tx, issue.companyId, input.agent)
      : null;

    const isClaimedPoolTask =
      issue.claimTokenHash !== null && issue.assigneeAgentId === null;
    const isUnassignedTask =
      issue.assigneeAgentId === null &&
      issue.assigneeUserId === null &&
      issue.status !== "backlog";
    const continuationPolicy =
      input.continuationPolicy ??
      (isClaimedPoolTask || isUnassignedTask ? "requeue_on_resolve" : "wake_assignee");
    const resolverPolicy = input.humanOnly ? "human_only" : "anyone";

    const payload: AskUserQuestionsPayload = {
      version: 1,
      title: null,
      questions: [
        {
          id: "q1",
          prompt: input.question,
          selectionMode: "single",
          required: true,
          allowOther: true,
          options: (input.choices ?? []).map((choice, idx) => ({
            id: `opt_${idx + 1}`,
            label: choice,
          })),
        },
      ],
    };

    const [comment] = await tx
      .insert(issueComments)
      .values({
        companyId: issue.companyId,
        issueId: issue.id,
        body: input.question,
        authorType: actor.principalType === "agent" ? "agent" : "user",
        authorAgentId: actor.agentId ?? null,
        authorUserId: actor.agentId ? null : (actor.userId ?? null),
        actorProfile: actor.actorProfile ?? null,
      })
      .returning();

    const [interaction] = await tx
      .insert(issueThreadInteractions)
      .values({
        companyId: issue.companyId,
        issueId: issue.id,
        kind: "ask_user_questions",
        status: "pending",
        continuationPolicy,
        requestedResolverPolicy: resolverPolicy,
        effectiveResolverPolicy: resolverPolicy,
        resolverPolicyProvenance: "inherited",
        effectiveResolverPolicySource: "requested",
        idempotencyKey: input.idempotencyKey ?? null,
        sourceCommentId: comment!.id,
        title: input.question.slice(0, 140),
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.agentId ? null : (actor.userId ?? null),
        addresseeAgentId,
        payload: payload as IssueThreadInteractionPayload,
      })
      .returning();

    const now = new Date();
    if (isClaimedPoolTask) {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.claimLeaseExpiry, issue.id);
      await tx
        .update(issues)
        .set({
          status: "blocked",
          blockedTransitionAt: now,
          claimEpoch: Number(issue.claimEpoch ?? 0) + 1,
          claimTokenHash: null,
          claimLeasedAt: null,
          claimLeaseExpiresAt: null,
          claimHolderAgentId: null,
          claimHolderUserId: null,
          claimHolderProfile: null,
          claimAttemptCount: Math.max(0, (issue.claimAttemptCount ?? 0) - 1),
          updatedAt: now,
        })
        .where(eq(issues.id, issue.id));
    } else if (issue.status !== "blocked") {
      await tx
        .update(issues)
        .set({
          status: "blocked",
          blockedTransitionAt: now,
          updatedAt: now,
        })
        .where(eq(issues.id, issue.id));
    }

    await tx.insert(activityLog).values({
      companyId: issue.companyId,
      actorType: actor.principalType === "agent" ? "agent" : "user",
      actorId:
        actor.principalType === "agent"
          ? actor.agentId ?? "unknown-agent"
          : actor.userId ?? "board",
      agentId: actor.agentId ?? null,
      responsibleUserId: actor.responsibleUserId ?? null,
      action: "issue.thread_interaction_created",
      entityType: "issue",
      entityId: issue.id,
      details: {
        interactionId: interaction!.id,
        kind: interaction!.kind,
        resolverPolicy,
        continuationPolicy,
      },
    });

    const events: BoardEventView[] = [];
    const createdEvent = await appendBoardEvent(tx, {
      companyId: issue.companyId,
      type: "interaction.created",
      channelId: issue.channelId,
      channelPath: targetChannel?.path ?? null,
      issueId: issue.id,
      identifier: issue.identifier ?? issue.id,
      actor,
      payload: {
        interactionId: interaction!.id,
        kind: "ask_user_questions",
        resolverPolicy,
        continuationPolicy,
        question: input.question,
      },
    });
    events.push(createdEvent);

    const blockedEvent = await appendBoardEvent(tx, {
      companyId: issue.companyId,
      type: "task.blocked",
      channelId: issue.channelId,
      channelPath: targetChannel?.path ?? null,
      issueId: issue.id,
      identifier: issue.identifier ?? issue.id,
      actor,
      payload: {
        reason: "awaiting_interaction",
        interactionId: interaction!.id,
      },
    });
    events.push(blockedEvent);

    return {
      events,
      view: serializeInteractionRow(
        interaction!,
        issue.identifier ?? issue.id,
        blockedEvent.cursor,
      ),
    };
  });

  for (const ev of committed.events) {
    publishCommittedBoardEvent(ev);
  }
  return committed.view;
}

export async function confirmOnIssue(
  db: Db,
  issueId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
  headerToken?: string,
): Promise<InteractionView> {
  const input = OneLineConfirmSchema.parse(rawInput ?? {});
  const token = extractClaimToken(input.claimToken, headerToken);

  const committed = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT id FROM issues WHERE id = ${issueId} AND company_id = ${actor.companyId} FOR UPDATE`,
    );
    const [issue] = await tx
      .select()
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, actor.companyId)));
    if (!issue) {
      throw notFound("Issue not found");
    }

    let targetChannel: typeof channels.$inferSelect | null = null;
    if (issue.channelId) {
      const [ch] = await tx
        .select()
        .from(channels)
        .where(eq(channels.id, issue.channelId));
      if (ch) {
        targetChannel = ch;
        await assertChannelAccess(tx, ch, actor);
      }
    }

    if (input.idempotencyKey) {
      const [existing] = await tx
        .select()
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.idempotencyKey, input.idempotencyKey),
          ),
        )
        .limit(1);
      if (existing) {
        const cursor = await getLatestCompanyEventCursor(tx, issue.companyId);
        return {
          events: [] as BoardEventView[],
          view: serializeInteractionRow(
            existing,
            issue.identifier ?? issue.id,
            cursor,
          ),
        };
      }
    }

    if (issue.claimTokenHash !== null) {
      const epochMatches =
        input.claimEpoch === undefined || Number(issue.claimEpoch ?? 0) === input.claimEpoch;
      if (!token || !verifyClaimToken(issue.claimTokenHash, token) || !epochMatches) {
        throw conflict("claim_lost", {
          code: "claim_lost",
          currentEpoch: Number(issue.claimEpoch ?? 0),
          status: issue.status,
        });
      }
    } else if (token !== undefined) {
      throw conflict("claim_lost", {
        code: "claim_lost",
        currentEpoch: Number(issue.claimEpoch ?? 0),
        status: issue.status,
      });
    }

    const isClaimedPoolTask =
      issue.claimTokenHash !== null && issue.assigneeAgentId === null;
    const isUnassignedTask =
      issue.assigneeAgentId === null &&
      issue.assigneeUserId === null &&
      issue.status !== "backlog";
    const continuationPolicy =
      input.continuationPolicy ??
      (input.wakeOnAccept
        ? "wake_assignee_on_accept"
        : isClaimedPoolTask || isUnassignedTask
          ? "requeue_on_resolve"
          : "wake_assignee");
    const resolverPolicy = input.humanOnly ? "human_only" : "anyone";

    const payload: RequestConfirmationPayload = {
      version: 1,
      prompt: input.prompt,
      allowDeclineReason: true,
    };

    const [comment] = await tx
      .insert(issueComments)
      .values({
        companyId: issue.companyId,
        issueId: issue.id,
        body: input.prompt,
        authorType: actor.principalType === "agent" ? "agent" : "user",
        authorAgentId: actor.agentId ?? null,
        authorUserId: actor.agentId ? null : (actor.userId ?? null),
        actorProfile: actor.actorProfile ?? null,
      })
      .returning();

    const [interaction] = await tx
      .insert(issueThreadInteractions)
      .values({
        companyId: issue.companyId,
        issueId: issue.id,
        kind: "request_confirmation",
        status: "pending",
        continuationPolicy,
        requestedResolverPolicy: resolverPolicy,
        effectiveResolverPolicy: resolverPolicy,
        resolverPolicyProvenance: "inherited",
        effectiveResolverPolicySource: "requested",
        idempotencyKey: input.idempotencyKey ?? null,
        sourceCommentId: comment!.id,
        title: input.prompt.slice(0, 140),
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.agentId ? null : (actor.userId ?? null),
        payload: payload as IssueThreadInteractionPayload,
      })
      .returning();

    const now = new Date();
    if (isClaimedPoolTask) {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.claimLeaseExpiry, issue.id);
      await tx
        .update(issues)
        .set({
          status: "blocked",
          blockedTransitionAt: now,
          claimEpoch: Number(issue.claimEpoch ?? 0) + 1,
          claimTokenHash: null,
          claimLeasedAt: null,
          claimLeaseExpiresAt: null,
          claimHolderAgentId: null,
          claimHolderUserId: null,
          claimHolderProfile: null,
          claimAttemptCount: Math.max(0, (issue.claimAttemptCount ?? 0) - 1),
          updatedAt: now,
        })
        .where(eq(issues.id, issue.id));
    } else if (issue.status !== "blocked") {
      await tx
        .update(issues)
        .set({
          status: "blocked",
          blockedTransitionAt: now,
          updatedAt: now,
        })
        .where(eq(issues.id, issue.id));
    }

    await tx.insert(activityLog).values({
      companyId: issue.companyId,
      actorType: actor.principalType === "agent" ? "agent" : "user",
      actorId:
        actor.principalType === "agent"
          ? actor.agentId ?? "unknown-agent"
          : actor.userId ?? "board",
      agentId: actor.agentId ?? null,
      responsibleUserId: actor.responsibleUserId ?? null,
      action: "issue.thread_interaction_created",
      entityType: "issue",
      entityId: issue.id,
      details: {
        interactionId: interaction!.id,
        kind: interaction!.kind,
        resolverPolicy,
        continuationPolicy,
      },
    });

    const events: BoardEventView[] = [];
    const createdEvent = await appendBoardEvent(tx, {
      companyId: issue.companyId,
      type: "interaction.created",
      channelId: issue.channelId,
      channelPath: targetChannel?.path ?? null,
      issueId: issue.id,
      identifier: issue.identifier ?? issue.id,
      actor,
      payload: {
        interactionId: interaction!.id,
        kind: "request_confirmation",
        resolverPolicy,
        continuationPolicy,
        prompt: input.prompt,
      },
    });
    events.push(createdEvent);

    const blockedEvent = await appendBoardEvent(tx, {
      companyId: issue.companyId,
      type: "task.blocked",
      channelId: issue.channelId,
      channelPath: targetChannel?.path ?? null,
      issueId: issue.id,
      identifier: issue.identifier ?? issue.id,
      actor,
      payload: {
        reason: "awaiting_confirmation",
        interactionId: interaction!.id,
      },
    });
    events.push(blockedEvent);

    return {
      events,
      view: serializeInteractionRow(
        interaction!,
        issue.identifier ?? issue.id,
        blockedEvent.cursor,
      ),
    };
  });

  for (const ev of committed.events) {
    publishCommittedBoardEvent(ev);
  }
  return committed.view;
}

async function resolveInteractionOnIssue(
  db: Db,
  issueId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
  decision: "approve" | "reject",
  opts: {
    onWakeAssignee?: (input: {
      companyId: string;
      issueId: string;
      assigneeAgentId: string;
      interactionId: string;
      interactionKind: string;
      interactionStatus: string;
      sourceCommentId: string | null;
      actor: HeadlessActorContext;
    }) => Promise<void>;
  } = {},
): Promise<InteractionView> {
  const input = ResolveInteractionInputSchema.parse(rawInput ?? {});

  const committed = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT id FROM issues WHERE id = ${issueId} AND company_id = ${actor.companyId} FOR UPDATE`,
    );
    const [issue] = await tx
      .select()
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, actor.companyId)));
    if (!issue) {
      throw notFound("Issue not found");
    }

    let targetChannel: typeof channels.$inferSelect | null = null;
    if (issue.channelId) {
      const [ch] = await tx
        .select()
        .from(channels)
        .where(eq(channels.id, issue.channelId));
      if (ch) {
        targetChannel = ch;
        await assertChannelAccess(tx, ch, actor);
      }
    }

    let interaction: typeof issueThreadInteractions.$inferSelect | undefined;
    if (input.interactionId) {
      [interaction] = await tx
        .select()
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.id, input.interactionId),
          ),
        );
      if (!interaction) {
        throw notFound("Interaction not found");
      }
      if (interaction.status !== "pending") {
        throw conflict("Interaction is already resolved", {
          code: "interaction_already_resolved",
          status: interaction.status,
        });
      }
    } else {
      [interaction] = await tx
        .select()
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.status, "pending"),
          ),
        )
        .orderBy(desc(issueThreadInteractions.createdAt))
        .limit(1);
      if (!interaction) {
        throw notFound("No pending interaction found on issue");
      }
    }

    if (
      interaction.kind !== "ask_user_questions" &&
      interaction.kind !== "request_confirmation"
    ) {
      throw unprocessable(
        `One-line ${decision} only supports questions and confirmation requests (got '${interaction.kind}')`,
      );
    }

    const rawPayload =
      interaction.payload && typeof interaction.payload === "object"
        ? (interaction.payload as unknown as Record<string, unknown>)
        : {};
    const isGovernedAction =
      interaction.kind === "request_confirmation" &&
      (rawPayload.toolAction !== undefined || rawPayload.secretProposal !== undefined);

    if (
      isGovernedAction ||
      (interaction.effectiveResolverPolicy === "human_only" &&
        actor.principalType === "agent")
    ) {
      throw forbidden("This interaction requires a human resolver", {
        code: "human_resolver_required",
      });
    }

    if (interaction.addresseeUserId) {
      if (actor.agentId || !actor.userId || actor.userId !== interaction.addresseeUserId) {
        throw forbidden("Only the addressed user may resolve this interaction", {
          code: "interaction_addressee_mismatch",
        });
      }
    }
    if (interaction.addresseeAgentId && actor.agentId) {
      if (actor.agentId !== interaction.addresseeAgentId) {
        throw forbidden("Only the addressed agent or a board user may resolve this interaction", {
          code: "interaction_addressee_mismatch",
        });
      }
    }

    if (interaction.effectiveResolverPolicy === "not_creator") {
      const sameAgent =
        actor.agentId && interaction.createdByAgentId === actor.agentId;
      const sameUser =
        !actor.agentId && actor.userId && interaction.createdByUserId === actor.userId;
      if (sameAgent || sameUser) {
        throw forbidden("Interaction creator cannot resolve their own request", {
          code: "creator_cannot_resolve",
        });
      }
    }

    const now = new Date();
    const isAsk = interaction.kind === "ask_user_questions";
    const nextStatus =
      decision === "approve" ? (isAsk ? "answered" : "accepted") : "rejected";

    const resolutionText =
      decision === "approve"
        ? input.answer ?? input.note ?? null
        : input.reason ?? input.note ?? null;

    let result: IssueThreadInteractionResult;
    if (isAsk) {
      const questions = Array.isArray((interaction.payload as AskUserQuestionsPayload)?.questions)
        ? (interaction.payload as AskUserQuestionsPayload).questions
        : [];
      if (decision === "approve" && questions.length > 1) {
        throw unprocessable(
          "Multi-question asks cannot be resolved with a single one-line answer; respond through /api/issues/:id/interactions/:interactionId/respond",
        );
      }
      const singleQuestionId = questions[0]?.id ?? "q1";
      result =
        decision === "approve"
          ? ({
              version: 1,
              answers: resolutionText
                ? [
                    {
                      questionId: singleQuestionId,
                      optionIds: [],
                      otherText: resolutionText,
                    },
                  ]
                : [],
              summaryMarkdown: resolutionText,
            } satisfies AskUserQuestionsResult)
          : ({
              version: 1,
              outcome: "skipped",
              reason: resolutionText,
              answers: [],
            } satisfies AskUserQuestionsResult);
    } else {
      result = ({
        version: 1,
        outcome: decision === "approve" ? "accepted" : "rejected",
        reason: resolutionText,
      } satisfies RequestConfirmationResult);
    }

    const commentBody =
      decision === "approve"
        ? resolutionText ?? "Approved"
        : resolutionText
          ? `Rejected: ${resolutionText}`
          : "Rejected";

    const [comment] = await tx
      .insert(issueComments)
      .values({
        companyId: issue.companyId,
        issueId: issue.id,
        body: commentBody,
        authorType: actor.principalType === "agent" ? "agent" : "user",
        authorAgentId: actor.agentId ?? null,
        authorUserId: actor.agentId ? null : (actor.userId ?? null),
        actorProfile: actor.actorProfile ?? null,
      })
      .returning();

    const resultWithComment = {
      ...result,
      commentId: comment!.id,
    } as IssueThreadInteractionResult;

    const [updatedInteraction] = await tx
      .update(issueThreadInteractions)
      .set({
        status: nextStatus,
        result: resultWithComment,
        resolvedByAgentId: actor.agentId ?? null,
        resolvedByUserId: actor.agentId ? null : (actor.userId ?? null),
        resolvedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(issueThreadInteractions.id, interaction.id),
          eq(issueThreadInteractions.status, "pending"),
        ),
      )
      .returning();

    if (!updatedInteraction) {
      throw conflict("Interaction is already resolved", {
        code: "interaction_already_resolved",
      });
    }

    await tx.insert(activityLog).values({
      companyId: issue.companyId,
      actorType: actor.principalType === "agent" ? "agent" : "user",
      actorId:
        actor.principalType === "agent"
          ? actor.agentId ?? "unknown-agent"
          : actor.userId ?? "board",
      agentId: actor.agentId ?? null,
      responsibleUserId: actor.responsibleUserId ?? null,
      action:
        decision === "approve"
          ? isAsk
            ? "issue.thread_interaction_answered"
            : "issue.thread_interaction_accepted"
          : "issue.thread_interaction_rejected",
      entityType: "issue",
      entityId: issue.id,
      details: {
        interactionId: updatedInteraction.id,
        kind: updatedInteraction.kind,
        status: nextStatus,
        decision,
      },
    });

    const events: BoardEventView[] = [];
    const resolvedEvent = await appendBoardEvent(tx, {
      companyId: issue.companyId,
      type: "interaction.resolved",
      channelId: issue.channelId,
      channelPath: targetChannel?.path ?? null,
      issueId: issue.id,
      identifier: issue.identifier ?? issue.id,
      actor,
      payload: {
        interactionId: updatedInteraction.id,
        kind: updatedInteraction.kind,
        status: nextStatus,
        decision,
        ...(resolutionText ? { note: resolutionText } : {}),
      },
    });
    events.push(resolvedEvent);

    const policyAllowsRequeue =
      decision === "approve" &&
      interaction.continuationPolicy === "requeue_on_resolve";
    const policyAllowsAssigneeResume =
      Boolean(issue.assigneeAgentId) &&
      (interaction.continuationPolicy === "wake_assignee" ||
        (interaction.continuationPolicy === "wake_assignee_on_accept" &&
          decision === "approve"));

    let wakeAssigneeAgentId: string | null = null;
    if ((policyAllowsRequeue || policyAllowsAssigneeResume) && issue.status === "blocked") {
      const [otherPending] = await tx
        .select({ id: issueThreadInteractions.id })
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.status, "pending"),
          ),
        )
        .limit(1);

      const [unresolvedBlocker] = await tx
        .select({ id: issueRelations.id })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.issueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, issue.companyId),
            eq(issueRelations.relatedIssueId, issue.id),
            eq(issueRelations.type, "blocks"),
            ne(issues.status, "done"),
            ne(issues.status, "cancelled"),
          ),
        )
        .limit(1);

      if (!otherPending && !unresolvedBlocker) {
        await tx
          .update(issues)
          .set({
            status: "todo",
            updatedAt: now,
          })
          .where(eq(issues.id, issue.id));

        events.push(
          await appendBoardEvent(tx, {
            companyId: issue.companyId,
            type: "task.unblocked",
            channelId: issue.channelId,
            channelPath: targetChannel?.path ?? null,
            issueId: issue.id,
            identifier: issue.identifier ?? issue.id,
            actor,
            payload: {
              interactionId: updatedInteraction.id,
              kvLabels: issue.kvLabels ?? {},
            },
          }),
        );
        events.push(
          await appendBoardEvent(tx, {
            companyId: issue.companyId,
            type: "task.ready",
            channelId: issue.channelId,
            channelPath: targetChannel?.path ?? null,
            issueId: issue.id,
            identifier: issue.identifier ?? issue.id,
            actor,
            payload: {
              interactionId: updatedInteraction.id,
              kvLabels: issue.kvLabels ?? {},
            },
          }),
        );
      }
    }

    if (policyAllowsAssigneeResume && issue.assigneeAgentId && issue.status !== "done" && issue.status !== "cancelled") {
      wakeAssigneeAgentId = issue.assigneeAgentId;
    }

    const lastCursor = events[events.length - 1]!.cursor;
    return {
      events,
      wakeAssigneeAgentId,
      interactionId: updatedInteraction.id,
      interactionKind: updatedInteraction.kind,
      interactionStatus: updatedInteraction.status,
      sourceCommentId: updatedInteraction.sourceCommentId ?? null,
      companyId: issue.companyId,
      issueId: issue.id,
      view: serializeInteractionRow(
        updatedInteraction,
        issue.identifier ?? issue.id,
        lastCursor,
      ),
    };
  });

  for (const ev of committed.events) {
    publishCommittedBoardEvent(ev);
  }
  if (committed.wakeAssigneeAgentId && opts.onWakeAssignee) {
    try {
      await opts.onWakeAssignee({
        companyId: committed.companyId,
        issueId: committed.issueId,
        assigneeAgentId: committed.wakeAssigneeAgentId,
        interactionId: committed.interactionId,
        interactionKind: committed.interactionKind,
        interactionStatus: committed.interactionStatus,
        sourceCommentId: committed.sourceCommentId,
        actor,
      });
    } catch (err) {
      logger.warn({ err, issueId: committed.issueId }, "Failed to wake assignee after interaction resolution");
    }
  }
  return committed.view;
}

export async function approveOnIssue(
  db: Db,
  issueId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
  opts?: Parameters<typeof resolveInteractionOnIssue>[5],
): Promise<InteractionView> {
  return resolveInteractionOnIssue(db, issueId, actor, rawInput, "approve", opts);
}

export async function rejectOnIssue(
  db: Db,
  issueId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
  opts?: Parameters<typeof resolveInteractionOnIssue>[5],
): Promise<InteractionView> {
  return resolveInteractionOnIssue(db, issueId, actor, rawInput, "reject", opts);
}

export function parseBoardEventFilters(
  filters: BoardEventFilterInput,
): ParsedBoardEventFilters {
  let afterSeq = 0;
  let hasExplicitAfter = false;
  if (filters.after !== undefined && filters.after.trim() !== "") {
    const parsed = parseEventCursor(filters.after);
    if (parsed === null) {
      throw badRequest(
        `Invalid cursor "${filters.after}": expected evt_<non-negative-integer>`,
      );
    }
    afterSeq = parsed;
    hasExplicitAfter = true;
  }

  let channelNorm: { path: string; isSubtreePrefix: boolean } | null = null;
  if (filters.channel && filters.channel.trim() !== "") {
    try {
      channelNorm = normalizeChannelPath(filters.channel, {
        allowSubtreePrefix: true,
      });
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : "Invalid channel");
    }
  }

  let issueUuid: string | null = null;
  let issueIdentifierUpper: string | null = null;
  if (filters.issueId && filters.issueId.trim() !== "") {
    const trimmed = filters.issueId.trim();
    if (isUuidLike(trimmed)) {
      issueUuid = trimmed.toLowerCase();
    } else {
      issueIdentifierUpper = (
        normalizeIssueIdentifier(trimmed) ?? trimmed
      ).toUpperCase();
    }
  }

  let eventTypes: Set<BoardEventType> | null = null;
  if (filters.event && filters.event.length > 0) {
    eventTypes = new Set();
    for (const raw of filters.event) {
      const parsed = boardEventTypeSchema.safeParse(raw);
      if (!parsed.success) {
        throw badRequest(`Invalid board event type "${raw}"`);
      }
      eventTypes.add(parsed.data);
    }
  }

  const labelExprs: LabelFilterExpr[] = [];
  if (filters.label && filters.label.length > 0) {
    for (const raw of filters.label) {
      try {
        labelExprs.push(parseLabelFilterExpr(raw));
      } catch (err) {
        throw badRequest(
          err instanceof Error ? err.message : "Invalid label filter",
        );
      }
    }
  }

  let mentionsName: string | null = null;
  if (filters.mentions && filters.mentions.trim() !== "") {
    mentionsName = filters.mentions.trim().replace(/^@/, "").toLowerCase();
  }

  let schemaFilter: { name: string; version: number | null } | null = null;
  if (filters.schema && filters.schema.trim() !== "") {
    const rawSchema = filters.schema.trim();
    if (rawSchema.includes("@")) {
      try {
        const parsed = parseSchemaRef(rawSchema);
        schemaFilter = { name: parsed.name, version: parsed.version };
      } catch (err) {
        throw badRequest(
          err instanceof Error ? err.message : "Invalid schema filter",
        );
      }
    } else {
      schemaFilter = { name: rawSchema, version: null };
    }
  }

  return {
    afterSeq,
    hasExplicitAfter,
    channelNorm,
    issueUuid,
    issueIdentifierUpper,
    eventTypes,
    labelExprs,
    mentionsName,
    schemaFilter,
  };
}

export async function getCurrentCompanyMaxEventSeq(
  dbOrTx: DbOrTx,
  companyId: string,
): Promise<number> {
  const cursor = await getLatestCompanyEventCursor(dbOrTx, companyId);
  return parseEventCursor(cursor) ?? 0;
}

function serializeBoardEventRow(
  row: typeof boardEvents.$inferSelect,
): BoardEventView {
  const seq = Number(row.seq);
  return {
    cursor: formatEventCursor(seq),
    seq,
    type: row.eventType,
    companyId: row.companyId,
    channel: row.channelPath ?? null,
    issueId: row.issueId ?? null,
    identifier: row.identifier ?? null,
    actor: {
      type: row.actorType,
      id: row.actorId ?? null,
      name: row.actorName ?? null,
      profile: row.actorProfile ?? null,
    },
    payload: (row.payload ?? {}) as Record<string, unknown>,
    createdAt: row.createdAt.toISOString(),
  };
}

function matchesNonDbEventFilters(
  ev: BoardEventView,
  parsed: ParsedBoardEventFilters,
): boolean {
  if (ev.seq <= parsed.afterSeq) return false;

  if (parsed.eventTypes && !parsed.eventTypes.has(ev.type)) {
    return false;
  }

  if (parsed.channelNorm) {
    if (!ev.channel) return false;
    if (parsed.channelNorm.isSubtreePrefix) {
      if (
        ev.channel !== parsed.channelNorm.path &&
        !ev.channel.startsWith(`${parsed.channelNorm.path}/`)
      ) {
        return false;
      }
    } else if (ev.channel !== parsed.channelNorm.path) {
      return false;
    }
  }

  if (parsed.issueUuid) {
    if (!ev.issueId || ev.issueId.toLowerCase() !== parsed.issueUuid) {
      return false;
    }
  } else if (parsed.issueIdentifierUpper) {
    if (
      !ev.identifier ||
      ev.identifier.toUpperCase() !== parsed.issueIdentifierUpper
    ) {
      return false;
    }
  }

  if (parsed.mentionsName) {
    const mentionRegex = new RegExp(
      `(^|\\s)@${escapeRegExp(parsed.mentionsName)}(\\b|$)`,
      "i",
    );
    const candidateTexts = [
      ev.payload.text,
      ev.payload.body,
      ev.payload.title,
      ev.payload.message,
      ev.payload.description,
    ].filter((v): v is string => typeof v === "string");
    if (!candidateTexts.some((txt) => mentionRegex.test(txt))) {
      return false;
    }
  }

  if (parsed.schemaFilter) {
    const blocks = Array.isArray(ev.payload.blocks)
      ? (ev.payload.blocks as Array<Partial<SchemaBlock>>)
      : [];
    const matched = blocks.some(
      (b) =>
        b &&
        b.schema === parsed.schemaFilter!.name &&
        (parsed.schemaFilter!.version === null ||
          b.version === parsed.schemaFilter!.version),
    );
    if (!matched) {
      return false;
    }
  }

  return true;
}

async function canActorAccessEventChannel(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  channelPath: string | null,
  cache?: Map<string, boolean>,
): Promise<boolean> {
  if (!channelPath) return true;
  if (!isChannelAllowedByScopes(actor, channelPath)) return false;

  const cached = cache?.get(channelPath);
  if (cached !== undefined) return cached;

  const [ch] = await db
    .select({
      id: channels.id,
      companyId: channels.companyId,
      visibility: channels.visibility,
      createdByUserId: channels.createdByUserId,
      createdByAgentId: channels.createdByAgentId,
    })
    .from(channels)
    .where(and(eq(channels.companyId, companyId), eq(channels.path, channelPath)))
    .limit(1);

  const allowed = ch ? await canAccessChannel(db, ch, actor) : true;
  cache?.set(channelPath, allowed);
  return allowed;
}

async function eventMatchesLabelFilters(
  db: Db,
  ev: BoardEventView,
  labelExprs: LabelFilterExpr[],
  issueLabelCache: Map<
    string,
    { kvLabels: Record<string, string>; tagLabels: string[] }
  >,
): Promise<boolean> {
  if (ev.type === "labels.changed" && ev.issueId) {
    issueLabelCache.delete(ev.issueId);
  }
  if (labelExprs.length === 0) return true;

  let kvLabels =
    ev.payload.kvLabels &&
    typeof ev.payload.kvLabels === "object" &&
    !Array.isArray(ev.payload.kvLabels)
      ? (ev.payload.kvLabels as Record<string, string>)
      : ev.payload.current &&
          typeof ev.payload.current === "object" &&
          !Array.isArray(ev.payload.current)
        ? (ev.payload.current as Record<string, string>)
        : null;
  let tagLabels = Array.isArray(ev.payload.tagLabels)
    ? (ev.payload.tagLabels.filter((x): x is string => typeof x === "string"))
    : undefined;

  if (
    !ev.payload.kvLabels &&
    !(
      ev.payload.current &&
      typeof ev.payload.current === "object" &&
      !Array.isArray(ev.payload.current)
    ) &&
    ev.issueId
  ) {
    // Re-check issue labels if not carried on payload
    let cached = issueLabelCache.get(ev.issueId);
    if (!cached) {
      const [issueRow] = await db
        .select({ kvLabels: issues.kvLabels })
        .from(issues)
        .where(eq(issues.id, ev.issueId))
        .limit(1);
      const tagRows = await db
        .select({ name: labels.name })
        .from(issueLabels)
        .innerJoin(labels, eq(issueLabels.labelId, labels.id))
        .where(eq(issueLabels.issueId, ev.issueId));
      cached = {
        kvLabels: (issueRow?.kvLabels ?? {}) as Record<string, string>,
        tagLabels: tagRows.map((t) => t.name),
      };
      issueLabelCache.set(ev.issueId, cached);
    }
    kvLabels = cached.kvLabels;
    tagLabels = cached.tagLabels;
  }

  const effectiveKv = kvLabels ?? {};
  return labelExprs.every((expr) =>
    matchesLabelFilter(effectiveKv, tagLabels, expr),
  );
}

export async function eventMatchesFiltersAndAccess(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  ev: BoardEventView,
  parsed: ParsedBoardEventFilters,
  channelCache?: Map<string, boolean>,
  issueLabelCache = new Map<
    string,
    { kvLabels: Record<string, string>; tagLabels: string[] }
  >(),
  readableIssueIds?: Set<string>,
  authActor?: AuthorizationActor,
): Promise<boolean> {
  if (ev.type === "labels.changed" && ev.issueId) {
    issueLabelCache.delete(ev.issueId);
  }
  if (!matchesNonDbEventFilters(ev, parsed)) return false;
  if (!(await canActorAccessEventChannel(db, companyId, actor, ev.channel, channelCache))) {
    return false;
  }
  if (ev.issueId) {
    if (readableIssueIds) {
      if (!readableIssueIds.has(ev.issueId)) {
        return false;
      }
    } else {
      const effectiveAuthActor = authActor ?? buildAuthActorFromHeadless(actor);
      const readCondition = await issueReadSqlCondition(db, effectiveAuthActor);
      const [readable] = await db
        .select({ id: issues.id })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.id, ev.issueId),
            readCondition,
          ),
        )
        .limit(1);
      if (!readable) {
        return false;
      }
    }
  }
  if (!(await eventMatchesLabelFilters(db, ev, parsed.labelExprs, issueLabelCache))) {
    return false;
  }
  return true;
}

export async function queryBoardEventsAfter(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  filtersOrParsed: BoardEventFilterInput | ParsedBoardEventFilters,
  opts: { limit?: number; authActor?: AuthorizationActor } = {},
): Promise<BoardEventView[]> {
  const parsed =
    "afterSeq" in filtersOrParsed
      ? filtersOrParsed
      : parseBoardEventFilters(filtersOrParsed);
  const limit = Math.min(Math.max(1, opts.limit ?? 100), 500);
  const effectiveAuthActor = opts.authActor ?? buildAuthActorFromHeadless(actor);
  const channelCache = new Map<string, boolean>();
  const issueLabelCache = new Map<
    string,
    { kvLabels: Record<string, string>; tagLabels: string[] }
  >();

  const results: BoardEventView[] = [];
  let cursorSeq = parsed.afterSeq;
  const batchSize = 200;

  while (results.length < limit) {
    const conditions = [
      eq(boardEvents.companyId, companyId),
      gt(boardEvents.seq, cursorSeq),
    ];
    if (parsed.eventTypes && parsed.eventTypes.size > 0) {
      conditions.push(inArray(boardEvents.eventType, Array.from(parsed.eventTypes)));
    }
    if (parsed.issueUuid) {
      conditions.push(eq(boardEvents.issueId, parsed.issueUuid));
    }

    const rows = await db
      .select()
      .from(boardEvents)
      .where(and(...conditions))
      .orderBy(asc(boardEvents.seq))
      .limit(batchSize);

    if (rows.length === 0) break;

    const batchIssueIds = Array.from(
      new Set(rows.map((r) => r.issueId).filter((id): id is string => Boolean(id))),
    );
    const readableIssueIds = new Set<string>();
    if (batchIssueIds.length > 0) {
      const readCondition = await issueReadSqlCondition(db, effectiveAuthActor);
      const readableRows = await db
        .select({ id: issues.id })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            inArray(issues.id, batchIssueIds),
            readCondition,
          ),
        );
      for (const r of readableRows) {
        readableIssueIds.add(r.id);
      }
    }

    for (const row of rows) {
      const ev = serializeBoardEventRow(row);
      cursorSeq = Math.max(cursorSeq, ev.seq);
      if (
        await eventMatchesFiltersAndAccess(
          db,
          companyId,
          actor,
          ev,
          parsed,
          channelCache,
          issueLabelCache,
          readableIssueIds,
          effectiveAuthActor,
        )
      ) {
        results.push(ev);
        if (results.length >= limit) break;
      }
    }

    if (rows.length < batchSize) break;
  }

  return results;
}

export async function waitForBoardEvent(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  filters: BoardEventFilterInput,
  opts: {
    timeoutMs?: number;
    signal?: AbortSignal;
    authActor?: AuthorizationActor;
    onResolvedCursor?: (cursor: string) => void;
  } = {},
): Promise<BoardEventView | null> {
  const parsed = parseBoardEventFilters(filters);
  const timeoutMs = Math.min(Math.max(0, opts.timeoutMs ?? 30_000), 120_000);
  const effectiveAuthActor = opts.authActor ?? buildAuthActorFromHeadless(actor);
  const channelCache = new Map<string, boolean>();
  const issueLabelCache = new Map<
    string,
    { kvLabels: Record<string, string>; tagLabels: string[] }
  >();

  const buffered: BoardEventView[] = [];
  let checkingInitial = true;
  let resolveWaiter: ((ev: BoardEventView | null) => void) | null = null;

  const unsubscribe = subscribeCompanyBoardEvents(companyId, (ev) => {
    if (checkingInitial) {
      buffered.push(ev);
      return;
    }
    if (ev.seq <= parsed.afterSeq) return;
    void eventMatchesFiltersAndAccess(
      db,
      companyId,
      actor,
      ev,
      parsed,
      channelCache,
      issueLabelCache,
      undefined,
      effectiveAuthActor,
    )
      .then((ok) => {
        if (ok && resolveWaiter) {
          const resolveFn = resolveWaiter;
          resolveWaiter = null;
          resolveFn(ev);
        }
      })
      .catch(() => {});
  });

  try {
    if (parsed.hasExplicitAfter) {
      opts.onResolvedCursor?.(formatEventCursor(parsed.afterSeq));
      const existing = await queryBoardEventsAfter(db, companyId, actor, parsed, {
        limit: 1,
        authActor: effectiveAuthActor,
      });
      if (existing.length > 0) {
        return existing[0]!;
      }
    } else {
      parsed.afterSeq = await getCurrentCompanyMaxEventSeq(db, companyId);
      opts.onResolvedCursor?.(formatEventCursor(parsed.afterSeq));
    }

    // Drain any events buffered during the initial query while keeping
    // checkingInitial=true so newly arriving events keep buffering until we
    // synchronously install resolveWaiter below (zero missed-event window).
    while (buffered.length > 0) {
      const ev = buffered.shift()!;
      if (
        await eventMatchesFiltersAndAccess(
          db,
          companyId,
          actor,
          ev,
          parsed,
          channelCache,
          issueLabelCache,
          undefined,
          effectiveAuthActor,
        )
      ) {
        return ev;
      }
    }

    if (timeoutMs <= 0 || opts.signal?.aborted) {
      return null;
    }

    return await new Promise<BoardEventView | null>((resolve) => {
      let settled = false;
      const finish = (result: BoardEventView | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        resolveWaiter = null;
        resolve(result);
      };
      const onAbort = () => finish(null);
      resolveWaiter = finish;
      checkingInitial = false;
      const timer = setTimeout(() => finish(null), timeoutMs);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
    });
  } finally {
    unsubscribe();
  }
}

export async function createSchedule(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
  opts: { authActor?: AuthorizationActor } = {},
): Promise<ScheduleView> {
  const input = SchedulePostSchema.parse(rawInput ?? {});
  enforceHeadlessScopes(actor, { action: "schedules.create" });

  let intervalMs: number | null = null;
  if (input.every !== undefined) {
    try {
      intervalMs = parseDurationMs(input.every);
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : "Invalid 'every' duration");
    }
    if (intervalMs <= 0) {
      throw badRequest("'every' interval must be positive");
    }
  }

  let nextRunAt: Date;
  if (input.in !== undefined) {
    let delayMs: number;
    try {
      delayMs = parseDurationMs(input.in);
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : "Invalid 'in' duration");
    }
    nextRunAt = new Date(Date.now() + delayMs);
  } else if (input.at !== undefined) {
    const ms = Date.parse(input.at);
    if (!Number.isFinite(ms)) {
      throw badRequest(`Invalid 'at' timestamp "${input.at}"`);
    }
    nextRunAt = new Date(ms);
  } else {
    nextRunAt = new Date(Date.now() + intervalMs!);
  }

  let untilAt: Date | null = null;
  if (input.until !== undefined) {
    const ms = Date.parse(input.until);
    if (!Number.isFinite(ms)) {
      throw badRequest(`Invalid 'until' timestamp "${input.until}"`);
    }
    untilAt = new Date(ms);
  }

  const row = await db.transaction(async (tx) => {
    let targetChannelId: string | null = null;
    let targetIssueId: string | null = null;
    let normalizedTarget: string;

    if (isIssueReferenceTarget(input.target)) {
      const issue = await resolveIssueByIdOrIdentifier(tx, input.target, companyId);
      const readCondition = await issueReadSqlCondition(
        tx as unknown as Db,
        opts.authActor ?? buildAuthActorFromHeadless(actor),
      );
      const [readable] = await tx
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.id, issue.id), readCondition))
        .limit(1);
      if (!readable) {
        throw notFound(`Issue '${input.target}' not found`);
      }
      if (issue.channelId) {
        const [ch] = await tx
          .select()
          .from(channels)
          .where(eq(channels.id, issue.channelId));
        if (ch) {
          await assertChannelAccess(tx, ch, actor);
        }
      }
      targetIssueId = issue.id;
      normalizedTarget = issue.identifier ?? issue.id;
    } else {
      let path: string;
      try {
        path = normalizeChannelPath(input.target, {
          allowSubtreePrefix: false,
        }).path;
      } catch (err) {
        throw badRequest(err instanceof Error ? err.message : "Invalid target channel");
      }
      enforceHeadlessScopes(actor, { channelPath: path });
      const ch = await ensureChannel(tx, companyId, actor, { path });
      targetChannelId = ch.id;
      normalizedTarget = ch.path;
    }

    await notifyDeliveryWork(tx, DELIVERY_QUEUES.scheduledBoardPosts, companyId);

    const [inserted] = await tx
      .insert(scheduledBoardPosts)
      .values({
        companyId,
        target: normalizedTarget,
        channelId: targetChannelId,
        issueId: targetIssueId,
        message: input.message,
        postOnly: Boolean(input.post),
        kvLabels: input.labels ?? {},
        schemaBlocks: (input.blocks ?? []) as SchemaBlock[],
        intervalMs,
        untilAt,
        nextRunAt,
        status: "scheduled",
        authorUserId: actor.agentId ? null : (actor.userId ?? null),
        authorAgentId: actor.agentId ?? null,
        authorProfile: actor.actorProfile ?? null,
      })
      .returning();

    await tx.insert(activityLog).values({
      companyId,
      actorType: actor.principalType === "agent" ? "agent" : "user",
      actorId:
        actor.principalType === "agent"
          ? actor.agentId ?? "unknown-agent"
          : actor.userId ?? "board",
      agentId: actor.agentId ?? null,
      responsibleUserId: actor.responsibleUserId ?? null,
      action: "schedule.created",
      entityType: "scheduled_board_post",
      entityId: inserted!.id,
      details: {
        target: normalizedTarget,
        nextRunAt: nextRunAt.toISOString(),
        intervalMs,
      },
    });

    const cursor = await getLatestCompanyEventCursor(tx, companyId);
    return { row: inserted!, cursor };
  });

  return serializeScheduleRow(row.row, row.cursor);
}

export async function listSchedules(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  filters: { target?: string } = {},
  opts: { authActor?: AuthorizationActor } = {},
): Promise<ScheduleView[]> {
  enforceHeadlessScopes(actor, { action: "schedules.read" });
  const effectiveAuthActor = opts.authActor ?? buildAuthActorFromHeadless(actor);
  const readCondition = await issueReadSqlCondition(db, effectiveAuthActor);

  const conditions = [eq(scheduledBoardPosts.companyId, companyId)];
  if (filters.target?.trim()) {
    const trimmed = filters.target.trim();
    if (isIssueReferenceTarget(trimmed)) {
      const issue = await resolveIssueByIdOrIdentifier(db, trimmed, companyId);
      const [readable] = await db
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.id, issue.id), readCondition))
        .limit(1);
      if (!readable) {
        throw notFound(`Issue '${trimmed}' not found`);
      }
      if (issue.channelId) {
        const [ch] = await db
          .select()
          .from(channels)
          .where(eq(channels.id, issue.channelId))
          .limit(1);
        if (ch) {
          await assertChannelAccess(db, ch, actor);
        }
      } else if (!allowsUnchanneledScope(actor)) {
        throw notFound(`Issue '${trimmed}' not found`);
      }
      conditions.push(eq(scheduledBoardPosts.issueId, issue.id));
    } else {
      const path = normalizeChannelPath(trimmed, {
        allowSubtreePrefix: false,
      }).path;
      conditions.push(eq(scheduledBoardPosts.target, path));
    }
  }

  const rows = await db
    .select()
    .from(scheduledBoardPosts)
    .where(and(...conditions))
    .orderBy(asc(scheduledBoardPosts.nextRunAt));

  const issueIds = Array.from(
    new Set(
      rows.map((r) => r.issueId).filter((id): id is string => Boolean(id)),
    ),
  );
  const readableIssueRows =
    issueIds.length > 0
      ? await db
          .select({ id: issues.id, channelId: issues.channelId })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, companyId),
              inArray(issues.id, issueIds),
              readCondition,
            ),
          )
      : [];
  const readableIssueMap = new Map(readableIssueRows.map((i) => [i.id, i]));

  const channelIds = Array.from(
    new Set([
      ...rows.map((r) => r.channelId).filter((id): id is string => Boolean(id)),
      ...readableIssueRows
        .map((i) => i.channelId)
        .filter((id): id is string => Boolean(id)),
    ]),
  );
  const channelRows =
    channelIds.length > 0
      ? await db
          .select()
          .from(channels)
          .where(inArray(channels.id, channelIds))
      : [];
  const channelMap = new Map(channelRows.map((c) => [c.id, c]));

  const visible: ScheduleView[] = [];
  for (const row of rows) {
    if (row.channelId) {
      const ch = channelMap.get(row.channelId);
      if (!ch) continue;
      if (!isChannelAllowedByScopes(actor, ch.path)) continue;
      if (!(await canAccessChannel(db, ch, actor))) continue;
    }
    if (row.issueId) {
      const targetIssue = readableIssueMap.get(row.issueId);
      if (!targetIssue) continue;
      if (targetIssue.channelId) {
        const issueChannel = channelMap.get(targetIssue.channelId);
        if (!issueChannel) continue;
        if (!isChannelAllowedByScopes(actor, issueChannel.path)) continue;
        if (!(await canAccessChannel(db, issueChannel, actor))) continue;
      } else if (!allowsUnchanneledScope(actor)) {
        continue;
      }
    }
    visible.push(serializeScheduleRow(row));
  }

  return visible;
}

export async function cancelSchedule(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  scheduleId: string,
  opts: { authActor?: AuthorizationActor } = {},
): Promise<{ cancelled: boolean }> {
  enforceHeadlessScopes(actor, { action: "schedules.cancel" });
  const effectiveAuthActor = opts.authActor ?? buildAuthActorFromHeadless(actor);

  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(scheduledBoardPosts)
      .where(
        and(
          eq(scheduledBoardPosts.id, scheduleId),
          eq(scheduledBoardPosts.companyId, companyId),
        ),
      );
    if (!row) {
      throw notFound("Schedule not found");
    }
    if (row.channelId) {
      const [ch] = await tx
        .select()
        .from(channels)
        .where(eq(channels.id, row.channelId));
      if (!ch) {
        throw notFound("Schedule not found");
      }
      await assertChannelAccess(tx, ch, actor);
    }
    if (row.issueId) {
      const readCondition = await issueReadSqlCondition(
        tx as unknown as Db,
        effectiveAuthActor,
      );
      const [readableIssue] = await tx
        .select({ id: issues.id, channelId: issues.channelId })
        .from(issues)
        .where(
          and(
            eq(issues.id, row.issueId),
            eq(issues.companyId, companyId),
            readCondition,
          ),
        )
        .limit(1);
      if (!readableIssue) {
        throw notFound("Schedule not found");
      }
      if (readableIssue.channelId) {
        const [ch] = await tx
          .select()
          .from(channels)
          .where(eq(channels.id, readableIssue.channelId))
          .limit(1);
        if (!ch) {
          throw notFound("Schedule not found");
        }
        await assertChannelAccess(tx, ch, actor);
      } else if (!allowsUnchanneledScope(actor)) {
        throw notFound("Schedule not found");
      }
    }

    await notifyDeliveryWork(tx, DELIVERY_QUEUES.scheduledBoardPosts, companyId);

    await tx
      .update(scheduledBoardPosts)
      .set({
        status: "cancelled",
        updatedAt: new Date(),
      })
      .where(eq(scheduledBoardPosts.id, row.id));

    await tx.insert(activityLog).values({
      companyId,
      actorType: actor.principalType === "agent" ? "agent" : "user",
      actorId:
        actor.principalType === "agent"
          ? actor.agentId ?? "unknown-agent"
          : actor.userId ?? "board",
      agentId: actor.agentId ?? null,
      responsibleUserId: actor.responsibleUserId ?? null,
      action: "schedule.cancelled",
      entityType: "scheduled_board_post",
      entityId: row.id,
      details: {
        target: row.target,
      },
    });
  });

  return { cancelled: true };
}

export interface ScheduledPostWakeup {
  companyId: string;
  issueId: string;
  assigneeAgentId: string;
  scheduleId: string;
  commentId: string;
  authorType: "agent" | "user" | "system";
  authorAgentId: string | null;
  authorUserId: string | null;
}

export function createScheduledBoardPostsWorker(
  db: Db,
  opts: {
    onWakeAssignee?: (wake: ScheduledPostWakeup) => Promise<void>;
  } = {},
) {
  const heartbeat = opts.onWakeAssignee ? null : heartbeatService(db);
  let cachedNextDueMs: number | null = null;

  async function refreshNextDueAt(): Promise<number | null> {
    const result = await db.execute<{ min_due: Date | string | null }>(sql`
      SELECT MIN(next_run_at) AS min_due
      FROM scheduled_board_posts
      WHERE status = 'scheduled'
    `);
    const raw = result[0]?.min_due ?? null;
    if (!raw) {
      cachedNextDueMs = null;
      return null;
    }
    const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
    cachedNextDueMs = Number.isFinite(ms) ? ms : null;
    return cachedNextDueMs;
  }

  async function runDueScheduledPosts(signal?: AbortSignal): Promise<number> {
    let totalExecuted = 0;
    const batchLimit = 25;

    while (!signal?.aborted) {
      const committed = await db.transaction(async (tx) => {
        const dueResult = await tx.execute<{ id: string }>(sql`
          SELECT id
          FROM scheduled_board_posts
          WHERE status = 'scheduled'
            AND next_run_at <= now()
          ORDER BY next_run_at ASC
          LIMIT ${batchLimit}
          FOR UPDATE OF scheduled_board_posts SKIP LOCKED
        `);

        const dueIds = Array.from(dueResult).map((r) => r.id);
        if (dueIds.length === 0) {
          return {
            executedCount: 0,
            events: [] as BoardEventView[],
            wakeups: [] as ScheduledPostWakeup[],
          };
        }

        const dueRows = await tx
          .select()
          .from(scheduledBoardPosts)
          .where(inArray(scheduledBoardPosts.id, dueIds))
          .orderBy(asc(scheduledBoardPosts.nextRunAt));

        const now = new Date();
        const events: BoardEventView[] = [];
        const wakeups: ScheduledPostWakeup[] = [];

        for (const row of dueRows) {
          const scheduleActor = row.authorAgentId
            ? {
                principalType: "agent" as const,
                userId: null,
                agentId: row.authorAgentId,
                agentName: row.authorProfile ?? null,
                actorProfile: row.authorProfile ?? null,
              }
            : row.authorUserId
              ? {
                  principalType: "user" as const,
                  userId: row.authorUserId,
                  agentId: null,
                  agentName: null,
                  actorProfile: row.authorProfile ?? null,
                }
              : {
                  principalType: "system" as const,
                  actorProfile: row.authorProfile ?? "scheduler",
                };

          if (row.issueId) {
            const [issue] = await tx
              .select()
              .from(issues)
              .where(
                and(
                  eq(issues.id, row.issueId),
                  eq(issues.companyId, row.companyId),
                ),
              );

            if (issue) {
              let channelPath: string | null = null;
              if (issue.channelId) {
                const [ch] = await tx
                  .select({ path: channels.path })
                  .from(channels)
                  .where(eq(channels.id, issue.channelId));
                channelPath = ch?.path ?? null;
              }

              const [comment] = await tx
                .insert(issueComments)
                .values({
                  companyId: row.companyId,
                  issueId: issue.id,
                  body: row.message,
                  kvLabels: row.kvLabels ?? {},
                  schemaBlocks: row.schemaBlocks ?? [],
                  authorType: row.authorAgentId
                    ? "agent"
                    : row.authorUserId
                      ? "user"
                      : "system",
                  authorAgentId: row.authorAgentId ?? null,
                  authorUserId: row.authorAgentId ? null : (row.authorUserId ?? null),
                  actorProfile: row.authorProfile ?? null,
                })
                .returning();

              events.push(
                await appendBoardEvent(tx, {
                  companyId: row.companyId,
                  type: "comment.posted",
                  channelId: issue.channelId,
                  channelPath,
                  issueId: issue.id,
                  identifier: issue.identifier ?? issue.id,
                  actor: scheduleActor,
                  payload: {
                    commentId: comment!.id,
                    body: comment!.body,
                    kvLabels: comment!.kvLabels ?? {},
                    blocks: comment!.schemaBlocks ?? [],
                    scheduleId: row.id,
                  },
                }),
              );

              if (
                !row.postOnly &&
                issue.assigneeAgentId &&
                issue.status !== "done" &&
                issue.status !== "cancelled"
              ) {
                wakeups.push({
                  companyId: row.companyId,
                  issueId: issue.id,
                  assigneeAgentId: issue.assigneeAgentId,
                  scheduleId: row.id,
                  commentId: comment!.id,
                  authorType: row.authorAgentId
                    ? "agent"
                    : row.authorUserId
                      ? "user"
                      : "system",
                  authorAgentId: row.authorAgentId ?? null,
                  authorUserId: row.authorAgentId ? null : (row.authorUserId ?? null),
                });
              }
            }
          } else if (row.channelId) {
            const [ch] = await tx
              .select()
              .from(channels)
              .where(eq(channels.id, row.channelId));

            if (ch) {
              const [maxRow] = await tx
                .select({
                  maxNum: sql<number>`coalesce(max(${issues.issueNumber}), 0)`,
                })
                .from(issues)
                .where(eq(issues.companyId, row.companyId));
              const currentMax = Number(maxRow?.maxNum ?? 0);

              const [company] = await tx
                .update(companies)
                .set({
                  issueCounter: sql`greatest(${companies.issueCounter}, ${currentMax}) + 1`,
                })
                .where(eq(companies.id, row.companyId))
                .returning({
                  issueCounter: companies.issueCounter,
                  issuePrefix: companies.issuePrefix,
                });

              const issueNumber = company!.issueCounter;
              const identifier = `${company!.issuePrefix}-${issueNumber}`;
              const { title, description } = splitMessageIntoTitleAndDescription(
                row.message,
              );
              const status = row.postOnly ? "backlog" : "todo";
              let issueVisibility: "open" | "private" =
                ch.visibility === "private" ? "private" : "open";
              if (ch.defaultProjectId && issueVisibility !== "private") {
                const [projRow] = await tx
                  .select({ visibility: projects.visibility })
                  .from(projects)
                  .where(
                    and(
                      eq(projects.id, ch.defaultProjectId),
                      eq(projects.companyId, row.companyId),
                    ),
                  )
                  .limit(1);
                if (projRow?.visibility === "private") {
                  issueVisibility = "private";
                }
              }
              const newIssueId = randomUUID();

              const [createdIssue] = await tx
                .insert(issues)
                .values({
                  id: newIssueId,
                  companyId: row.companyId,
                  channelId: ch.id,
                  projectId: ch.defaultProjectId ?? null,
                  visibility: issueVisibility,
                  privacyRootIssueId:
                    issueVisibility === "private" ? newIssueId : null,
                  title,
                  description,
                  status,
                  scope: "channel",
                  priority: "medium",
                  issueNumber,
                  identifier,
                  kvLabels: row.kvLabels ?? {},
                  schemaBlocks: row.schemaBlocks ?? [],
                  createdByAgentId: row.authorAgentId ?? null,
                  createdByUserId: row.authorAgentId
                    ? null
                    : (row.authorUserId ?? null),
                  createdByProfile: row.authorProfile ?? null,
                  originKind: "scheduled_post",
                  originId: row.id,
                })
                .returning();

              await tx
                .update(channels)
                .set({ lastActivityAt: now, updatedAt: now })
                .where(eq(channels.id, ch.id));

              if (row.postOnly) {
                events.push(
                  await appendBoardEvent(tx, {
                    companyId: row.companyId,
                    type: "thread.posted",
                    channelId: ch.id,
                    channelPath: ch.path,
                    issueId: createdIssue!.id,
                    identifier,
                    actor: scheduleActor,
                    payload: {
                      title,
                      body: row.message,
                      kvLabels: row.kvLabels ?? {},
                      blocks: row.schemaBlocks ?? [],
                      scheduleId: row.id,
                    },
                  }),
                );
              } else {
                events.push(
                  await appendBoardEvent(tx, {
                    companyId: row.companyId,
                    type: "task.created",
                    channelId: ch.id,
                    channelPath: ch.path,
                    issueId: createdIssue!.id,
                    identifier,
                    actor: scheduleActor,
                    payload: {
                      title,
                      body: row.message,
                      kvLabels: row.kvLabels ?? {},
                      blocks: row.schemaBlocks ?? [],
                      scheduleId: row.id,
                    },
                  }),
                );
                events.push(
                  await appendBoardEvent(tx, {
                    companyId: row.companyId,
                    type: "task.ready",
                    channelId: ch.id,
                    channelPath: ch.path,
                    issueId: createdIssue!.id,
                    identifier,
                    actor: scheduleActor,
                    payload: {
                      kvLabels: row.kvLabels ?? {},
                      scheduleId: row.id,
                    },
                  }),
                );
              }
            }
          }

          const nextCount = (row.runCount ?? 0) + 1;
          if (row.intervalMs && row.intervalMs > 0) {
            const nextRun = new Date(now.getTime() + row.intervalMs);
            if (!row.untilAt || nextRun.getTime() <= row.untilAt.getTime()) {
              await tx
                .update(scheduledBoardPosts)
                .set({
                  lastRunAt: now,
                  runCount: nextCount,
                  nextRunAt: nextRun,
                  updatedAt: now,
                })
                .where(eq(scheduledBoardPosts.id, row.id));
            } else {
              await tx
                .update(scheduledBoardPosts)
                .set({
                  lastRunAt: now,
                  runCount: nextCount,
                  status: "completed",
                  updatedAt: now,
                })
                .where(eq(scheduledBoardPosts.id, row.id));
            }
          } else {
            await tx
              .update(scheduledBoardPosts)
              .set({
                lastRunAt: now,
                runCount: nextCount,
                status: "completed",
                updatedAt: now,
              })
              .where(eq(scheduledBoardPosts.id, row.id));
          }
        }

        return { executedCount: dueRows.length, events, wakeups };
      });

      for (const ev of committed.events) {
        publishCommittedBoardEvent(ev);
      }

      for (const wake of committed.wakeups) {
        try {
          if (opts.onWakeAssignee) {
            await opts.onWakeAssignee(wake);
          } else if (heartbeat) {
            await heartbeat.wakeup(wake.assigneeAgentId, {
              source: "automation",
              triggerDetail: "system",
              reason: "scheduled_monitor",
              payload: {
                issueId: wake.issueId,
                scheduleId: wake.scheduleId,
                commentId: wake.commentId,
                mutation: "schedule",
              },
              idempotencyKey: `schedule:${wake.scheduleId}:${wake.commentId}`,
              requestedByActorType: wake.authorType,
              requestedByActorId:
                wake.authorType === "agent"
                  ? wake.authorAgentId ?? "unknown-agent"
                  : wake.authorType === "user"
                    ? wake.authorUserId ?? "board"
                    : "scheduler",
              contextSnapshot: {
                issueId: wake.issueId,
                taskId: wake.issueId,
                scheduleId: wake.scheduleId,
                wakeReason: "scheduled_monitor",
              },
            });
          }
        } catch (err) {
          logger.warn(
            { err, scheduleId: wake.scheduleId, issueId: wake.issueId },
            "Failed to wake assignee for scheduled issue monitor",
          );
        }
      }

      totalExecuted += committed.executedCount;
      if (committed.executedCount < batchLimit) break;
    }

    await refreshNextDueAt();
    return totalExecuted;
  }

  return {
    runDueScheduledPosts,
    refreshNextDueAt,
    nextRunAt: () => cachedNextDueMs,
    deliveryTask: {
      retryMs: 5_000,
      coalesceMs: 50,
      pausePassiveMaintenance: true,
      run: async (signal: AbortSignal) => {
        await runDueScheduledPosts(signal);
      },
      hasPending: async (runAllowed = true) => {
        if (!runAllowed) return false;
        return cachedNextDueMs !== null && cachedNextDueMs <= Date.now();
      },
      nextRunAt: () => cachedNextDueMs,
      nextRunAtOnError: () => cachedNextDueMs,
    },
  };
}
