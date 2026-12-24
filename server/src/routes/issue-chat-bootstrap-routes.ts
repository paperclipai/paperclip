import type { Router } from "express";
import { issueChatBootstrapQuerySchema } from "@paperclipai/shared";
import { readIssueChatBootstrapItems } from "../services/issue-chat-bootstrap.js";
import { createChatBootstrapTiming } from "../services/chat-bootstrap-timing.js";
import { isUuidLike, normalizeIssueIdentifier as normalizeIssueReferenceIdentifier } from "@paperclipai/shared";
import { assertCompanyAccess, getAccessibleResource, issueNotFoundBody } from "./authz.js";
import type { createIssueChatInboxHelpers } from "./issue-chat-inbox-helpers.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  assertIssueReadAllowed: (...args: any[]) => any;
  filterIssuesForActor: (...args: any[]) => any;
  getIssueById: (...args: any[]) => any;
  isTaskBridgeKeyActor: (...args: any[]) => any;
  readChatBootstrapPayload: ReturnType<typeof createIssueChatInboxHelpers>["readChatBootstrapPayload"];
  readChatBootstrapPayloads: ReturnType<typeof createIssueChatInboxHelpers>["readChatBootstrapPayloads"];
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueChatBootstrapRoutes(ctx: Ctx) {
  const { assertIssueReadAllowed, filterIssuesForActor, getIssueById, isTaskBridgeKeyActor, readChatBootstrapPayload, readChatBootstrapPayloads, svc } = ctx;
  const router = ctx.router;
  /**
   * What the task chat reads before its first frame, for up to ten tasks, in
   * the exact shapes of the individual task endpoints. Read-only: no activity,
   * no break-glass. Unreadable tasks are omitted like `/issues/summaries`.
   */
  router.get("/companies/:companyId/issues/chat-bootstrap", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (isTaskBridgeKeyActor(req)) {
      res.status(403).json({ error: "Task bridge keys cannot use company-wide issue list APIs" });
      return;
    }
    const parsed = issueChatBootstrapQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "ids must be the only query parameter and contain one to ten comma-separated task UUIDs or identifiers" });
      return;
    }
    const items = await readIssueChatBootstrapItems({
      companyId,
      refs: parsed.data.ids,
      ...(typeof svc.getByRefsInCompany === "function"
        ? { resolveBatch: (refs) => svc.getByRefsInCompany(companyId, refs) }
        : { resolve: (ref) => (isUuidLike(ref) ? svc.getById(ref) : svc.getByIdentifier(ref)) }),
      filterReadable: (rows) => filterIssuesForActor(req, rows),
      readBatch: (readableIssues, concurrency) =>
        readChatBootstrapPayloads(req, companyId, readableIssues, concurrency),
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ items });
  });

  /**
   * The single-task chat bootstrap, for a hard load of a task URL before the
   * page knows its company. The same item as the batch route; 404 when the
   * task is missing or unreadable. Read-only and without break-glass. The
   * issue-detail ETag middleware skips this path, so it is never a 304.
   */
  // `:ref`, not `:id`: the `id` param hook rewrites identifiers to UUIDs, and
  // the item must echo the caller's reference.
  router.get("/issues/:ref/chat-bootstrap", async (req, res) => {
    const timing = createChatBootstrapTiming({ "chat_bootstrap.kind": "single_issue" });
    await timing.run(async () => {
      const raw = (req.params.ref as string).trim();
      const ref = isUuidLike(raw) ? raw.toLowerCase() : normalizeIssueReferenceIdentifier(raw);
      if (!ref) {
        res.status(404).json(issueNotFoundBody(req));
        return;
      }
      const issue = await timing.time("resolve", () =>
        getAccessibleResource(req, res, getIssueById(req, ref), "Issue not found", issueNotFoundBody(req)),
      );
      if (!issue) return;
      if (!(await assertIssueReadAllowed(req, res, issue, { finalForAgents: true }))) return;
      const payload = await readChatBootstrapPayload(req, issue, undefined, timing);
      timing.setAttributes({
        "chat_bootstrap.is_conversation": Boolean(issue.conversationAgentId),
        "chat_bootstrap.comment_count": payload.recentComments.comments.length,
        "chat_bootstrap.activity_count": payload.recentActivity.length,
        "chat_bootstrap.run_count": payload.recentRuns.length,
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Server-Timing", timing.header());
      res.json({ ref, ...payload });
    });
  });
}
