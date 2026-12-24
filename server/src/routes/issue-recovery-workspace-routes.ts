import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { taskInterruptionPresentation } from "../services/task-interruption-presentation.js";
import { resumeNativeWorkspaceAfterOwnerStop } from "../services/native-runtime/native-workspace-owner-recovery.js";
import { confirmNativeControllerStopped } from "../services/native-runtime/native-controller-host-recovery.js";
import { confirmOwnerGone } from "../services/recovery/owner-gone-attestation.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";
import { retryNativeWorkspaceExport } from "../services/native-runtime/native-workspace-export-retry.js";
import { reconstructNativeWorkspace } from "../services/native-runtime/native-workspace-reconstruction.js";
import { reconstructWorkspaceSchema } from "@paperclipai/shared";
import { and, eq, sql } from "drizzle-orm";
import { agentWakeupRequests } from "@paperclipai/db";
import { retryWorkspaceExportSchema, recoverWorkspaceSchema, resumeWorkspaceFinalizationSchema, confirmNativeControllerStoppedSchema, confirmRunStoppedSchema, confirmOwnerGoneSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { conflict, forbidden } from "../errors.js";
import { assertBoard, getAccessibleResource, getActorInfo } from "./authz.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import type { accessService } from "../services/index.js";
import type { environmentRuntimeService } from "../services/environment-runtime.js";
import type { heartbeatService } from "../services/index.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  access: ReturnType<typeof accessService>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  db: Db;
  decideIssueAccess: (...args: any[]) => Promise<any>;
  environmentRuntime: ReturnType<typeof environmentRuntimeService>;
  heartbeat: ReturnType<typeof heartbeatService>;
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueRecoveryWorkspaceRoutes(ctx: Ctx) {
  const { access, assertIssueReadAllowed, db, decideIssueAccess, environmentRuntime, heartbeat, svc } = ctx;
  const router = ctx.router;
  router.post("/issues/:id/recovery-actions/recover-workspace", validate(recoverWorkspaceSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await decideIssueAccess(req, issue, "issue:mutate");
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const { requestWorkspaceRecovery } = await import("../services/workspace-recovery.js");
    const receipt = await requestWorkspaceRecovery({ db, companyId: issue.companyId, issueId: issue.id,
      ...req.body, actorId: getActorInfo(req).actorId });
    res.status(202).json(receipt);
  });

  router.post("/issues/:id/recovery-actions/resume-workspace-finalization", validate(resumeWorkspaceFinalizationSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await access.decide({ actor: req.actor, action: "runtime:confirm_owner_stop", resource: { type: "company", companyId: issue.companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const receipt = await resumeNativeWorkspaceAfterOwnerStop({ db, companyId: issue.companyId, issueId: issue.id,
      ...req.body, actorId: getActorInfo(req).actorId });
    res.status(202).json(receipt);
  });

  router.post("/issues/:id/recovery-actions/confirm-run-stopped", validate(confirmRunStoppedSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await access.decide({ actor: req.actor, action: "runtime:confirm_owner_stop", resource: { type: "company", companyId: issue.companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const { confirmUnidentifiedLocalRunnerStopped, UnidentifiedRunnerStopRefusedError } = await import("../services/native-local-process-stop.js");
    const actor = getActorInfo(req);
    let receipt: Awaited<ReturnType<typeof confirmUnidentifiedLocalRunnerStopped>>;
    try {
      receipt = await confirmUnidentifiedLocalRunnerStopped(db, { companyId: issue.companyId, issueId: issue.id,
        runId: req.body.runId, actorId: actor.actorId });
    } catch (error) {
      if (error instanceof UnidentifiedRunnerStopRefusedError) throw conflict(error.message, { code: error.code });
      throw error;
    }
    await logActivity(db, { companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId,
      action: "issue.run_stop_confirmed", entityType: "issue", entityId: issue.id, runId: receipt.runId,
      details: { runId: receipt.runId, alreadyStopped: receipt.alreadyStopped, stopEvidence: req.body.stopEvidence } });
    const { promoteDeferredWorkIntents } = await import("../services/work-intent-outbox.js");
    await db.transaction(tx => promoteDeferredWorkIntents(tx, { companyId: issue.companyId, trigger: "lock_released", issueId: issue.id }));
    const parked = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, issue.companyId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
      eq(agentWakeupRequests.reason, "task_retry"), sql`${agentWakeupRequests.payload}->>'issueId' = ${issue.id}`));
    for (const wake of parked) {
      await heartbeat.resumeTaskRetry(issue.companyId, wake.id).catch(err =>
        logger.warn({ err, issueId: issue.id, requestId: wake.id }, "Task Retry remains queued after the stop was confirmed"));
    }
    res.json({ ...receipt, presentation: await taskInterruptionPresentation(db, issue) });
  });

  router.post("/issues/:id/recovery-actions/confirm-controller-stopped", validate(confirmNativeControllerStoppedSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await access.decide({ actor: req.actor, action: "runtime:confirm_owner_stop", resource: { type: "company", companyId: issue.companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const receipt = await confirmNativeControllerStopped({ db, companyId: issue.companyId, issueId: issue.id,
      ...req.body, actorId: getActorInfo(req).actorId });
    res.status(202).json(receipt);
  });

  router.post("/issues/:id/recovery-actions/confirm-owner-gone", validate(confirmOwnerGoneSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await access.decide({ actor: req.actor, action: "runtime:confirm_owner_stop", resource: { type: "company", companyId: issue.companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const receipt = await confirmOwnerGone({ db, kinds: OWNABLE_KINDS, companyId: issue.companyId, issueId: issue.id,
      ...req.body, actorId: getActorInfo(req).actorId });
    res.status(202).json(receipt);
  });

  router.post("/issues/:id/recovery-actions/retry-workspace-export", validate(retryWorkspaceExportSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await access.decide({ actor: req.actor, action: "runtime:manage", resource: { type: "company", companyId: issue.companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const receipt = await retryNativeWorkspaceExport({ db, companyId: issue.companyId, issueId: issue.id,
      actionId: req.body.actionId, runId: req.body.runId, repairNote: req.body.repairNote,
      actorId: getActorInfo(req).actorId, environmentRuntime });
    res.status(202).json(receipt);
  });

  router.post("/issues/:id/recovery-actions/reconstruct-workspace", validate(reconstructWorkspaceSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await access.decide({ actor: req.actor, action: "runtime:manage", resource: { type: "company", companyId: issue.companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const receipt = await reconstructNativeWorkspace({ db, companyId: issue.companyId, issueId: issue.id,
      actorId: getActorInfo(req).actorId, request: req.body });
    res.status(202).json(receipt);
  });

}
