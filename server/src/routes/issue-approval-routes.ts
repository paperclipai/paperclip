import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { approvals } from "@paperclipai/db";
import { linkIssueApprovalSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import type { issueApprovalService } from "../services/index.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  assertAgentIssueMutationAllowed: (...args: any[]) => Promise<any>;
  assertApprovalMutationAllowedByRunContext: (...args: any[]) => Promise<any>;
  assertCanManageIssueApprovalLinks: (...args: any[]) => Promise<any>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  assertLowTrustControlPlaneDenied: (...args: any[]) => Promise<any>;
  db: Db;
  getIssueReadAccessContext: (...args: any[]) => any;
  issueApprovalsSvc: ReturnType<typeof issueApprovalService>;
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueApprovalRoutes(ctx: Ctx) {
  const { assertAgentIssueMutationAllowed, assertApprovalMutationAllowedByRunContext, assertCanManageIssueApprovalLinks, assertIssueReadAllowed, assertLowTrustControlPlaneDenied, db, getIssueReadAccessContext, issueApprovalsSvc, svc } = ctx;
  const router = ctx.router;
  router.get("/issues/:id/approvals", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue) return;
    if (await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    res.json(await issueApprovalsSvc.listApprovalsForIssue(issue.id));
  });

  router.post(
    "/issues/:id/approvals",
    validate(linkIssueApprovalSchema),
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
      if (!(await assertApprovalMutationAllowedByRunContext(req, res, issue)))
        return;
      if (!(await assertCanManageIssueApprovalLinks(req, res, issue.companyId)))
        return;

      const actor = getActorInfo(req);
      await issueApprovalsSvc.link(id, req.body.approvalId, {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.approval_linked",
        entityType: "issue",
        entityId: issue.id,
        details: { approvalId: req.body.approvalId },
      });

      const approvals = await issueApprovalsSvc.listApprovalsForIssue(id);
      res.status(201).json(approvals);
    },
  );

  router.delete("/issues/:id/approvals/:approvalId", async (req, res) => {
    const id = req.params.id as string;
    const approvalId = req.params.approvalId as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (!(await assertApprovalMutationAllowedByRunContext(req, res, issue)))
      return;
    if (!(await assertCanManageIssueApprovalLinks(req, res, issue.companyId)))
      return;

    await issueApprovalsSvc.unlink(id, approvalId);

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.approval_unlinked",
      entityType: "issue",
      entityId: issue.id,
      details: { approvalId },
    });

    res.json({ ok: true });
  });

}
