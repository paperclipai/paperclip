import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { registerIssueDocumentBatchRoute } from "./issue-document-batch.js";
import { pullRequestWorkProductsQueryError, pullRequestWorkProductsQuerySchema } from "./pull-request-work-product-query.js";
import { recordChildTaskReads } from "../services/native-runtime/native-child-completion-delivery.js";
import { recordCompletedHandoffReads } from "../services/chat-completion-delivery.js";
import { and, eq, inArray } from "drizzle-orm";
import { agents, heartbeatRuns, projects } from "@paperclipai/db";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { forbidden } from "../errors.js";
import { assertCompanyAccess, getAccessibleResource, getActorInfo } from "./authz.js";
import { isLowTrustQuarantined, sanitizeQuarantinedWorkProductForHigherTrust } from "../services/source-trust.js";
import { resolveCoreTrustPreset } from "../services/trust-preset-resolver.js";
import type { externalObjectService } from "../services/external-objects.js";
import type { issueService } from "../services/index.js";
import type { workProductService } from "../services/index.js";

type Ctx = {
  assertAgentIssueMutationAllowed: (...args: any[]) => Promise<any>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  db: Db;
  externalObjectSummariesSchema: any;
  externalObjectsSvc: ReturnType<typeof externalObjectService>;
  filterIssuesForActor: (...args: any[]) => Promise<any>;
  getIssueReadAccessContext: (...args: any[]) => any;
  isTaskBridgeKeyActor: (...args: any[]) => any;
  readableIssueIds: (...args: any[]) => Promise<any>;
  refreshExternalObjectsSchema: any;
  router: Router;
  shouldRedactLowTrustForHeartbeatContext: (...args: any[]) => Promise<any>;
  svc: ReturnType<typeof issueService>;
  workProductsSvc: ReturnType<typeof workProductService>;
} & Record<string, any>;

