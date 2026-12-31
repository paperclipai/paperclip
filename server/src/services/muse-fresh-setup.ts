import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  agents, agentWakeupRequests, approvals, companies, companyMemberships, externalAgentHolds, heartbeatRuns,
  issues, mcpOauthGrants, museAgentBindings as bindings, museRunnerAssignments, type Db,
} from "@paperclipai/db";
import {
  MUSE_RESOURCE_PATH, MUSE_TICKET_TTL_MS, type AgentConnectionSubject, type MuseFreshSetupReview,
} from "@paperclipai/shared";
import { conflict, HttpError } from "../errors.js";
import { canConfigureAgentConnection } from "../modules/agent-lifecycle/index.js";
import { authorizationService } from "./authorization.js";
import { assertMuseCurrentAuthority, inspectMuseConnectionCredential, museIdentity } from "./muse-identity.js";
import { z } from "zod";
import { readBuildCommit } from "../build-commit.js";

const configSchema = z.object({
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  origin: z.string().url().refine(value => new URL(value).protocol === "https:" && new URL(value).origin === value),
  companyId: z.uuid(), operatorId: z.string().min(1), agentId: z.uuid(), sourceAgentId: z.uuid(),
  sourceBindingId: z.uuid(), sourceGrantId: z.uuid(), sourceGeneration: z.number().int().positive(),
  expiresAt: z.iso.datetime(),
}).strict().refine(c => c.agentId !== c.sourceAgentId);
export type MuseFreshSetupConfig = z.infer<typeof configSchema>;
export type MuseFreshSetup = ReturnType<typeof createMuseFreshSetup>;

export function readMuseFreshSetupConfig(): MuseFreshSetupConfig | undefined {
  const raw = process.env.PAPERCLIP_MUSE_FRESH_SETUP;
  if (!raw) return undefined;
  try {
    return configSchema.parse(JSON.parse(raw));
  } catch {
    throw new Error("Invalid PAPERCLIP_MUSE_FRESH_SETUP. Supply one approved Muse installation or remove it.");
  }
}

type Binding = typeof bindings.$inferSelect;
type Operator = { companyId: string; agentId: string; operatorId: string; source: "cloud_tenant" | "session" };
type Proof = { id: string; expiresAt: number; scope: string };
const unavailable = () => conflict("Muse setup changed. Refresh the invitation and verify the test worker again.");
const prefix = "muse11.";
export const isFreshMuseSecret = (value: string) => value.startsWith(prefix);
export function freshMuseTicket(review: MuseFreshSetupReview, source: Operator["source"], nonce: string) {
  return prefix + [review.id, source, (review.pendingRevision ?? 0) + 1, nonce].join(".");
}
export function freshMuseMarker(ticket: string, value: string) {
  const [, id, source, revision] = ticket.split(".");
  if (!z.uuid().safeParse(id).success || (source !== "session" && source !== "cloud_tenant") ||
      !/^[1-9][0-9]{0,9}$/.test(revision)) return prefix + value;
  return prefix + [id, source, revision, value].join(".");
}

