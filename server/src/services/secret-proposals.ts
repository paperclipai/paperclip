import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { updateAgentConfigurationInTransaction } from "./agent-configuration-transaction.js";
import {
  cascadeRejectDependentProposals,
  createBindingInteraction,
  createSecretInteraction,
  reflectProposalLifecycleOnInteraction,
} from "./secret-proposal-interactions.js";
import { withAgentAppearance } from "@paperclipai/shared";
import { and, count, desc, eq, gte, inArray, lte, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  authUsers,
  companySecretBindings,
  companySecretProposals,
  companySecrets,
  heartbeatRuns,
  issues,
  userSecretDeclarations,
  userSecretDefinitions,
} from "@paperclipai/db";
import type { SecretProvider } from "@paperclipai/shared";
import { badRequest, conflict, forbidden, HttpError, notFound, unprocessable } from "../errors.js";
import { getSecretProvider } from "../secrets/provider-registry.js";
import { agentService } from "./agents.js";
import { logActivity } from "./activity-log.js";
import { normalizeSecretKey, secretService } from "./secrets.js";

const CONFIG_PATH_RE = /^(?:env\.[A-Za-z_][A-Za-z0-9_]*|access\.[A-Za-z_][A-Za-z0-9_]*)$/;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ENV_VAR_NAME_LENGTH = 200;
const SECRET_NAME_RE = /^[^/\s]+(?:\/[^/\s]+)*$/;

function deriveDefaultEnvVarName(rawLeaf: string): string | null {
  const normalized = rawLeaf
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!normalized || normalized.length > MAX_ENV_VAR_NAME_LENGTH || !ENV_VAR_NAME_RE.test(normalized)) {
    return null;
  }
  return normalized;
}
const MAX_PENDING_PROPOSALS_PER_AGENT = 20;
const MAX_PROPOSALS_PER_MINUTE = 20;
const MAX_SECRET_VALUE_BYTES = 64 * 1024;
const PENDING_EXPIRY_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_PROPOSAL_LIST_LIMIT = 100;
const DEFAULT_EXPIRY_SWEEP_LIMIT = 100;

export type SecretProposalTerminalStatus = "approved" | "rejected" | "withdrawn" | "expired";

export type ProposalRunContext = {
  companyId: string;
  heartbeatRunId: string;
  registerForRedaction: (value: string) => void | Promise<void>;
};

type Proposal = typeof companySecretProposals.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function loadRunContext(db: Db, context: Pick<ProposalRunContext, "companyId" | "heartbeatRunId">) {
  const run = await db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, context.heartbeatRunId),
    eq(heartbeatRuns.companyId, context.companyId),
  )).then((rows) => rows[0] ?? null);
  if (!run) throw forbidden("Secret proposals require a verified run-bound agent token");
  const issue = await db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, context.companyId),
    or(eq(issues.executionRunId, run.id), eq(issues.checkoutRunId, run.id)),
  )).then((rows) => rows[0] ?? null);
  if (issue) return { run, originIssueId: issue.id };
  const snapshot = asRecord(run.contextSnapshot);
  const snapshotIssueId = typeof snapshot.issueId === "string" && UUID_RE.test(snapshot.issueId)
    ? snapshot.issueId
    : null;
  if (!snapshotIssueId) return { run, originIssueId: null };
  const fallbackIssue = await db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.id, snapshotIssueId),
    eq(issues.companyId, context.companyId),
  )).then((rows) => rows[0] ?? null);
  return { run, originIssueId: fallbackIssue?.id ?? null };
}

async function ancestorIds(db: Db, companyId: string, agentId: string, lockForUpdate = false) {
  const query = db.select({ id: agents.id, reportsTo: agents.reportsTo }).from(agents)
    .where(eq(agents.companyId, companyId));
  const rows = lockForUpdate ? await query.for("update") : await query;
  const byId = new Map(rows.map((row) => [row.id, row.reportsTo]));
  if (!byId.has(agentId)) throw notFound("Agent not found");
  const result: string[] = [];
  const seen = new Set<string>([agentId]);
  let current = byId.get(agentId) ?? null;
  while (current && !seen.has(current)) {
    result.push(current);
    seen.add(current);
    current = byId.get(current) ?? null;
  }
  return result;
}

