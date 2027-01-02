import type { readIdleGrokBindings } from "../external-bot-authority.js";
import type { McpClientMirrorReceipt } from "./client-mirror-contract.js";
import type { McpDiscovery } from "./discovery.js";
import { createHash } from "node:crypto";
import { PUBLIC_MCP_SCOPES, DOT_RUNNER_MCP_SCOPES } from "@paperclipai/shared";
import { and, asc, eq, gt, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import {
  agents, authUsers, companies, companyMemberships, dotAgentBindings,
  mcpOauthGrants, mcpOauthTokens, type Db,
} from "@paperclipai/db";
import {
  mcpRevocationAuthorityId,
  mcpRevocationKeyId,
  parseMcpRevocationIndexReceipt,
  type McpRevocationIndexReceipt,
} from "./revocation-index-contract.js";
import { createMcpWakeAdmission, type McpWakeAdmission, type McpWakeProfile, type McpWakeTokenKind } from "./wake-admission.js";
import {
  createMcpBrokerScopedResolver,
  getMcpBrokerCacheEpoch,
  type McpBrokerIdentity,
} from "../mcp-broker-plugin.js";
import { getRegisteredPluginWorkerManager } from "../plugin-worker-registry.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { deriveLocalEncryptedInstanceSecret } from "../../secrets/local-encrypted-provider.js";

export interface IdleMcpWakeProof {

  admission: McpWakeAdmission;
  generation: string;
  grantIds: string[];
  dotBindingIds: string[];
  grokBindings?: { grantId: string; bindingId: string }[];
}
export interface IdleMcpCredentialRow {
  grantId: string;
  companyId: string;
  clientId: string;
  resource: string;
  purpose: string;
  scopes: string[];
  tokenHash: string;
  tokenKind: string;
  tokenExpiresAt: Date | null;
  tokenUsedAt: Date | null;
  dotBindingId: string | null;
  dotProvider: string | null;
  dotStatus: string | null;
  dotGeneration: number | null;
  dotPairingHash: string | null;
  dotChallengeHash: string | null;
  agentStatus: string | null;
  membershipRole: string | null;
}
export interface IdleMcpInspectionBudget { beforeRead(): Promise<void>; check(): void }
export interface IdleMcpBrokerCompanyIdentityResolution {
  readonly identity: McpBrokerIdentity | null;
  readonly transientFailure: boolean;
}
export interface IdleMcpBrokerIdentitySnapshot {
  readonly workerManager: PluginWorkerManager;
  readonly cacheEpoch: number;
  readonly hasCandidatePlugins: boolean;
  readonly allowedCompanyIds: readonly string[] | null;
  readonly disabledCompaniesByPlugin: ReadonlyMap<string, readonly string[]>;
  readonly candidatePluginTokens: ReadonlyMap<string, symbol | null>;
  readonly resolutionsByCompany: ReadonlyMap<string, IdleMcpBrokerCompanyIdentityResolution>;
}
export interface IdleMcpWakeProofInput {
  budget?: IdleMcpInspectionBudget;
  brokerOwner?: object;
  workerManager?: PluginWorkerManager | null;
  brokerIdentitySnapshot?: IdleMcpBrokerIdentitySnapshot;
  clientMirror?: McpClientMirrorReceipt;
  discovery?: McpDiscovery;
  stackId: string;
  ownerId: string;
  capabilityGeneration: string;
  challenge: string;
  personalResource: string;
  dotResource: string;
  personalEnabled: boolean;
  dotEnabled: boolean;
  grokBindings?: Awaited<ReturnType<typeof readIdleGrokBindings>>;
  now: number;
}


export function projectIdleMcpWakeProof(rows: IdleMcpCredentialRow[], input: IdleMcpWakeProofInput): IdleMcpWakeProof {
  input.budget?.check();
  if (rows.length > 1000 || !Number.isFinite(input.now)) throw new Error("MCP wake inspection is incomplete");
  const tokens: { profile: McpWakeProfile; tokenKind: McpWakeTokenKind; tokenHash: string; expiresAt: string | null; clientId: string }[] = [];
  const grantIds = new Set<string>(), dotBindingIds = new Set<string>();
  for (const row of rows) {
    input.budget?.check();
    const personal = input.personalEnabled && row.resource === input.personalResource && row.purpose === "personal"
      && row.scopes.includes("paperclip:read") && row.scopes.every(scope => (PUBLIC_MCP_SCOPES as readonly string[]).includes(scope));
    const dot = input.dotEnabled && row.resource === input.dotResource && row.purpose === "agent"
      && row.scopes.includes("paperclip:agent") && row.scopes.every(scope => (DOT_RUNNER_MCP_SCOPES as readonly string[]).includes(scope)) && row.membershipRole !== "viewer"
      && row.dotProvider === "openai_dot" && ["connected", "ready"].includes(row.dotStatus ?? "")
      && row.dotBindingId !== null && row.dotGeneration !== null && Number.isSafeInteger(row.dotGeneration) && row.dotGeneration > 0
      && row.dotPairingHash === null && row.dotChallengeHash === null
      && row.agentStatus !== null && !["terminated", "pending_approval"].includes(row.agentStatus);
    if (!personal && !dot) continue;
    if (row.tokenKind !== "access" && row.tokenKind !== "refresh") throw new Error("Unknown MCP credential kind");
    if (row.tokenKind === "refresh" && row.tokenUsedAt !== null) continue;
    if (row.tokenExpiresAt === null ? !dot || row.tokenKind !== "refresh" : row.tokenExpiresAt.getTime() <= input.now) continue;
    tokens.push({ profile: personal ? "personal-mcp" : "dot-mcp", tokenKind: row.tokenKind,
      tokenHash: row.tokenHash, expiresAt: row.tokenExpiresAt?.toISOString() ?? null, clientId: row.clientId });
    grantIds.add(row.grantId);
    if (dot) dotBindingIds.add(row.dotBindingId!);
  }
  const admission = createMcpWakeAdmission({ stackId: input.stackId, ownerId: input.ownerId,
    capabilityGeneration: input.capabilityGeneration, challenge: input.challenge, tokens, discovery: input.discovery, clientMirror: input.clientMirror,...(!input.personalEnabled&&!input.dotEnabled?{absent:true as const}:{}) });
  return { admission, generation: createHash("sha256").update(JSON.stringify([admission.generation, rows.map(({ tokenHash: _private, ...row }) => row)])).digest("hex"),
    grantIds: [...grantIds].sort(), dotBindingIds: [...dotBindingIds].sort() };
}




function normalizeAllowedCompanies(ids: readonly string[] | null): readonly string[] | null {
  return ids ? [...ids].sort() : null;
}

function sameAllowedCompanies(left: readonly string[] | null, right: readonly string[] | null): boolean {
  if (left === null || right === null) return left === right;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function normalizeDisabledCompaniesByPlugin(
  map: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlyMap<string, readonly string[]> {
  const normalized = new Map<string, readonly string[]>();
  for (const [pluginId, companyIds] of map.entries()) {
    if (companyIds.size === 0) continue;
    normalized.set(pluginId, [...companyIds].sort());
  }
  return normalized;
}

function sameDisabledCompaniesByPlugin(
  left: ReadonlyMap<string, readonly string[]>,
  right: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [pluginId, leftCompanies] of left.entries()) {
    const rightCompanies = right.get(pluginId);
    if (!rightCompanies || leftCompanies.length !== rightCompanies.length) return false;
    for (let i = 0; i < leftCompanies.length; i += 1) {
      if (leftCompanies[i] !== rightCompanies[i]) return false;
    }
  }
  return true;
}

/**
 * Refresh and capture verified company-scoped MCP broker plugin identities
 * BEFORE plugin workers are held for idle sleep, so `readIdleMcpWakeProof`
 * never issues live worker RPCs while workers are held.
 */
export async function prepareIdleMcpBrokerIdentitySnapshot(
  db: Pick<Db, "select" | "selectDistinct">,
  options: {
    brokerOwner?: object;
    workerManager?: PluginWorkerManager | null;
    env?: NodeJS.ProcessEnv;
    now?: () => Date;
    timeoutMs?: number;
  } = {},
): Promise<IdleMcpBrokerIdentitySnapshot | undefined> {
  const brokerOwner = (options.brokerOwner ?? db) as Db;
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : getRegisteredPluginWorkerManager(brokerOwner);
  if (!workerManager) return undefined;

  const cacheEpoch = getMcpBrokerCacheEpoch(workerManager);
  const brokerPass = await createMcpBrokerScopedResolver(db as Db, {
    method: "syncMcpRevocationIndex",
    workerManager,
    env: options.env,
    now: options.now,
    timeoutMs: options.timeoutMs,
  });

  const candidatePluginTokens = new Map<string, symbol | null>();
  for (const candidate of brokerPass.candidatePlugins) {
    candidatePluginTokens.set(candidate.pluginId, candidate.processToken);
  }
  const allowedCompanyIds = normalizeAllowedCompanies(brokerPass.allowedCompanyIds);
  const disabledCompaniesByPlugin = normalizeDisabledCompaniesByPlugin(brokerPass.disabledCompaniesByPlugin);
  const resolutionsByCompany = new Map<string, IdleMcpBrokerCompanyIdentityResolution>();

  if (!brokerPass.hasCandidatePlugins) {
    return {
      workerManager,
      cacheEpoch,
      hasCandidatePlugins: false,
      allowedCompanyIds,
      disabledCompaniesByPlugin,
      candidatePluginTokens,
      resolutionsByCompany,
    };
  }

  const companyRows = await db
    .selectDistinct({ companyId: mcpOauthGrants.companyId })
    .from(mcpOauthGrants)
    .innerJoin(companies, and(eq(companies.id, mcpOauthGrants.companyId), notInArray(companies.status, ["archived", "deleting"])))
    .where(and(isNull(mcpOauthGrants.revokedAt), isNotNull(mcpOauthGrants.revocationIndexReceipt)))
    .orderBy(asc(mcpOauthGrants.companyId))
    .limit(1001);
  if (companyRows.length > 1000) {
    throw new Error("Too many active MCP grant authorities");
  }

  await Promise.all(
    companyRows.map(async ({ companyId }) => {
      const pluginResolution = await brokerPass.resolveClientForCompany(companyId);
      resolutionsByCompany.set(companyId, {
        identity: pluginResolution.client?.identity ?? null,
        transientFailure: pluginResolution.transientFailure,
      });
    }),
  );

  return {
    workerManager,
    cacheEpoch,
    hasCandidatePlugins: true,
    allowedCompanyIds,
    disabledCompaniesByPlugin,
    candidatePluginTokens,
    resolutionsByCompany,
  };
}

export async function readIdleMcpWakeProof(tx: Pick<Db, "select">, input: IdleMcpWakeProofInput): Promise<IdleMcpWakeProof> {
  await input.budget?.beforeRead();
  const rows = await tx.select({
    grantId: mcpOauthGrants.id, companyId: mcpOauthGrants.companyId, clientId: mcpOauthGrants.clientId,
    resource: mcpOauthGrants.resource, purpose: mcpOauthGrants.purpose, scopes: mcpOauthGrants.scopes,
    tokenHash: mcpOauthTokens.tokenHash, tokenKind: mcpOauthTokens.kind,
    tokenRevision: mcpOauthTokens.revocationRevision,
    tokenExpiresAt: mcpOauthTokens.expiresAt, tokenUsedAt: mcpOauthTokens.usedAt,
    dotBindingId: dotAgentBindings.id, dotProvider: dotAgentBindings.providerKind,
    dotStatus: dotAgentBindings.status, dotGeneration: dotAgentBindings.generation,
    dotPairingHash: dotAgentBindings.pairingCodeHash, dotChallengeHash: dotAgentBindings.challengeHash,
    agentStatus: agents.status, membershipRole: companyMemberships.membershipRole,
  }).from(mcpOauthTokens)
    .innerJoin(mcpOauthGrants, and(eq(mcpOauthGrants.id, mcpOauthTokens.grantId), isNull(mcpOauthGrants.revokedAt)))
    .innerJoin(companies, and(eq(companies.id, mcpOauthGrants.companyId), notInArray(companies.status, ["archived", "deleting"])))
    .innerJoin(authUsers, eq(authUsers.id, mcpOauthGrants.userId))
    .innerJoin(companyMemberships, and(eq(companyMemberships.companyId, mcpOauthGrants.companyId),
      eq(companyMemberships.principalId, mcpOauthGrants.userId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.status, "active")))
    .leftJoin(agents, and(eq(agents.id, mcpOauthGrants.agentId), eq(agents.companyId, mcpOauthGrants.companyId)))
    .leftJoin(dotAgentBindings, and(eq(dotAgentBindings.grantId, mcpOauthGrants.id),
      eq(dotAgentBindings.companyId, mcpOauthGrants.companyId), eq(dotAgentBindings.agentId, mcpOauthGrants.agentId),
      eq(dotAgentBindings.operatorId, mcpOauthGrants.userId), isNull(dotAgentBindings.revokedAt)))
    .where(and(or(gt(mcpOauthTokens.expiresAt, new Date(input.now)), isNull(mcpOauthTokens.expiresAt)),


      sql`(${mcpOauthTokens.kind} <> 'refresh' OR ${mcpOauthTokens.usedAt} IS NULL)`))
    .orderBy(asc(mcpOauthTokens.id)).limit(1001);
  input.budget?.check();
  const projected = projectIdleMcpWakeProof(rows, input);
  await input.budget?.beforeRead();
  const authorities = await tx.select({ grant: mcpOauthGrants,
    dotBindingId: dotAgentBindings.id, dotProvider: dotAgentBindings.providerKind, dotStatus: dotAgentBindings.status,
    dotGeneration: dotAgentBindings.generation, dotPairingHash: dotAgentBindings.pairingCodeHash,
    dotChallengeHash: dotAgentBindings.challengeHash, agentStatus: agents.status,
    membershipRole: companyMemberships.membershipRole,
  }).from(mcpOauthGrants)
    .innerJoin(companies, and(eq(companies.id, mcpOauthGrants.companyId), notInArray(companies.status, ["archived", "deleting"])))
    .innerJoin(authUsers, eq(authUsers.id, mcpOauthGrants.userId))
    .innerJoin(companyMemberships, and(eq(companyMemberships.companyId, mcpOauthGrants.companyId),
      eq(companyMemberships.principalId, mcpOauthGrants.userId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.status, "active")))
    .leftJoin(agents, and(eq(agents.id, mcpOauthGrants.agentId), eq(agents.companyId, mcpOauthGrants.companyId)))
    .leftJoin(dotAgentBindings, and(eq(dotAgentBindings.grantId, mcpOauthGrants.id), eq(dotAgentBindings.companyId, mcpOauthGrants.companyId),
      eq(dotAgentBindings.agentId, mcpOauthGrants.agentId), eq(dotAgentBindings.operatorId, mcpOauthGrants.userId), isNull(dotAgentBindings.revokedAt)))
    .where(isNull(mcpOauthGrants.revokedAt)).orderBy(asc(mcpOauthGrants.id)).limit(1001);
  if (authorities.length > 1000) throw new Error("Too many active MCP grant authorities");
  const grantIds: string[] = [], dotBindingIds: string[] = [], revocationAuthorities: McpRevocationIndexReceipt[] = [];
  const grokBindings: NonNullable<IdleMcpWakeProof["grokBindings"]> = [];
  const grokTokens = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!input.grokBindings?.has(row.grantId)) continue;
    const tokens = grokTokens.get(row.grantId) ?? [];
    tokens.push(row);
    grokTokens.set(row.grantId, tokens);
  }
  const keyIdsByCompany = new Map<string, Set<string>>();
  for (const row of authorities) {
    input.budget?.check();
    const grant = row.grant;
    const personal = input.personalEnabled && grant.purpose === "personal" && grant.resource === input.personalResource
      && grant.scopes.includes("paperclip:read") && grant.scopes.every(scope => (PUBLIC_MCP_SCOPES as readonly string[]).includes(scope));
    const dot = input.dotEnabled && grant.purpose === "agent" && grant.resource === input.dotResource
      && grant.scopes.includes("paperclip:agent") && grant.scopes.every(scope => (DOT_RUNNER_MCP_SCOPES as readonly string[]).includes(scope))
      && row.membershipRole !== "viewer" && row.dotProvider === "openai_dot" && ["connected", "ready"].includes(row.dotStatus ?? "")
      && row.dotBindingId !== null && row.dotGeneration !== null && Number.isSafeInteger(row.dotGeneration) && row.dotGeneration > 0
      && row.dotPairingHash === null && row.dotChallengeHash === null && row.agentStatus !== null && !["terminated", "pending_approval"].includes(row.agentStatus);
    const binding = input.grokBindings?.get(grant.id);
    const credentials = grokTokens.get(grant.id) ?? [];
    const grok = binding && input.dotEnabled && row.dotProvider === "grok_bot" && row.dotBindingId === binding.bindingId
      && grant.purpose === "agent" && grant.resource === input.dotResource && grant.scopes.length === 2
      && grant.scopes.includes("paperclip:agent") && grant.scopes.includes("offline_access")
      && credentials.filter(token => token.tokenKind === "refresh").length === 1
      && credentials.every(token => token.tokenRevision >= 0 && (token.tokenKind === "access"
        ? token.tokenExpiresAt !== null && token.tokenRevision <= grant.revocationRevision
        : token.tokenKind === "refresh" && token.tokenExpiresAt === null && token.tokenRevision === grant.revocationRevision));
    if ((!personal && !dot && !grok) || !grant.revocationIndexReceipt) continue;
    const receipt = parseMcpRevocationIndexReceipt(grant.revocationIndexReceipt);
    if (receipt.revision !== grant.revocationRevision || receipt.authorityId !== mcpRevocationAuthorityId(grant.id, receipt.keyId)) continue;
    if (grok && binding) grokBindings.push({ grantId: grant.id, bindingId: binding.bindingId });
    else grantIds.push(grant.id);
    if (dot) dotBindingIds.push(row.dotBindingId!);
    revocationAuthorities.push(receipt);
    let companyKeyIds = keyIdsByCompany.get(grant.companyId);
    if (!companyKeyIds) {
      companyKeyIds = new Set<string>();
      keyIdsByCompany.set(grant.companyId, companyKeyIds);
    }
    companyKeyIds.add(receipt.keyId);
  }
  for (const companyKeyIds of keyIdsByCompany.values()) {
    if (companyKeyIds.size > 1) throw new Error("MCP revocation key rotation is incomplete");
  }
  if (revocationAuthorities.length > 0) {
    const derivedKeyIdCache = new Map<string, string>();
    const expectedKeyIdForInstance = (instanceId: string): string => {
      const cached = derivedKeyIdCache.get(instanceId);
      if (cached !== undefined) return cached;
      const derived = mcpRevocationKeyId(
        deriveLocalEncryptedInstanceSecret(`mcp-revocation-index:v1:${instanceId}`, process.env, { readOnly: true }),
      );
      derivedKeyIdCache.set(instanceId, derived);
      return derived;
    };
    const brokerOwner = (input.brokerOwner ?? tx) as Db;
    const workerManager = input.workerManager !== undefined
      ? input.workerManager
      : getRegisteredPluginWorkerManager(brokerOwner);
    const snapshot = input.brokerIdentitySnapshot;
    let verifiedPerCompany = false;
    if (workerManager) {
      await input.budget?.beforeRead();
      const brokerPass = await createMcpBrokerScopedResolver(tx as Db, {
        method: "syncMcpRevocationIndex",
        workerManager,
        now: Number.isFinite(input.now) ? () => new Date(input.now) : undefined,
      });
      input.budget?.check();
      if (snapshot) {
        if (
          snapshot.workerManager !== workerManager
          || getMcpBrokerCacheEpoch(workerManager) !== snapshot.cacheEpoch
          || snapshot.hasCandidatePlugins !== brokerPass.hasCandidatePlugins
          || !sameAllowedCompanies(snapshot.allowedCompanyIds, normalizeAllowedCompanies(brokerPass.allowedCompanyIds))
          || !sameDisabledCompaniesByPlugin(
            snapshot.disabledCompaniesByPlugin,
            normalizeDisabledCompaniesByPlugin(brokerPass.disabledCompaniesByPlugin),
          )
          || snapshot.candidatePluginTokens.size !== brokerPass.candidatePlugins.length
        ) {
          throw new Error("MCP revocation key rotation is incomplete");
        }
        for (const candidate of brokerPass.candidatePlugins) {
          if (
            !snapshot.candidatePluginTokens.has(candidate.pluginId)
            || snapshot.candidatePluginTokens.get(candidate.pluginId) !== candidate.processToken
            || !workerManager.isRunning(candidate.pluginId)
          ) {
            throw new Error("MCP revocation key rotation is incomplete");
          }
        }
        if (brokerPass.hasCandidatePlugins) {
          verifiedPerCompany = true;
          for (const [companyId, companyKeyIds] of keyIdsByCompany.entries()) {
            input.budget?.check();
            const resolution = snapshot.resolutionsByCompany.get(companyId);
            if (!resolution || resolution.transientFailure || !resolution.identity) {
              throw new Error("MCP revocation key rotation is incomplete");
            }
            if (
              !snapshot.candidatePluginTokens.has(resolution.identity.pluginId)
              || snapshot.candidatePluginTokens.get(resolution.identity.pluginId) !== resolution.identity.processToken
            ) {
              throw new Error("MCP revocation key rotation is incomplete");
            }
            const actualKeyId = companyKeyIds.values().next().value;
            if (actualKeyId !== expectedKeyIdForInstance(resolution.identity.instanceId)) {
              throw new Error("MCP revocation key rotation is incomplete");
            }
          }
        }
      } else if (brokerPass.hasCandidatePlugins) {
        verifiedPerCompany = true;
        await Promise.all(
          [...keyIdsByCompany.entries()].map(async ([companyId, companyKeyIds]) => {
            const pluginResolution = await brokerPass.resolveClientForCompany(companyId);
            input.budget?.check();
            if (pluginResolution.transientFailure || !pluginResolution.client) {
              throw new Error("MCP revocation key rotation is incomplete");
            }
            const actualKeyId = companyKeyIds.values().next().value;
            if (actualKeyId !== expectedKeyIdForInstance(pluginResolution.client.identity.instanceId)) {
              throw new Error("MCP revocation key rotation is incomplete");
            }
          }),
        );
      }
    } else if (snapshot) {
      throw new Error("MCP revocation key rotation is incomplete");
    }
    if (!verifiedPerCompany) {
      if (new Set(revocationAuthorities.map(receipt => receipt.keyId)).size > 1) {
        throw new Error("MCP revocation key rotation is incomplete");
      }
    }
  }
  const allowed = new Set([...grantIds, ...grokBindings.map(binding => binding.grantId)]);
  const tokensForAdmission = rows.filter(row => allowed.has(row.grantId));
  const rebuilt = createMcpWakeAdmission({ stackId: input.stackId, ownerId: input.ownerId, capabilityGeneration: input.capabilityGeneration,
    challenge: input.challenge, revocationAuthorities, discovery: input.discovery, clientMirror: input.clientMirror,...(!input.personalEnabled&&!input.dotEnabled?{absent:true as const}:{}),
    tokens: tokensForAdmission.filter(row => !(row.tokenKind === "refresh" && row.tokenUsedAt !== null)).map(row => ({
      profile: row.resource === input.personalResource ? "personal-mcp" as const : "dot-mcp" as const,
      tokenKind: row.tokenKind as "access" | "refresh", tokenHash: row.tokenHash, expiresAt: row.tokenExpiresAt?.toISOString() ?? null, clientId: row.clientId,
    })) });
  input.budget?.check();
  const grokState = grokBindings.map(({ grantId }) => input.grokBindings!.get(grantId));
  return { admission: rebuilt, grantIds: grantIds.sort(), dotBindingIds: dotBindingIds.sort(),
    ...(grokBindings.length ? { grokBindings } : {}),
    generation: createHash("sha256").update(JSON.stringify([projected.generation, authorities.map(({ grant, ...authority }) => [grant.id,grant.revocationRevision,grant.revocationIndexReceipt,authority]),revocationAuthorities,
      ...(grokState.length ? [rebuilt.generation, grokState] : [])])).digest("hex") };

}