async function readScope(db: Db, config: MuseFreshSetupConfig, source?: Operator["source"]) {
  const { companyId, agentId, operatorId, sourceAgentId, sourceBindingId, sourceGrantId, sourceGeneration } = config;
  const [owner] = await db.select().from(companyMemberships).where(and(
    eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
    eq(companyMemberships.principalId, operatorId), eq(companyMemberships.status, "active"),
  )).for("share");
  if (owner?.membershipRole !== "owner" || !await museIdentity(db).enabled(db)) throw unavailable();
  if (source) {
    const auth = authorizationService(db);
    for (const id of [sourceAgentId, agentId]) {
      const decision = await auth.decide({
        actor: { type: "board", userId: operatorId, source, ignoreInstanceAdmin: true },
        action: "agent_config:update", resource: { type: "agent", companyId, agentId: id },
        scope: { requiresChangeGrant: true },
      });
      if (!decision.allowed) throw unavailable();
    }
  }
  const [worker] = await db.select().from(bindings).where(and(
    eq(bindings.companyId, companyId), eq(bindings.agentId, sourceAgentId), eq(bindings.operatorId, operatorId),
    eq(bindings.id, sourceBindingId), eq(bindings.generation, sourceGeneration), eq(bindings.grantId, sourceGrantId),
    isNull(bindings.revokedAt),
  )).for("share");
  if (!worker?.verifiedReplyAt || !worker.pairedAt || !worker.receiverContactAt || worker.clientVersion !== "10" ||
      worker.qualificationId || worker.status !== "ready") throw unavailable();
  const [grant] = await db.select().from(mcpOauthGrants).where(and(
    eq(mcpOauthGrants.companyId, companyId), eq(mcpOauthGrants.agentId, sourceAgentId),
    eq(mcpOauthGrants.userId, operatorId), eq(mcpOauthGrants.id, sourceGrantId), isNull(mcpOauthGrants.revokedAt),
  )).for("share");
  const resource = config.origin + MUSE_RESOURCE_PATH;
  if (!grant || grant.resource !== resource ||
      (await inspectMuseConnectionCredential(db, worker, resource)).state !== "active") throw unavailable();
  const active = await assertMuseCurrentAuthority(db, worker);
  if (active.status !== "idle" || !active.noLifecycleHolds || active.lifecycleState !== "ready") throw unavailable();

  const [company] = await db.select().from(companies).where(and(eq(companies.id, companyId), eq(companies.status, "active"))).for("share");
  const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId))).for("share");
  if (!company || !agent || agent.adapterType !== "paperclip_runner" || agent.adapterConfig.provider !== "muse" ||
      !canConfigureAgentConnection(agent) || agent.lifecycleHolds.length ||
      !["idle", "paused"].includes(agent.status)) throw unavailable();
  const [member] = await db.select().from(companyMemberships).where(and(
    eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "agent"),
    eq(companyMemberships.principalId, agentId), eq(companyMemberships.status, "active"),
  )).for("share");
  if (!member) throw unavailable();
  const [hold] = await db.select({ id: externalAgentHolds.id }).from(externalAgentHolds).where(and(
    eq(externalAgentHolds.companyId, companyId), inArray(externalAgentHolds.agentId, [agentId, sourceAgentId]),
    isNull(externalAgentHolds.releasedAt),
  )).limit(1);
  if (hold) throw unavailable();
  const [approval] = await db.select({ id: approvals.id }).from(approvals).where(and(
    eq(approvals.companyId, companyId), eq(approvals.type, "hire_agent"),
    sql`${approvals.payload}->>'agentId' = ${agentId}`, sql`${approvals.status} <> 'approved'`,
  )).limit(1);
  if (approval) throw unavailable();
  const [work] = await db.select({ id: agents.id }).from(agents).where(and(
    eq(agents.companyId, companyId), eq(agents.id, agentId),
    sql`(exists (select 1 from ${heartbeatRuns} where ${heartbeatRuns.companyId} = ${companyId} and ${heartbeatRuns.agentId} = ${agentId})
      or exists (select 1 from ${museRunnerAssignments} where ${museRunnerAssignments.companyId} = ${companyId} and ${museRunnerAssignments.agentId} = ${agentId})
      or exists (select 1 from ${agentWakeupRequests} where ${agentWakeupRequests.companyId} = ${companyId} and ${agentWakeupRequests.agentId} = ${agentId})
      or exists (select 1 from ${issues} where ${issues.companyId} = ${companyId} and ${issues.assigneeAgentId} = ${agentId}))`,
  ));
  if (work) throw unavailable();
  const { museBindingId, ...adapter } = agent.adapterConfig;
  const scope = createHash("sha256").update(JSON.stringify([owner.id, owner.updatedAt, member.id, member.updatedAt, worker.revision,
    grant.id, grant.clientId, grant.scopes,
    company.name, agent.name, agent.role, agent.permissions, adapter])).digest("hex");
  return { scope, companyName: company.name, agentName: agent.name, museBindingId };
}

