import { agents, toolApplications, toolCatalogEntries, toolConnections, toolPolicies, type Db } from "@paperclipai/db";
import {
  GITHUB_REPOSITORY_ADVISORY_ACTION,
  githubAdvisoryAccessSchema,
  githubAdvisoryRepositorySchema,
  isAgentStatusAssignableToWork,
  isHostedGitHubToolsetConnection,
  type GitHubAdvisoryAccess,
} from "@paperclipai/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { conflict, forbidden, notFound, unprocessable } from "../../../errors.js";
import { isConnectionBlockedForAgent, readConnectionAccessBoundaries } from "../../tool-access/connection-access-boundary.js";
import { resolveCoreTrustPreset } from "../../trust-preset-resolver.js";
import type { ActorInfo } from "../../tool-access/types.js";

const SOURCE = "github_advisory_access";
const CONNECTION_BATCH_SIZE = 500;
const policyName = (entryId: string) => `GitHub repository advisory access (${entryId})`;

export const unmanagedGitHubAdvisoryPolicy = sql`${toolPolicies.config}->>'source' IS DISTINCT FROM ${SOURCE}`;

type PolicyRow = typeof toolPolicies.$inferSelect;
type CatalogRow = typeof toolCatalogEntries.$inferSelect;
type ReadDb = Pick<Db, "select">;

export function isManagedGitHubAdvisoryPolicy(config: PolicyRow["config"] | undefined) {
  return config?.source === SOURCE;
}

export function isBuiltInGitHubAdvisoryAction(
  connection: { transport: string; config: Record<string, unknown>; transportConfig?: Record<string, unknown> },
  toolName: string | null,
) {
  return toolName === GITHUB_REPOSITORY_ADVISORY_ACTION && isHostedGitHubToolsetConnection(connection);
}

export async function readHostedGitHubConnectionIds(db: ReadDb, companyId: string, connectionIds: Iterable<string>) {
  const ids = [...new Set(connectionIds)];
  const hosted = new Set<string>();
  for (let index = 0; index < ids.length; index += CONNECTION_BATCH_SIZE) {
    const rows = await db.select({
      id: toolConnections.id,
      transport: toolConnections.transport,
      sourceTemplateKey: sql<string | null>`${toolConnections.config}->>'sourceTemplateKey'`,
      transportSourceTemplateKey: sql<string | null>`${toolConnections.transportConfig}->>'sourceTemplateKey'`,
      endpoint: sql<string | null>`coalesce(${toolConnections.config}->>'url', ${toolConnections.config}->>'endpoint', ${toolConnections.config}->>'remoteUrl')`,
    }).from(toolConnections).where(and(
      eq(toolConnections.companyId, companyId), inArray(toolConnections.id, ids.slice(index, index + CONNECTION_BATCH_SIZE)),
    ));
    for (const row of rows) {
      if (isHostedGitHubToolsetConnection({
        transport: row.transport,
        config: { sourceTemplateKey: row.sourceTemplateKey, url: row.endpoint },
        transportConfig: { sourceTemplateKey: row.transportSourceTemplateKey },
      })) hosted.add(row.id);
    }
  }
  return hosted;
}

export function githubAdvisoryAccessFromPolicy(policy: PolicyRow, connectionId: string, entryId: string, versionHash: string | null) {
  const config = policy.config;
  if (!policy.enabled || config?.source !== SOURCE
    || config.connectionId !== connectionId || config.catalogEntryId !== entryId
    || config.versionHash !== versionHash) return null;
  const result = githubAdvisoryAccessSchema.safeParse(config.grant);
  if (!result.success || result.data.mode === "off") return null;
  if (policy.policyType !== (result.data.mode === "ask_first" ? "require_approval" : "allow")) return null;
  return result.data;
}

export function githubAdvisoryRepositoryFromArguments(args: unknown) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const { owner, repo } = args as { owner?: unknown; repo?: unknown };
  if (typeof owner !== "string" || typeof repo !== "string" || owner.includes("/") || repo.includes("/")) return null;
  if (owner.trim() !== owner || repo.trim() !== repo) return null;
  const parsed = githubAdvisoryRepositorySchema.safeParse(`${owner}/${repo}`);
  return parsed.success ? parsed.data : null;
}

function matchingPolicy(db: ReadDb, companyId: string, entryId: string) {
  return db.select().from(toolPolicies).where(and(
    eq(toolPolicies.companyId, companyId),
    eq(toolPolicies.name, policyName(entryId)),
    sql`${toolPolicies.config}->>'source' = ${SOURCE}`,
  )).limit(1);
}

