import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { applyAntigravitySwarmMarkers, loadAntigravitySwarmCommentMarkers } from "../services/antigravity-swarm.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import { isLowTrustQuarantined, sanitizeQuarantinedCommentForHigherTrust } from "../services/source-trust.js";
import type { createIssueRecentCommentsHelper } from "./issue-recent-comments-helper.js";
import type { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  MAX_ISSUE_COMMENT_LIMIT: any;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  db: Db;
  getIssueById: (...args: any[]) => any;
  getIssueReadAccessContext: (...args: any[]) => any;
  readRecentComments: ReturnType<typeof createIssueRecentCommentsHelper>["readRecentComments"];
  router: Router;
  runRedactions: ReturnType<typeof createRunSecretRedactionRegistry>;
  shouldRedactLowTrustForHeartbeatContext: (...args: any[]) => Promise<any>;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueCommentsReadRoutes(ctx: Ctx) {
  const { MAX_ISSUE_COMMENT_LIMIT, assertIssueReadAllowed, db, getIssueById, getIssueReadAccessContext, readRecentComments, runRedactions, shouldRedactLowTrustForHeartbeatContext, svc } = ctx;
  const router = ctx.router;
  router.get("/issues/:id/recent-comments", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueById(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    res.json(await readRecentComments(issue, req));
  });

  router.get("/issues/:id/comments", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const afterCommentId =
      typeof req.query.after === "string" && req.query.after.trim().length > 0
        ? req.query.after.trim()
        : typeof req.query.afterCommentId === "string" &&
            req.query.afterCommentId.trim().length > 0
          ? req.query.afterCommentId.trim()
          : null;
    const order =
      typeof req.query.order === "string" &&
      req.query.order.trim().toLowerCase() === "asc"
        ? "asc"
        : "desc";
    const limitRaw =
      typeof req.query.limit === "string" && req.query.limit.trim().length > 0
        ? Number(req.query.limit)
        : null;
    const limit =
      limitRaw && Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(Math.floor(limitRaw), MAX_ISSUE_COMMENT_LIMIT)
        : null;
    const [rawComments, swarmMarkers] = await Promise.all([
      svc.listComments(issue.id, {
        companyId: issue.companyId,
        afterCommentId,
        order,
        limit,
      }),
      loadAntigravitySwarmCommentMarkers(db, issue.companyId, issue.id),
    ]);
    const redactLowTrust =
      req.actor.type === "agent" && rawComments.some((comment: any) => isLowTrustQuarantined(comment.sourceTrust))
        ? await shouldRedactLowTrustForHeartbeatContext(issue, getActorInfo(req))
        : false;
    const comments = redactLowTrust
      ? rawComments.map(sanitizeQuarantinedCommentForHigherTrust)
      : rawComments;
    res.json(
      await runRedactions.redactForIssue(
        issue.companyId,
        issue.id,
        applyAntigravitySwarmMarkers(comments, swarmMarkers),
      ),
    );
  });
}
