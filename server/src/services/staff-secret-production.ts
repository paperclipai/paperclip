import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { activityLog, agents, approvals, companyMemberships, companySecretBindings, companySecretProposals, companySecretVersions, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { z } from "zod";
import { conflict, forbidden, HttpError } from "../errors.js";
import { secretService } from "./secrets.js";
import { localEncryptedProvider } from "../secrets/local-encrypted-provider.js";

/** Trusted server configuration, never request-supplied authority. No default grant. */
const productionSecretPolicySchema = z.object({
  companyId: z.string().uuid(), approvalId: z.string().uuid(),
  decisionRevision: z.string().uuid(), operatorAgentId: z.string().uuid(),
  serviceId: z.string().min(1), alias: z.string().min(1),
  targets: z.record(z.string().min(1), z.string().uuid()),
  secretKeys: z.record(z.string().min(1), z.string().min(1)),
}).strict().superRefine((policy, ctx) => {
  const roles = Object.keys(policy.targets);
  if (!roles.length || roles.some(role => !Object.hasOwn(policy.secretKeys, role))
      || Object.keys(policy.secretKeys).some(role => !Object.hasOwn(policy.targets, role))
      || new Set(Object.values(policy.secretKeys)).size !== roles.length) {
    ctx.addIssue({ code: "custom", message: "Each target role requires one distinct secret slot" });
  }
});
export type ProductionSecretPolicy = z.infer<typeof productionSecretPolicySchema>;
const ACTION = "staff_secret.production_operation";
export function productionSecretRequestSchema(policy: ProductionSecretPolicy) {
  const p = productionSecretPolicySchema.parse(policy);
  return z.object({
    operationId: z.string().uuid(), issueId: z.string().uuid(),
    approvalId: z.literal(p.approvalId),
    operation: z.enum(["create", "rotate", "recover", "bind", "disable", "unbind", "audit"]),
    credentialRole: z.string().min(1),
    targetAgentId: z.string().uuid(), alias: z.literal(p.alias),
    expectedVersion: z.number().int().nonnegative(), expectedBindingId: z.string().uuid().nullable(),
    source: z.object({ kind: z.literal("proposal"), proposalId: z.string().uuid() }).strict().optional(),
  }).strict().superRefine((b, ctx) => {
    if (["create", "rotate", "recover"].includes(b.operation) !== Boolean(b.source)) {
      ctx.addIssue({ code: "custom", message: "Protected proposal required only for create/rotate/recover" });
    }
  });
}
export type ProductionSecretActor = {
  type: string; source?: string; agentId?: string; companyId?: string; runId?: string;
  keyScope?: { kind?: string }; onBehalfOfUserId?: string | null;
};

/**
 * A narrow service for a trusted, explicitly configured standing grant. Callers
 * must authenticate the actor from the run JWT and choose policy server-side.
 * This module deliberately adds no public endpoint or implicit delegation.
 */
export function productionStaffSecretOperations(db: Db, policy: ProductionSecretPolicy) {
  // Parse/copy once: a caller cannot mutate the trusted policy after admission.
  const p = productionSecretPolicySchema.parse(policy);
  const schema = productionSecretRequestSchema(p);
  return async (actor: ProductionSecretActor, companyId: string, raw: unknown) => {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new HttpError(422, "Invalid scoped production secret request");
    const b = parsed.data;
    if (actor.type !== "agent" || actor.source !== "agent_jwt" || !actor.runId ||
        actor.agentId !== p.operatorAgentId || actor.companyId !== p.companyId || companyId !== p.companyId ||
        (actor.keyScope && actor.keyScope.kind !== "standard") || !Object.hasOwn(p.targets, b.credentialRole)
        || b.targetAgentId !== p.targets[b.credentialRole]) {
      throw forbidden("Scoped production secret operation denied");
    }
    const key = p.secretKeys[b.credentialRole];
    const requestHash = createHash("sha256").update(JSON.stringify(b)).digest("hex");
    try {
      return await db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`staff-production-secret:${companyId}`}, 0))`);
        const [approval] = await tx.select().from(approvals).where(and(eq(approvals.id, p.approvalId), eq(approvals.companyId, companyId))).for("share");
        if (approval?.status !== "approved" || !approval.decidedByUserId ||
            approval.payload.proposalDocumentRevisionId !== p.decisionRevision ||
            approval.payload.implementerAgentId !== p.operatorAgentId) throw forbidden("Production secret scope approval unavailable");
        const [operator] = await tx.select().from(agents).where(and(eq(agents.id, actor.agentId!), eq(agents.companyId, companyId))).for("share");
        const [run] = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, actor.runId!), eq(heartbeatRuns.agentId, actor.agentId!), eq(heartbeatRuns.companyId, companyId))).for("share");
        const [issue] = await tx.select().from(issues).where(and(eq(issues.id, b.issueId), eq(issues.companyId, companyId))).for("share");
        if (!operator || ["paused", "terminated"].includes(operator.status) || run?.status !== "running" ||
            !issue || issue.assigneeAgentId !== actor.agentId || (issue.checkoutRunId ?? issue.executionRunId) !== actor.runId ||
            issue.status !== "in_progress" || (run.issueId ?? run.nativeIssueId) !== b.issueId) {
          throw forbidden("Active assigned operator run required");
        }
        // Current database records, not a body principal or a stale JWT claim,
        // establish the requester. Revocation is checked before receipt replay.
        const requester = run.responsibleUserId;
        if (!requester || issue.responsibleUserId !== requester
            || (actor.onBehalfOfUserId != null && actor.onBehalfOfUserId !== requester)) {
          throw forbidden("Current task and run requester proof required");
        }
        const [membership] = await tx.select().from(companyMemberships).where(and(
          eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, requester), eq(companyMemberships.status, "active"),
        )).for("share");
        if (!membership) throw forbidden("Current requester membership required");
        const [target] = await tx.select().from(agents).where(and(eq(agents.id, b.targetAgentId), eq(agents.companyId, companyId))).for("update");
        if (!target || (["create", "rotate", "recover", "bind"].includes(b.operation) && ["paused", "terminated"].includes(target.status))) {
          throw forbidden("Production secret target unavailable");
        }
        // Reauthorization precedes receipt replay. Receipt contains metadata only.
        const [prior] = await tx.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, ACTION), eq(activityLog.entityType, "staff_secret_operation"), eq(activityLog.entityId, b.operationId))).limit(1);
        if (prior) {
          if (prior.actorId !== actor.agentId || prior.details?.requestHash !== requestHash) throw conflict("Operation identity conflict");
          return prior.details!.result;
        }
        const svc = secretService(tx);
        let secret = await svc.getByKey(companyId, key);
        if (secret && (secret.scope !== "company" || secret.provider !== "local_encrypted" || secret.name !== key ||
            secret.providerMetadata?.productionSecretApprovalId !== p.approvalId ||
            secret.providerMetadata?.productionSecretTarget !== b.targetAgentId ||
            secret.providerMetadata?.productionSecretService !== p.serviceId)) throw conflict("Credential slot is not owned by this scope");
        const [binding] = await tx.select().from(companySecretBindings).where(and(eq(companySecretBindings.companyId, companyId), eq(companySecretBindings.targetType, "agent"), eq(companySecretBindings.targetId, b.targetAgentId), eq(companySecretBindings.configPath, p.alias))).for("update");
        const config = { ...target.adapterConfig };
        const ref = config[p.alias];
        const ownsRef = Boolean(secret && ref && typeof ref === "object" && !Array.isArray(ref) &&
          (ref as Record<string, unknown>).type === "secret_ref" && (ref as Record<string, unknown>).secretId === secret.id &&
          (ref as Record<string, unknown>).version === "latest");
        if ((binding && (!secret || binding.secretId !== secret.id || binding.versionSelector !== "latest")) ||
            (ref !== undefined && !ownsRef)) throw conflict("Credential binding ownership conflict");
        if (Boolean(binding) !== ownsRef) throw conflict("Credential binding and configuration disagree");
        if (b.operation !== "audit" && ((secret?.latestVersion ?? 0) !== b.expectedVersion || (binding?.id ?? null) !== b.expectedBindingId)) throw conflict("Credential or binding revision is stale");
        if (b.operation === "create" && secret) throw conflict("Credential slot already exists");
        if (!["create", "audit"].includes(b.operation) && !secret) throw conflict("Credential slot has not been created");
        if (["rotate", "bind"].includes(b.operation) && secret?.status !== "active") throw conflict("Credential is disabled");
        if (b.operation === "recover" && (secret?.status !== "disabled" || binding)) throw conflict("Recovery requires disabled and unbound credential");
        if (b.operation === "bind" && binding) throw conflict("Credential is already bound");
        if (b.operation === "unbind" && secret?.status !== "disabled") throw conflict("Disable credential before unbinding");
        if (["create", "rotate", "recover"].includes(b.operation)) {
          const [source] = await tx.select().from(companySecretProposals).where(and(eq(companySecretProposals.id, b.source!.proposalId), eq(companySecretProposals.companyId, companyId))).for("update");
          // Reuse only the operator's own exact native encrypted proposal.
          if (!source || source.kind !== "secret" || source.status !== "pending" || source.interactionId ||
              source.proposedByAgentId !== actor.agentId || source.originIssueId !== b.issueId ||
              source.proposedKey !== key || source.proposedName !== key || !source.valueCiphertext ||
              source.expiresAt.getTime() <= Date.now()) throw forbidden("Protected production proposal is not admitted");
          if ((await localEncryptedProvider.healthCheck()).status !== "ok") throw new HttpError(503, "Matching protected encryption key unavailable");
          const value = await localEncryptedProvider.resolveVersion({ material: source.valueCiphertext, externalRef: null });
          if (!value || Buffer.byteLength(value, "utf8") > 16384) throw new HttpError(503, "Protected production material is invalid");
          if (secret) {
            const fingerprint = createHash("sha256").update(value).digest("hex");
            const [used] = await tx.select({ id: companySecretVersions.id }).from(companySecretVersions).where(and(
              eq(companySecretVersions.secretId, secret.id), eq(companySecretVersions.valueSha256, fingerprint),
            )).limit(1);
            if (used) throw conflict("Previously issued credential cannot be reused");
          }
          if (b.operation === "create") {
            secret = await svc.create(companyId, { name: key, key, provider: "local_encrypted", value,
              providerMetadata: { productionSecretApprovalId: p.approvalId, productionSecretTarget: b.targetAgentId, productionSecretService: p.serviceId },
            }, { agentId: actor.agentId });
          } else {
            // Never revive an old issued token on recovery. All steps, including
            // a fresh version and old-version revocation, commit atomically.
            if (b.operation === "recover") await svc.update(secret!.id, { status: "active" });
            secret = await svc.rotate(secret!.id, { value, expectedLatestVersion: b.expectedVersion }, { agentId: actor.agentId });
          }
          await tx.update(companySecretVersions).set({ status: "disabled", revokedAt: new Date() }).where(and(eq(companySecretVersions.secretId, secret.id), sql`${companySecretVersions.version} < ${secret.latestVersion}`));
          await tx.update(companySecretProposals).set({ status: "approved", resolvedByUserId: null, resolvedAt: new Date(),
            resolutionReason: `Applied by operator ${actor.agentId} under ${p.approvalId}`, createdSecretId: secret.id,
            valueCiphertext: null, ciphertextScrubbedAt: new Date(), updatedAt: new Date(),
          }).where(eq(companySecretProposals.id, source.id));
        }
        if (b.operation === "disable") secret = await svc.update(secret!.id, { status: "disabled" });
        let bindingId: string | null = binding?.id ?? null;
        if (b.operation === "bind") {
          const created = await svc.createBinding({ companyId, secretId: secret!.id, targetType: "agent", targetId: b.targetAgentId,
            configPath: p.alias, versionSelector: "latest", label: p.approvalId });
          config[p.alias] = { type: "secret_ref", secretId: secret!.id, version: "latest" };
          await tx.update(agents).set({ adapterConfig: config, updatedAt: new Date() }).where(eq(agents.id, target.id));
          bindingId = created.id;
        }
        if (b.operation === "unbind" && binding) {
          delete config[p.alias];
          await tx.update(agents).set({ adapterConfig: config, updatedAt: new Date() }).where(eq(agents.id, target.id));
          await tx.delete(companySecretBindings).where(eq(companySecretBindings.id, binding.id));
          bindingId = null;
        }
        const result = { operationId: b.operationId, operation: b.operation, approvalId: p.approvalId,
          companyId, actorAgentId: actor.agentId, runId: actor.runId, issueId: b.issueId,
          targetAgentId: b.targetAgentId, credentialRole: b.credentialRole, serviceId: p.serviceId,
          alias: p.alias, secretKey: key, secretId: secret?.id ?? null, provider: "local_encrypted",
          status: secret?.status ?? "absent", latestVersion: secret?.latestVersion ?? 0, bindingId,
          timestamp: new Date().toISOString() };
        await tx.insert(activityLog).values({ companyId, actorType: "agent", actorId: actor.agentId!, agentId: actor.agentId,
          runId: actor.runId, responsibleUserId: run.responsibleUserId, action: ACTION,
          entityType: "staff_secret_operation", entityId: b.operationId,
          details: { requestHash, result, approvalId: p.approvalId, issueId: b.issueId, sourceProposalId: b.source?.proposalId ?? null } });
        return result;
      });
    } catch (error) {
      if (error instanceof HttpError && [403, 409, 422].includes(error.status)) throw error;
      // Provider/DB error messages can contain protected material or paths.
      throw new HttpError(503, "Protected production secret operation failed; reconcile the same operation identity");
    }
  };
}
