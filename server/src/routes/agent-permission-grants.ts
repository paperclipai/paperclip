import { Router, type Request } from "express";
import { agents, companyMemberships, principalPermissionGrants, type Db } from "@paperclipai/db";
import { updateAgentPermissionGrantSchema, isUuidLike } from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService } from "../services/access.js";
import { logActivity, publishActivity, type ActivityPublication } from "../services/activity-log.js";
import { invalidatePermissionGrantReadCache } from "../services/membership-read-cache.js";
import { assertAuthenticated, assertCompanyAccess, getActorInfo, hasCompanyAccess } from "./authz.js";

export function agentPermissionGrantRoutes(db: Db) {
  const router = Router();

  // Agent grants are administered only in the recipient's home company.
  async function authorize(req: Request, txDb: Db, id: string) {
    assertAuthenticated(req);
    if (!isUuidLike(id)) throw badRequest("Agent ID must be a UUID");
    if (req.actor.type === "agent" && (req.actor.agentId?.toLowerCase() === id.toLowerCase() || (req.actor.keyScope && req.actor.keyScope.kind !== "standard"))) {
      throw forbidden("Self administration and scoped credentials cannot manage permission grants");
    }
    const agent = await txDb.select({ id: agents.id, companyId: agents.companyId, status: agents.status })
      .from(agents).where(eq(agents.id, id)).for("update").then(rows => rows[0]);
    if (!agent || !hasCompanyAccess(req, agent.companyId)) throw notFound("Agent not found");
    assertCompanyAccess(req, agent.companyId);
    const companyId = agent.companyId;
    const decision = await accessService(txDb).decide({
      actor: req.actor,
      action: "users:manage_permissions",
      resource: { type: "company", companyId },
    });
    if (!decision.allowed) throw forbidden("Missing permission: users:manage_permissions", { reason: decision.reason });
    return { agent, companyId };
  }

  router.get("/agents/:id/permission-grants/:permissionKey", async (req, res) => {
    if (Object.keys(req.query).length > 0) throw badRequest("Unexpected query parameter");
    const parsed = updateAgentPermissionGrantSchema.safeParse({
      permissionKey: req.params.permissionKey, enabled: false,
    });
    if (!parsed.success) throw badRequest("Invalid permission grant query");
    const result = await db.transaction(async (tx) => {
      const { agent, companyId } = await authorize(req, tx as unknown as Db, req.params.id as string);
      const grant = await tx.select({ scope: principalPermissionGrants.scope }).from(principalPermissionGrants).where(and(
        eq(principalPermissionGrants.companyId, companyId), eq(principalPermissionGrants.principalType, "agent"),
        eq(principalPermissionGrants.principalId, agent.id), eq(principalPermissionGrants.permissionKey, parsed.data.permissionKey),
      )).then(rows => rows[0]);
      return { agentId: agent.id, companyId, permissionKey: parsed.data.permissionKey,
        enabled: Boolean(grant), scope: grant?.scope ?? null };
    });
    res.json(result);
  });

  router.patch("/agents/:id/permission-grants", validate(updateAgentPermissionGrantSchema), async (req, res) => {
    assertAuthenticated(req);
    const id = req.params.id as string;
    if (!isUuidLike(id)) throw badRequest("Agent ID must be a UUID");
    const { permissionKey, enabled } = req.body;
    const publications: ActivityPublication[] = [];
    const result = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      const { agent, companyId } = await authorize(req, txDb, id);
      const existing = await tx.select({ scope: principalPermissionGrants.scope }).from(principalPermissionGrants).where(and(
        eq(principalPermissionGrants.companyId, companyId), eq(principalPermissionGrants.principalType, "agent"),
        eq(principalPermissionGrants.principalId, agent.id), eq(principalPermissionGrants.permissionKey, permissionKey),
      )).for("update").then(rows => rows[0]);
      if (existing?.scope != null) throw conflict("A scoped grant requires scope-aware administration");
      if (enabled) {
        if (agent.status === "pending_approval" || agent.status === "terminated") {
          throw conflict("Cannot grant permissions to an unapproved or terminated agent");
        }
        const membership = await tx.select().from(companyMemberships).where(and(
          eq(companyMemberships.companyId, agent.companyId),
          eq(companyMemberships.principalType, "agent"),
          eq(companyMemberships.principalId, agent.id),
        )).for("update").then(rows => rows[0]);
        if (!membership || membership.status !== "active") {
          throw conflict("Agent company membership is not active");
        }
        await tx.insert(principalPermissionGrants).values({
          companyId, principalType: "agent", principalId: agent.id,
          permissionKey, scope: null, grantedByUserId: req.actor.userId ?? null,
        }).onConflictDoUpdate({
          target: [principalPermissionGrants.companyId, principalPermissionGrants.principalType,
            principalPermissionGrants.principalId, principalPermissionGrants.permissionKey],
          set: { scope: null, grantedByUserId: req.actor.userId ?? null, updatedAt: new Date() },
        });
      } else {
        await tx.delete(principalPermissionGrants).where(and(
          eq(principalPermissionGrants.companyId, companyId),
          eq(principalPermissionGrants.principalType, "agent"),
          eq(principalPermissionGrants.principalId, agent.id),
          eq(principalPermissionGrants.permissionKey, permissionKey),
        ));
      }
      await logActivity(txDb, {
        companyId, ...getActorInfo(req),
        action: "agent.permission_grant_updated", entityType: "agent", entityId: agent.id,
        details: { permissionKey, enabled },
      }, publications);
      return { agentId: agent.id, companyId, permissionKey, enabled };
    });
    invalidatePermissionGrantReadCache(db, {
      companyId: result.companyId,
      principalType: "agent",
      principalId: result.agentId,
    });
    for (const publication of publications) publishActivity(publication);
    res.json(result);
  });

  return router;
}
