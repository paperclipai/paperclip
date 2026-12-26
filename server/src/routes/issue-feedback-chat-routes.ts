import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { isCloudSupportSession, supportSessionGoogleDataRestricted, withoutAgentErrorForSupportSession } from "../services/cloud-support-session.js";
import { createChatBootstrapTiming } from "../services/chat-bootstrap-timing.js";
import { getConversationByAgentRefWithReadState, listConversationsWithReadState, withConversationReadState } from "../services/agent-chat-read-state.js";
import { eq } from "drizzle-orm";
import { companies } from "@paperclipai/db";
import { feedbackTargetTypeSchema, feedbackTraceStatusSchema, feedbackVoteValueSchema } from "@paperclipai/shared";
import { logActivity } from "../services/index.js";
import { conflict, forbidden, HttpError, notFound } from "../errors.js";
import { assertAuthenticated, assertBoard, assertCompanyAccess, getAccessibleResource, hasCompanyAccess } from "./authz.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import type { accessService } from "../services/index.js";
import type { agentService } from "../services/index.js";
import type { feedbackService } from "../services/feedback.js";
import type { createIssueChatInboxHelpers } from "./issue-chat-inbox-helpers.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  access: ReturnType<typeof accessService>;
  actorCanAccessCompany: (...args: any[]) => any;
  actorCanReadCompanyScope: (...args: any[]) => Promise<any>;
  agentsSvc: ReturnType<typeof agentService>;
  db: Db;
  effectiveChatActor: (...args: any[]) => any;
  feedback: ReturnType<typeof feedbackService>;
  getIssueReadAccessContext: (...args: any[]) => any;
  parseBooleanQuery: (...args: any[]) => any;
  parseDateQuery: (...args: any[]) => any;
  readChatBootstrapPayload: ReturnType<typeof createIssueChatInboxHelpers>["readChatBootstrapPayload"];
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueFeedbackChatRoutes(ctx: Ctx) {
  const { access, actorCanAccessCompany, actorCanReadCompanyScope, agentsSvc, db, effectiveChatActor, feedback, getIssueReadAccessContext, parseBooleanQuery, parseDateQuery, readChatBootstrapPayload, svc } = ctx;
  const router = ctx.router;
  router.get("/issues/:id/feedback-votes", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (req.actor.type !== "board") {
      res
        .status(403)
        .json({ error: "Only users can view feedback votes" });
      return;
    }

    const votes = await feedback.listIssueVotesForUser(
      id,
      req.actor.userId ?? "local-board",
    );
    res.json(votes);
  });

  router.get("/issues/:id/feedback-traces", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (req.actor.type !== "board") {
      res
        .status(403)
        .json({ error: "Only users can view feedback traces" });
      return;
    }

    const targetTypeRaw =
      typeof req.query.targetType === "string"
        ? req.query.targetType
        : undefined;
    const voteRaw =
      typeof req.query.vote === "string" ? req.query.vote : undefined;
    const statusRaw =
      typeof req.query.status === "string" ? req.query.status : undefined;
    const targetType = targetTypeRaw
      ? feedbackTargetTypeSchema.parse(targetTypeRaw)
      : undefined;
    const vote = voteRaw ? feedbackVoteValueSchema.parse(voteRaw) : undefined;
    const status = statusRaw
      ? feedbackTraceStatusSchema.parse(statusRaw)
      : undefined;

    const traces = await feedback.listFeedbackTraces({
      companyId: issue.companyId,
      issueId: issue.id,
      targetType,
      vote,
      status,
      from: parseDateQuery(req.query.from, "from"),
      to: parseDateQuery(req.query.to, "to"),
      sharedOnly: parseBooleanQuery(req.query.sharedOnly),
      includePayload: parseBooleanQuery(req.query.includePayload) && !isCloudSupportSession(req.actor),
    });
    res.json(traces);
  });

  router.get("/feedback-traces/:traceId", async (req, res) => {
    const traceId = req.params.traceId as string;
    if (req.actor.type !== "board") {
      res
        .status(403)
        .json({ error: "Only users can view feedback traces" });
      return;
    }
    // The payload packages the transcript of a run.
    const includePayload =
      !isCloudSupportSession(req.actor) &&
      (parseBooleanQuery(req.query.includePayload) ||
        req.query.includePayload === undefined);
    const trace = await feedback.getFeedbackTraceById(traceId, includePayload);
    if (!trace || !actorCanAccessCompany(req, trace.companyId)) {
      res.status(404).json({ error: "Feedback trace not found" });
      return;
    }
    res.json(trace);
  });

  router.get("/feedback-traces/:traceId/bundle", async (req, res) => {
    const traceId = req.params.traceId as string;
    if (req.actor.type !== "board") {
      res
        .status(403)
        .json({ error: "Only users can view feedback trace bundles" });
      return;
    }
    const bundle = await feedback.getFeedbackTraceBundle(traceId);
    if (!bundle || !actorCanAccessCompany(req, bundle.companyId)) {
      res.status(404).json({ error: "Feedback trace not found" });
      return;
    }
    if (isCloudSupportSession(req.actor)) throw supportSessionGoogleDataRestricted();
    res.json(bundle);
  });


  router.get("/companies/:companyId/chats", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("User access required");
    const [canReadCompany, readCondition] = await Promise.all([
      actorCanReadCompanyScope(req, companyId),
      issueReadSqlCondition(db, effectiveChatActor(req)),
    ]);
    if (!canReadCompany) {
      res.json([]);
      return;
    }
    res.json(
      await listConversationsWithReadState(db, {
        companyId,
        userId: req.actor.userId,
        readCondition,
      }),
    );
  });

  /**
   * Read-only early bootstrap for a hard load of `/:companyPrefix/chats/:agentRef`.
   * Resolves the company by URL prefix, the agent, the user's conversation issue
   * (if any), and its chat-bootstrap payload in one round trip so the page does
   * not wait on a serial companies -> agents/session -> chat -> chat-bootstrap
   * waterfall.
   */
  router.get("/companies/by-prefix/:companyPrefix/chats/:agentRef/bootstrap", async (req, res) => {
    const timing = createChatBootstrapTiming({ "chat_bootstrap.kind": "prefix_chat" });
    await timing.run(async () => {
      assertAuthenticated(req);
      assertBoard(req);
      if (!req.actor.userId) throw new HttpError(401, "A signed-in user is required");
      if (Object.keys(req.query).length > 0) {
        res.status(400).json({ error: "The chat bootstrap does not accept query parameters" });
        return;
      }
      const normalizedPrefix = String(req.params.companyPrefix ?? "").trim().toUpperCase();
      if (!normalizedPrefix || normalizedPrefix.length > 32) {
        res.status(404).json({ error: "Company not found" });
        return;
      }
      const [[company], readCondition] = await timing.time("company", () =>
        Promise.all([
          db
            .select({ id: companies.id })
            .from(companies)
            .where(eq(companies.issuePrefix, normalizedPrefix))
            .limit(1),
          issueReadSqlCondition(db, effectiveChatActor(req)),
        ]),
      );
      if (!company || !hasCompanyAccess(req, company.id)) {
        res.status(404).json({ error: "Company not found" });
        return;
      }
      assertCompanyAccess(req, company.id);
      const agentRef = String(req.params.agentRef ?? "");
      const [canReadCompany, agentReadDecision, resolved] = await timing.time("resolve", () =>
        Promise.all([
          actorCanReadCompanyScope(req, company.id),
          access.decide({
            actor: req.actor,
            action: "agent:read",
            resource: { type: "company", companyId: company.id },
          }),
          getConversationByAgentRefWithReadState(db, {
            companyId: company.id,
            userId: req.actor.userId!,
            agentRef,
            readCondition,
            includeIssueProjections: true,
          }),
        ]),
      );
      if (!agentReadDecision.allowed) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      if (resolved.status === "ambiguous") throw conflict("Agent reference is ambiguous");
      if (resolved.status === "not_found") throw notFound("Agent not found");
      const { agent: matchedAgent, conversation, projectedIssue, readable } = resolved;
      if (conversation && (!canReadCompany || !readable)) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      const [fullAgent, labeledIssue, bootstrapPayload] = await Promise.all([
        timing.time("agent", () =>
          typeof agentsSvc.getRestrictedById === "function"
            ? agentsSvc.getRestrictedById(matchedAgent.id)
            : agentsSvc.getById(matchedAgent.id),
        ),
        conversation && projectedIssue
          ? timing.time("labels", () => svc.enrichIssueWithLabels(projectedIssue))
          : Promise.resolve(null),
        conversation && projectedIssue
          ? readChatBootstrapPayload(req, projectedIssue, undefined, timing)
          : Promise.resolve(null),
      ]);
      if (!fullAgent || fullAgent.companyId !== company.id) {
        throw notFound("Agent not found");
      }
      const {
        harnessVerifiedDigest: _digest,
        harnessVerifiedAt: _verifiedAt,
        ...publicAgent
      } = withoutAgentErrorForSupportSession(req.actor, fullAgent) as Record<string, unknown>;
      const restrictedAgent = {
        ...publicAgent,
        adapterConfig: {},
        runtimeConfig: {},
      };
      const bootstrap =
        conversation && bootstrapPayload && labeledIssue
          ? {
              ref: conversation.id,
              ...bootstrapPayload,
              issue: {
                ...bootstrapPayload.issue,
                kvLabels: labeledIssue.kvLabels,
                labels: labeledIssue.labels,
                labelIds: labeledIssue.labelIds,
                watchdog: labeledIssue.watchdog,
              },
            }
          : null;
      timing.setAttributes({
        "chat_bootstrap.has_conversation": Boolean(conversation),
        "chat_bootstrap.is_conversation": Boolean(conversation),
        ...(bootstrap
          ? {
              "chat_bootstrap.comment_count": bootstrap.recentComments.comments.length,
              "chat_bootstrap.activity_count": bootstrap.recentActivity.length,
              "chat_bootstrap.run_count": bootstrap.recentRuns.length,
            }
          : {}),
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Server-Timing", timing.header());
      res.json({
        companyId: company.id,
        userId: req.actor.userId,
        agentRef,
        agent: restrictedAgent,
        chat: conversation,
        bootstrap,
      });
    });
  });

  for (const method of ["get", "post"] as const) {
    router[method]("/companies/:companyId/chats/:agentRef", async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("User access required");
      const [canReadCompany, readCondition] = await Promise.all([
        actorCanReadCompanyScope(req, companyId),
        issueReadSqlCondition(db, effectiveChatActor(req)),
      ]);
      const resolved = await getConversationByAgentRefWithReadState(db, {
        companyId,
        userId: req.actor.userId,
        agentRef: req.params.agentRef as string,
        readCondition,
      });
      if (resolved.status === "ambiguous") throw conflict("Agent reference is ambiguous");
      if (resolved.status === "not_found") throw notFound("Agent not found");
      const { agent, conversation, readable } = resolved;
      if (conversation && (!canReadCompany || !readable)) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      if (conversation || method === "get") {
        res.json(conversation);
        return;
      }
      const issue = await svc.create(companyId, {
        title: `Chat with ${agent.name}`, generateConversationTitle: true, assigneeAgentId: agent.id,
        conversationAgentId: agent.id, conversationUserId: req.actor.userId,
        conversationState: "waiting", status: "in_review", createdByUserId: req.actor.userId,
      });
      await logActivity(db, { companyId, actorType: "user", actorId: req.actor.userId,
        action: "issue.conversation_opened", entityType: "issue", entityId: issue.id,
        details: { agentId: agent.id } });
      res.json((await withConversationReadState(db, companyId, req.actor.userId, [issue]))[0]);
    });
  }
}
