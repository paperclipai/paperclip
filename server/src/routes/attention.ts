import { attentionRunHistory } from "../services/attention-provider-limits.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  ATTENTION_SOURCE_KINDS,
  DECISION_HISTORY_SCOPES,
  attentionCloseSchema,
  attentionTransferSchema,
  type AttentionCloseResult,
  type AttentionFeedView,
  type AttentionSortMode,
  type AttentionSourceKind,
  type AttentionTransferResult,
} from "@paperclipai/shared";
import { attentionService, invalidateAttentionSummaryCache } from "../services/attention.js";
import { createAttentionHistoryTiming, createAttentionReadTiming } from "../services/attention-read-timing.js";
import { createCompanySearchRateLimiter } from "../services/company-search-rate-limit.js";
import {
  attentionHandledDetails,
  attentionHandledFor,
  attentionReceiptService,
  type AttentionHandledSourceKind,
} from "../services/attention-receipts.js";
import { parseMentionSourceId } from "../services/decision-queues.js";
import { decisionHistoryService } from "../services/decision-history.js";
import { decisionPrioritizationService } from "../services/decision-prioritization.js";
import { decisionService, type DecisionServiceOptions } from "../services/decisions.js";
import { createDecisionWakeOriginAgent } from "../services/decision-wakeup.js";
import { heartbeatService } from "../services/heartbeat.js";
import { logActivity } from "../services/activity-log.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { validate } from "../middleware/validate.js";
import { z } from "zod";
import { badRequest, HttpError } from "../errors.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import { resolveUserInboxReadContext } from "./user-inbox-read-authz.js";
import { cancelApprovalAndNotify } from "./approvals.js";
import { withdrawIssueThreadInteractionAndNotify } from "./issues.js";

const ATTENTION_FEED_VIEWS: readonly AttentionFeedView[] = ["mine", "unassigned", "company", "archived", "all", "waiting"];

function optionalQueryString(value: unknown, field: string) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw badRequest(`${field} must be a non-empty string`);
  return value.trim();
}

