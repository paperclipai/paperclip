import { ISSUE_SUMMARIES_MAX_IDS, issueSummariesQuerySchema, type IssueSummary } from "@paperclipai/shared";
import { listIssueNavigationState, listIssueReadAuthzRows, listIssueSummaries } from "../services/issue-summaries.js";
import { listIssueStatusBlockerAttention } from "../services/issue-status-presentation.js";
import { createIssueSummariesTiming } from "../services/issue-list-timing.js";
import { companySearchExtractQuerySchema, companySearchQuerySchema } from "@paperclipai/shared";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import { issueReadSqlCondition, resolveBoardIssueReadShape, projectReadSqlCondition } from "../services/authorization.js";
import { companySearchRateLimitActor } from "./issue-interaction-wakes.js";
import type { Router } from "express";

export function registerIssueSearchRoutes(ctx: Record<string, any>) {
  const { access, actorCanReadCompanyScope, db, filterIssuesForActor, getSearchService, isTaskBridgeKeyActor, searchRateLimiter } = ctx as any;
  const router: Router = ctx.router;
  router.get("/issues", (_req, res) => {
    res.status(400).json({
      error:
        "Missing companyId in path. Use /api/companies/{companyId}/issues.",
    });
  });

  router.get("/companies/:companyId/search/extract", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const companyScopeDecision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (!companyScopeDecision.allowed) {
      res.status(403).json({
        error: "Company search is outside this actor's authorization boundary",
      });
      return;
    }
    const parsedQuery = companySearchExtractQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      res.status(400).json({
        error:
          parsedQuery.error.issues[0]?.message ??
          "Invalid extract search query",
      });
      return;
    }
    const rateLimit = searchRateLimiter.consume(
      companySearchRateLimitActor(req, companyId),
    );
    res.setHeader("X-RateLimit-Limit", String(rateLimit.limit));
    res.setHeader("X-RateLimit-Remaining", String(rateLimit.remaining));
    if (!rateLimit.allowed) {
      res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
      res.status(429).json({
        error: "Search rate limit exceeded",
        retryAfterSeconds: rateLimit.retryAfterSeconds,
      });
      return;
    }
    const result = await getSearchService().extract(companyId, parsedQuery.data, {
      issueReadCondition: await issueReadSqlCondition(db, req.actor),
    });
    res.json(result);
  });

  router.get("/companies/:companyId/search", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const companyScopeDecision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (!companyScopeDecision.allowed) {
      res.status(403).json({
        error: "Company search is outside this actor's authorization boundary",
      });
      return;
    }
    const parsedQuery = companySearchQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      res.status(400).json({
        error: parsedQuery.error.issues[0]?.message ?? "Invalid search query",
      });
      return;
    }
    let query = parsedQuery.data;
    if (query.assigneeUserId === "me") {
      if (req.actor.type !== "board" || !req.actor.userId) {
        res
          .status(403)
          .json({ error: "assigneeUserId=me requires user authentication" });
        return;
      }
      query = { ...query, assigneeUserId: req.actor.userId };
    }
    const rateLimit = searchRateLimiter.consume(
      companySearchRateLimitActor(req, companyId),
    );
    res.setHeader("X-RateLimit-Limit", String(rateLimit.limit));
    res.setHeader("X-RateLimit-Remaining", String(rateLimit.remaining));
    if (!rateLimit.allowed) {
      res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
      res.status(429).json({
        error: "Search rate limit exceeded",
        retryAfterSeconds: rateLimit.retryAfterSeconds,
      });
      return;
    }
    const result = await getSearchService().search(companyId, query, {
      issueReadCondition: await issueReadSqlCondition(db, req.actor),
      projectReadCondition: await projectReadSqlCondition(db, req.actor),
    });
    res.json(result);
  });

  router.get("/companies/:companyId/issues/summaries", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (isTaskBridgeKeyActor(req)) {
      res.status(403).json({ error: "Task bridge keys cannot use company-wide issue list APIs" });
      return;
    }
    const parsed = issueSummariesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: `ids must contain one to ${ISSUE_SUMMARIES_MAX_IDS} comma-separated UUIDs; navigation=true is the only optional parameter` });
      return;
    }
    if (parsed.data.navigation && req.actor.type !== "board") {
      res.status(403).json({ error: "Navigation summaries require board authentication" });
      return;
    }
    const timing = createIssueSummariesTiming({
      navigation: Boolean(parsed.data.navigation),
      idCount: parsed.data.ids.length,
    });
    const [readCondition, boardShape, canReadCompanyScope] = await timing.time("access", () => Promise.all([
      issueReadSqlCondition(db, req.actor),
      resolveBoardIssueReadShape(db, req.actor),
      actorCanReadCompanyScope(req, companyId),
    ]));
    const readShape = boardShape && req.actor.type === "board" && req.actor.userId
      ? { boardShape, userId: req.actor.userId }
      : null;
    const rows = await timing.time("summaries", () =>
      listIssueSummaries(db, companyId, parsed.data.ids, readCondition, readShape),
    );
    const visible: any[] = canReadCompanyScope
      ? rows
      : await timing.time("filter", () => filterIssuesForActor(req, rows));
    const visibleIds = new Set(visible.map((row) => row.id));
    // Blocked rows carry glyph-only blocker state so every task view resolves
    // the same glyph (covered → "in queue") as the task pane. At most ISSUE_SUMMARIES_MAX_IDS IDs.
    const [navigation, blockerAttention] = await Promise.all([
      parsed.data.navigation
        ? timing.time("navigation", () =>
            listIssueNavigationState(
              db,
              companyId,
              visible.map((row) => row.id),
              readCondition,
              getActorInfo(req).actorId,
              readShape,
            ),
          )
        : Promise.resolve(null),
      timing.time("blocker_attention", () =>
        listIssueStatusBlockerAttention(db, companyId, visible, async (ids) => {
          const readable = new Set<string>();
          const remaining: string[] = [];
          for (const id of ids) {
            if (visibleIds.has(id)) readable.add(id);
            else remaining.push(id);
          }
          if (remaining.length > 0) {
            const authzRows = await listIssueReadAuthzRows(db, companyId, remaining, readCondition, readShape);
            const allowedRows = canReadCompanyScope
              ? authzRows
              : await filterIssuesForActor(req, authzRows);
            for (const row of allowedRows) {
              readable.add(row.id);
            }
          }
          return readable;
        }),
      ),
    ]);
    const summaries: IssueSummary[] = visible.map((row) => {
      const attention = blockerAttention.get(row.id);
      return {
        id: row.id,
        companyId: row.companyId,
        title: row.title,
        identifier: row.identifier,
        status: row.status as IssueSummary["status"],
        displayStatus: row.displayStatus,
        updatedAt: row.updatedAt,
        externalConversationState: row.externalConversationState,
        ...(navigation ? { parentId: row.parentId, ...navigation.get(row.id) } : {}),
        ...(attention ? { blockerAttention: attention } : {}),
      };
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Server-Timing", timing.header());
    res.json(summaries);
  });
}