export function createMuseFreshSetup(input: MuseFreshSetupConfig, build: () => string | null = readBuildCommit) {
  const config = configSchema.parse(input);
  const { companyId, agentId, operatorId, commit, origin } = config;
  let proof: Proof | "unavailable" | undefined;

  function current(base: string) {
    if (proof === "unavailable") return undefined;
    if (base !== origin || build() !== commit || !proof || proof.expiresAt <= Date.now()) {
      proof = undefined;
      return undefined;
    }
    return proof;
  }
  function matches(operator: Operator) {
    return operator.companyId === companyId && operator.operatorId === operatorId && operator.agentId === agentId;
  }
  async function validate(db: Db, base: string, source: Operator["source"]) {
    const expected = current(base);
    if (!expected) throw unavailable();
    try {
      const scope = await readScope(db, config, source);
      if (expected !== current(base) || scope.scope !== expected.scope) throw unavailable();
      return { ...scope, proof: expected };
    } catch (error) {
      if (proof === expected && error instanceof HttpError && error.status < 500) proof = "unavailable";
      throw error;
    }
  }

  async function review(db: Db, operator: Operator, base: string) {
    if (!matches(operator)) return;
    const [binding, previous] = await db.select().from(bindings).where(and(
      eq(bindings.companyId, companyId), eq(bindings.agentId, agentId),
    )).limit(2);
    if (previous || binding && (binding.operatorId !== operatorId || binding.status !== "pairing" || binding.pairedAt ||
        binding.grantId || binding.revokedAt || binding.verifiedReplyAt || binding.workerActivityAt ||
        binding.clientVersion || binding.receiverContactAt || !binding.ticketHash?.startsWith(prefix))) return;
    const pending = !!binding;
    if (base !== origin || build() !== commit || Date.parse(config.expiresAt) <= Date.now()) {
      proof = undefined;
      return { review: null, pending, unavailable: true };
    }
    try {
      const scope = await validate(db, base, operator.source);
      if ((scope.museBindingId ?? null) !== (binding?.id ?? null)) throw unavailable();
      const review: MuseFreshSetupReview = {
        id: scope.proof.id, companyId, agentId, operatorId, origin, commit,
        agentName: scope.agentName, companyName: scope.companyName, expiresAt: new Date(scope.proof.expiresAt).toISOString(),
        pendingBindingId: binding?.id ?? null, pendingRevision: binding?.revision ?? null,
      };
      return { review, pending };
    } catch (error) {
      if (error instanceof HttpError && [401, 403, 409].includes(error.status)) {
        return { review: null, pending, unavailable: proof === "unavailable" };
      }
      throw error;
    }
  }

  return {
    async observe(db: Db, base: string, subject: AgentConnectionSubject, result: unknown) {
      if (base !== origin || subject.credentialSource !== "oauth" || subject.companyId !== companyId ||
          subject.authorizingUserId !== operatorId || subject.agentId !== config.sourceAgentId ||
          subject.bindingId !== config.sourceBindingId || subject.generation !== config.sourceGeneration ||
          subject.grantId !== config.sourceGrantId) return;
      if (build() !== commit || Date.parse(config.expiresAt) <= Date.now() ||
          !z.object({ bindingId: z.literal(config.sourceBindingId), generation: z.literal(config.sourceGeneration),
            supportedClientVersions: z.array(z.string()) }).safeParse(result).data?.supportedClientVersions.includes("11")) {
        proof = undefined;
        return;
      }
      const previous = proof;
      const observed = await db.transaction(tx => readScope(tx as unknown as Db, config)).catch(error => {
        if (proof === previous && error instanceof HttpError && error.status < 500) proof = "unavailable";
        return null;
      });
      if (!observed || previous !== proof || build() !== commit || Date.parse(config.expiresAt) <= Date.now()) return;
      if (current(base)?.scope === observed.scope) return;
      proof = { id: randomUUID(), scope: observed.scope, expiresAt: Math.min(Date.parse(config.expiresAt), Date.now() + MUSE_TICKET_TTL_MS) };
    },
    matches,
    review,
    async checkReview(db: Db, operator: Operator, base: string, selected: MuseFreshSetupReview) {
      const actual = await review(db, operator, base);
      if (!actual?.review || !isDeepStrictEqual(actual.review, selected)) throw unavailable();
    },
    async permits(db: Db, base: string, binding: Binding, marked: string, stage: "authorize" | "exchange") {
      const [, id, source, revision] = marked.split(".");
      const consentRevision = Number(revision) + 1;
      const challengeIssued = binding.status === "connected" && binding.pairedAt && binding.receiverContactAt &&
        binding.challengeHash && binding.challengeExpiresAt && binding.challengeExpiresAt > new Date() &&
        !binding.verifiedReplyAt && !binding.clientVersion;
      const expectedRevision = stage === "authorize" ? Number(revision) : consentRevision + (challengeIssued ? 1 : 0);
      if (id !== current(base)?.id || (source !== "session" && source !== "cloud_tenant") ||
          binding.generation !== 1 || binding.revision !== expectedRevision ||
          binding.operatorId !== operatorId || binding.agentId !== agentId || binding.companyId !== companyId) return false;
      try {
        const scope = await validate(db, base, source);
        return scope.museBindingId === binding.id && scope.proof.id === id;
      } catch (error) {
        if (error instanceof HttpError) return false;
        throw error;
      }
    },
  };
}