function bindingTargetAllowed(proposerAgentId: string, targetAgentId: string, targetAncestorIds: string[]) {
  return proposerAgentId === targetAgentId || targetAncestorIds.includes(proposerAgentId);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function createSecretProposalsService(db: Db) {
  async function getById(companyId: string, proposalId: string, dbClient: Db = db, lockForUpdate = false) {
    const query = dbClient.select().from(companySecretProposals).where(and(
      eq(companySecretProposals.id, proposalId),
      eq(companySecretProposals.companyId, companyId),
    ));
    if (lockForUpdate) return query.for("update").then((rows) => rows[0] ?? null);
    return query.then((rows) => rows[0] ?? null);
  }

  async function requirePending(companyId: string, proposalId: string, dbClient: Db = db, lockForUpdate = false) {
    const proposal = await getById(companyId, proposalId, dbClient, lockForUpdate);
    if (!proposal) throw notFound("Secret proposal not found");
    if (proposal.status !== "pending") throw conflict("Only pending proposals can be resolved");
    return proposal;
  }

  function assertNotExpired(proposal: Proposal) {
    if (proposal.expiresAt.getTime() <= Date.now()) {
      throw conflict("Expired proposals cannot be approved");
    }
  }

  type CreationQuotaInput = { companyId: string; agentId: string; runId: string; issueId: string | null };

  async function creationQuotaDenial(dbClient: Db, input: CreationQuotaInput) {
    const [pending, recent] = await Promise.all([
      dbClient.select({ value: count() }).from(companySecretProposals).where(and(
        eq(companySecretProposals.companyId, input.companyId),
        eq(companySecretProposals.proposedByAgentId, input.agentId),
        eq(companySecretProposals.status, "pending"),
      )).then((rows) => Number(rows[0]?.value ?? 0)),
      dbClient.select({ value: count() }).from(companySecretProposals).where(and(
        eq(companySecretProposals.companyId, input.companyId),
        eq(companySecretProposals.proposedByAgentId, input.agentId),
        gte(companySecretProposals.createdAt, new Date(Date.now() - 60_000)),
      )).then((rows) => Number(rows[0]?.value ?? 0)),
    ]);
    const denial = pending >= MAX_PENDING_PROPOSALS_PER_AGENT
      ? { code: "pending_cap", message: `Agents may have at most ${MAX_PENDING_PROPOSALS_PER_AGENT} pending secret proposals` }
      : recent >= MAX_PROPOSALS_PER_MINUTE
        ? { code: "rate_limit", message: `Agents may create at most ${MAX_PROPOSALS_PER_MINUTE} secret proposals per minute` }
        : null;
    return denial ? { ...denial, pending, recent } : null;
  }

  async function createWithinQuota<T>(input: CreationQuotaInput, create: (txDb: Db) => Promise<T>) {
    const result = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${input.companyId}), hashtext(${input.agentId}))`);
      const denial = await creationQuotaDenial(txDb, input);
      if (denial) {
        await logActivity(txDb, {
          companyId: input.companyId,
          actorType: "agent",
          actorId: input.agentId,
          action: "secret.proposal.denied",
          entityType: "agent",
          entityId: input.agentId,
          agentId: input.agentId,
          runId: input.runId,
          details: { code: denial.code, issueId: input.issueId, pending: denial.pending, recent: denial.recent },
        });
        return { denial, value: null };
      }
      await notifyDeliveryWork(txDb, DELIVERY_QUEUES.secretProposalExpiry, input.companyId);
      return { denial: null, value: await create(txDb) };
    });
    if (result.denial) throw unprocessable(result.denial.message);
    return result.value as T;
  }

  async function recordCreated(proposal: Proposal, dbClient: Db = db) {
    await logActivity(dbClient, {
      companyId: proposal.companyId,
      actorType: "agent",
      actorId: proposal.proposedByAgentId,
      action: "secret.proposal.created",
      entityType: "company_secret_proposal",
      entityId: proposal.id,
      agentId: proposal.proposedByAgentId,
      runId: proposal.originRunId,
      details: {
        kind: proposal.kind,
        issueId: proposal.originIssueId,
        targetAgentId: proposal.targetId,
        configPath: proposal.configPath,
        selfEnvVarName: proposal.selfEnvVarName,
        valueFingerprintSha256: proposal.valueFingerprintSha256,
      },
    });
  }

  async function createSecret(context: ProposalRunContext, input: {
    name: string;
    key?: string | null;
    description?: string | null;
    value: string;
    justification: string;
    grantSelfAccess?: boolean;
    envVarName?: string | null;
    targetAgentId?: string | null;
  }) {
    if (typeof input.name !== "string") throw unprocessable("Secret name is required");
    if (typeof input.justification !== "string") throw unprocessable("Justification is required");
    if (input.grantSelfAccess !== undefined && typeof input.grantSelfAccess !== "boolean") {
      throw unprocessable("grantSelfAccess must be a boolean");
    }
    if (input.envVarName !== undefined && input.envVarName !== null && typeof input.envVarName !== "string") {
      throw unprocessable("envVarName must be a string");
    }
    if (input.targetAgentId !== undefined && input.targetAgentId !== null && typeof input.targetAgentId !== "string") {
      throw unprocessable("targetAgentId must be a string");
    }
    const name = input.name.trim();
    const justification = input.justification.trim();
    const description = input.description?.trim() || null;
    if (!SECRET_NAME_RE.test(name)) throw unprocessable("Secret name must be a slash-separated path without empty segments");
    if (name.length > 500) throw unprocessable("Secret name must be at most 500 characters");
    if (description && description.length > 2000) {
      throw unprocessable("Secret description must be at most 2000 characters");
    }
    if (!justification) throw unprocessable("Justification is required");
    if (justification.length > 20000) {
      throw unprocessable("Justification must be at most 20000 characters");
    }
    if (!input.value) throw unprocessable("Secret value is required");
    if (Buffer.byteLength(input.value, "utf8") > MAX_SECRET_VALUE_BYTES) {
      throw unprocessable(`Secret value must be at most ${MAX_SECRET_VALUE_BYTES} bytes`);
    }
    const trimmedEnvVarName = typeof input.envVarName === "string" ? input.envVarName.trim() : "";
    if (input.envVarName !== undefined && input.envVarName !== null && !trimmedEnvVarName) {
      throw unprocessable("envVarName must be a valid environment variable name (e.g. MY_API_KEY)");
    }
    if (input.grantSelfAccess === false && trimmedEnvVarName) {
      throw unprocessable("envVarName cannot be provided when grantSelfAccess is false");
    }
    const proposedKey = normalizeSecretKey(input.key?.trim() || name.split("/").at(-1) || "");
    if (!proposedKey) throw unprocessable("Secret key is required");
    const wantsSelfAccess = input.grantSelfAccess === true || Boolean(trimmedEnvVarName);
    let selfEnvVarName: string | null = null;
    if (wantsSelfAccess) {
      if (trimmedEnvVarName) {
        if (trimmedEnvVarName.length > MAX_ENV_VAR_NAME_LENGTH || !ENV_VAR_NAME_RE.test(trimmedEnvVarName)) {
          throw unprocessable("envVarName must be a valid environment variable name (e.g. MY_API_KEY)");
        }
        selfEnvVarName = trimmedEnvVarName;
      } else {
        const derived = deriveDefaultEnvVarName(input.key?.trim() || name.split("/").at(-1) || "");
        if (!derived) {
          throw unprocessable("Could not derive a valid environment variable name from secret name; specify envVarName explicitly");
        }
        selfEnvVarName = derived;
      }
    }
    const { run, originIssueId } = await loadRunContext(db, context);
    if (input.targetAgentId !== undefined && input.targetAgentId !== null) {
      if (input.targetAgentId.trim() !== run.agentId) {
        throw forbidden("Secret proposals can only request env var access for the proposing agent itself");
      }
    }
    const prepared = await getSecretProvider("local_encrypted").createSecret({ value: input.value });
    await context.registerForRedaction(input.value);
    return createWithinQuota(
      { companyId: context.companyId, agentId: run.agentId, runId: run.id, issueId: originIssueId },
      async (txDb) => {
        const proposal = await txDb.insert(companySecretProposals).values({
          companyId: context.companyId,
          kind: "secret",
          proposedName: name,
          proposedKey,
          proposedDescription: description,
          selfEnvVarName,
          justification,
          valueCiphertext: prepared.material,
          valueFingerprintSha256: prepared.fingerprintSha256 ?? prepared.valueSha256,
          valueLength: Buffer.byteLength(input.value, "utf8"),
          proposedByAgentId: run.agentId,
          originIssueId,
          originRunId: run.id,
          expiresAt: new Date(Date.now() + PENDING_EXPIRY_MS),
        }).returning().then((rows) => rows[0]);
        await recordCreated(proposal, txDb);
        return createSecretInteraction(txDb, proposal);
      },
    );
  }

  async function createBinding(context: Pick<ProposalRunContext, "companyId" | "heartbeatRunId">, input: {
    secretId?: string | null;
    sourceConfigPath?: string | null;
    secretProposalId?: string | null;
    targetAgentId?: string | null;
    configPath: string;
    justification: string;
    bindingTargetPolicy: "self_and_reports";
  }) {
    const referenceCount = [input.secretId, input.sourceConfigPath, input.secretProposalId]
      .filter((value) => Boolean(value)).length;
    if (referenceCount !== 1) {
      throw badRequest(
        "Binding proposals require exactly one of secretId, sourceConfigPath, or secretProposalId",
      );
    }
    if (!CONFIG_PATH_RE.test(input.configPath)) throw unprocessable("configPath must use env.<KEY> or access.<ALIAS>");
    if (input.sourceConfigPath && !CONFIG_PATH_RE.test(input.sourceConfigPath)) {
      throw unprocessable("sourceConfigPath must use env.<KEY> or access.<ALIAS>");
    }
    if (typeof input.justification !== "string" || !input.justification.trim()) {
      throw unprocessable("Justification is required");
    }
    if (input.justification.trim().length > 20_000) throw unprocessable("Justification must be at most 20000 characters");
    const { run, originIssueId } = await loadRunContext(db, context);
    const targetAgentId = input.targetAgentId ?? run.agentId;
    const [proposerAncestors, targetAncestors] = await Promise.all([
      ancestorIds(db, context.companyId, run.agentId),
      ancestorIds(db, context.companyId, targetAgentId),
    ]);
    if (!bindingTargetAllowed(run.agentId, targetAgentId, targetAncestors)) {
      throw forbidden("Binding proposals may target only the proposing agent or its reports");
    }
    let resolvedSecretId = input.secretId ?? null;
    let sourceSecretLabel: string | null = null;
    if (input.sourceConfigPath) {
      const sourceBinding = await db.select({ secretId: companySecretBindings.secretId })
        .from(companySecretBindings)
        .where(and(
          eq(companySecretBindings.companyId, context.companyId),
          eq(companySecretBindings.targetType, "agent"),
          eq(companySecretBindings.targetId, run.agentId),
          eq(companySecretBindings.configPath, input.sourceConfigPath),
        ))
        .then((rows) => rows[0] ?? null);
      if (sourceBinding) {
        resolvedSecretId = sourceBinding.secretId;
      } else if (run.responsibleUserId) {
        const sourceDeclaration = await db
          .select({ secretId: companySecrets.id })
          .from(userSecretDeclarations)
          .innerJoin(companySecrets, and(
            eq(companySecrets.companyId, context.companyId),
            eq(companySecrets.scope, "user"),
            eq(companySecrets.ownerUserId, run.responsibleUserId),
            eq(companySecrets.userSecretDefinitionId, userSecretDeclarations.userSecretDefinitionId),
            eq(companySecrets.status, "active"),
          ))
          .where(and(
            eq(userSecretDeclarations.companyId, context.companyId),
            eq(userSecretDeclarations.targetType, "agent"),
            eq(userSecretDeclarations.targetId, run.agentId),
            eq(userSecretDeclarations.configPath, input.sourceConfigPath),
          ))
          .then((rows) => rows[0] ?? null);
        resolvedSecretId = sourceDeclaration?.secretId ?? null;
      }
      if (!resolvedSecretId) throw notFound("Source secret binding not found");
    }
    if (resolvedSecretId) {
      const secret = await db.select().from(companySecrets).where(and(
        eq(companySecrets.id, resolvedSecretId),
        eq(companySecrets.companyId, context.companyId),
      )).then((rows) => rows[0] ?? null);
      const sourceBindingAllowsUserSecret = Boolean(input.sourceConfigPath) && secret?.scope === "user";
      if (
        !secret
        || secret.status === "deleted"
        || (secret.scope !== "company" && !sourceBindingAllowsUserSecret)
      ) {
        throw notFound("Secret not found");
      }
      sourceSecretLabel = secret.name;
    }
    return createWithinQuota(
      { companyId: context.companyId, agentId: run.agentId, runId: run.id, issueId: originIssueId },
      async (txDb) => {
        if (resolvedSecretId) {
          // Hold the secret against a concurrent delete: the delete marks it
          // deleted first, then settles the proposals that reference it.
          const live = await txDb.select({ status: companySecrets.status }).from(companySecrets)
            .where(eq(companySecrets.id, resolvedSecretId)).for("share").then((rows) => rows[0] ?? null);
          if (!live || live.status === "deleted") throw notFound("Secret not found");
        }
        if (input.secretProposalId) {
          const dependency = await txDb.select().from(companySecretProposals).where(and(
            eq(companySecretProposals.id, input.secretProposalId),
            eq(companySecretProposals.companyId, context.companyId),
          )).for("update").then((rows) => rows[0] ?? null);
          if (!dependency || dependency.kind !== "secret") throw notFound("Secret proposal not found");
          if (dependency.status !== "pending") {
            throw unprocessable(
              "Prerequisite secret proposal is no longer pending; use secretId to reference an approved secret",
            );
          }
          sourceSecretLabel = dependency.proposedName;
        }
        const proposal = await txDb.insert(companySecretProposals).values({
          companyId: context.companyId,
          kind: "binding",
          justification: input.justification.trim(),
          secretId: resolvedSecretId,
          secretProposalId: input.secretProposalId ?? null,
          targetType: "agent",
          targetId: targetAgentId,
          configPath: input.configPath,
          bindingTargetPolicySnapshot: input.bindingTargetPolicy,
          proposerAncestorIdsSnapshot: proposerAncestors,
          targetAncestorIdsSnapshot: targetAncestors,
          proposedByAgentId: run.agentId,
          originIssueId,
          originRunId: run.id,
          expiresAt: new Date(Date.now() + PENDING_EXPIRY_MS),
        }).returning().then((rows) => rows[0]);
        await recordCreated(proposal, txDb);
        if (!sourceSecretLabel) throw conflict("Binding proposal source secret label is unavailable");
        return createBindingInteraction(txDb, proposal, sourceSecretLabel);
      },
    );
  }

  async function enrichMany(proposals: Proposal[]) {
    if (proposals.length === 0) return [];
    const agentIds = Array.from(
      new Set(
        proposals.flatMap((p) => (p.targetId ? [p.proposedByAgentId, p.targetId] : [p.proposedByAgentId])),
      ),
    );
    const issueIds = Array.from(
      new Set(proposals.map((p) => p.originIssueId).filter((id): id is string => Boolean(id))),
    );
    const runIds = Array.from(
      new Set(proposals.map((p) => p.originRunId).filter((id): id is string => Boolean(id))),
    );
    const secretIds = Array.from(
      new Set(proposals.map((p) => p.secretId).filter((id): id is string => Boolean(id))),
    );
    const secretProposalIds = Array.from(
      new Set(proposals.map((p) => p.secretProposalId).filter((id): id is string => Boolean(id))),
    );

    const [agentRows, issueRows, runRows, secretRows, secretProposalRows] = await Promise.all([
      agentIds.length > 0
        ? db.select({ id: agents.id, name: agents.name, icon: agents.icon, appearance: agents.appearance })
            .from(agents)
            .where(inArray(agents.id, agentIds))
        : Promise.resolve([]),
      issueIds.length > 0
        ? db.select({
            id: issues.id,
            key: issues.identifier,
            title: issues.title,
            responsibleUserId: issues.responsibleUserId,
            createdByUserId: issues.createdByUserId,
          }).from(issues).where(inArray(issues.id, issueIds))
        : Promise.resolve([]),
      runIds.length > 0
        ? db.select({ id: heartbeatRuns.id, responsibleUserId: heartbeatRuns.responsibleUserId })
            .from(heartbeatRuns)
            .where(inArray(heartbeatRuns.id, runIds))
        : Promise.resolve([]),
      secretIds.length > 0
        ? db.select({ id: companySecrets.id, name: companySecrets.name })
            .from(companySecrets)
            .where(inArray(companySecrets.id, secretIds))
        : Promise.resolve([]),
      secretProposalIds.length > 0
        ? db.select({ id: companySecretProposals.id, proposedName: companySecretProposals.proposedName })
            .from(companySecretProposals)
            .where(inArray(companySecretProposals.id, secretProposalIds))
        : Promise.resolve([]),
    ]);

    const agentById = new Map(agentRows.map((row) => [row.id, row]));
    const issueById = new Map(issueRows.map((row) => [row.id, row]));
    const runById = new Map(runRows.map((row) => [row.id, row]));
    const secretById = new Map(secretRows.map((row) => [row.id, row]));
    const secretProposalById = new Map(secretProposalRows.map((row) => [row.id, row]));

    const responsibleUserIds = Array.from(
      new Set(
        proposals
          .map((proposal) => {
            const originRun = proposal.originRunId ? runById.get(proposal.originRunId) : undefined;
            const originIssueRow = proposal.originIssueId ? issueById.get(proposal.originIssueId) : undefined;
            return (
              originRun?.responsibleUserId
              ?? originIssueRow?.responsibleUserId
              ?? originIssueRow?.createdByUserId
              ?? null
            );
          })
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const userRows = responsibleUserIds.length > 0
      ? await db
          .select({ id: authUsers.id, name: authUsers.name, image: authUsers.image })
          .from(authUsers)
          .where(inArray(authUsers.id, responsibleUserIds))
      : [];
    const userById = new Map(userRows.map((row) => [row.id, row]));

    return proposals.map((proposal) => {
      const proposer = agentById.get(proposal.proposedByAgentId) ?? null;
      if (!proposer) throw notFound("Proposal agent not found");
      const target = proposal.targetId ? (agentById.get(proposal.targetId) ?? null) : null;
      const originIssueRow = proposal.originIssueId ? (issueById.get(proposal.originIssueId) ?? null) : null;
      const originRun = proposal.originRunId ? (runById.get(proposal.originRunId) ?? null) : null;
      const secret = proposal.secretId ? (secretById.get(proposal.secretId) ?? null) : null;
      const secretProposal = proposal.secretProposalId
        ? (secretProposalById.get(proposal.secretProposalId) ?? null)
        : null;
      const responsibleUserId =
        originRun?.responsibleUserId
        ?? originIssueRow?.responsibleUserId
        ?? originIssueRow?.createdByUserId
        ?? null;
      const responsibleUser = responsibleUserId ? (userById.get(responsibleUserId) ?? null) : null;
      const originIssue = originIssueRow
        ? { id: originIssueRow.id, key: originIssueRow.key, title: originIssueRow.title }
        : null;
      const {
        valueCiphertext: _ciphertext,
        bindingTargetPolicySnapshot: _policy,
        proposerAncestorIdsSnapshot: _proposerAncestors,
        targetAncestorIdsSnapshot: _targetAncestors,
        ...safe
      } = proposal;
      return {
        ...safe,
        secretName: secret?.name ?? null,
        secretProposalName: secretProposal?.proposedName ?? null,
        proposedBy: withAgentAppearance(proposer),
        responsibleUser,
        target: target ? withAgentAppearance(target) : null,
        originIssue,
      };
    });
  }

  async function enrich(proposal: Proposal) {
    const [enriched] = await enrichMany([proposal]);
    return enriched;
  }

  async function listForAgent(
    companyId: string,
    agentId: string,
    options: { limit?: number; offset?: number } = {},
  ) {
    const rows = await db.select().from(companySecretProposals).where(and(
      eq(companySecretProposals.companyId, companyId),
      or(
        eq(companySecretProposals.proposedByAgentId, agentId),
        and(eq(companySecretProposals.kind, "binding"), eq(companySecretProposals.targetId, agentId)),
      ),
    )).orderBy(desc(companySecretProposals.createdAt))
      .limit(options.limit ?? DEFAULT_PROPOSAL_LIST_LIMIT)
      .offset(options.offset ?? 0);
    return enrichMany(rows);
  }

  async function listForBoard(
    companyId: string,
    status?: string | null,
    options: { limit?: number; offset?: number; order?: "created" | "resolved"; originIssueId?: string | null } = {},
  ) {
    const rows = await db.select().from(companySecretProposals).where(and(
      eq(companySecretProposals.companyId, companyId),
      status ? eq(companySecretProposals.status, status) : undefined,
      options.originIssueId ? eq(companySecretProposals.originIssueId, options.originIssueId) : undefined,
    )).orderBy(
      // "resolved" puts the most recent decisions first; undecided rows follow by age.
      ...(options.order === "resolved"
        ? [sql`${companySecretProposals.resolvedAt} desc nulls last`, desc(companySecretProposals.createdAt)]
        : [desc(companySecretProposals.createdAt)]),
    )
      .limit(options.limit ?? DEFAULT_PROPOSAL_LIST_LIMIT)
      .offset(options.offset ?? 0);
    return enrichMany(rows);
  }

  async function assertBindingSnapshotCurrent(proposal: Proposal, dbClient: Db = db, lockForUpdate = false) {
    if (proposal.kind !== "binding" || !proposal.targetId) return;
    const snapshotAllowed = proposal.bindingTargetPolicySnapshot === "self_and_reports"
      && bindingTargetAllowed(proposal.proposedByAgentId, proposal.targetId, proposal.targetAncestorIdsSnapshot ?? []);
    const currentTargetAncestors = await ancestorIds(
      dbClient,
      proposal.companyId,
      proposal.targetId,
      lockForUpdate,
    );
    const currentAllowed = bindingTargetAllowed(proposal.proposedByAgentId, proposal.targetId, currentTargetAncestors);
    if (!snapshotAllowed || !currentAllowed) {
      throw conflict("Binding proposal target is no longer allowed by its proposal-time and current chain-of-command policy");
    }
  }

  async function applySecretApproval(txDb: Db, proposal: Proposal, input: {
    resolvedByUserId: string;
    overrides?: { name?: string; description?: string | null; providerConfigId?: string | null };
  }) {
    if (!proposal.valueCiphertext) throw conflict("Proposed secret value is no longer available");
    const name = input.overrides?.name?.trim() || proposal.proposedName || "";
    if (!SECRET_NAME_RE.test(name)) throw unprocessable("Secret name must be a slash-separated path without empty segments");
    const value = await getSecretProvider("local_encrypted").resolveVersion({
      material: proposal.valueCiphertext,
      externalRef: null,
    });
    const secrets = secretService(txDb);
    const providerConfigId = input.overrides?.providerConfigId ?? null;
    const providerConfig = providerConfigId
      ? await secrets.getProviderConfigById(providerConfigId)
      : null;
    if (providerConfigId && (!providerConfig || providerConfig.companyId !== proposal.companyId)) {
      throw notFound("Provider vault not found");
    }
    const provider = (providerConfig?.provider ?? "local_encrypted") as SecretProvider;
    const created = await secrets.create(
      proposal.companyId,
      {
        name,
        key: proposal.proposedKey || normalizeSecretKey(name.split("/").at(-1) || ""),
        provider,
        providerConfigId,
        value,
        description: input.overrides?.description === undefined
          ? proposal.proposedDescription
          : input.overrides.description,
      },
      { userId: input.resolvedByUserId, agentId: proposal.proposedByAgentId },
    );
    await logActivity(txDb, {
      companyId: proposal.companyId,
      actorType: "user",
      actorId: input.resolvedByUserId,
      action: "secret.created",
      entityType: "secret",
      entityId: created.id,
      agentId: proposal.proposedByAgentId,
      runId: proposal.originRunId,
      details: { name: created.name, provider: created.provider, proposalId: proposal.id },
    });
    return created;
  }

  async function markApproved(txDb: Db, proposal: Proposal, input: {
    resolvedByUserId: string;
    createdSecretId?: string | null;
    appliedBindingConfigPath?: string | null;
  }) {
    const now = new Date();
    await notifyDeliveryWork(txDb, DELIVERY_QUEUES.secretProposalExpiry, proposal.companyId);
    const updated = await txDb.update(companySecretProposals).set({
      status: "approved",
      resolvedByUserId: input.resolvedByUserId,
      resolvedAt: now,
      createdSecretId: input.createdSecretId ?? null,
      appliedBindingConfigPath: input.appliedBindingConfigPath ?? null,
      valueCiphertext: null,
      ciphertextScrubbedAt: now,
      updatedAt: now,
    }).where(and(
      eq(companySecretProposals.id, proposal.id),
      eq(companySecretProposals.status, "pending"),
    )).returning().then((rows) => rows[0] ?? null);
    if (!updated) throw conflict("Proposal is no longer pending");
    await logActivity(txDb, {
      companyId: proposal.companyId,
      actorType: "user",
      actorId: input.resolvedByUserId,
      action: "secret.proposal.approved",
      entityType: "company_secret_proposal",
      entityId: proposal.id,
      agentId: proposal.proposedByAgentId,
      runId: proposal.originRunId,
      details: {
        issueId: proposal.originIssueId,
        createdSecretId: input.createdSecretId ?? null,
        appliedBindingConfigPath: input.appliedBindingConfigPath ?? null,
        ciphertextScrubbed: true,
      },
    });
    await reflectProposalLifecycleOnInteraction(txDb, proposal, "approved", {
      resolvedByUserId: input.resolvedByUserId,
    });
    return updated;
  }

  function isBlankConfigValue(value: unknown) {
    if (value === undefined || value === "") return true;
    const record = asRecord(value);
    return record.type === "plain" && record.value === "";
  }

  async function applyAgentSecretBinding(
    txDb: Db,
    input: {
      companyId: string;
      proposalId: string;
      targetAgentId: string;
      configPath: string;
      secret: typeof companySecrets.$inferSelect;
      resolvedByUserId: string;
    },
  ) {
    const agentSvc = agentService(txDb);
    const target = await agentSvc.getById(input.targetAgentId);
    if (!target || target.companyId !== input.companyId) throw notFound("Target agent not found");
    const adapterConfig = { ...asRecord(target.adapterConfig) };
    const [namespace, key] = input.configPath.split(".", 2);
    const userSecretDefinition = input.secret.scope === "user" && input.secret.userSecretDefinitionId
      ? await txDb.select({ key: userSecretDefinitions.key }).from(userSecretDefinitions).where(and(
          eq(userSecretDefinitions.id, input.secret.userSecretDefinitionId),
          eq(userSecretDefinitions.companyId, input.companyId),
          eq(userSecretDefinitions.status, "active"),
        )).then((rows) => rows[0] ?? null)
      : null;
    if (input.secret.scope === "user" && !userSecretDefinition) {
      throw conflict("Binding proposal user secret definition is not active");
    }
    const binding = userSecretDefinition
      ? {
          type: "user_secret_ref",
          key: userSecretDefinition.key,
          version: "latest",
          required: true,
          allowMissingOverride: false,
        }
      : { type: "secret_ref", secretId: input.secret.id, version: "latest" };
    if (namespace === "env") {
      const env = { ...asRecord(adapterConfig.env) };
      const existing = env[key];
      if (!isBlankConfigValue(existing) && JSON.stringify(existing) !== JSON.stringify(binding)) {
        throw conflict(`Agent config path already exists: ${input.configPath}`);
      }
      adapterConfig.env = { ...env, [key]: binding };
    } else {
      const existing = adapterConfig[input.configPath];
      if (!isBlankConfigValue(existing) && JSON.stringify(existing) !== JSON.stringify(binding)) {
        throw conflict(`Agent config path already exists: ${input.configPath}`);
      }
      adapterConfig[input.configPath] = binding;
    }
    const updated = await updateAgentConfigurationInTransaction(txDb, target.id, { adapterConfig }, {
      recordRevision: { createdByUserId: input.resolvedByUserId, source: "patch" },
    });
    if (!updated) throw notFound("Target agent not found");
    await logActivity(txDb, {
      companyId: input.companyId,
      actorType: "user",
      actorId: input.resolvedByUserId,
      action: "agent.updated",
      entityType: "agent",
      entityId: target.id,
      details: { adapterConfig: true, proposalId: input.proposalId, configPath: input.configPath },
    });
  }

  async function applyBindingApproval(
    txDb: Db,
    proposal: Proposal,
    secret: typeof companySecrets.$inferSelect,
    resolvedByUserId: string,
  ) {
    if (!proposal.targetId || !proposal.configPath) throw conflict("Binding proposal is incomplete");
    await applyAgentSecretBinding(txDb, {
      companyId: proposal.companyId,
      proposalId: proposal.id,
      targetAgentId: proposal.targetId,
      configPath: proposal.configPath,
      secret,
      resolvedByUserId,
    });
  }

  async function approve(companyId: string, proposalId: string, input: {
    resolvedByUserId: string;
    cascade?: boolean;
    overrides?: { name?: string; description?: string | null; providerConfigId?: string | null };
    assertCanResolve?: (proposal: Proposal, txDb: Db) => Promise<void>;
  }) {
    const loadForApproval = async (txDb: Db) => {
      const proposal = await requirePending(companyId, proposalId, txDb, true);
      assertNotExpired(proposal);
      await input.assertCanResolve?.(proposal, txDb);
      await assertBindingSnapshotCurrent(proposal, txDb, true);
      return proposal;
    };
    const saved = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      const proposal = await loadForApproval(txDb);
      if (proposal.kind === "secret") {
        const created = await applySecretApproval(txDb, proposal, input);
        let appliedBindingConfigPath: string | null = null;
        if (proposal.selfEnvVarName) {
          if (!ENV_VAR_NAME_RE.test(proposal.selfEnvVarName)) {
            throw unprocessable("Invalid self-access environment variable name");
          }
          const selfConfigPath = `env.${proposal.selfEnvVarName}`;
          await applyAgentSecretBinding(txDb, {
            companyId: proposal.companyId,
            proposalId: proposal.id,
            targetAgentId: proposal.proposedByAgentId,
            configPath: selfConfigPath,
            secret: created,
            resolvedByUserId: input.resolvedByUserId,
          });
          appliedBindingConfigPath = selfConfigPath;
        }
        return { kind: "secret" as const, proposal: await markApproved(txDb, proposal, {
          resolvedByUserId: input.resolvedByUserId,
          createdSecretId: created.id,
          appliedBindingConfigPath,
        }) };
      }

      let secretId = proposal.secretId;
      if (proposal.secretProposalId) {
        const dependency = await getById(companyId, proposal.secretProposalId, txDb, true);
        if (!dependency || dependency.kind !== "secret") throw notFound("Prerequisite secret proposal not found");
        if (dependency.status !== "pending") {
          if (dependency.status !== "approved" || !dependency.createdSecretId) {
            throw conflict(`Prerequisite secret proposal ${dependency.id} is not approvable`);
          }
          secretId = dependency.createdSecretId;
        } else {
          if (!input.cascade) {
            throw conflict(`Binding proposal requires pending secret proposal ${dependency.id}; retry with cascade=true`);
          }
          assertNotExpired(dependency);
          const created = await applySecretApproval(txDb, dependency, input);
          await markApproved(txDb, dependency, {
            resolvedByUserId: input.resolvedByUserId,
            createdSecretId: created.id,
          });
          secretId = created.id;
        }
      }
      if (!secretId) throw conflict("Binding proposal has no approved secret");
      return { kind: "binding" as const, secretId };
    });
    if (saved.kind === "secret") return saved.proposal;

    // Keep the approved secret if applying its reference fails.
    return db.transaction(async tx => {
      const txDb = tx as unknown as Db;
      const proposal = await loadForApproval(txDb);
      const liveSecret = await secretService(txDb).getById(saved.secretId);
      if (!liveSecret || liveSecret.companyId !== companyId || liveSecret.status !== "active") {
        throw conflict("Binding proposal secret is not active");
      }
      await applyBindingApproval(txDb, proposal, liveSecret, input.resolvedByUserId);
      return markApproved(txDb, proposal, {
        resolvedByUserId: input.resolvedByUserId,
        appliedBindingConfigPath: proposal.configPath,
      });
    });
  }

  async function transition(companyId: string, proposalId: string, status: Exclude<SecretProposalTerminalStatus, "approved">, input: {
    resolvedByUserId?: string | null;
    reason?: string | null;
    proposerAgentId?: string | null;
  } = {}) {
    const proposal = await requirePending(companyId, proposalId);
    if (status === "withdrawn" && proposal.proposedByAgentId !== input.proposerAgentId) {
      throw forbidden("Only the proposer can withdraw this proposal");
    }
    const now = new Date();
    return db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.secretProposalExpiry, companyId);
      const updated = await tx.update(companySecretProposals).set({
        status,
        resolvedByUserId: input.resolvedByUserId ?? null,
        resolvedAt: now,
        resolutionReason: input.reason ?? null,
        valueCiphertext: null,
        ciphertextScrubbedAt: now,
        updatedAt: now,
      }).where(and(eq(companySecretProposals.id, proposalId), eq(companySecretProposals.status, "pending")))
        .returning().then((rows) => rows[0] ?? null);
      if (!updated) throw conflict("Proposal is no longer pending");
      const actorType = input.resolvedByUserId ? "user" as const : status === "withdrawn" ? "agent" as const : "system" as const;
      const actorId = input.resolvedByUserId ?? input.proposerAgentId ?? "system";
      await logActivity(txDb, {
        companyId,
        actorType,
        actorId,
        action: `secret.proposal.${status}`,
        entityType: "company_secret_proposal",
        entityId: proposal.id,
        agentId: proposal.proposedByAgentId,
        runId: proposal.originRunId,
        details: { ciphertextScrubbed: true, issueId: proposal.originIssueId, reason: input.reason ?? null },
      });
      await cascadeRejectDependentProposals(txDb, proposal, status, {
        actorType,
        actorId,
        resolvedByUserId: input.resolvedByUserId,
        now,
      });
      await reflectProposalLifecycleOnInteraction(txDb, proposal, status, {
        resolvedByUserId: input.resolvedByUserId,
        reason: input.reason ?? (status === "expired" ? "Pending proposal expired" : null),
      });
      return updated;
    });
  }

  async function sweepExpired(
    now = new Date(),
    limit = DEFAULT_EXPIRY_SWEEP_LIMIT,
    expireProposal: (companyId: string, proposalId: string) => Promise<unknown> =
      (companyId, proposalId) => transition(companyId, proposalId, "expired", { reason: "Pending proposal expired" }),
    companyId?: string,
  ) {
    const expired = await db.select({ id: companySecretProposals.id, companyId: companySecretProposals.companyId })
      .from(companySecretProposals)
      .where(and(eq(companySecretProposals.status, "pending"), lte(companySecretProposals.expiresAt, now),
        companyId === undefined ? undefined : eq(companySecretProposals.companyId, companyId)))
      .orderBy(companySecretProposals.expiresAt)
      .limit(limit);
    let expiredCount = 0;
    for (const proposal of expired) {
      try {
        await expireProposal(proposal.companyId, proposal.id);
        expiredCount += 1;
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) continue;
        throw error;
      }
    }
    return expiredCount;
  }

  async function sweepExpiredForCompany(companyId: string) {
    return sweepExpired(new Date(), DEFAULT_EXPIRY_SWEEP_LIMIT, undefined, companyId);
  }

  async function expiryDeadlines(companyId?: string) {
    const rows = await db.select({ companyId: companySecretProposals.companyId,
      at: sql<string | Date>`min(${companySecretProposals.expiresAt})` })
      .from(companySecretProposals)
      .where(and(eq(companySecretProposals.status, "pending"),
        companyId === undefined ? undefined : eq(companySecretProposals.companyId, companyId)))
      .groupBy(companySecretProposals.companyId);
    return rows.map(row => ({ companyId: row.companyId, dueAt: new Date(row.at).getTime() }));
  }

  async function nextExpiryAt(): Promise<number | null> {
    const [row] = await db.select({ at: sql<string | Date | null>`min(${companySecretProposals.expiresAt})` })
      .from(companySecretProposals).where(eq(companySecretProposals.status, "pending"));
    return row?.at == null ? null : new Date(row.at).getTime();
  }

  /**
   * Deleting a secret also deletes the binding proposals that reference it.
   * Settle pending ones first, so their review cards close as rejected with
   * the reason instead of pointing at a proposal that no longer exists. Call
   * it after the secret is marked deleted: createBinding holds the secret row
   * and refuses a deleted one, so no new pending proposal can follow.
   */
  async function rejectPendingBindingsForSecret(companyId: string, secretId: string, input: { resolvedByUserId?: string | null; reason: string }) {
    const pending = await db.select().from(companySecretProposals).where(and(
      eq(companySecretProposals.companyId, companyId),
      eq(companySecretProposals.secretId, secretId),
      eq(companySecretProposals.kind, "binding"),
      eq(companySecretProposals.status, "pending"),
    ));
    const rejected: Proposal[] = [];
    for (const row of pending) {
      try {
        await transition(companyId, row.id, "rejected", {
          resolvedByUserId: input.resolvedByUserId ?? null,
          reason: input.reason,
        });
        rejected.push(row);
      } catch (error) {
        // Resolved concurrently; the secret deletion still removes the row.
        if (!(error instanceof HttpError) || error.status !== 409) throw error;
      }
    }
    return rejected;
  }

  return { getById, view: enrich, createSecret, createBinding, listForAgent, listForBoard, assertBindingSnapshotCurrent, approve, transition, rejectPendingBindingsForSecret, sweepExpired, sweepExpiredForCompany, expiryDeadlines, nextExpiryAt };
}
