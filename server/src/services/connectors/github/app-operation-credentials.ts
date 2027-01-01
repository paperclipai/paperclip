import { and, eq, or, sql } from "drizzle-orm";
import {
  companyMemberships,
  connectionGrantMembers,
  connectionGrants,
  toolConnectionInstalls,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { inUuidArray } from "../../../database-id-filter.js";
import type { RunIdentityContext } from "../../run-identity.js";
import { secretService } from "../../secrets.js";
import { sharedAgentGrantIds } from "../../tool-access/connections/agent-grant.js";
import {
  GitHubAppCredentialError,
  isGitHubAppConnection,
  resolveGitHubAppAuthorization,
  type GitHubAppCredentialMinter,
} from "./app-credentials.js";

export type GitHubAppOperationRun = {
  id: string;
  companyId: string;
  agentId: string;
  nativeIssueId: string | null;
  contextSnapshot: Record<string, unknown> | null;
};

export type AuthorizedGitHubAppCredentialResult =
  | {
      status: "available";
      connectionId: string;
      grantId: string;
      source: "dedicated";
      token: string;
    }
  | {
      status: "unavailable";
      source: "dedicated";
      reason: string;
    };

function extractGitHubRepoFullName(
  remoteUrl: string | null | undefined,
  normalizeGitHubRepositoryIdentity: (url: string) => string | null,
): string | null {
  if (!remoteUrl) return null;
  const normalized = normalizeGitHubRepositoryIdentity(remoteUrl);
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (parts.length !== 2) return null;
    return `${parts[0]}/${parts[1]!.replace(/\.git$/i, "")}`;
  } catch {
    return null;
  }
}

