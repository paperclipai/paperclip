import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { setIssueTitle } from "../services/issue-title.js";
import { setIssueTitleSchema } from "@paperclipai/shared";
import { assertLowTrustTaskWriteAllowed } from "../services/low-trust-privacy.js";
import { validateIssueMutationBody } from "../middleware/validate.js";
import { publishActivity } from "../services/index.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import type { externalObjectService } from "../services/external-objects.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  db: Db;
  decideIssueAccess: (...args: any[]) => Promise<any>;
  denyIssueWrite: (...args: any[]) => Promise<any>;
  externalObjectsSvc: ReturnType<typeof externalObjectService>;
  issueWriteDenialCodeForDecision: (...args: any[]) => any;
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueTitleRoute(ctx: Ctx) {
  const { db, decideIssueAccess, denyIssueWrite, externalObjectsSvc, issueWriteDenialCodeForDecision, svc } = ctx;
  const router = ctx.router;
  router.put("/issues/:id/title", validateIssueMutationBody(setIssueTitleSchema), async (req, res) => {
    const existing = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!existing) return;
    if (req.actor.type === "agent") {
      const decision = await decideIssueAccess(req, existing, "issue:mutate");
      if (!decision.allowed) {
        await denyIssueWrite(req, res, existing, issueWriteDenialCodeForDecision(decision));
        return;
      }
    }
    const actor = getActorInfo(req);
    const { result, publication } = await db.transaction(async (tx) => {
      await assertLowTrustTaskWriteAllowed(tx, existing.companyId, existing, req.actor, { lockForUpdate: true });
      return setIssueTitle(
        tx as unknown as Db, existing.companyId, existing.id, req.body, actor,
      );
    });
    if (publication) publishActivity(publication);
    await externalObjectsSvc.syncIssueSafely(existing.id);
    res.json(result);
  });
}