export function registerIssueWorkProductRoutes(ctx: Ctx) {
  const { assertAgentIssueMutationAllowed, assertIssueReadAllowed, db, externalObjectSummariesSchema, externalObjectsSvc, filterIssuesForActor, getIssueReadAccessContext, isTaskBridgeKeyActor, readableIssueIds, refreshExternalObjectsSchema, shouldRedactLowTrustForHeartbeatContext, svc, workProductsSvc } = ctx;
  const router = ctx.router;
  router.get("/issues/:id/work-products", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const workProducts = await workProductsSvc.listForIssue(issue.id, {
      companyId: issue.companyId,
      refreshPullRequests: req.query.refreshPullRequests === "true",
    });
    const redactWorkProducts =
      req.actor.type === "agent" && workProducts.some((wp) => isLowTrustQuarantined(wp.sourceTrust))
        ? await shouldRedactLowTrustForHeartbeatContext(issue, getActorInfo(req))
        : false;
    res.json(redactWorkProducts ? workProducts.map(sanitizeQuarantinedWorkProductForHigherTrust) : workProducts);
  });

  router.get("/companies/:companyId/issues/pull-request-work-products", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (isTaskBridgeKeyActor(req)) {
      res.status(403).json({ error: "Task bridge keys cannot use company-wide issue list APIs" });
      return;
    }
    const query = pullRequestWorkProductsQuerySchema.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({ error: pullRequestWorkProductsQueryError });
      return;
    }
    const issueIds = query.data.issueIds.toLowerCase().split(",");
    const readableIds = await readableIssueIds(req, companyId, issueIds);
    const workProducts = await workProductsSvc.listPullRequestsForIssues(companyId, [...readableIds]);
    if (req.actor.type === "agent") {
      const quarantinedProjectKeys = new Map<string, string | null>();
      for (const list of workProducts.values()) {
        for (const wp of list) {
          if (isLowTrustQuarantined(wp.sourceTrust)) {
            quarantinedProjectKeys.set(wp.projectId ?? "", wp.projectId ?? null);
          }
        }
      }
      if (quarantinedProjectKeys.size > 0) {
        const actorInfo = getActorInfo(req);
        const actorAgentId = actorInfo.agentId;
        const actorRunId = actorInfo.runId ?? null;
        const distinctProjectIds = [...quarantinedProjectKeys.values()].filter(
          (projectId): projectId is string => typeof projectId === "string" && projectId.length > 0,
        );
        const [agentRow, runRow, projectRows] = await Promise.all([
          actorAgentId
            ? db
                .select({ companyId: agents.companyId, permissions: agents.permissions })
                .from(agents)
                .where(and(eq(agents.id, actorAgentId), eq(agents.companyId, companyId)))
                .then((rows) => rows[0] ?? null)
            : Promise.resolve(null),
          actorRunId
            ? db
                .select({
                  companyId: heartbeatRuns.companyId,
                  agentId: heartbeatRuns.agentId,
                  contextSnapshot: heartbeatRuns.contextSnapshot,
                })
                .from(heartbeatRuns)
                .where(and(eq(heartbeatRuns.id, actorRunId), eq(heartbeatRuns.companyId, companyId)))
                .then((rows) => rows[0] ?? null)
            : Promise.resolve(null),
          distinctProjectIds.length > 0
            ? db
                .select({
                  id: projects.id,
                  companyId: projects.companyId,
                  executionWorkspacePolicy: projects.executionWorkspacePolicy,
                })
                .from(projects)
                .where(and(eq(projects.companyId, companyId), inArray(projects.id, distinctProjectIds)))
            : Promise.resolve([]),
        ]);
        const runVerified = !actorRunId || (runRow !== null && runRow.agentId === actorAgentId);
        const runSnapshot =
          runRow?.contextSnapshot && typeof runRow.contextSnapshot === "object" && !Array.isArray(runRow.contextSnapshot)
            ? (runRow.contextSnapshot as Record<string, unknown>)
            : null;
        const runExecutionPolicy =
          runSnapshot?.executionPolicy &&
          typeof runSnapshot.executionPolicy === "object" &&
          !Array.isArray(runSnapshot.executionPolicy)
            ? (runSnapshot.executionPolicy as Record<string, unknown>)
            : null;
        const projectsById = new Map(projectRows.map((project) => [project.id, project]));
        const redactByProjectKey = new Map<string, boolean>();
        for (const [projectKey, projectId] of quarantinedProjectKeys.entries()) {
          if (!actorAgentId || !runVerified) {
            redactByProjectKey.set(projectKey, true);
            continue;
          }
          const projectRow = projectId ? (projectsById.get(projectId) ?? null) : null;
          const resolution = resolveCoreTrustPreset({
            companyId,
            agent: agentRow,
            project: projectRow,
            run: runRow ? { companyId: runRow.companyId, executionPolicy: runExecutionPolicy } : null,
          });
          if (resolution.kind === "denied") {
            throw forbidden(resolution.detail);
          }
          redactByProjectKey.set(projectKey, resolution.kind !== "low_trust_review");
        }
        for (const [issueId, list] of workProducts.entries()) {
          workProducts.set(
            issueId,
            list.map((wp) =>
              isLowTrustQuarantined(wp.sourceTrust) && (redactByProjectKey.get(wp.projectId ?? "") ?? true)
                ? sanitizeQuarantinedWorkProductForHigherTrust(wp)
                : wp,
            ),
          );
        }
      }
    }
    res.set("Cache-Control", "private, no-store");
    res.json({ workProductsByIssueId: Object.fromEntries(workProducts) });
  });

  router.get("/issues/:id/external-objects", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    res.json(await externalObjectsSvc.listForIssue(issue.id));
  });

  router.get("/issues/:id/external-object-summary", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    res.json(await externalObjectsSvc.getIssueSummary(issue.id));
  });

  router.post(
    "/companies/:companyId/issues/external-object-summaries",
    validate(externalObjectSummariesSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const readableIds = await readableIssueIds(req, companyId, req.body.issueIds);
      const summaries = await externalObjectsSvc.getIssueSummaries(
        companyId,
        [...readableIds],
      );
      res.json({ summaries: Object.fromEntries(summaries) });
    },
  );

  router.post(
    "/issues/:id/external-objects/refresh",
    validate(refreshExternalObjectsSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      const actor = getActorInfo(req);
      const results = await externalObjectsSvc.refreshIssueObjects(issue.id, {
        companyId: issue.companyId,
        objectIds: req.body.objectIds,
        actor,
      });
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "external_object.refresh_requested",
        entityType: "issue",
        entityId: issue.id,
        details: {
          issueId: issue.id,
          objectIds: results.map((result) => result.object.id),
        },
      });
      res.json({ refreshed: results });
    },
  );

  registerIssueDocumentBatchRoute(router, db, {
    filterReadable: filterIssuesForActor,
    recordReads: async (req, issues) => {
      if (req.actor.type !== "agent" || !req.actor.agentId || !req.actor.runId) return;
      const input = { companyId: req.params.companyId as string, agentId: req.actor.agentId, runId: req.actor.runId };
      await recordCompletedHandoffReads(db, { ...input, tasks: issues })
        .catch(error => logger.warn({ err: error, runId: input.runId }, "could not record the completed handoffs a run read"));
      await recordChildTaskReads(db, { ...input, children: issues })
        .catch(error => logger.warn({ err: error, runId: input.runId }, "could not record the child tasks a run read"));
    },
  });

}