export async function resolveAuthorizedGitHubAppCredentials(
  db: Db,
  run: GitHubAppOperationRun,
  context: RunIdentityContext,
  normalizeGitHubRepositoryIdentity: (url: string) => string | null,
  remoteUrl?: string | null,
  options?: { minter?: GitHubAppCredentialMinter },
): Promise<AuthorizedGitHubAppCredentialResult | null> {
  const connections = await db
    .select({
      id: toolConnections.id,
      companyId: toolConnections.companyId,
      transport: toolConnections.transport,
      config: toolConnections.config,
      credentialPolicy: toolConnections.credentialPolicy,
      credentialSecretRefs: toolConnections.credentialSecretRefs,
    })
    .from(toolConnections)
    .where(
      and(
        eq(toolConnections.companyId, run.companyId),
        eq(toolConnections.authKind, "api_key"),
        eq(toolConnections.enabled, true),
        eq(toolConnections.status, "active"),
        or(
          sql`${toolConnections.config}->'sourceTemplateKey' = '"github"'::jsonb`,
          sql`${toolConnections.transportConfig}->'sourceTemplateKey' = '"github"'::jsonb`,
        ),
      ),
    );
  const appConnections = connections.filter((connection) =>
    isGitHubAppConnection({
      id: connection.id,
      companyId: connection.companyId,
      transport: connection.transport,
      config: (connection.config ?? {}) as Record<string, unknown>,
      credentialSecretRefs: connection.credentialSecretRefs,
    }),
  );
  if (appConnections.length === 0) return null;
  const appConnectionIds = appConnections.map((connection) => connection.id);
  const perAgentConnectionIds = appConnections
    .filter((connection) => connection.credentialPolicy === "per_agent")
    .map((connection) => connection.id);
  const [installs, sharedGrants] = await Promise.all([
    db
      .select({
        connectionId: toolConnectionInstalls.connectionId,
        targetType: toolConnectionInstalls.targetType,
        targetId: toolConnectionInstalls.targetId,
      })
      .from(toolConnectionInstalls)
      .where(
        and(
          eq(toolConnectionInstalls.companyId, run.companyId),
          inUuidArray(toolConnectionInstalls.connectionId, appConnectionIds),
        ),
      ),
    sharedAgentGrantIds(db, run.companyId, run.agentId, perAgentConnectionIds),
  ]);
  const sharedConnectionIds = new Set(sharedGrants.values());
  const eligibleConnections = appConnections.filter(
    (connection) =>
      sharedConnectionIds.has(connection.id) ||
      installs.some(
        (install) =>
          install.connectionId === connection.id &&
          ((install.targetType === "company" && install.targetId === run.companyId) ||
            (install.targetType === "agent" && install.targetId === run.agentId)),
      ),
  );
  if (eligibleConnections.length === 0) return null;

  // Query all matching grants before checking status so revoking a higher-priority
  // dedicated grant fails closed instead of silently switching to an organization grant.
  const grants = await db
    .select()
    .from(connectionGrants)
    .where(
      and(
        eq(connectionGrants.companyId, run.companyId),
        inUuidArray(
          connectionGrants.connectionId,
          eligibleConnections.map((connection) => connection.id),
        ),
        or(
          eq(connectionGrants.kind, "agent"),
          eq(connectionGrants.kind, "organization"),
        ),
      ),
    );
  const ownDedicated = grants.filter(
    (grant) => grant.kind === "agent" && grant.subjectAgentId === run.agentId,
  );
  const sharedDedicated =
    ownDedicated.length > 0
      ? []
      : grants.filter((grant) => grant.kind === "agent" && sharedGrants.has(grant.id));
  const liveSharedDedicated = sharedDedicated.filter((grant) => grant.status === "active");
  const dedicated =
    ownDedicated.length > 0
      ? ownDedicated
      : liveSharedDedicated.length > 0
        ? liveSharedDedicated
        : sharedDedicated;
  const sharedPolicyConnectionIds = new Set(
    eligibleConnections
      .filter((connection) => connection.credentialPolicy === "shared")
      .map((connection) => connection.id),
  );
  const organization = grants.filter(
    (grant) =>
      grant.kind === "organization" &&
      grant.isDefault === true &&
      sharedPolicyConnectionIds.has(grant.connectionId),
  );
  const candidates = dedicated.length > 0 ? dedicated : organization;
  if (candidates.length === 0) return null;
  if (candidates.length !== 1) {
    return {
      status: "unavailable",
      source: "dedicated",
      reason: "More than one GitHub App bot authorization matches this run",
    };
  }
  const grant = candidates[0]!;
  if (grant.status !== "active") {
    return {
      status: "unavailable",
      source: "dedicated",
      reason: "The configured GitHub App bot authorization must be reconnected",
    };
  }
  const connection = eligibleConnections.find((item) => item.id === grant.connectionId);
  if (!connection) {
    return {
      status: "unavailable",
      source: "dedicated",
      reason: "The configured GitHub App bot connection is unavailable",
    };
  }
  const responsibleUserId =
    context.cause === "company_default" ? null : (context.responsibleUserId ?? null);

  if (grant.kind === "organization") {
    const [activeAudienceMember, audience] = await Promise.all([
      responsibleUserId
        ? db
            .select({ id: companyMemberships.id, role: companyMemberships.membershipRole })
            .from(companyMemberships)
            .where(
              and(
                eq(companyMemberships.companyId, run.companyId),
                eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.principalId, responsibleUserId),
                eq(companyMemberships.status, "active"),
              ),
            )
            .limit(1)
            .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
      db
        .select({ subjectId: connectionGrantMembers.subjectId })
        .from(connectionGrantMembers)
        .where(
          and(
            eq(connectionGrantMembers.companyId, run.companyId),
            eq(connectionGrantMembers.grantId, grant.id),
            eq(connectionGrantMembers.subjectType, "user"),
          ),
        ),
    ]);
    if (
      (responsibleUserId !== null &&
        (!activeAudienceMember || activeAudienceMember.role === "viewer")) ||
      (audience.length > 0 &&
        (!responsibleUserId ||
          !audience.some((member) => member.subjectId === responsibleUserId)))
    ) {
      return {
        status: "unavailable",
        source: "dedicated",
        reason: "The responsible user is not in this GitHub App grant's audience",
      };
    }
  }

  const secrets = secretService(db);
  try {
    const authorized = await resolveGitHubAppAuthorization({
      minter: options?.minter,
      connection: {
        id: connection.id,
        companyId: connection.companyId,
        transport: connection.transport,
        config: (connection.config ?? {}) as Record<string, unknown>,
        credentialSecretRefs: connection.credentialSecretRefs,
      },
      grant: {
        id: grant.id,
        credentialSecretRefs: grant.credentialSecretRefs,
      },
      repoFullName: extractGitHubRepoFullName(remoteUrl, normalizeGitHubRepositoryIdentity),
      readRef: (ref) =>
        secrets.resolveSecretValue(run.companyId, ref.secretId, ref.versionSelector ?? "latest", {
          accessContext: {
            consumerType: "system",
            consumerId: "workspace-git-credential",
            actorType: "system",
            actorId: run.agentId,
            issueId: typeof run.contextSnapshot?.issueId === "string" ? run.contextSnapshot.issueId : null,
            heartbeatRunId: run.id,
            responsibleUserId,
          },
        }),
    });
    return {
      status: "available",
      connectionId: connection.id,
      grantId: grant.id,
      source: "dedicated",
      token: authorized.token,
    };
  } catch (error) {
    return {
      status: "unavailable",
      source: "dedicated",
      reason:
        error instanceof GitHubAppCredentialError
          ? error.message
          : "GitHub App installation token could not be minted for this run.",
    };
  }
}
