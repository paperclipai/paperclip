import { createHash } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { agents, approvals, companyMemberships, principalPermissionGrants, type Db } from "@paperclipai/db";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService } from "../services/access.js";
import { logActivity, publishActivity, type ActivityPublication } from "../services/activity-log.js";
import { invalidatePermissionGrantReadCache } from "../services/membership-read-cache.js";
import { assertAuthenticated, assertCompanyAccess, getActorInfo } from "./authz.js";

const id = z.string().uuid().transform(value => value.toLowerCase());
export const auditReaderDelegationSchema = z.object({
  approvalId: id,
  approvalCompanyId: id,
  proposalSha256: z.string().regex(/^[a-f0-9]{64}$/),
  installerAgentId: id,
  readerAgentId: id,
  targetCompanyIds: z.array(id).min(1).max(2),
  permissionKey: z.literal("audit:view_agent_actions"),
  scope: z.null(),
}).strict();
export type AuditReaderDelegation = z.infer<typeof auditReaderDelegationSchema>;
const pathSchema = z.object({ approvalId: id, companyId: id }).strict();
const updateSchema = z.object({ enabled: z.boolean() }).strict();
const available = new Set(["active", "idle", "running", "error"]);

export function approvedAuditReaderGrantRoutes(db: Db, policies: readonly AuditReaderDelegation[] = []) {
  const router = Router();
  // Policies are installed by the operator, never supplied by an API caller or proposer.
  const configured = policies.map(policy => auditReaderDelegationSchema.parse(policy));
  async function operate(req: Request, enabled?: boolean) {
    assertAuthenticated(req);
    const parsed = pathSchema.safeParse(req.params);
    if (!parsed.success || Object.keys(req.query).length) throw badRequest("Invalid audit grant request");
    if (req.actor.type !== "agent" || !req.actor.agentId || !req.actor.companyId ||
        (req.actor.keyScope && req.actor.keyScope.kind !== "standard")) {
      throw forbidden("A standard installer agent credential is required");
    }
    const { approvalId, companyId } = parsed.data;
    const delegation = configured.find(policy => policy.approvalId === approvalId);
    if (!delegation || delegation.approvalCompanyId !== req.actor.companyId ||
        delegation.installerAgentId !== req.actor.agentId.toLowerCase() ||
        delegation.readerAgentId === delegation.installerAgentId ||
        companyId === delegation.approvalCompanyId || !delegation.targetCompanyIds.includes(companyId)) {
      throw forbidden("Operation is outside the configured audit-reader delegation");
    }
    const publications: ActivityPublication[] = [];
    const result = await db.transaction(async tx => {
      const txDb = tx as unknown as Db;
      const approval = await tx.select().from(approvals).where(eq(approvals.id, approvalId))
        .for("update").then(rows => rows[0]);
      if (!approval || approval.companyId !== req.actor.companyId) throw notFound("Approval not found");
      assertCompanyAccess(req, approval.companyId);
      if (approval.type !== "request_board_approval" || approval.status !== "approved" || !approval.decidedByUserId) {
        throw forbidden("An approved audit-reader delegation is required");
      }
      if (typeof approval.payload.proposal !== "string" ||
          createHash("sha256").update(approval.payload.proposal).digest("hex") !== delegation.proposalSha256) {
        throw forbidden("Approval proposal does not match the installed delegation");
      }
      const actor = await tx.select().from(agents).where(eq(agents.id, delegation.installerAgentId))
        .for("update").then(rows => rows[0]);
      const reader = await tx.select().from(agents).where(eq(agents.id, delegation.readerAgentId))
        .for("update").then(rows => rows[0]);
      if (!actor || !reader || actor.companyId !== approval.companyId || reader.companyId !== approval.companyId ||
          !available.has(actor.status) || (enabled === true && !available.has(reader.status))) {
        throw forbidden("Approved installer or reader is unavailable");
      }
      const installerMembership = await tx.select().from(companyMemberships).where(and(
        eq(companyMemberships.companyId, approval.companyId), eq(companyMemberships.principalType, "agent"),
        eq(companyMemberships.principalId, actor.id),
      )).for("update").then(rows => rows[0]);
      if (installerMembership?.status !== "active") throw forbidden("Installer home membership is not active");
      const access = accessService(txDb);
      const home = await access.decide({ actor: req.actor, action: "users:manage_permissions",
        resource: { type: "company", companyId: approval.companyId } });
      if (!home.allowed) throw forbidden("Missing home-company permission-management authority", { reason: home.reason });
      const responsibleUser = req.actor.onBehalfOfUserId?.trim();
      if (responsibleUser && !(await access.canUser(companyId, responsibleUser, "users:manage_permissions"))) {
        throw forbidden("Responsible user lacks target permission-management authority");
      }
      if (enabled === true) {
        const membership = await tx.select().from(companyMemberships).where(and(
          eq(companyMemberships.companyId, reader.companyId), eq(companyMemberships.principalType, "agent"),
          eq(companyMemberships.principalId, reader.id),
        )).for("update").then(rows => rows[0]);
        if (membership?.status !== "active") throw conflict("Reader home membership is not active");
      }
      const tuple = and(eq(principalPermissionGrants.companyId, companyId),
        eq(principalPermissionGrants.principalType, "agent"), eq(principalPermissionGrants.principalId, reader.id),
        eq(principalPermissionGrants.permissionKey, delegation.permissionKey));
      const before = await tx.select().from(principalPermissionGrants).where(tuple)
        .for("update").then(rows => rows[0]);
      if (before?.scope != null) throw conflict("Scoped audit grants require scope-aware administration");
      if (enabled === true) {
        if (!before) await tx.insert(principalPermissionGrants).values({ companyId, principalType: "agent",
          principalId: reader.id, permissionKey: delegation.permissionKey, scope: null,
          grantedByUserId: null });
      } else if (enabled === false) {
        await tx.delete(principalPermissionGrants).where(tuple);
      }
      const current = enabled ?? Boolean(before);
      const changed = enabled !== undefined && current !== Boolean(before);
      await logActivity(txDb, { companyId, ...getActorInfo(req),
        action: enabled === undefined ? "agent.permission_grant_inspected" : changed ? "agent.permission_grant_updated" : "agent.permission_grant_unchanged",
        entityType: "agent", entityId: reader.id,
        details: { approvalId, permissionKey: delegation.permissionKey, enabled: current, scope: null,
          outcome: enabled === undefined ? "inspected" : !changed ? "unchanged" : current ? "enabled" : "disabled",
          changedFieldNames: changed ? ["permissionKey", "enabled", "scope"] : [],
          before: { permissionKey: before ? delegation.permissionKey : "absent", enabled: Boolean(before), scope: null },
          after: { permissionKey: current ? delegation.permissionKey : "absent", enabled: current, scope: null } },
      }, publications);
      return { approvalId, agentId: reader.id, companyId, permissionKey: delegation.permissionKey,
        enabled: current, scope: null };
    });
    if (enabled !== undefined) invalidatePermissionGrantReadCache(db, { companyId: result.companyId, principalType: "agent", principalId: result.agentId });
    for (const publication of publications) publishActivity(publication);
    return result;
  }
  const path = "/approvals/:approvalId/audit-reader-grants/:companyId";
  router.get(path, async (req, res) => { res.json(await operate(req)); });
  router.patch(path, validate(updateSchema), async (req, res) => { res.json(await operate(req, req.body.enabled)); });
  return router;
}