function assertAdvisoryEntry(connection: typeof toolConnections.$inferSelect, entry: CatalogRow | undefined): asserts entry is CatalogRow {
  if (!entry || !isBuiltInGitHubAdvisoryAction(connection, entry.toolName) || entry.riskLevel !== "read") {
    throw notFound("Repository security advisory action not found on this GitHub connection");
  }
}

export function githubAdvisoryAccessService(db: Db) {
  async function get(connection: typeof toolConnections.$inferSelect, entryId: string) {
    const [entry] = await db.select().from(toolCatalogEntries).where(and(
      eq(toolCatalogEntries.companyId, connection.companyId),
      eq(toolCatalogEntries.connectionId, connection.id),
      eq(toolCatalogEntries.id, entryId),
    ));
    assertAdvisoryEntry(connection, entry);
    const [policy] = await matchingPolicy(db, connection.companyId, entryId);
    return {
      grant: policy && entry.status === "active"
        ? githubAdvisoryAccessFromPolicy(policy, connection.id, entryId, entry.versionHash)
        : null,
    };
  }

  async function save(connection: typeof toolConnections.$inferSelect, entryId: string, grant: GitHubAdvisoryAccess, actor: ActorInfo) {
    if (actor.actorType !== "user" || actor.managementContext?.actor.type === "agent") {
      throw forbidden("A board user must configure repository security advisory access");
    }
    await actor.managementContext?.reauthorize();
    return db.transaction(async tx => {
      await tx.select({ id: toolApplications.id }).from(toolApplications).where(and(
        eq(toolApplications.companyId, connection.companyId),
        eq(toolApplications.id, connection.applicationId),
      )).for("update");
      const [current] = await tx.select().from(toolConnections).where(and(
        eq(toolConnections.companyId, connection.companyId), eq(toolConnections.id, connection.id),
      )).for("update");
      if (!current || !current.enabled || current.status !== "active") throw conflict("The GitHub connection is not active");

      const entryFilter = and(
        eq(toolCatalogEntries.companyId, current.companyId),
        eq(toolCatalogEntries.connectionId, current.id),
        eq(toolCatalogEntries.id, entryId),
      );
      const [entry] = await tx.select().from(toolCatalogEntries).where(entryFilter).for("update");
      assertAdvisoryEntry(current, entry);
      if (entry.status !== "quarantined" && entry.status !== "active") {
        throw conflict("Discover this action again before changing its access");
      }

      const [existing] = await matchingPolicy(tx, current.companyId, entryId);
      const now = new Date();
      if (grant.mode === "off") {
        if (existing) await tx.delete(toolPolicies).where(eq(toolPolicies.id, existing.id));
      } else {
        const [agent] = await tx.select({
          id: agents.id, status: agents.status, permissions: agents.permissions,
        }).from(agents).where(and(eq(agents.companyId, current.companyId), eq(agents.id, grant.agentId)));
        if (!agent || !isAgentStatusAssignableToWork(agent.status)) throw unprocessable("Select an available agent in this company");
        const trust = resolveCoreTrustPreset({ companyId: current.companyId, agent: { companyId: current.companyId, permissions: agent.permissions } });
        const boundaries = await readConnectionAccessBoundaries(tx, {
          companyId: current.companyId, agentId: agent.id, connectionIds: [current.id],
        });
        const boundary = boundaries.get(current.id);
        if (!boundary?.installedForAgent || isConnectionBlockedForAgent(boundary, trust.kind !== "standard")) {
          throw unprocessable("Assign this GitHub connection to the agent before granting advisory access");
        }
        const values = {
          policyType: grant.mode === "ask_first" ? "require_approval" as const : "allow" as const,
          enabled: true,
          selectors: { actorType: "agent", agentId: grant.agentId, connectionId: current.id, catalogEntryId: entryId },
          config: { source: SOURCE, connectionId: current.id, catalogEntryId: entryId, versionHash: entry.versionHash, grant },
          updatedAt: now,
        };
        if (existing) {
          await tx.update(toolPolicies).set(values).where(eq(toolPolicies.id, existing.id));
        } else {
          await tx.insert(toolPolicies).values({
            ...values,
            companyId: current.companyId,
            name: policyName(entryId),
            createdByUserId: actor.actorId ?? null,
          });
        }
      }

      await tx.update(toolCatalogEntries).set({
        status: "active",
        quarantineReason: null,
        quarantinedAt: null,
        reviewedAt: now,
        reviewedByAgentId: null,
        reviewedByUserId: actor.actorId ?? null,
        updatedAt: now,
      }).where(entryFilter);
      return { grant: grant.mode === "off" ? null : grant };
    });
  }

  return { get, save };
}
