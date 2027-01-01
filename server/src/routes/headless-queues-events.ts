import { Router, type Request, type Response } from "express";
import { type Db } from "@paperclipai/db";
import {
  parseDurationMs,
  type BoardEventType,
  type BoardEventView,
  type DeploymentMode,
} from "@paperclipai/shared";
import { assertNotSupportSession } from "../services/cloud-support-session.js";
import { badRequest, forbidden, notFound, unauthorized } from "../errors.js";
import { authorizationDeniedDetails, authorizationService } from "../services/authorization.js";
import { heartbeatService } from "../services/heartbeat.js";
import {
  assertCanonicalIssueAccess,
  assertIssueChannelScopeAccess,
  resolveHeadlessActor,
  resolveHeadlessIssueReadCondition,
  resolveIssueByIdOrIdentifier,
  subscribeCompanyBoardEvents,
  type HeadlessActorContext,
} from "../services/headless-common.js";
import {
  claimTask,
  completeTaskClaim,
  failTaskClaim,
  releaseTaskClaim,
  renewTaskClaim,
} from "../services/headless-task-queue.js";
import {
  assignTask,
  cancelTask,
  handoffTask,
  reopenTask,
} from "../services/headless-task-workflows.js";
import {
  listTaskDependencies,
  mutateTaskDependencies,
} from "../services/headless-task-dependencies.js";
import {
  dispatchManagedChannelPoolBestEffort,
  dispatchManagedChannelPoolsForCompletedIssueBestEffort,
} from "../services/headless-channel-admin.js";
import {
  approveOnIssue,
  cancelSchedule,
  confirmOnIssue,
  createSchedule,
  filterBoardEventsBatchForSubscriber,
  getCurrentCompanyMaxEventSeq,
  listSchedules,
  parseBoardEventFilters,
  queryBoardEventsAfter,
  rejectOnIssue,
  askOnIssue,
  waitForBoardEvent,
  type BoardEventFilterInput,
} from "../services/headless-events-schedules-interactions.js";

