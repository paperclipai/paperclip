import { Router, type Request, type Response } from "express";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues } from "@paperclipai/db";
import { importRecentTasksSchema, recordRecentTaskSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { forbidden } from "../errors.js";
import { accessService, logActivity, recentTaskService } from "../services/index.js";
import { issuePrivacyMode, issueReadSqlCondition } from "../services/authorization.js";
import { createRecentTasksReadTiming, type RecentTasksReadTiming } from "../services/live-runs-timing.js";
import { dashboardConversationReadable } from "../services/responsibility-privacy.js";
import { assertBoard, assertCompanyAccess, getActorInfo, hasCompanyAccess } from "./authz.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLIENT_MUTATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

function readClientMutationId(req: Request): string | undefined {
  const raw = typeof req.query.clientMutationId === "string" ? req.query.clientMutationId.trim() : "";
  return CLIENT_MUTATION_ID_PATTERN.test(raw) ? raw : undefined;
}

function requireBoardUserId(req: Request, res: Response): string | null {
  assertBoard(req);
  if (!req.actor.userId) {
    res.status(403).json({ error: "User context required" });
    return null;
  }
  return req.actor.userId;
}

/**
 * Recents are personal navigation state, like workspace preferences: an active
 * member may change their own list without write access to company data, so
 * viewers keep Recents too.
 */
function assertPersonalCompanyAccess(req: Request, companyId: string) {
  // API keys keep the full company rules, including scoped-key restrictions.
  if (req.actor.type === "board" && req.actor.source === "board_key") {
    assertCompanyAccess(req, companyId);
    return;
  }
  if (!hasCompanyAccess(req, companyId)) throw forbidden("User does not have access to this company");
  if (req.actor.type === "board" && req.actor.source !== "local_implicit" && !req.actor.isInstanceAdmin
    && Array.isArray(req.actor.memberships)
    && !req.actor.memberships.some((member) => member.companyId === companyId && member.status === "active")) {
    throw forbidden("User does not have active company access");
  }
}

/** Personal sidebar Recents, kept on the server so every client shows the same list. */
export function recentTaskRoutes(db: Db) {
  const router = Router();
  const svc = recentTaskService(db);
  const access = accessService(db);

  /**
   * The task IDs the caller may read, with the same rules as task reads
   * (private tasks, personal conversations). Recents never stores, returns,
   * or confirms a task the caller cannot read.
   */
  async function readableIssueIds(req: Request, companyId: string, ids: readonly string[]) {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Set<string>();
    const rows = await db.select({
      id: issues.id,
      companyId: issues.companyId,
      projectId: issues.projectId,
      parentId: issues.parentId,
      assigneeAgentId: issues.assigneeAgentId,
      assigneeUserId: issues.assigneeUserId,
      status: issues.status,
      originKind: issues.originKind,
      originId: issues.originId,
      responsibleUserId: issues.responsibleUserId,
    }).from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, unique)));
    const decisions = await access.decideReads(req.actor, rows.map((row) => ({
      type: "issue" as const,
      companyId: row.companyId,
      issueId: row.id,
      projectId: row.projectId,
      parentIssueId: row.parentId,
      assigneeAgentId: row.assigneeAgentId,
      assigneeUserId: row.assigneeUserId,
      status: row.status,
    })));
    return new Set(rows.filter((row, index) => decisions[index]?.allowed && dashboardConversationReadable(req.actor, row))
      .map((row) => row.id));
  }

  async function readableList(
    req: Request,
    companyId: string,
    userId: string,
    timing?: RecentTasksReadTiming,
  ) {
    const time = <T>(phase: Parameters<RecentTasksReadTiming["time"]>[0], work: () => Promise<T>) =>
      timing ? timing.time(phase, work) : work();

    // Keep exact fallback for mcp_oauth, ignoreInstanceAdmin, authorizingUserId,
    // or shadow-mode logging where decideReads differs from SQL pushdown.
    if (
      req.actor.source === "mcp_oauth"
      || req.actor.ignoreInstanceAdmin
      || req.actor.authorizingUserId
      || issuePrivacyMode() === "shadow"
    ) {
      const list = await time("query", () => svc.list(companyId, userId));
      const readable = await time("access", () => readableIssueIds(req, companyId, list.entries.map((entry) => entry.issueId)));
      return { entries: list.entries.filter((entry) => readable.has(entry.issueId)) };
    }

    const readCondition = await time("access", () => issueReadSqlCondition(db, req.actor));
    const [companyDecision, list] = await Promise.all([
      time("company_access", () => access.decide({
        actor: req.actor,
        action: "company_scope:read",
        resource: { type: "company", companyId },
      })),
      time("query", () => svc.listReadable(companyId, userId, readCondition)),
    ]);
    if (!companyDecision.allowed) return { entries: [] };
    return list;
  }

  async function logChange(
    req: Request,
    companyId: string,
    action: "recent_tasks.recorded" | "recent_tasks.imported" | "recent_tasks.removed",
    details: Record<string, unknown>,
  ) {
    const actor = getActorInfo(req);
    const clientMutationId = readClientMutationId(req);
    // A company entry keeps these personal navigation receipts out of task
    // activity. It never names a task, so the company activity feed cannot
    // reveal which (possibly private) task someone opened. The live event
    // reaches only the owner's clients (see live-events-ws).
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action,
      entityType: "company",
      entityId: companyId,
      details: clientMutationId ? { ...details, clientMutationId } : details,
    });
  }

  router.get("/companies/:companyId/recent-tasks/me", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUserId(req, res);
    if (!userId) return;
    const timing = createRecentTasksReadTiming();
    const list = await timing.run(async () => {
      const result = await readableList(req, companyId, userId, timing);
      timing.setAttributes({ "recent_tasks.entry_count": result.entries.length });
      return result;
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Server-Timing", timing.header());
    res.json(list);
  });

  router.post("/companies/:companyId/recent-tasks/me", validate(recordRecentTaskSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertPersonalCompanyAccess(req, companyId);
    const userId = requireBoardUserId(req, res);
    if (!userId) return;
    const { issueId, touch } = req.body as { issueId: string; touch: boolean };
    // One 404 for missing, cross-company, and unreadable tasks: no existence oracle.
    if (!(await readableIssueIds(req, companyId, [issueId])).has(issueId)) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    const entry = await svc.record(companyId, userId, issueId, touch);
    if (entry) await logChange(req, companyId, "recent_tasks.recorded", { userId });
    res.json({ entry });
  });

  router.post("/companies/:companyId/recent-tasks/me/import", validate(importRecentTasksSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertPersonalCompanyAccess(req, companyId);
    const userId = requireBoardUserId(req, res);
    if (!userId) return;
    const entries = req.body.entries as Array<{ issueId: string; recordedAt: string }>;
    // Unknown and unreadable tasks are skipped alike.
    const readable = await readableIssueIds(req, companyId, entries.map((entry) => entry.issueId));
    const imported = await svc.importEntries(companyId, userId, entries.filter((entry) => readable.has(entry.issueId)));
    if (imported > 0) await logChange(req, companyId, "recent_tasks.imported", { userId, count: imported });
    res.json(await readableList(req, companyId, userId));
  });

  router.delete("/companies/:companyId/recent-tasks/me/:issueId", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertPersonalCompanyAccess(req, companyId);
    const userId = requireBoardUserId(req, res);
    if (!userId) return;
    const issueId = req.params.issueId as string;
    if (!UUID_PATTERN.test(issueId)) {
      res.status(400).json({ error: "issueId must be a UUID" });
      return;
    }
    const removed = await svc.remove(companyId, userId, issueId);
    if (removed) await logChange(req, companyId, "recent_tasks.removed", { userId });
    res.status(204).end();
  });

  return router;
}