export function attentionRoutes(
  db: Db,
  options: { pluginWorkerManager?: PluginWorkerManager; decisionServiceOptions?: DecisionServiceOptions } = {},
) {
  const router = Router();
  const svc = attentionService(db);
  const prioritization = decisionPrioritizationService(db);
  const recordBehaviorSafe = (input: Parameters<typeof prioritization.recordBehaviorForCard>[0]) => {
    void prioritization.recordBehaviorForCard(input).catch(() => {
      // Implicit learning signals must never break user decision actions.
    });
  };
  const runHistoryRateLimiter = createCompanySearchRateLimiter();
  const heartbeat = heartbeatService(db, { pluginWorkerManager: options.pluginWorkerManager });
  const decisions = decisionService(db, options.decisionServiceOptions ?? {
    wakeOriginAgent: createDecisionWakeOriginAgent(heartbeat.wakeup),
  });

  /** Board user on a company card route; returns the source the path names. */
  function cardRequest(req: Request) {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    const userId = req.actor.userId;
    const sourceKind = req.params.sourceKind as string;
    if (!(ATTENTION_SOURCE_KINDS as readonly string[]).includes(sourceKind)) {
      throw badRequest(`sourceKind must be one of ${ATTENTION_SOURCE_KINDS.join(", ")}`);
    }
    const sourceId = req.params.sourceId as string;
    const sourceIdValid = sourceKind === "mention"
      ? (() => {
          const parsed = parseMentionSourceId(sourceId);
          return parsed !== null && z.string().uuid().safeParse(parsed.commentId).success;
        })()
      : z.string().uuid().safeParse(sourceId).success;
    if (!sourceIdValid) throw badRequest("sourceId must be a UUID");
    return { companyId, userId, sourceKind: sourceKind as AttentionSourceKind, sourceId };
  }

  router.get("/companies/:companyId/attention/summary", async (req, res) => {
    const companyId = req.params.companyId as string;
    const requestedUserId = optionalQueryString(req.query.userId, "userId");
    const ctx = await resolveUserInboxReadContext(db, req, companyId, { requestedUserId });
    const timing = createAttentionReadTiming();
    const excludeSources: readonly AttentionSourceKind[] | undefined = ctx.canReadJoinRequests ? undefined : ["join_request"];
    const summary = await svc.summary(companyId, { userId: ctx.userId, actor: req.actor, excludeSources, timing });
    res.setHeader("Server-Timing", timing.header());
    res.json(summary);
  });

  router.get("/companies/:companyId/attention/tasks", async (req, res) => {
    const companyId = req.params.companyId as string;
    const requestedUserId = optionalQueryString(req.query.userId, "userId");
    const ctx = await resolveUserInboxReadContext(db, req, companyId, { requestedUserId });
    const timing = createAttentionReadTiming();
    const excludeSources: readonly AttentionSourceKind[] | undefined = ctx.canReadJoinRequests ? undefined : ["join_request"];
    const taskIndex = await svc.taskIndex(companyId, { userId: ctx.userId, actor: req.actor, excludeSources, timing });
    res.setHeader("Server-Timing", timing.header());
    res.json(taskIndex);
  });

  router.get("/companies/:companyId/attention/prioritization", async (req, res) => {
    const companyId = req.params.companyId as string;
    const requestedUserId = optionalQueryString(req.query.userId, "userId");
    const ctx = await resolveUserInboxReadContext(db, req, companyId, { requestedUserId });
    res.json(
      await prioritization.getUserProfile(companyId, ctx.userId, {
        actor: req.actor,
        canReadJoinRequests: ctx.canReadJoinRequests,
      }),
    );
  });

  router.get("/companies/:companyId/attention/run-history", async (req, res) => {
    const companyId = req.params.companyId as string;
    const requestedUserId = optionalQueryString(req.query.userId, "userId");
    const ctx = await resolveUserInboxReadContext(db, req, companyId, { requestedUserId });
    const { userId: _ignoredUserId, ...cursorQuery } = req.query;
    const cursor = z.object({ at: z.string().datetime(), id: z.string().uuid() }).strict();
    const before = Object.keys(cursorQuery).length ? cursor.safeParse(cursorQuery) : null;
    if (before && !before.success) throw badRequest("Invalid run history cursor");
    const rate = runHistoryRateLimiter.consume({
      companyId,
      actorType: ctx.isAgent ? "agent" : "board",
      actorId: ctx.isAgent ? (req.actor.agentId ?? ctx.userId) : ctx.userId,
    });
    res.setHeader("X-RateLimit-Limit", String(rate.limit));
    res.setHeader("X-RateLimit-Remaining", String(rate.remaining));
    if (!rate.allowed) {
      res.setHeader("Retry-After", String(rate.retryAfterSeconds));
      res.status(429).json({ error: "Run history rate limit exceeded", retryAfterSeconds: rate.retryAfterSeconds });
      return;
    }
    res.json(await attentionRunHistory(db, companyId, await issueReadSqlCondition(db, req.actor), before?.data, req.actor));
  });

  router.get("/companies/:companyId/attention/history", async (req, res) => {
    const companyId = req.params.companyId as string;
    const query = z.object({
      cursor: z.string().max(1000).optional(), limit: z.coerce.number().int().min(1).max(100).optional(),
      search: z.string().trim().max(200).optional(), outcome: z.string().max(40).optional(),
      agentId: z.string().uuid().optional(), projectId: z.string().uuid().optional(),
      sort: z.enum(["newest", "oldest"]).optional(), since: z.string().datetime().optional(),
      // "Handled for me" (PAP-749 plan §6).
      handledForMe: z.enum(["true", "false"]).optional(),
      // "Handled by me or for me", or everyone's history (PAP-768).
      scope: z.enum(DECISION_HISTORY_SCOPES).optional(),
      userId: z.string().trim().min(1).max(200).optional(),
    }).strict().safeParse(req.query);
    if (!query.success) throw badRequest("Invalid decision history filters");
    const { handledForMe, userId: requestedUserId, ...filters } = query.data;
    const ctx = await resolveUserInboxReadContext(db, req, companyId, { requestedUserId });
    const timing = createAttentionHistoryTiming();
    const history = await decisionHistoryService(db).list(companyId, {
      ...filters,
      handledForMe: handledForMe === "true",
      actor: req.actor,
      userId: ctx.userId,
      timing,
    });
    res.setHeader("Server-Timing", timing.header());
    res.json(history);
  });

  router.get("/companies/:companyId/attention", async (req, res) => {
    const companyId = req.params.companyId as string;
    const requestedUserId = optionalQueryString(req.query.userId, "userId");
    const ctx = await resolveUserInboxReadContext(db, req, companyId, { requestedUserId });

    const includeDismissed = req.query.includeDismissed === "true";
    const archived = req.query.archived === "true";
    const all = req.query.all === "true";
    const viewValue = optionalQueryString(req.query.view, "view");
    if (viewValue !== undefined && !ATTENTION_FEED_VIEWS.includes(viewValue as AttentionFeedView)) {
      throw badRequest(`view must be one of ${ATTENTION_FEED_VIEWS.join(", ")}`);
    }
    const view = viewValue as AttentionFeedView | undefined;
    const activitySince = optionalQueryString(req.query.activitySince, "activitySince");
    const activityUntil = optionalQueryString(req.query.activityUntil, "activityUntil");
    const queue = optionalQueryString(req.query.queue, "queue");
    const cursor = optionalQueryString(req.query.cursor, "cursor");
    const sortValue = optionalQueryString(req.query.sort, "sort");
    if (sortValue !== undefined && sortValue !== "activity" && sortValue !== "decide" && sortValue !== "priority") {
      throw badRequest("sort must be 'activity', 'decide', or 'priority'");
    }
    const limitValue = optionalQueryString(req.query.limit, "limit");
    const limit = limitValue === undefined ? undefined : Number(limitValue);
    if (limit !== undefined && !Number.isInteger(limit)) throw badRequest("limit must be an integer");
    const timing = createAttentionReadTiming();
    const userId = ctx.userId;
    const excludeSources: readonly AttentionSourceKind[] | undefined = ctx.canReadJoinRequests ? undefined : ["join_request"];
    const feed = await timing.run(
      { "attention.read.mode": "feed", "attention.read.all": all },
      async () => {
        const feedPromise = svc.list(companyId, {
          userId,
          includeDismissed,
          actor: req.actor,
          archived,
          view,
          all,
          allowUnscopedAll: all,
          excludeSources,
          activitySince,
          activityUntil,
          queue,
          cursor,
          sort: sortValue as AttentionSortMode | undefined,
          limit,
          timing,
        });
        // Receipts sit at the top of For you only; load them in parallel with
        // the feed inside the same `attention.read` root span so they stay off
        // the critical path while folding cleanly under `attention.read`.
        const receiptsPromise = view === "mine"
          ? timing.time("receipts", () => attentionReceiptService(db).list(companyId, { userId, actor: req.actor }))
          : Promise.resolve(undefined);
        const [result, receipts] = await Promise.all([feedPromise, receiptsPromise]);
        if (receipts !== undefined) {
          result.receipts = receipts;
        }
        return result;
      },
    );
    res.setHeader("Server-Timing", timing.header());
    res.json(feed);
  });

  // Reset the requesting user's learned /decisions priority profile and cached
  // Jev scores. Board users only, scoped to this company + user.
  router.post("/companies/:companyId/attention/prioritization/reset", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    const userId = req.actor.userId;
    if (!userId) {
      res.status(403).json({ error: "User context required" });
      return;
    }
    await prioritization.resetUserProfile(companyId, userId);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "attention.prioritization_reset",
      entityType: "company",
      entityId: companyId,
      details: { userId },
    });
    res.json({ ok: true });
  });

  // Claim an Unassigned card (PAP-749 plan §1, Rule 3): the claimer becomes the
  // addressee, so the card leaves every other person's pool. Board users only;
  // it changes where the card shows, never who may answer it.
  router.post("/companies/:companyId/attention/:sourceKind/:sourceId/claim", async (req, res) => {
    const { companyId, userId, sourceKind, sourceId } = cardRequest(req);
    if (!userId) {
      res.status(403).json({ error: "User context required" });
      return;
    }

    const claim = await svc.claim(companyId, { sourceKind, sourceId, userId, actor: req.actor });
    invalidateAttentionSummaryCache(db, companyId);
    if (!claim.alreadyClaimed) {
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "attention.claimed",
        entityType: "issue",
        entityId: claim.issueId,
        issueId: claim.issueId,
        details: {
          sourceKind: claim.sourceKind,
          sourceId: claim.sourceId,
          interactionId: claim.sourceId,
          claimedByUserId: claim.claimedByUserId,
          previousAddresseeAgentId: claim.previousAddresseeAgentId,
        },
      });
      recordBehaviorSafe({
        companyId,
        userId,
        sourceKind: claim.sourceKind,
        sourceId: claim.sourceId,
        action: "claimed",
      });
    }
    res.json({
      sourceKind: claim.sourceKind,
      sourceId: claim.sourceId,
      claimedByUserId: claim.claimedByUserId,
      alreadyClaimed: claim.alreadyClaimed,
    });
  });

  // One Close… menu for every card (PAP-749 plan §2, Rule 6). Withdraw runs
  // the source owner's own withdraw or cancel, which writes its own activity
  // and tells the agent; archive and snooze hide the card for this person
  // only. Every close writes one `attention.closed` entry. Board users only.
  router.post(
    "/companies/:companyId/attention/:sourceKind/:sourceId/close",
    validate(attentionCloseSchema),
    async (req, res) => {
      const { companyId, userId, sourceKind, sourceId } = cardRequest(req);
      if (!userId) {
        res.status(403).json({ error: "User context required" });
        return;
      }
      const body = req.body as { mode: "withdraw" | "archive" | "snooze"; reason?: string | null; until?: string | null; fingerprint?: string | null };
      const reason = body.reason?.trim() || null;
      let issueId: string | null;
      let until: string | null = null;
      let details: Record<string, unknown> = {};

      if (body.mode === "withdraw") {
        const target = await svc.withdrawTarget(companyId, { sourceKind, sourceId, actor: req.actor });
        issueId = target.issueId;
        // Who the card was for, read before the withdraw closes it, so that
        // person gets "Withdrawn by @x" (PAP-749 plan §6, Rule 12).
        const handledFor = await attentionHandledFor(
          db, companyId, { sourceKind: target.sourceKind as AttentionHandledSourceKind, sourceId }, userId,
        );
        details = attentionHandledDetails(handledFor, "withdrawn", { reason });
        // A different person may answer between the check and the write. The
        // first answer wins; the second person gets "Already answered by @x".
        try {
          if (target.sourceKind === "issue_thread_interaction") {
            await withdrawIssueThreadInteractionAndNotify({
              db,
              heartbeat,
              issue: target.issue,
              interactionId: sourceId,
              body: { reason: reason ?? undefined },
              actor: getActorInfo(req),
              allowClosedIssueForHuman: true,
              handledFor,
            });
          } else if (target.sourceKind === "approval") {
            await cancelApprovalAndNotify({ db, heartbeat, approvalId: sourceId, userId, reason, handledFor });
          } else {
            await decisions.cancel(sourceId, { actorType: "user", actorId: userId }, {
              reason,
              activityDetails: attentionHandledDetails(handledFor, "withdrawn", { reason }),
            });
          }
        } catch (error) {
          if (error instanceof HttpError && error.status === 409) {
            throw (await svc.alreadyClosedError(companyId, { sourceKind, sourceId, actor: req.actor })) ?? error;
          }
          throw error;
        }
      } else {
        const hidden = await svc.hideForUser(companyId, {
          sourceKind,
          sourceId,
          userId,
          actor: req.actor,
          mode: body.mode,
          until: body.until,
          fingerprint: body.fingerprint,
        });
        issueId = hidden.issueId;
        until = hidden.until;
        details = { itemKey: hidden.itemKey, fingerprint: hidden.fingerprint };
      }

      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "attention.closed",
        entityType: issueId ? "issue" : "company",
        entityId: issueId ?? companyId,
        issueId,
        details: { sourceKind, sourceId, mode: body.mode, reason, until, closedByUserId: userId, ...details },
      });
      invalidateAttentionSummaryCache(db, companyId);
      if (body.mode === "archive" || body.mode === "snooze") {
        recordBehaviorSafe({
          companyId,
          userId,
          sourceKind,
          sourceId,
          action: body.mode === "archive" ? "archived" : "snoozed",
          fallbackTitle: reason,
        });
      }
      const result: AttentionCloseResult = { sourceKind, sourceId, mode: body.mode, closedByUserId: userId, issueId, until };
      res.json(result);
    },
  );

  // Transfer a card to a different person, "Route to @x" (PAP-749 plan §2,
  // Rule 6). The new owner becomes the addressee. Board users only.
  router.post(
    "/companies/:companyId/attention/:sourceKind/:sourceId/transfer",
    validate(attentionTransferSchema),
    async (req, res) => {
      const { companyId, userId, sourceKind, sourceId } = cardRequest(req);
      if (!userId) {
        res.status(403).json({ error: "User context required" });
        return;
      }
      const body = req.body as { userId: string; reason?: string | null };
      // The person the card was for before the transfer gets "Transferred to
      // @y by @x" (PAP-749 plan §6, Rule 12).
      const handledFor = sourceKind === "issue_thread_interaction"
        ? await attentionHandledFor(db, companyId, { sourceKind, sourceId }, userId)
        : null;
      const transfer = await svc.transfer(companyId, { sourceKind, sourceId, toUserId: body.userId, actor: req.actor });
      invalidateAttentionSummaryCache(db, companyId);
      if (!transfer.alreadyTransferred) {
        const reason = body.reason?.trim() || null;
        const actor = getActorInfo(req);
        await logActivity(db, {
          companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          action: "attention.transferred",
          entityType: "issue",
          entityId: transfer.issueId,
          issueId: transfer.issueId,
          details: {
            sourceKind: transfer.sourceKind,
            sourceId: transfer.sourceId,
            interactionId: transfer.sourceId,
            transferredToUserId: transfer.transferredToUserId,
            transferredByUserId: userId,
            previousAddresseeUserId: transfer.previousAddresseeUserId,
            previousAddresseeAgentId: transfer.previousAddresseeAgentId,
            reason,
            // No receipt when the card goes back to the same person.
            ...(handledFor?.userId === transfer.transferredToUserId
              ? {}
              : attentionHandledDetails(handledFor, "transferred", { reason, transferredToUserId: transfer.transferredToUserId })),
          },
        });
        recordBehaviorSafe({
          companyId,
          userId,
          sourceKind: transfer.sourceKind,
          sourceId: transfer.sourceId,
          action: "transferred",
          fallbackTitle: reason,
        });
      }
      const result: AttentionTransferResult = {
        sourceKind: transfer.sourceKind,
        sourceId: transfer.sourceId,
        transferredToUserId: transfer.transferredToUserId,
        previousAddresseeUserId: transfer.previousAddresseeUserId,
        alreadyTransferred: transfer.alreadyTransferred,
      };
      res.json(result);
    },
  );

  return router;
}