function toCommaSplitStrings(value: unknown): string[] {
  if (typeof value === "string") {
    return value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value
      .flatMap((v) => (typeof v === "string" ? v.split(",") : []))
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function toStringList(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

function parseEventQuery(
  req: Request,
  fallbackAfter?: string,
): BoardEventFilterInput {
  const channel =
    typeof req.query.channel === "string" ? req.query.channel : undefined;
  const issueId =
    typeof req.query.issueId === "string" ? req.query.issueId : undefined;
  const eventList = toCommaSplitStrings(req.query.event) as BoardEventType[];
  const labelList = toStringList(req.query.label);
  const mentions =
    typeof req.query.mentions === "string" ? req.query.mentions : undefined;
  const schema =
    typeof req.query.schema === "string" ? req.query.schema : undefined;
  const after =
    typeof req.query.after === "string" && req.query.after.trim() !== ""
      ? req.query.after.trim()
      : fallbackAfter?.trim() || undefined;

  return {
    ...(channel ? { channel } : {}),
    ...(issueId ? { issueId } : {}),
    ...(eventList.length > 0 ? { event: eventList } : {}),
    ...(labelList.length > 0 ? { label: labelList } : {}),
    ...(mentions ? { mentions } : {}),
    ...(schema ? { schema } : {}),
    ...(after ? { after } : {}),
  };
}

function parseOptionalTimeoutMs(req: Request): number | undefined {
  if (typeof req.query.timeoutMs === "string" && req.query.timeoutMs.trim() !== "") {
    const num = Number(req.query.timeoutMs);
    if (!Number.isFinite(num) || num < 0) {
      throw badRequest("Invalid timeoutMs query parameter");
    }
    return Math.floor(num);
  }
  if (typeof req.query.timeout === "string" && req.query.timeout.trim() !== "") {
    try {
      return parseDurationMs(req.query.timeout);
    } catch (err) {
      throw badRequest(
        err instanceof Error ? err.message : "Invalid timeout query parameter",
      );
    }
  }
  return undefined;
}

async function resolveIssueAndActor(
  db: Db,
  req: Request,
  idOrIdentifier: string,
  deploymentMode: DeploymentMode | undefined,
  requiredAction: string,
  canonicalAction: "issue:read" | "issue:comment" | "issue:mutate" = "issue:mutate",
): Promise<{ issue: Awaited<ReturnType<typeof resolveIssueByIdOrIdentifier>>; actor: HeadlessActorContext }> {
  if (!req.actor || req.actor.type === "none") {
    throw unauthorized("Authentication required");
  }

  const expectedCompanyId =
    req.actor.type === "agent" ? req.actor.companyId ?? undefined : undefined;
  const issue = await resolveIssueByIdOrIdentifier(
    db,
    idOrIdentifier,
    expectedCompanyId,
  );

  if (
    req.actor.type === "board" &&
    req.actor.source !== "local_implicit" &&
    !req.actor.isInstanceAdmin &&
    !(req.actor.companyIds ?? []).includes(issue.companyId)
  ) {
    throw notFound(`Issue '${idOrIdentifier}' not found`);
  }

  const actor = await resolveHeadlessActor(db, req, issue.companyId, {
    deploymentMode,
    requiredAction,
  });

  await assertCanonicalIssueAccess(db, req, issue, canonicalAction);
  await assertIssueChannelScopeAccess(db, issue, actor);

  return { issue, actor };
}

function formatSseFrame(ev: BoardEventView): string {
  return `id: ${ev.cursor}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
}

export function headlessQueuesEventsRoutes(
  db: Db,
  opts?: {
    deploymentMode?: DeploymentMode;
    heartbeat?: ReturnType<typeof heartbeatService>;
  },
) {
  const router = Router();
  const deploymentMode = opts?.deploymentMode;
  const heartbeat = opts?.heartbeat ?? heartbeatService(db);

  async function assertCanAssignTask(
    txOrDb: Db | Parameters<Parameters<Db["transaction"]>[0]>[0],
    req: Request,
    issue: Awaited<ReturnType<typeof resolveIssueByIdOrIdentifier>>,
    targetAssigneeAgentId?: string | null,
  ) {
    const effectiveAssigneeAgentId =
      targetAssigneeAgentId !== undefined ? targetAssigneeAgentId : issue.assigneeAgentId;
    const effectiveAssigneeUserId =
      targetAssigneeAgentId !== undefined ? null : issue.assigneeUserId;
    const decision = await authorizationService(txOrDb as unknown as Db).decide({
      actor: req.actor,
      action: "tasks:assign",
      resource: {
        type: "issue",
        companyId: issue.companyId,
        issueId: issue.id,
        projectId: issue.projectId,
        parentIssueId: issue.parentId,
        assigneeAgentId: effectiveAssigneeAgentId,
        assigneeUserId: effectiveAssigneeUserId,
      },
      scope: {
        issueId: issue.id,
        projectId: issue.projectId,
        parentIssueId: issue.parentId,
        assigneeAgentId: effectiveAssigneeAgentId,
        assigneeUserId: effectiveAssigneeUserId,
      },
    });
    if (!decision.allowed) {
      throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    }
  }

  const buildWakeHandler = () => async (wake: {
    companyId: string;
    issueId: string;
    assigneeAgentId: string;
    interactionId: string;
    interactionKind: string;
    interactionStatus: string;
    sourceCommentId: string | null;
    actor: HeadlessActorContext;
  }) => {
    await heartbeat.wakeup(wake.assigneeAgentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: {
        issueId: wake.issueId,
        interactionId: wake.interactionId,
        interactionKind: wake.interactionKind,
        interactionStatus: wake.interactionStatus,
        sourceCommentId: wake.sourceCommentId,
        mutation: "interaction",
      },
      idempotencyKey: `interaction:${wake.interactionId}:${wake.interactionStatus}`,
      requestedByActorType: wake.actor.principalType === "agent" ? "agent" : "user",
      requestedByActorId:
        wake.actor.principalType === "agent"
          ? wake.actor.agentId ?? "unknown-agent"
          : wake.actor.userId ?? "board",
      contextSnapshot: {
        issueId: wake.issueId,
        taskId: wake.issueId,
        interactionId: wake.interactionId,
        interactionKind: wake.interactionKind,
        interactionStatus: wake.interactionStatus,
        wakeReason: "issue_commented",
      },
    });
  };

  router.post("/companies/:companyId/tasks/claim", async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = await resolveHeadlessActor(db, req, companyId, {
      deploymentMode,
      requiredAction: "tasks.claim",
    });

    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) {
        ac.abort();
      }
    };
    res.on("close", onClose);

    try {
      const readCondition = await resolveHeadlessIssueReadCondition(db, req);
      const claimed = await claimTask(db, companyId, actor, req.body, ac.signal, {
        readCondition,
      });
      if (res.writableFinished || ac.signal.aborted) return;
      if (!claimed) {
        res.status(204).end();
        return;
      }
      res.json(claimed);
    } finally {
      res.off("close", onClose);
    }
  });

  router.post("/issues/:id/claim/renew", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "tasks.claim_renew",
    );
    const result = await renewTaskClaim(
      db,
      issue.id,
      actor,
      req.body,
      req.header("x-paperclip-claim-token") ?? undefined,
    );
    res.json(result);
  });

  router.post("/issues/:id/claim/release", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "tasks.claim_release",
    );
    const result = await releaseTaskClaim(
      db,
      issue.id,
      actor,
      req.body,
      req.header("x-paperclip-claim-token") ?? undefined,
    );
    if (issue.channelId) {
      await dispatchManagedChannelPoolBestEffort(db, issue.companyId, issue.channelId, {
        heartbeat,
        actor,
      });
    }
    res.json(result);
  });

  router.post("/issues/:id/claim/complete", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "tasks.complete",
    );
    const result = await completeTaskClaim(
      db,
      issue.id,
      actor,
      req.body,
      req.header("x-paperclip-claim-token") ?? undefined,
    );
    await dispatchManagedChannelPoolsForCompletedIssueBestEffort(
      db,
      issue.companyId,
      result.id,
      result.channelId,
      { heartbeat, actor },
    );
    res.json(result);
  });

  router.post("/issues/:id/claim/fail", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "tasks.fail",
    );
    const result = await failTaskClaim(
      db,
      issue.id,
      actor,
      req.body,
      req.header("x-paperclip-claim-token") ?? undefined,
    );
    res.json(result);
  });

  router.post("/issues/:id/assign", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "tasks.assign",
    );
    const result = await assignTask(db, issue.id, actor, req.body, {
      heartbeat,
      authorizeTargetAssignee: (tx, targetAgentId) =>
        assertCanAssignTask(tx, req, issue, targetAgentId),
    });
    res.json(result);
  });

  router.post("/issues/:id/handoff", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "tasks.handoff",
    );
    const result = await handoffTask(
      db,
      issue.id,
      actor,
      req.body,
      req.header("x-paperclip-claim-token") ?? undefined,
      {
        heartbeat,
        authorizeTargetAssignee: (tx, targetAgentId) =>
          assertCanAssignTask(tx, req, issue, targetAgentId),
      },
    );
    res.json(result);
  });

  router.post("/issues/:id/cancel", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "tasks.cancel",
    );
    const result = await cancelTask(
      db,
      issue.id,
      actor,
      req.actor,
      req.body,
      req.header("x-paperclip-claim-token") ?? undefined,
    );
    if (result.channelId) {
      await dispatchManagedChannelPoolBestEffort(db, issue.companyId, result.channelId, {
        heartbeat,
        actor,
      });
    }
    res.json(result);
  });

  router.post("/issues/:id/reopen", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "tasks.reopen",
    );
    if (issue.status === "done" || issue.status === "cancelled") {
      await assertCanAssignTask(db, req, issue);
    }
    const result = await reopenTask(db, issue.id, actor, req.body, {
      heartbeat,
    });
    res.json(result);
  });

  router.get("/issues/:id/dependencies", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "read",
      "issue:read",
    );
    const result = await listTaskDependencies(db, issue.id, actor);
    res.json(result);
  });

  router.post("/issues/:id/dependencies", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "tasks.dependencies",
    );
    const result = await mutateTaskDependencies(
      db,
      issue.id,
      actor,
      req.body,
      req.header("x-paperclip-claim-token") ?? undefined,
    );
    res.json(result);
  });

  router.post("/issues/:id/ask", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "interactions.create",
    );
    const result = await askOnIssue(
      db,
      issue.id,
      actor,
      req.body,
      req.header("x-paperclip-claim-token") ?? undefined,
    );
    res.json(result);
  });

  router.post("/issues/:id/confirm", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "interactions.create",
    );
    const result = await confirmOnIssue(
      db,
      issue.id,
      actor,
      req.body,
      req.header("x-paperclip-claim-token") ?? undefined,
    );
    res.json(result);
  });

  router.post("/issues/:id/approve", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "interactions.resolve",
    );
    const result = await approveOnIssue(db, issue.id, actor, req.body, {
      onWakeAssignee: buildWakeHandler(),
    });
    res.json(result);
  });

  router.post("/issues/:id/reject", async (req, res) => {
    const { issue, actor } = await resolveIssueAndActor(
      db,
      req,
      req.params.id as string,
      deploymentMode,
      "interactions.resolve",
    );
    const result = await rejectOnIssue(db, issue.id, actor, req.body, {
      onWakeAssignee: buildWakeHandler(),
    });
    res.json(result);
  });

  router.post("/companies/:companyId/schedules", async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = await resolveHeadlessActor(db, req, companyId, {
      deploymentMode,
      requiredAction: "schedules.create",
    });
    const schedule = await createSchedule(db, companyId, actor, req.body, {
      authActor: req.actor,
    });
    res.status(201).json(schedule);
  });

  router.get("/companies/:companyId/schedules", async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = await resolveHeadlessActor(db, req, companyId, {
      deploymentMode,
      requiredAction: "schedules.read",
    });
    const target =
      typeof req.query.target === "string" ? req.query.target : undefined;
    const items = await listSchedules(db, companyId, actor, { target }, {
      authActor: req.actor,
    });
    res.json({ items });
  });

  router.delete("/companies/:companyId/schedules/:id", async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = await resolveHeadlessActor(db, req, companyId, {
      deploymentMode,
      requiredAction: "schedules.cancel",
    });
    const result = await cancelSchedule(
      db,
      companyId,
      actor,
      req.params.id as string,
      { authActor: req.actor },
    );
    res.json(result);
  });

  router.get("/companies/:companyId/events/wait", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertNotSupportSession(req.actor);
    const actor = await resolveHeadlessActor(db, req, companyId, {
      deploymentMode,
      requiredAction: "events.read",
    });
    const filters = parseEventQuery(req);
    const timeoutMs = parseOptionalTimeoutMs(req);

    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) {
        ac.abort();
      }
    };
    res.on("close", onClose);

    try {
      let resolvedCursor: string | undefined;
      const event = await waitForBoardEvent(db, companyId, actor, filters, {
        timeoutMs,
        signal: ac.signal,
        authActor: req.actor,
        onResolvedCursor: (cursor) => {
          resolvedCursor = cursor;
        },
      });
      if (res.writableFinished || ac.signal.aborted) return;
      if (!event) {
        if (resolvedCursor) {
          res.setHeader("X-Paperclip-Cursor", resolvedCursor);
        }
        res.status(204).end();
        return;
      }
      res.json(event);
    } finally {
      res.off("close", onClose);
    }
  });

  router.get("/companies/:companyId/events/stream", async (req, res: Response) => {
    const companyId = req.params.companyId as string;
    assertNotSupportSession(req.actor);
    const actor = await resolveHeadlessActor(db, req, companyId, {
      deploymentMode,
      requiredAction: "events.read",
    });
    const filters = parseEventQuery(
      req,
      req.header("last-event-id") ?? undefined,
    );
    const parsedFilters = parseBoardEventFilters(filters);

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    res.write(": connected\n\n");

    let closed = false;
    let replaying = true;
    let lastSentSeq = parsedFilters.afterSeq;
    const buffered: BoardEventView[] = [];
    const pendingLiveEvents: BoardEventView[] = [];
    let drainingLive = false;
    const drainLiveEvents = async () => {
      if (drainingLive || closed) return;
      drainingLive = true;
      try {
        while (!closed && pendingLiveEvents.length > 0) {
          const rawBatch = pendingLiveEvents.splice(0, 256);
          const unseenBatch = rawBatch.filter((ev) => ev.seq > lastSentSeq);
          if (unseenBatch.length === 0) continue;

          const matched = await filterBoardEventsBatchForSubscriber(
            db,
            companyId,
            actor,
            unseenBatch,
            parsedFilters,
            req.actor,
            undefined,
            pendingLiveEvents,
          );
          if (closed) break;

          const frames: string[] = [];
          for (const ev of matched) {
            if (ev.seq <= lastSentSeq) continue;
            lastSentSeq = ev.seq;
            frames.push(formatSseFrame(ev));
          }
          if (frames.length > 0 && !closed) {
            res.write(frames.join(""));
          }
        }
      } catch (err) {
        void err;
      } finally {
        drainingLive = false;
        if (!closed && pendingLiveEvents.length > 0) {
          void drainLiveEvents();
        }
      }
    };

    const unsubscribe = subscribeCompanyBoardEvents(companyId, (ev) => {
      if (closed) return;
      if (replaying) {
        buffered.push(ev);
        return;
      }
      pendingLiveEvents.push(ev);
      void drainLiveEvents();
    });

    const keepaliveTimer = setInterval(() => {
      if (!closed) {
        res.write(": keepalive\n\n");
      }
    }, 25_000);
    keepaliveTimer.unref?.();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepaliveTimer);
      unsubscribe();
      res.off("close", cleanup);
    };

    res.on("close", cleanup);

    try {
      if (parsedFilters.hasExplicitAfter) {
        const replayPageSize = 500;
        let replayCursorSeq = parsedFilters.afterSeq;
        while (!closed) {
          const missed = await queryBoardEventsAfter(
            db,
            companyId,
            actor,
            {
              ...parsedFilters,
              afterSeq: replayCursorSeq,
            },
            { limit: replayPageSize, authActor: req.actor },
          );
          for (const ev of missed) {
            if (closed) break;
            replayCursorSeq = Math.max(replayCursorSeq, ev.seq);
            if (ev.seq > lastSentSeq) {
              lastSentSeq = ev.seq;
              res.write(formatSseFrame(ev));
            }
          }
          if (missed.length < replayPageSize) break;
        }
      } else {
        const maxSeq = await getCurrentCompanyMaxEventSeq(db, companyId);
        parsedFilters.afterSeq = maxSeq;
        lastSentSeq = maxSeq;
      }
      if (!closed && buffered.length > 0) {
        buffered.sort((a, b) => a.seq - b.seq);
        pendingLiveEvents.push(...buffered);
      }
      replaying = false;

      if (!closed && pendingLiveEvents.length > 0) {
        await drainLiveEvents();
      }
    } catch {
      cleanup();
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return router;
}
