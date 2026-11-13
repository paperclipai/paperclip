import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { notifyLoginSessionChanged } from "./login-cleanup-notifications.js";
import type { ConnectionManagementContext } from "./connection-management.js";
import { WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import { syncConnectionCredentialBindings } from "./connection-credential-bindings.js";
import { isAiAuthenticationFailure, isAiAuthenticationFailureSql } from "./ai-auth-failure.js";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, gte, inArray, ne, or, sql } from "drizzle-orm";
import {
  type Db,
  authUsers,
  adapterAuthSessions,
  aiProviderDefaults,
  agents,
  heartbeatRuns,
  activityLog,
  companyMemberships,
  companySecrets,
  userSecretDefinitions,
  connectionGrants,
  connectionGrantMembers,
  plugins,
  toolApplications,
  toolConnections,
  toolConnectionInstalls,
} from "@paperclipai/db";
import {
  AI_CONNECTION_CAPABILITIES,
  buildAwsAgentCoreOidcCredentialSentinel,
  decisionProviderForConnection,
  aiConnectionCatalogSlug,
  getAppStoreDefinition,
  aiConnectionMetadataSchema,
  aiSubscriptionNeedsIsolatedLogin,
  isAiConnectionCompatible,
  supportsAiConnectionUsage,
  type AiConnectionBinding,
  type AiConnectionAttribution,
  type AiConnectionMetadata,
  type AiManagedConnectionSummary,
  type AiConnectionAccountIdentity,
  type AiConnectionUsage,
  type CreateAiConnection,
  type AiConnectionLoginIntent,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { aiConnectionConfigurationFailure, aiConnectionCredentialNotSharedFailure } from "./ai-connection-configuration-failure.js";
import { assertCompanyAiBillingPolicyAllowsConnection, getCompanyAiBillingPolicy } from "./ai-billing-policy.js";
import { quotaCredentialRecovery, quotaCredentialHash } from "./quota-credential-recovery.js";
import { prepareAntigravityCredentialRecovery } from "./native-runtime/antigravity-runner-credentials.js";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { secretService } from "./secrets.js";
import { probeAiConnectionUsage } from "./ai-connection-usage.js";
import { probeAiAccountIdentity } from "./ai-account-identity.js";
import { emitModelConnectedAfterCommit } from "./product-telemetry.js";
import { defaultEntraTokenCache } from "./microsoft-foundry/entra-token-cache.js";
import { defaultAwsStsCredentialCache } from "./aws-agentcore/sts-credential-cache.js";
import { instanceSettingsService } from "./instance-settings.js";
import {
  workloadIdentityIssuer,
  workloadIdentityIssuerOrigin,
} from "./workload-identity.js";
import { getActorTeamIds } from "./authorization-read-scope.js";

/** Same human audience displayed by the existing Connections identity controls. */
function canUseCredential(
  grant: { kind: string; subjectUserId: string | null; subjectTeamId?: string | null },
  userId: string | null,
  audience: { subjectType: string; subjectId: string }[],
  userTeamIds: readonly string[] = [],
) {
  if (!userId) return false;
  if (grant.kind === "user") return grant.subjectUserId === userId;
  if (grant.kind === "team") {
    return Boolean(grant.subjectTeamId && userTeamIds.includes(grant.subjectTeamId));
  }
  return grant.kind === "organization" && (
    audience.length === 0 || audience.some((member) =>
      (member.subjectType === "user" && member.subjectId === userId) ||
      (member.subjectType === "team" && userTeamIds.includes(member.subjectId)),
    )
  );
}

/**
 * Matches tool-gateway audience rules: team grants require the agent to belong
 * to the grant's owning team, and any grant with explicit agent/team audience
 * rows requires the agent to match one of those agent/team entries.
 */
function canAgentUseGrantAudience(
  grant: { kind: string; subjectTeamId?: string | null },
  agentId: string,
  audience: { subjectType: string; subjectId: string }[],
  agentTeamIds: readonly string[],
) {
  if (grant.kind === "team") {
    return Boolean(grant.subjectTeamId && agentTeamIds.includes(grant.subjectTeamId));
  }
  const hasAgentOrTeamAudience = audience.some(
    (member) => member.subjectType === "agent" || member.subjectType === "team",
  );
  if (!hasAgentOrTeamAudience) return true;
  return audience.some(
    (member) =>
      (member.subjectType === "agent" && member.subjectId === agentId) ||
      (member.subjectType === "team" && agentTeamIds.includes(member.subjectId)),
  );
}

/** Distinct genuine failures of one credential generation needed to latch it. */
export const AI_AUTHENTICATION_FAILURE_LATCH_THRESHOLD = 2;
const AI_AUTHENTICATION_FAILURE_SCAN_LIMIT = 50;
export type AiAuthenticationFailureOutcome =
  | "latched"
  | "below_threshold"
  | "already_unhealthy"
  | "stale_generation"
  | "recovered"
  | "not_applicable";

export function aiConnectionService(db: Db) {
  const secrets = secretService(db);
  async function membership(companyId: string, userId: string | null) {
    if (!userId) return false;
    return Boolean(
      (
        await db
          .select({ id: companyMemberships.id })
          .from(companyMemberships)
          .where(
            and(
              eq(companyMemberships.companyId, companyId),
              eq(companyMemberships.principalType, "user"),
              eq(companyMemberships.principalId, userId),
              eq(companyMemberships.status, "active"),
            ),
          )
          .limit(1)
      )[0],
    );
  }
  async function rows(companyId: string) {
    return db
      .select({ connection: toolConnections, grant: connectionGrants })
      .from(toolConnections)
      .innerJoin(
        connectionGrants,
        and(
          eq(connectionGrants.companyId, toolConnections.companyId),
          eq(connectionGrants.connectionId, toolConnections.id),
        ),
      )
      .where(
        and(
          eq(toolConnections.companyId, companyId),
          eq(toolConnections.connectionPurpose, "ai"),
        ),
      );
  }
  async function list(
    companyId: string,
    userId: string,
    _agentId?: string,
  ): Promise<AiManagedConnectionSummary[]> {
    const [accounts, defaults, members, owners] = await Promise.all([
      rows(companyId),
      db.select({ grantId: aiProviderDefaults.grantId }).from(aiProviderDefaults)
        .where(and(eq(aiProviderDefaults.companyId, companyId), eq(aiProviderDefaults.userId, userId))),
      db.select({ grantId: connectionGrantMembers.grantId, subjectType: connectionGrantMembers.subjectType, subjectId: connectionGrantMembers.subjectId })
        .from(connectionGrantMembers)
        .innerJoin(connectionGrants, and(eq(connectionGrants.companyId, connectionGrantMembers.companyId), eq(connectionGrants.id, connectionGrantMembers.grantId), eq(connectionGrants.kind, "organization")))
        .innerJoin(toolConnections, and(eq(toolConnections.companyId, connectionGrants.companyId), eq(toolConnections.id, connectionGrants.connectionId), eq(toolConnections.connectionPurpose, "ai")))
        .where(eq(connectionGrantMembers.companyId, companyId)),
      db.select({ id: authUsers.id, name: authUsers.name }).from(authUsers)
        .innerJoin(companyMemberships, and(eq(companyMemberships.principalId, authUsers.id), eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"))),
    ]);
    const needsTeamLookup =
      accounts.some(({ grant }) => grant.kind === "team" && Boolean(grant.subjectTeamId)) ||
      members.some((member) => member.subjectType === "team");
    const userTeamIds = needsTeamLookup ? await getActorTeamIds(db, companyId, "user", userId) : [];
    const membersByGrantId = new Map<string, Array<{ subjectType: string; subjectId: string }>>();
    for (const member of members) {
      const bucket = membersByGrantId.get(member.grantId);
      if (bucket) bucket.push(member);
      else membersByGrantId.set(member.grantId, [member]);
    }
    const defaultGrantIds = new Set(defaults.map((d) => d.grantId));
    const ownerNames = new Map(owners.map((owner) => [owner.id, owner.name]));
    return accounts.flatMap(({ connection, grant }) => {
      const metadata = aiConnectionMetadataSchema.safeParse(
        connection.config.ai,
      );
      if (!metadata.success) return [];
      const needsReconnect = aiSubscriptionNeedsIsolatedLogin(connection.config);
      const grantMembers = membersByGrantId.get(grant.id) ?? [];
      if (!canUseCredential(grant, userId, grantMembers, userTeamIds))
        return [];
      const restrictedAudience =
        grant.kind === "team"
          ? { userCount: 0, teamCount: 1 }
          : grant.kind === "organization" && grantMembers.length > 0
            ? (() => {
                const userCount = grantMembers.filter((m) => m.subjectType === "user").length;
                const teamCount = grantMembers.filter((m) => m.subjectType === "team").length;
                return userCount > 0 || teamCount > 0 ? { userCount, teamCount } : undefined;
              })()
            : undefined;
      return [
        {
          id: connection.id,
          grantId: grant.id,
          companyId,
          ...metadata.data,
          ...(metadata.data.provider === "google" && metadata.data.method === "subscription" && !metadata.data.routing
            ? { usePaidCredits: metadata.data.usePaidCredits !== false }
            : {}),
          usageProbeSupported: supportsAiConnectionUsage(metadata.data.provider, metadata.data.method, metadata.data.routing),
          ...(restrictedAudience ? { restrictedAudience } : {}),
          name: connection.name,
          accountLabel: grant.providerTenant?.name,
          ...(needsReconnect ? { unavailableReason: "Reconnect with a separate sign-in to protect your existing terminal login." } : {}),
          ownership:
            grant.kind === "user" ? ("personal" as const) : ("shared" as const),
          ownerUserId: grant.subjectUserId ?? undefined,
          ownerName:
            (grant.subjectUserId ? ownerNames.get(grant.subjectUserId) : undefined) ??
            (grant.subjectUserId === userId ? "You" : "Account owner"),
          isDefault: defaultGrantIds.has(grant.id),
          status:
            grant.status === "revoked"
              ? ("revoked" as const)
              : grant.status === "expired"
                ? ("expired" as const)
                : grant.status !== "active" ||
                    !connection.enabled ||
                    connection.status !== "active" ||
                    connection.healthStatus !== "ok" || needsReconnect
                  ? ("needs_attention" as const)
                  : ("connected" as const),
        },
      ];
    }).sort((a, b) => a.id.localeCompare(b.id) || a.grantId.localeCompare(b.grantId));
  }
  async function setDefault(
    companyId: string,
    userId: string,
    grantId: string,
  ) {
    /** The grant that was the default before this change, if any. */
    return db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.connection, companyId);
      const [row] = await tx
        .select({ connection: toolConnections, grant: connectionGrants })
        .from(connectionGrants)
        .innerJoin(
          toolConnections,
          eq(toolConnections.id, connectionGrants.connectionId),
        )
        .where(
          and(
            eq(connectionGrants.companyId, companyId),
            eq(connectionGrants.id, grantId),
            eq(connectionGrants.subjectUserId, userId),
            eq(connectionGrants.kind, "user"),
          ),
        )
        .for("update");
      if (!row)
        throw forbidden("Only the owner can choose their personal default");
      if (
        row.connection.connectionPurpose !== "ai" ||
        row.grant.status !== "active" ||
        !row.connection.enabled ||
        row.connection.healthStatus !== "ok"
      )
        throw unprocessable(
          "Reconnect this account before making it your default",
        );
      const metadata = aiConnectionMetadataSchema.parse(row.connection.config.ai);
      if (metadata.routing) throw unprocessable("Custom providers use an explicit connection selection on the agent.");
      const [previous] = await tx.select({ grantId: aiProviderDefaults.grantId }).from(aiProviderDefaults).where(and(
        eq(aiProviderDefaults.companyId, companyId), eq(aiProviderDefaults.userId, userId),
        eq(aiProviderDefaults.provider, metadata.provider),
      ));
      await tx.insert(aiProviderDefaults)
        .values({ companyId, userId, provider: metadata.provider, grantId })
        .onConflictDoUpdate({
          target: [aiProviderDefaults.companyId, aiProviderDefaults.userId, aiProviderDefaults.provider],
          set: { grantId, updatedAt: new Date() },
        });
      return { previousGrantId: previous?.grantId ?? null };
    });
  }
  async function readableAccount(companyId: string, userId: string, connectionId: string, grantId?: string) {
    if (!(await membership(companyId, userId))) throw forbidden("An active company member is required");
    const [candidates, audience] = await Promise.all([
      rows(companyId).then((all) => all.filter((row) => row.connection.id === connectionId && (!grantId || row.grant.id === grantId))),
      db.select().from(connectionGrantMembers).where(eq(connectionGrantMembers.companyId, companyId)),
    ]);
    const needsTeamLookup =
      candidates.some(({ grant }) => grant.kind === "team" && Boolean(grant.subjectTeamId)) ||
      audience.some((member) => member.subjectType === "team");
    const userTeamIds = needsTeamLookup ? await getActorTeamIds(db, companyId, "user", userId) : [];
    const visible = candidates.filter(({ grant }) => canUseCredential(grant, userId, audience.filter((member) => member.grantId === grant.id), userTeamIds));
    if (!visible.length) throw notFound("AI connection not found");
    if (visible.length > 1) throw unprocessable("Choose a credential grant for this account check");
    const row = visible[0]!;
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    if (!metadata.success) throw notFound("AI connection not found");
    return { row, metadata: metadata.data };
  }
  /** On-demand account observation for either runner; never probes ambient CLI auth. */
  async function probeUsage(companyId: string, userId: string, connectionId: string, grantId?: string): Promise<AiConnectionUsage> {
    const { row, metadata } = await readableAccount(companyId, userId, connectionId, grantId);
    const identity = { connectionId: row.connection.id, grantId: row.grant.id, ...metadata };
    const empty = { ...identity, checkedAt: new Date().toISOString(), source: null, planType: null, limits: [], overage: null };
    if (row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active" ||
      row.connection.healthStatus !== "ok" || aiSubscriptionNeedsIsolatedLogin(row.connection.config)) {
      return { ...empty, status: "unavailable", errorCode: "connection_unavailable", message: "Reconnect or enable this AI connection before checking usage." };
    }
    if (!supportsAiConnectionUsage(metadata.provider, metadata.method, metadata.routing)) {
      return { ...identity, ...await probeAiConnectionUsage(metadata, "") };
    }
    const value = await credential(row);
    return { ...identity, ...await probeAiConnectionUsage(metadata, value) };
  }
  async function accountIdentity(companyId: string, userId: string, connectionId: string, grantId?: string,
    audit?: { actorType: "user" | "agent" | "system"; actorId: string; heartbeatRunId?: string | null }): Promise<AiConnectionAccountIdentity> {
    const { row, metadata } = await readableAccount(companyId, userId, connectionId, grantId);
    const identity = { connectionId: row.connection.id, grantId: row.grant.id };
    if (row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active" ||
      row.connection.healthStatus !== "ok" || aiSubscriptionNeedsIsolatedLogin(row.connection.config)) {
      return { ...identity, status: "unavailable", checkedAt: new Date().toISOString(), accountLabel: null, organizationLabel: null,
        errorCode: "connection_unavailable", message: "Reconnect or enable this connection to check its account details." };
    }
    // Unsupported methods must not open their credentials just to report this limit.
    const value = ["anthropic", "openai"].includes(metadata.provider) && metadata.method === "subscription" && !metadata.routing
      ? await credential(row, 0, { actorType: "user", actorId: userId, ...audit, responsibleUserId: userId }) : "";
    return { ...identity, ...await probeAiAccountIdentity(metadata, value) };
  }
  async function select(input: {
    companyId: string;
    userId: string | null;
    agentId: string;
    adapterType: string;
    model?: unknown;
    runnerProvider?: unknown;
    acpxAgent?: unknown;
    allowUninstalledPersonal?: boolean;
    allowUninstalledShared?: boolean;
    allowLegacyValidation?: boolean;
    /** Fall back to the responsible user's eligible personal default when a pinned shared/delegated grant isn't shared with them. */
    allowPersonalDefaultFallback?: boolean;
    binding: AiConnectionBinding;
  }): Promise<{
    connection: typeof toolConnections.$inferSelect;
    grant: typeof connectionGrants.$inferSelect;
    attribution: AiConnectionAttribution;
  }> {
    const { companyId, userId, agentId, binding } = input;
    // The grant-kind checks below cover only these three modes. Callers parse
    // the binding first, but an unknown mode must never skip those checks.
    if (binding.mode !== "responsible_user" && binding.mode !== "shared" && binding.mode !== "delegated")
      throw aiConnectionConfigurationFailure("ai_connection_incompatible", "Select a supported AI connection mode");
    if (
      !isAiConnectionCompatible(
        binding,
        input.adapterType,
        input.model,
        input.runnerProvider,
        input.acpxAgent,
      )
    )
      throw aiConnectionConfigurationFailure("ai_connection_incompatible", "Select an AI connection compatible with this harness and model");
    if (binding.mode === "responsible_user" && !userId)
      throw aiConnectionConfigurationFailure("ai_connection_responsible_user_missing", "This run needs a responsible user to select an AI connection");
    if (userId && !(await membership(companyId, userId)))
      throw forbidden("The responsible user is not an active company member");
    const defaultRow =
      binding.mode === "responsible_user"
        ? (
            await db
              .select()
              .from(aiProviderDefaults)
              .where(
                and(
                  eq(aiProviderDefaults.companyId, companyId),
                  eq(aiProviderDefaults.userId, userId!),
                  eq(aiProviderDefaults.provider, binding.provider),
                ),
              )
              .limit(1)
          )[0]
        : null;
    const grantId =
      binding.mode === "responsible_user"
        ? defaultRow?.grantId
        : binding.grantId;
    if (!grantId)
      throw aiConnectionConfigurationFailure("ai_connection_default_missing", "Connect an account and choose your personal default");
    const row = (await rows(companyId)).find(
      (r) =>
        r.grant.id === grantId &&
        (binding.mode === "responsible_user" ||
          r.connection.id === binding.connectionId),
    );
    if (!row)
      throw aiConnectionConfigurationFailure("ai_connection_missing", "The selected AI connection is unavailable");
    const { connection, grant } = row;
    const metadata = aiConnectionMetadataSchema.safeParse(connection.config.ai);
    if (
      !metadata.success ||
      metadata.data.provider !== binding.provider ||
      (binding.mode !== "responsible_user" && metadata.data.method !== binding.method) ||
      !isAiConnectionCompatible(metadata.data, input.adapterType, input.model, input.runnerProvider, input.acpxAgent)
    )
      throw aiConnectionConfigurationFailure("ai_connection_incompatible", "The selected AI connection is incompatible");
    await assertCompanyAiBillingPolicyAllowsConnection(
      db,
      companyId,
      {
        method: metadata.data.method,
        provider: metadata.data.provider,
        routing: metadata.data.routing,
        usePaidCredits: metadata.data.usePaidCredits,
      },
      { forRunAdmission: true },
    );
    if (aiSubscriptionNeedsIsolatedLogin(connection.config))
      throw aiConnectionConfigurationFailure("ai_connection_unavailable", "Reconnect this subscription with a separate sign-in to protect your existing terminal login.", { connectionId: connection.id });
    if (
      grant.status !== "active" ||
      !connection.enabled ||
      connection.status !== "active" ||
      (connection.healthStatus !== "ok" &&
        !(
          input.allowLegacyValidation &&
          connection.config.aiLegacyAdoption === true
        ))
    )
      throw aiConnectionConfigurationFailure("ai_connection_unavailable", "Reconnect or validate the selected AI account", { connectionId: connection.id });
    if (
      grant.kind === "user" &&
      !(await membership(companyId, grant.subjectUserId))
    )
      throw forbidden(
        "The account owner is no longer an active company member",
      );
    if (
      binding.mode === "responsible_user" &&
      (grant.kind !== "user" || grant.subjectUserId !== userId)
    )
      throw forbidden("The default must belong to the responsible user");
    if (binding.mode === "shared" && grant.kind !== "organization" && grant.kind !== "team")
      throw forbidden("Select a company-shared account");
    if (binding.mode === "delegated" && grant.kind !== "user")
      throw forbidden("Select a personal account");
    const audience = await db
      .select()
      .from(connectionGrantMembers)
      .where(and(
        eq(connectionGrantMembers.companyId, companyId),
        eq(connectionGrantMembers.grantId, grant.id),
      ));
    const needsTeamUserLookup =
      (grant.kind === "team" && Boolean(grant.subjectTeamId)) ||
      audience.some((member) => member.subjectType === "team");
    const userTeamIds = needsTeamUserLookup && userId
      ? await getActorTeamIds(db, companyId, "user", userId)
      : [];
    // The existing human-access permission is authoritative for every binding,
    // including old explicit personal selections. Agent delegation cannot bypass it.
    if (!canUseCredential(grant, userId, audience, userTeamIds)) {
      // Membership was checked above. A known user's sharing choice is an
      // operator action; absent identity must remain an unclassified denial.
      if (userId) {
        if (
          input.allowPersonalDefaultFallback &&
          binding.mode !== "responsible_user" &&
          !metadata.data.routing
        ) {
          try {
            return await select({
              ...input,
              binding: {
                provider: binding.provider,
                method: binding.method,
                mode: "responsible_user",
              },
              allowPersonalDefaultFallback: false,
            });
          } catch {
            // Preserve the original access-mismatch failure when no eligible
            // personal default is available for this agent.
          }
        }
        throw aiConnectionCredentialNotSharedFailure({
          connectionName: connection.name,
          grantId: grant.id,
          hasRouting: Boolean(metadata.data.routing),
        });
      }
      throw forbidden("This credential is not shared with the responsible user");
    }
    const agentTeamIds = await getActorTeamIds(db, companyId, "agent", agentId);
    if (!canAgentUseGrantAudience(grant, agentId, audience, agentTeamIds)) {
      throw forbidden("This team-scoped AI connection is not permitted for this agent");
    }
    const installs = await db
      .select()
      .from(toolConnectionInstalls)
      .where(
        and(
          eq(toolConnectionInstalls.companyId, companyId),
          eq(toolConnectionInstalls.connectionId, connection.id),
          or(
            and(
              eq(toolConnectionInstalls.targetType, "company"),
              eq(toolConnectionInstalls.targetId, companyId),
            ),
            and(
              eq(toolConnectionInstalls.targetType, "agent"),
              eq(toolConnectionInstalls.targetId, agentId),
            ),
            agentTeamIds.length > 0
              ? and(
                  eq(toolConnectionInstalls.targetType, "team"),
                  inArray(toolConnectionInstalls.targetId, agentTeamIds),
                )
              : undefined,
          ),
        ),
      );
    if (
      !installs.length &&
      !(
        (input.allowUninstalledPersonal &&
          grant.kind === "user" && grant.subjectUserId === userId) ||
        (input.allowUninstalledShared && binding.mode === "shared" && (grant.kind === "organization" || grant.kind === "team"))
      )
    )
      throw forbidden("This connection is not permitted for this agent");
    return {
      ...row,
      attribution: {
        connectionId: connection.id,
        grantId: grant.id,
        provider: binding.provider,
        method: metadata.data.method,
        mode: binding.mode,
        responsibleUserId: userId,
      } satisfies AiConnectionAttribution,
    };
  }
  /** Internal decision use has its own capability check, never a pretend CLI harness. */
  async function selectDecision(input: {
    companyId: string; connectionId: string; grantId: string;
    userId: string | null; agentId?: string | null; sponsoredBackground?: boolean;
  }) {
    const [row] = await db.select({ connection: toolConnections, grant: connectionGrants })
      .from(toolConnections).innerJoin(connectionGrants, and(
        eq(connectionGrants.connectionId, toolConnections.id), eq(connectionGrants.companyId, toolConnections.companyId),
      )).where(and(eq(toolConnections.companyId, input.companyId), eq(toolConnections.id, input.connectionId),
        eq(connectionGrants.id, input.grantId), eq(toolConnections.connectionPurpose, "ai"))).limit(1);
    if (!row || (row.grant.kind !== "organization" && row.grant.kind !== "team")) throw unprocessable("Shared AI connection unavailable", { code: "connection_unavailable" });
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    const provider = metadata.success ? decisionProviderForConnection(metadata.data) : null;
    if (!provider) throw unprocessable("Connection does not support decisions", { code: "incompatible_connection" });
    await assertCompanyAiBillingPolicyAllowsConnection(db, input.companyId, {
      method: metadata.data!.method,
      provider: metadata.data!.provider,
      routing: metadata.data!.routing,
    }, { forRunAdmission: true });
    if (row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active" || row.connection.healthStatus !== "ok")
      throw unprocessable("Reconnect or enable this connection", { code: "connection_unavailable" });
    // Only the decision service may sponsor background use; ordinary AI selection never bypasses an audience.
    let audience: Array<typeof connectionGrantMembers.$inferSelect> = [];
    if (!input.sponsoredBackground) {
      if (!(await membership(input.companyId, input.userId))) throw forbidden("Active responsible user required");
      const [loadedAudience, userTeamIds] = await Promise.all([
        db.select().from(connectionGrantMembers).where(and(
          eq(connectionGrantMembers.companyId, input.companyId), eq(connectionGrantMembers.grantId, input.grantId),
        )),
        input.userId ? getActorTeamIds(db, input.companyId, "user", input.userId) : Promise.resolve([]),
      ]);
      audience = loadedAudience;
      if (!canUseCredential(row.grant, input.userId, audience, userTeamIds)) throw forbidden("Connection is not shared with this user");
    } else if (input.userId || input.agentId) throw forbidden("Background sponsorship cannot replace caller permissions");
    else if (row.grant.kind === "team") throw forbidden("Team AI connections require a team-authorized user or agent");
    if (input.agentId) {
      const agentTeamIds = await getActorTeamIds(db, input.companyId, "agent", input.agentId);
      if (!canAgentUseGrantAudience(row.grant, input.agentId, audience, agentTeamIds)) {
        throw forbidden("Connection is not permitted for this agent");
      }
      const [install] = await db.select({ id: toolConnectionInstalls.id }).from(toolConnectionInstalls).where(and(
        eq(toolConnectionInstalls.companyId, input.companyId), eq(toolConnectionInstalls.connectionId, input.connectionId),
        or(
          and(eq(toolConnectionInstalls.targetType, "company"), eq(toolConnectionInstalls.targetId, input.companyId)),
          and(eq(toolConnectionInstalls.targetType, "agent"), eq(toolConnectionInstalls.targetId, input.agentId)),
          agentTeamIds.length > 0
            ? and(eq(toolConnectionInstalls.targetType, "team"), inArray(toolConnectionInstalls.targetId, agentTeamIds))
            : undefined,
        ),
      )).limit(1);
      if (!install) throw forbidden("Connection is not permitted for this agent");
    }
    return { ...row, provider };
  }
  /**
   * A native run's image tool reuses the exact AI connection the run was
   * admitted with. Recheck the same permissions as runtime selection on every
   * call: an OpenAI API key sent directly to OpenAI, active and healthy, shared
   * with the responsible user and installed for this agent.
   */
  async function selectImageGeneration(input: {
    companyId: string; connectionId: string; grantId: string;
    userId: string | null; agentId: string;
  }) {
    const [row] = await db.select({ connection: toolConnections, grant: connectionGrants })
      .from(toolConnections).innerJoin(connectionGrants, and(
        eq(connectionGrants.connectionId, toolConnections.id), eq(connectionGrants.companyId, toolConnections.companyId),
      )).where(and(eq(toolConnections.companyId, input.companyId), eq(toolConnections.id, input.connectionId),
        eq(connectionGrants.id, input.grantId), eq(toolConnections.connectionPurpose, "ai"))).limit(1);
    if (!row) throw unprocessable("AI connection unavailable", { code: "connection_unavailable" });
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    if (!metadata.success || metadata.data.provider !== "openai" || metadata.data.method !== "api_key" || metadata.data.routing)
      throw unprocessable("Image generation needs an OpenAI API-key connection", { code: "incompatible_connection" });
    await assertCompanyAiBillingPolicyAllowsConnection(db, input.companyId, {
      method: metadata.data.method,
      provider: metadata.data.provider,
      routing: metadata.data.routing,
    }, { forRunAdmission: true });
    if (row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active" || row.connection.healthStatus !== "ok")
      throw unprocessable("Reconnect or enable this connection", { code: "connection_unavailable" });
    if (!input.userId || !(await membership(input.companyId, input.userId))) throw forbidden("Active responsible user required");
    if (row.grant.kind === "user" && !(await membership(input.companyId, row.grant.subjectUserId)))
      throw forbidden("The account owner is no longer an active company member");
    const [audience, userTeamIds, agentTeamIds] = await Promise.all([
      db.select().from(connectionGrantMembers).where(and(
        eq(connectionGrantMembers.companyId, input.companyId), eq(connectionGrantMembers.grantId, input.grantId),
      )),
      getActorTeamIds(db, input.companyId, "user", input.userId),
      getActorTeamIds(db, input.companyId, "agent", input.agentId),
    ]);
    if (!canUseCredential(row.grant, input.userId, audience, userTeamIds)) throw forbidden("Connection is not shared with this user");
    if (!canAgentUseGrantAudience(row.grant, input.agentId, audience, agentTeamIds)) {
      throw forbidden("Connection is not permitted for this agent");
    }
    const [install] = await db.select({ id: toolConnectionInstalls.id }).from(toolConnectionInstalls).where(and(
      eq(toolConnectionInstalls.companyId, input.companyId), eq(toolConnectionInstalls.connectionId, input.connectionId),
      or(
        and(eq(toolConnectionInstalls.targetType, "company"), eq(toolConnectionInstalls.targetId, input.companyId)),
        and(eq(toolConnectionInstalls.targetType, "agent"), eq(toolConnectionInstalls.targetId, input.agentId)),
        agentTeamIds.length > 0
          ? and(eq(toolConnectionInstalls.targetType, "team"), inArray(toolConnectionInstalls.targetId, agentTeamIds))
          : undefined,
      ),
    )).limit(1);
    if (!install) throw forbidden("Connection is not permitted for this agent");
    return row;
  }
  /** Internal fast-response use has its own capability check, never a pretend CLI harness. */
  async function selectFastResponse(input: {
    companyId: string; connectionId: string; grantId: string;
    userId: string | null; agentId?: string | null; sponsoredBackground?: boolean;
  }) {
    const [row] = await db.select({ connection: toolConnections, grant: connectionGrants })
      .from(toolConnections).innerJoin(connectionGrants, and(
        eq(connectionGrants.connectionId, toolConnections.id), eq(connectionGrants.companyId, toolConnections.companyId),
      )).where(and(eq(toolConnections.companyId, input.companyId), eq(toolConnections.id, input.connectionId),
        eq(connectionGrants.id, input.grantId), eq(toolConnections.connectionPurpose, "ai"))).limit(1);
    if (!row || (row.grant.kind !== "organization" && row.grant.kind !== "team")) throw unprocessable("Shared AI connection unavailable", { code: "connection_unavailable" });
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    const provider = metadata.success && metadata.data.method === "api_key" && metadata.data.routing?.kind !== "plugin" && metadata.data.routing?.kind !== "microsoft-foundry" && metadata.data.routing?.kind !== "aws-agentcore"
      ? metadata.data.provider
      : null;
    if (!provider) throw unprocessable("Connection does not support fast responses", { code: "incompatible_connection" });
    await assertCompanyAiBillingPolicyAllowsConnection(db, input.companyId, {
      method: metadata.data!.method,
      provider: metadata.data!.provider,
      routing: metadata.data!.routing,
    }, { forRunAdmission: true });
    if (row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active" || row.connection.healthStatus !== "ok")
      throw unprocessable("Reconnect or enable this connection", { code: "connection_unavailable" });
    // Only internal fast responses may sponsor background use; ordinary AI selection never bypasses an audience.
    let audience: Array<typeof connectionGrantMembers.$inferSelect> | null = null;
    if (!input.sponsoredBackground) {
      if (!(await membership(input.companyId, input.userId))) throw forbidden("Active responsible user required");
      const [loadedAudience, userTeamIds] = await Promise.all([
        db.select().from(connectionGrantMembers).where(and(
          eq(connectionGrantMembers.companyId, input.companyId), eq(connectionGrantMembers.grantId, input.grantId),
        )),
        input.userId
          ? getActorTeamIds(db, input.companyId, "user", input.userId)
          : Promise.resolve([] as string[]),
      ]);
      audience = loadedAudience;
      if (!canUseCredential(row.grant, input.userId, audience, userTeamIds)) throw forbidden("Connection is not shared with this user");
    } else if (input.userId) {
      throw forbidden("Background sponsorship cannot replace caller permissions");
    } else if (row.grant.kind === "team" && !input.agentId) {
      throw forbidden("Team AI connections require a team-authorized user or agent");
    }
    if (input.agentId) {
      const [agentTeamIds, resolvedAudience] = await Promise.all([
        getActorTeamIds(db, input.companyId, "agent", input.agentId),
        audience !== null
          ? Promise.resolve(audience)
          : db.select().from(connectionGrantMembers).where(and(
              eq(connectionGrantMembers.companyId, input.companyId), eq(connectionGrantMembers.grantId, input.grantId),
            )),
      ]);
      if (!canAgentUseGrantAudience(row.grant, input.agentId, resolvedAudience, agentTeamIds)) {
        throw forbidden("Connection is not permitted for this agent");
      }
      const [install] = await db.select({ id: toolConnectionInstalls.id }).from(toolConnectionInstalls).where(and(
        eq(toolConnectionInstalls.companyId, input.companyId), eq(toolConnectionInstalls.connectionId, input.connectionId),
        or(
          and(eq(toolConnectionInstalls.targetType, "company"), eq(toolConnectionInstalls.targetId, input.companyId)),
          and(eq(toolConnectionInstalls.targetType, "agent"), eq(toolConnectionInstalls.targetId, input.agentId)),
          agentTeamIds.length > 0
            ? and(eq(toolConnectionInstalls.targetType, "team"), inArray(toolConnectionInstalls.targetId, agentTeamIds))
            : undefined,
        ),
      )).limit(1);
      if (!install) throw forbidden("Connection is not permitted for this agent");
    }
    return { ...row, provider };
  }
  async function selectPromptInjectionPrevention(input: {
    companyId: string; connectionId: string; grantId: string;
    userId: string | null; agentId?: string | null; sponsoredBackground?: boolean;
  }) {
    const [row] = await db.select({ connection: toolConnections, grant: connectionGrants })
      .from(toolConnections).innerJoin(connectionGrants, and(
        eq(connectionGrants.connectionId, toolConnections.id), eq(connectionGrants.companyId, toolConnections.companyId),
      )).where(and(eq(toolConnections.companyId, input.companyId), eq(toolConnections.id, input.connectionId),
        eq(connectionGrants.id, input.grantId), eq(toolConnections.connectionPurpose, "ai"))).limit(1);
    if (!row || (row.grant.kind !== "organization" && row.grant.kind !== "team")) throw unprocessable("Shared AI connection unavailable", { code: "connection_unavailable" });
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    const provider = metadata.success && decisionProviderForConnection(metadata.data) === "openrouter" ? "openrouter" as const : null;
    if (!provider) throw unprocessable("Connection does not support prompt injection checks", { code: "incompatible_connection" });
    await assertCompanyAiBillingPolicyAllowsConnection(db, input.companyId, {
      method: metadata.data!.method,
      provider: metadata.data!.provider,
      routing: metadata.data!.routing,
    }, { forRunAdmission: true });
    if (row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active" || row.connection.healthStatus !== "ok")
      throw unprocessable("Reconnect or enable this connection", { code: "connection_unavailable" });
    // Only internal prompt injection checks may sponsor background use; ordinary AI selection never bypasses an audience.
    let audience: Array<typeof connectionGrantMembers.$inferSelect> | null = null;
    if (!input.sponsoredBackground) {
      if (!(await membership(input.companyId, input.userId))) throw forbidden("Active responsible user required");
      const [loadedAudience, userTeamIds] = await Promise.all([
        db.select().from(connectionGrantMembers).where(and(
          eq(connectionGrantMembers.companyId, input.companyId), eq(connectionGrantMembers.grantId, input.grantId),
        )),
        input.userId
          ? getActorTeamIds(db, input.companyId, "user", input.userId)
          : Promise.resolve([] as string[]),
      ]);
      audience = loadedAudience;
      if (!canUseCredential(row.grant, input.userId, audience, userTeamIds)) throw forbidden("Connection is not shared with this user");
    } else if (input.userId) {
      throw forbidden("Background sponsorship cannot replace caller permissions");
    } else if (row.grant.kind === "team" && !input.agentId) {
      throw forbidden("Team AI connections require a team-authorized user or agent");
    }
    if (input.agentId) {
      const [agentTeamIds, resolvedAudience] = await Promise.all([
        getActorTeamIds(db, input.companyId, "agent", input.agentId),
        audience !== null
          ? Promise.resolve(audience)
          : db.select().from(connectionGrantMembers).where(and(
              eq(connectionGrantMembers.companyId, input.companyId), eq(connectionGrantMembers.grantId, input.grantId),
            )),
      ]);
      if (!canAgentUseGrantAudience(row.grant, input.agentId, resolvedAudience, agentTeamIds)) {
        throw forbidden("Connection is not permitted for this agent");
      }
      const [install] = await db.select({ id: toolConnectionInstalls.id }).from(toolConnectionInstalls).where(and(
        eq(toolConnectionInstalls.companyId, input.companyId), eq(toolConnectionInstalls.connectionId, input.connectionId),
        or(
          and(eq(toolConnectionInstalls.targetType, "company"), eq(toolConnectionInstalls.targetId, input.companyId)),
          and(eq(toolConnectionInstalls.targetType, "agent"), eq(toolConnectionInstalls.targetId, input.agentId)),
          agentTeamIds.length > 0
            ? and(eq(toolConnectionInstalls.targetType, "team"), inArray(toolConnectionInstalls.targetId, agentTeamIds))
            : undefined,
        ),
      )).limit(1);
      if (!install) throw forbidden("Connection is not permitted for this agent");
    }
    return { ...row, provider };
  }
  async function credential(row: Pick<Awaited<ReturnType<typeof select>>, "connection" | "grant">, retry = 0, audit?: { responsibleUserId: string | null; actorType: "user" | "agent" | "system"; actorId: string; issueId?: string | null; heartbeatRunId?: string | null }): Promise<string> {
    const metadata = aiConnectionMetadataSchema.parse(row.connection.config.ai);
    if (metadata.routing?.kind === "plugin") {
      throw unprocessable("Plugin-managed AI connections obtain runtime credentials through their plugin.", {
        code: "incompatible_connection",
      });
    }
    if (metadata.routing?.auth === "none") return "";
    const ref = row.grant.credentialSecretRefs.find(
      (r) => r.configPath === "ai.credential",
    );
    if (!ref)
      throw unprocessable("Reconnect this AI account", {
        code: "ai_connection_credential_missing",
      });
    const [secret] = await db
      .select()
      .from(companySecrets)
      .where(
        and(
          eq(companySecrets.id, ref.secretId),
          eq(companySecrets.companyId, row.connection.companyId),
        ),
      );
    if (!secret)
      throw unprocessable("Reconnect this AI account", {
        code: "ai_connection_credential_missing",
      });
    if (row.grant.kind === "user" && secret.scope !== "user")
      throw forbidden("Credential ownership mismatch");
    if (row.grant.kind === "organization" && secret.scope !== "company") throw forbidden("Credential ownership mismatch");
    const context = {
      consumerType: "tool_connection" as const,
      consumerId: row.connection.id,
      configPath: ref.configPath,
      responsibleUserId: row.grant.subjectUserId,
      actorType: "system" as const,
      ...audit,
    };
    let value: string;
    if (secret.scope === "user") {
      if (
        secret.ownerUserId !== row.grant.subjectUserId ||
        !secret.userSecretDefinitionId
      )
        throw forbidden("Credential ownership mismatch");
      const result = await secrets.resolveUserSecretValue(
        row.connection.companyId,
        {
          definitionId: secret.userSecretDefinitionId,
          responsibleUserId: secret.ownerUserId,
          required: true,
          version: "latest",
        },
        context,
      );
      if (!result) throw unprocessable("Reconnect this AI account");
      value = result.value;
    } else {
      value = await secrets.resolveSecretValue(row.connection.companyId, secret.id, "latest", context);
    }
    // Wait behind a rotating writer (the share lock), then re-read instead of
    // handing a run the pre-rotation token. A lock takes no new row version,
    // so it never aborts a concurrent REPEATABLE READ admission.
    const [latest] = await db.select().from(companySecrets).where(and(
      eq(companySecrets.id, secret.id), eq(companySecrets.companyId, row.connection.companyId),
    )).for("share");
    if (!latest || latest.status !== "active") throw unprocessable("Reconnect this AI account");
    if (latest.latestVersion !== secret.latestVersion) {
      if (retry >= 2) throw unprocessable("AI credentials are changing. Retry this execution.", { code: "ai_connection_busy" });
      return credential(row, retry + 1, audit);
    }
    return value;
  }
  async function save(
    companyId: string,
    userId: string,
    input: CreateAiConnection | AiConnectionLoginIntent,
    verifiedCredential: string,
    loginSession?: { id: string; complete?: (tx: Db) => Promise<void> },
    attemptStartedAt = new Date(),
    managementContext?: ConnectionManagementContext,
    verifiedAccountLabel?: string,
  ) {
    await managementContext?.reauthorize();
    let routing = "routing" in input ? input.routing : undefined;
    if (
      routing?.kind === "aws-agentcore" &&
      routing.awsAgentcore?.authMode === "iam_role_oidc" &&
      !routing.awsAgentcore.workloadIdentityIssuer
    ) {
      const origin = workloadIdentityIssuerOrigin();
      if (origin.available) {
        routing = {
          ...routing,
          awsAgentcore: {
            ...routing.awsAgentcore,
            workloadIdentityIssuer: workloadIdentityIssuer(
              origin.origin,
              companyId,
            ),
          },
        };
      }
    }
    if (
      routing?.kind === "aws-agentcore" &&
      routing.awsAgentcore?.authMode === "iam_role_oidc" &&
      !verifiedCredential.trim() &&
      routing.awsAgentcore.roleArn
    ) {
      verifiedCredential = buildAwsAgentCoreOidcCredentialSentinel(
        routing.awsAgentcore.roleArn,
      );
    }
    if (!(await membership(companyId, userId)))
      throw forbidden("An active company member must own this connection");
    const reconnect = input.connectionId
      ? (await rows(companyId)).find(
          (r) => r.connection.id === input.connectionId,
        )
      : undefined;
    const isGoogleSubscription =
      input.provider === "google" && input.method === "subscription" && !routing;
    const existingUsePaidCredits = reconnect
      ? (reconnect.connection.config.ai as AiConnectionMetadata).usePaidCredits
      : undefined;
    const effectiveUsePaidCredits = isGoogleSubscription
      ? (await getCompanyAiBillingPolicy(db, companyId)) === "subscription_only"
        ? false
        : existingUsePaidCredits
      : "usePaidCredits" in input
        ? (input as { usePaidCredits?: boolean }).usePaidCredits
        : undefined;
    await assertCompanyAiBillingPolicyAllowsConnection(db, companyId, {
      method: input.method,
      provider: input.provider,
      routing,
      usePaidCredits: effectiveUsePaidCredits,
    });
    const allowsPreallocatedOidcConnectionId =
      routing?.kind === "aws-agentcore" &&
      routing.awsAgentcore?.authMode === "iam_role_oidc";
    if (input.connectionId && !reconnect && !allowsPreallocatedOidcConnectionId)
      throw notFound("AI connection not found");
    if (
      reconnect &&
      (reconnect.grant.createdByUserId !== userId ||
        (reconnect.grant.kind === "user" &&
          reconnect.grant.subjectUserId !== userId))
    )
      throw forbidden("Only the account owner can reconnect it");
    if (
      reconnect &&
      (reconnect.connection.config.ai as AiConnectionMetadata).provider !==
        input.provider
    )
      throw unprocessable("Reconnect cannot change providers");
    const existingRouting = reconnect
      ? (reconnect.connection.config.ai as AiConnectionMetadata).routing
      : undefined;
    if (!reconnect && routing?.kind === "microsoft-foundry") {
      const experimental = await instanceSettingsService(db).getExperimental();
      if (experimental.enableAzureFoundry !== true) {
        throw unprocessable(
          "Azure Foundry is experimental and disabled on this instance.",
          { code: "microsoft_foundry_disabled" },
        );
      }
    }
    if (
      routing?.kind === "aws-agentcore" ||
      existingRouting?.kind === "aws-agentcore"
    ) {
      const experimental = await instanceSettingsService(db).getExperimental();
      if (experimental.enableAwsAgentcore !== true) {
        throw unprocessable(
          "AWS Bedrock & AgentCore is experimental and disabled on this instance.",
          { code: "aws_agentcore_disabled" },
        );
      }
    }
    let preallocatedNewConnectionId: string | undefined;
    if (
      !reconnect &&
      input.connectionId &&
      routing?.kind === "aws-agentcore" &&
      routing.awsAgentcore?.authMode === "iam_role_oidc"
    ) {
      const [existingAnyCompany] = await db
        .select({ id: toolConnections.id })
        .from(toolConnections)
        .where(eq(toolConnections.id, input.connectionId))
        .limit(1);
      if (existingAnyCompany) {
        throw conflict("A connection with this ID already exists.");
      }
      preallocatedNewConnectionId = input.connectionId;
    }
    const refreshCatalog =
      routing?.kind === "plugin" ||
      routing?.kind === "youcom-inference" ||
      routing?.kind === "microsoft-foundry" ||
      routing?.kind === "aws-agentcore";
    const routingMatchesReconnect =
      existingRouting?.kind === "plugin" && routing?.kind === "plugin"
        ? existingRouting.pluginKey === routing.pluginKey && existingRouting.protocol === routing.protocol
        : existingRouting?.kind === "youcom-inference" && routing?.kind === "youcom-inference"
          // The new key can have a different catalog. Keep every other routing field fixed.
          ? isDeepStrictEqual({ ...existingRouting, models: [] }, { ...routing, models: [] })
          : existingRouting?.kind === "microsoft-foundry" && routing?.kind === "microsoft-foundry"
            ? existingRouting.foundry?.projectEndpoint === routing.foundry?.projectEndpoint &&
              existingRouting.foundry?.authMode === routing.foundry?.authMode
            : existingRouting?.kind === "aws-agentcore" && routing?.kind === "aws-agentcore"
              ? existingRouting.awsAgentcore?.region === routing.awsAgentcore?.region &&
                existingRouting.awsAgentcore?.authMode === routing.awsAgentcore?.authMode
              : isDeepStrictEqual(existingRouting, routing);
    if (reconnect && !routingMatchesReconnect)
      throw unprocessable("Reconnect must retain this connection’s routing. Create another connection to change its destination.");
    if (
      reconnect &&
      ((reconnect.connection.config.ai as AiConnectionMetadata).method !==
        input.method ||
        (reconnect.grant.kind === "user") !== (input.ownership === "personal"))
    )
      throw unprocessable(
        "Reconnect cannot change the sign-in method or ownership",
      );
    const id = reconnect?.connection.id ?? preallocatedNewConnectionId ?? randomUUID();
    const grantId = reconnect?.grant.id ?? randomUUID();
    const persist = () => withAccountHomeSecretMutationLock(undefined, companyId, () => db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.connection, companyId);
      await managementContext?.reauthorize();
      const secrets = secretService(tx);
      if (loginSession) {
        const [session] = await tx
          .select()
          .from(adapterAuthSessions)
          .where(
            and(
              eq(adapterAuthSessions.id, loginSession.id),
              eq(adapterAuthSessions.companyId, companyId),
              eq(adapterAuthSessions.startedByUserId, userId),
            ),
          )
          .for("update");
        if (!session) throw forbidden("Login session ownership mismatch");
        attemptStartedAt = session.createdAt;

        if (session.connectionId && session.connectionGrantId)
          return {
            connectionId: session.connectionId,
            grantId: session.connectionGrantId,
          };
        if (
          !["promoting", "submitting", "awaiting_code"].includes(
            session.status,
          ) ||
          (session.expiresAt && session.expiresAt.getTime() <= Date.now())
        )
          throw unprocessable("The login attempt is no longer active");
        if (
          !session.aiConnection ||
          session.aiConnection.provider !== input.provider ||
          session.aiConnection.method !== input.method ||
          session.aiConnection.connectionId !== input.connectionId ||
          session.aiConnection.ownership !== input.ownership ||
          session.aiConnection.allAgents !== input.allAgents ||
          JSON.stringify(session.aiConnection.agentIds) !==
            JSON.stringify(input.agentIds)
        )
          throw forbidden("Login target mismatch");
      }
      if (reconnect) {
        const [current] = await tx
          .select()
          .from(connectionGrants)
          .where(eq(connectionGrants.id, grantId))
          .for("update");
        if (
          !current ||
          current.updatedAt.getTime() !== reconnect.grant.updatedAt.getTime() ||
          current.updatedAt.getTime() > attemptStartedAt.getTime()
        )
          throw unprocessable("The connection changed. Start reconnect again.");
      }
      let secretId = reconnect?.grant.credentialSecretRefs.find(
        (r) => r.configPath === "ai.credential",
      )?.secretId;
      // Adoption indexes existing credentials without transferring ownership.
      // Only rotate the private slot created for this grant. A reconnect of an
      // indexed credential must leave every legacy consumer's value untouched,
      // even after adoption has cleared the connection's validation marker.
      if (secretId) {
        const [source] = await tx.select({ name: companySecrets.name, key: userSecretDefinitions.key })
          .from(companySecrets)
          .leftJoin(userSecretDefinitions, eq(userSecretDefinitions.id, companySecrets.userSecretDefinitionId))
          .where(and(eq(companySecrets.companyId, companyId), eq(companySecrets.id, secretId)));
        const privateSlot = input.ownership === "personal"
          ? source?.key === `ai_${grantId.replaceAll("-", "_")}`
          : source?.name === `ai-${grantId}`;
        if (!privateSlot) secretId = undefined;
      }
      if (!verifiedCredential) { secretId = undefined; }
      else if (secretId)
        await secrets.rotate(
          secretId,
          { value: verifiedCredential },
          { userId },
        );
      else if (input.ownership === "personal") {
        const [existingDefinition] = await tx.select().from(userSecretDefinitions)
          .where(and(eq(userSecretDefinitions.companyId, companyId), eq(userSecretDefinitions.key, `ai_${grantId.replaceAll("-", "_")}`)));
        if (existingDefinition && (existingDefinition.createdByUserId !== userId || existingDefinition.deletedAt
          || existingDefinition.status !== "active" || existingDefinition.provider !== "local_encrypted"
          || existingDefinition.providerConfigId || existingDefinition.managedMode !== "paperclip_managed"))
          throw conflict("This account's saved sign-in slot was changed outside this connection. Add the account as a new connection.");
        const definition = existingDefinition ?? await secrets.createUserSecretDefinition(
          companyId,
          {
            key: `ai_${grantId.replaceAll("-", "_")}`,
            name: input.name,
            provider: "local_encrypted",
          },
          { userId },
        );
        const secret = await secrets.createCurrentUserSecretValue(
          companyId,
          userId,
          { definitionId: definition.id, value: verifiedCredential },
          { userId },
        );
        secretId = secret.id;
      } else
        secretId = (
          await secrets.create(
            companyId,
            {
              name: `ai-${grantId}`,
              provider: "local_encrypted",
              value: verifiedCredential,
            },
            { userId },
          )
        ).id;
      if (input.agentIds.length) {
        const targets = await tx
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(
              eq(agents.companyId, companyId),
              inArray(agents.id, input.agentIds),
            ),
          );
        if (targets.length !== new Set(input.agentIds).size)
          throw forbidden("Agent does not belong to this company");
      }
      const source = aiConnectionCatalogSlug(input.provider, routing);
      let pluginProviderName: string | undefined;
      if (routing?.kind === "plugin" && routing.pluginKey) {
        const [pluginRow] = await tx
          .select({ manifestJson: plugins.manifestJson })
          .from(plugins)
          .where(eq(plugins.pluginKey, routing.pluginKey))
          .limit(1);
        pluginProviderName = pluginRow?.manifestJson?.aiProvider?.name;
      }
      const providerName = pluginProviderName ?? getAppStoreDefinition(source)?.name ?? AI_CONNECTION_CAPABILITIES[input.provider].name;
      const key = `app-gallery:${source}`;
      await tx
        .insert(toolApplications)
        .values({
          companyId,
          applicationKey: key,
          name: providerName,
          type: "mcp_http",
          metadata: { sourceTemplateKey: source },
          ownerUserId: userId,
        })
        .onConflictDoNothing();
      const [app] = await tx
        .select()
        .from(toolApplications)
        .where(
          and(
            eq(toolApplications.companyId, companyId),
            or(
              eq(toolApplications.applicationKey, key),
              eq(
                toolApplications.name,
                providerName,
              ),
            ),
          ),
        );
      if (!app) throw unprocessable("Could not find the provider application");
      if (reconnect)
        await tx
          .update(toolConnections)
          .set({
            enabled: true,
            status: "active",
            healthStatus: "ok",
            healthMessage: null,
            config: {
              ...reconnect.connection.config,
              ...(refreshCatalog || (isGoogleSubscription && effectiveUsePaidCredits !== undefined)
                ? {
                    ai: {
                      ...(reconnect.connection.config.ai as AiConnectionMetadata),
                      ...(refreshCatalog ? { routing } : {}),
                      ...(isGoogleSubscription && effectiveUsePaidCredits !== undefined
                        ? { usePaidCredits: effectiveUsePaidCredits }
                        : {}),
                    },
                  }
                : {}),
              aiIsolatedSubscription: input.method === "subscription" && input.provider !== "anthropic",
            },
            updatedAt: new Date(),
          })
          .where(eq(toolConnections.id, id));
      else
        await tx
          .insert(toolConnections)
          .values({
            id,
            companyId,
            applicationId: app.id,
            name: input.name,
            uid: `ai-${id}`,
            connectionPurpose: "ai",
            transport: "runtime_auth",
            authKind: input.method === "api_key" ? "api_key" : "oauth",
            credentialPolicy:
              input.ownership === "personal" ? "per_user" : "shared",
            status: "active",
            enabled: true,
            healthStatus: "ok",
            config: {
              sourceTemplateKey: source,
              ai: {
                provider: input.provider,
                method: input.method,
                ...(routing ? { routing } : {}),
                ...(isGoogleSubscription && effectiveUsePaidCredits !== undefined
                  ? { usePaidCredits: effectiveUsePaidCredits }
                  : {}),
              },
              aiIsolatedSubscription: input.method === "subscription" && input.provider !== "anthropic",
            },
            createdByUserId: userId,
          });
      let accountLabel: string | undefined = input.provider === "google" ? verifiedAccountLabel : undefined;
      if (input.method === "subscription" && input.provider !== "anthropic") {
        try {
          const credential = JSON.parse(verifiedCredential);
          const claims = credential.tokens?.id_token
            ? JSON.parse(
                Buffer.from(
                  credential.tokens.id_token.split(".")[1],
                  "base64url",
                ).toString(),
              )
            : credential;
          const email = claims.email ?? claims.user?.email;
          if (
            typeof email === "string" &&
            /^[^\s@/\\]{1,100}@[^\s@/\\]{1,100}\.[^\s@/\\]{2,40}$/.test(email)
          )
            accountLabel = email;
        } catch {
          /* Safe account identity is optional. */
        }
      }
      const refs = secretId ? [
        {
          secretId: secretId!,
          configPath: "ai.credential",
          required: true,
          versionSelector: "latest" as const,
        },
      ] : [];
      if (reconnect)
        await tx
          .update(connectionGrants)
          .set({
            status: "active",
            providerTenant: accountLabel ? { name: accountLabel } : {},
            credentialSecretRefs: refs,
            revokedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(connectionGrants.id, grantId));
      else
        await tx
          .insert(connectionGrants)
          .values({
            id: grantId,
            companyId,
            connectionId: id,
            kind: input.ownership === "personal" ? "user" : "organization",
            subjectUserId: input.ownership === "personal" ? userId : null,
            isDefault: input.ownership === "shared",
            providerTenant: accountLabel ? { name: accountLabel } : {},
            credentialSecretRefs: refs,
            createdByUserId: userId,
          });
      const [savedConnection] = await tx
        .select()
        .from(toolConnections)
        .where(eq(toolConnections.id, id));
      await syncConnectionCredentialBindings(tx, savedConnection, refs);
      if (input.ownership === "personal" && !routing) {
        await tx.insert(aiProviderDefaults).values({ companyId, userId, provider: input.provider, grantId }).onConflictDoNothing();
      }
      if (!reconnect) {
        const installs = input.allAgents
          ? [{ targetType: "company" as const, targetId: companyId }]
          : input.agentIds.map((targetId) => ({
              targetType: "agent" as const,
              targetId,
            }));
        if (installs.length)
          await tx
            .insert(toolConnectionInstalls)
            .values(
              installs.map((i) => ({
                ...i,
                companyId,
                connectionId: id,
                createdByUserId: userId,
              })),
            );
      }
      if (loginSession) await notifyLoginSessionChanged(tx);
      if (loginSession)
        await tx
          .update(adapterAuthSessions)
          .set({
            connectionId: id,
            connectionGrantId: grantId,
            connectionMethod: input.method,
          })
          .where(
            eq(adapterAuthSessions.id, loginSession.id),
          );
      await loginSession?.complete?.(tx as unknown as Db);
      await logActivity(tx as unknown as Db, {
        companyId,
        ...(managementContext?.audit ?? { actorType: "user" as const, actorId: userId }),
        action: reconnect
          ? "ai_connection.reconnected"
          : "ai_connection.connected",
        entityType: "tool_connection",
        entityId: id,
        details: { provider: input.provider, method: input.method, grantId },
      });
      if (!reconnect) {
        const [earlierModel] = await tx
          .select({ id: toolConnections.id })
          .from(toolConnections)
          .where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.connectionPurpose, "ai"), ne(toolConnections.id, id)))
          .limit(1);
        emitModelConnectedAfterCommit({
          companyId,
          provider: input.provider,
          method: input.method,
          ownership: input.ownership,
          routingKind: routing?.kind,
          firstForCompany: !earlierModel,
          ownerUserId: userId,
        });
      }
      if (routing?.kind === "microsoft-foundry") {
        defaultEntraTokenCache.invalidate(companyId, id);
      }
      if (routing?.kind === "aws-agentcore") {
        defaultAwsStsCredentialCache.invalidate(companyId, id);
      }
      return { connectionId: id, grantId };
    }));
    // Quota refresh can hold this lock through a 60-second token exchange.
    // Keep the verified sign-in in memory across two 30-second acquisition
    // timeouts instead of making its caller discard a successful login.
    for (let attempt = 0; ; attempt++) {
      try { return await persist(); }
      catch (error) {
        if (attempt >= 2 || (error as NodeJS.ErrnoException)?.code !== WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE) throw error;
      }
    }
  }
  async function recoverQuotaCredentialInTransaction(
    tx: Db, row: Parameters<typeof credential>[0], current: string, onRecoveryStarted?: () => void,
  ) {
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    if (!metadata.success || !["openai", "google"].includes(metadata.data.provider) || metadata.data.method !== "subscription") return null;
    const recovery = quotaCredentialRecovery(row.connection.companyId, row.grant.id);
    const pending = await recovery.read();
    if (!pending) return null;
    const ref = row.grant.credentialSecretRefs.find(ref => ref.configPath === "ai.credential");
    if (!ref || (pending.provider ?? "openai") !== metadata.data.provider
      || pending.secretId !== ref.secretId || pending.connectionId !== row.connection.id || pending.baseHash !== quotaCredentialHash(current)) {
      await recovery.clear();
      return null;
    }
    if (metadata.data.provider === "google") {
      const [secret] = await tx.select({ epoch: companySecrets.aiSessionEpoch, version: companySecrets.latestVersion })
        .from(companySecrets).where(and(eq(companySecrets.companyId, row.connection.companyId), eq(companySecrets.id, ref.secretId))).for("update");
      if (!pending.google || pending.google.sessionEpoch !== secret?.epoch || pending.google.baseVersion !== secret?.version
        || pending.google.versionSelector !== (ref.versionSelector ?? "latest")
        || pending.google.accountEmail.toLowerCase() !== row.grant.providerTenant?.name?.toLowerCase()) {
        await recovery.clear();
        return null;
      }
      if (!pending.google.verified) {
        onRecoveryStarted?.();
        throw new Error("Google credential recovery needs account verification");
      }
    }
    onRecoveryStarted?.();
    await secretService(tx).rotate(ref.secretId, { value: pending.value, preserveAiSessionEpoch: true }, { userId: row.grant.subjectUserId });
    // Automatic rotation changes secret revision, not the grant mutation marker
    // used to fence reconnect attempts. Ownership and access are unchanged.
    await logActivity(tx, { companyId: row.connection.companyId, actorType: "system", actorId: "quota_recovery",
      action: "ai_connection.credential_refreshed", entityType: "tool_connection", entityId: row.connection.id,
      details: { provider: metadata.data.provider, grantId: row.grant.id } });
    return pending.value;
  }

  async function runtimeCredential(row: Parameters<typeof credential>[0]) {
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    if (!metadata.success || !["openai", "google"].includes(metadata.data.provider) || metadata.data.method !== "subscription") return credential(row);
    if (!(await quotaCredentialRecovery(row.connection.companyId, row.grant.id).read())) return credential(row);
    let savingReplacement = false;
    return withAccountHomeSecretMutationLock(undefined, row.connection.companyId, async () => {
      if (metadata.data.provider === "google") {
        const recovery = quotaCredentialRecovery(row.connection.companyId, row.grant.id);
        const pending = await recovery.read();
        if (pending?.provider === "google" && pending.google && !pending.google.verified
          && pending.connectionId === row.connection.id
          && pending.google.accountEmail.toLowerCase() === row.grant.providerTenant?.name?.toLowerCase()) {
          const ref = row.grant.credentialSecretRefs.find(ref => ref.configPath === "ai.credential");
          const [secret] = await db.select({ epoch: companySecrets.aiSessionEpoch, version: companySecrets.latestVersion })
            .from(companySecrets).where(and(eq(companySecrets.companyId, row.connection.companyId), eq(companySecrets.id, pending.secretId)));
          const current = await credential(row);
          if (ref?.secretId === pending.secretId && (ref.versionSelector ?? "latest") === pending.google.versionSelector
            && secret?.epoch === pending.google.sessionEpoch && secret?.version === pending.google.baseVersion
            && pending.baseHash === quotaCredentialHash(current)) {
            savingReplacement = true;
            // Network verification runs before acquiring database row locks.
            // The transaction below rechecks the exact saved generation.
            await prepareAntigravityCredentialRecovery({ originalCredential: current,
              refreshedCredential: pending.value, accountEmail: pending.google.accountEmail,
              scope: { companyId: row.connection.companyId, accountKey: row.grant.id },
              persistVerified: value => recovery.write({ ...pending, value, google: { ...pending.google!, verified: true } }),
            });
          }
        }
      }
      let recovered = false;
      const value = await db.transaction(async tx => {
        const [grant] = await tx.select().from(connectionGrants).where(and(
          eq(connectionGrants.id, row.grant.id), eq(connectionGrants.companyId, row.connection.companyId),
          eq(connectionGrants.connectionId, row.connection.id),
        )).for("update", { noWait: true });
        if (!grant || grant.status !== "active") throw new Error("credentials_unavailable");
        const ref = grant.credentialSecretRefs.find(ref => ref.configPath === "ai.credential");
        if (!ref) throw new Error("credentials_unavailable");
        await tx.select({ id: companySecrets.id }).from(companySecrets).where(and(
          eq(companySecrets.id, ref.secretId), eq(companySecrets.companyId, row.connection.companyId),
        )).for("update", { noWait: true });
        const selected = { connection: row.connection, grant };
        const current = await aiConnectionService(tx as unknown as Db).credential(selected);
        const pending = await recoverQuotaCredentialInTransaction(tx as unknown as Db, selected, current, () => {
          savingReplacement = true;
        });
        recovered = pending !== null;
        return pending ?? current;
      });
      if (recovered) await quotaCredentialRecovery(row.connection.companyId, row.grant.id).clear()
        .catch(error => logger.warn({ err: error, grantId: row.grant.id }, "Saved runtime credential recovery cleanup pending"));
      return value;
    }).catch(error => {
      // Once a matching replacement is found, a failed write or commit must
      // defer execution. Keep its journal so the next attempt can save it.
      if (savingReplacement) {
        throw unprocessable("AI credentials are being updated. Retry shortly.", { code: "ai_connection_busy" });
      }
      // Drizzle wraps Postgres errors in `cause`. Contention is a temporary
      // pre-provider wait, not evidence that this account needs reconnecting.
      let current: unknown = error;
      for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
        const value = current as { code?: unknown; cause?: unknown };
        if (value.code === WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE || value.code === "55P03") {
          throw unprocessable("AI credentials are being updated. Retry shortly.", { code: "ai_connection_busy" });
        }
        current = value.cause;
      }
      throw error;
    });
  }

  /**
   * Record a genuine provider authentication failure for one credential
   * generation. A late failure must never invalidate credentials that were
   * refreshed or reconnected meanwhile, and one failure alone never latches a
   * shared connection: only repeated failures of the same generation from
   * distinct runs (or a run and a probe), with no success in between, do.
   */
  async function markAuthenticationFailed(input: {
    companyId: string;
    runId?: string;
    agentId?: string;
    runStartedAt: Date;
    attribution: AiConnectionAttribution & { identity: string };
  }): Promise<AiAuthenticationFailureOutcome> {
    return withAccountHomeSecretMutationLock(undefined, input.companyId, async () => {
      let recovered = false;
      let outcome: AiAuthenticationFailureOutcome = "not_applicable";
      await db.transaction(async (tx) => {
        const { attribution } = input;
        const [grant] = await tx.select().from(connectionGrants).where(and(
          eq(connectionGrants.companyId, input.companyId),
          eq(connectionGrants.id, attribution.grantId),
          eq(connectionGrants.connectionId, attribution.connectionId),
        )).for("update");
        if (!grant) return;
        if (grant.status !== "active") {
          outcome = grant.status === "needs_reauthorization" ? "already_unhealthy" : "not_applicable";
          return;
        }
        if (grant.updatedAt > input.runStartedAt) {
          outcome = "stale_generation";
          return;
        }
        const [connection] = await tx.select().from(toolConnections).where(and(
          eq(toolConnections.companyId, input.companyId),
          eq(toolConnections.id, attribution.connectionId),
          eq(toolConnections.connectionPurpose, "ai"),
        ));
        if (!connection) return;
        const metadata = aiConnectionMetadataSchema.safeParse(connection.config.ai);
        if (!metadata.success || metadata.data.provider !== attribution.provider || metadata.data.method !== attribution.method) return;
        const ref = grant.credentialSecretRefs.find((candidate) => candidate.configPath === "ai.credential");
        if (!ref) return;
        await tx.select({ id: companySecrets.id }).from(companySecrets).where(and(
          eq(companySecrets.companyId, input.companyId), eq(companySecrets.id, ref.secretId),
        )).for("update");
        const value = await aiConnectionService(tx as unknown as Db).credential({ connection, grant });
        const generation = createHash("sha256").update(value).digest("hex").slice(0, 16);
        if (attribution.identity !== `${grant.id}:${attribution.responsibleUserId ?? "shared"}:${generation}`) {
          outcome = "stale_generation";
          return;
        }
        // A quota exchange may have consumed this run's token before a failed
        // database commit. Save its working replacement instead of revoking it.
        recovered = await recoverQuotaCredentialInTransaction(tx as unknown as Db, { connection, grant }, value) !== null;
        if (recovered) {
          outcome = "recovered";
          return;
        }
        // Count genuine failures of this exact credential generation since its
        // last successful run. The identity is "grant:user:generation"; match
        // grant and generation only, so on a shared grant every user's runs
        // count together and any user's success resets the count. Other
        // failure kinds (edge, quota, timeout) neither count nor reset, and are
        // filtered before the scan limit so they cannot crowd out real ones. A
        // probe has no run row, so its observation is recorded in the activity
        // log below and counted from there.
        const sameGeneration = and(
          sql`${heartbeatRuns.contextSnapshot}->'aiConnection'->>'identity' like ${`${grant.id}:%`}`,
          sql`${heartbeatRuns.contextSnapshot}->'aiConnection'->>'identity' like ${`%:${generation}`}`,
        );
        const [lastSuccess] = await tx.select({ at: sql<Date>`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt})` })
          .from(heartbeatRuns).where(and(
            eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.status, "succeeded"), sameGeneration,
            gte(heartbeatRuns.createdAt, grant.updatedAt),
          ))
          .orderBy(sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt}) desc`).limit(1);
        const since = lastSuccess?.at ? new Date(Math.max(new Date(lastSuccess.at).getTime(), grant.updatedAt.getTime())) : grant.updatedAt;
        const failedRuns = await tx.select({ id: heartbeatRuns.id, errorCode: heartbeatRuns.errorCode }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.status, "failed"), sameGeneration,
          isAiAuthenticationFailureSql(sql`${heartbeatRuns.errorCode}`),
          sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt}) >= ${since.toISOString()}::timestamptz`,
        )).limit(AI_AUTHENTICATION_FAILURE_SCAN_LIMIT);
        const probeObservations = await tx.select({ id: activityLog.id }).from(activityLog).where(and(
          eq(activityLog.companyId, input.companyId), eq(activityLog.action, "ai_connection.authentication_failure_observed"),
          eq(activityLog.entityType, "tool_connection"), eq(activityLog.entityId, connection.id),
          sql`${activityLog.details}->>'generation' = ${generation}`, sql`${activityLog.details}->>'source' = 'probe'`,
          sql`${activityLog.createdAt} >= ${since.toISOString()}::timestamptz`,
        )).limit(AI_AUTHENTICATION_FAILURE_SCAN_LIMIT);
        const observed = new Set<string>([input.runId ?? "probe:current"]);
        for (const run of failedRuns) if (isAiAuthenticationFailure(run.errorCode)) observed.add(run.id);
        for (const probe of probeObservations) observed.add(`probe:${probe.id}`);
        if (observed.size < AI_AUTHENTICATION_FAILURE_LATCH_THRESHOLD) {
          outcome = "below_threshold";
          await logActivity(tx as unknown as Db, {
            companyId: input.companyId, actorType: "system", actorId: input.runId ? "heartbeat" : "adapter_test",
            agentId: input.agentId, runId: input.runId, action: "ai_connection.authentication_failure_observed",
            entityType: "tool_connection", entityId: connection.id,
            details: { provider: attribution.provider, grantId: grant.id, generation, source: input.runId ? "run" : "probe",
              observedFailures: observed.size, threshold: AI_AUTHENTICATION_FAILURE_LATCH_THRESHOLD },
          });
          return;
        }
        outcome = "latched";
        await tx.update(connectionGrants).set({ status: "needs_reauthorization", updatedAt: new Date() })
          .where(eq(connectionGrants.id, grant.id));
        await tx.update(toolConnections).set({ healthStatus: "error", healthMessage: "Sign in again to restore this AI connection.", updatedAt: new Date() })
          .where(eq(toolConnections.id, connection.id));
        await logActivity(tx as unknown as Db, {
          companyId: input.companyId, actorType: "system", actorId: input.runId ? "heartbeat" : "adapter_test",
          agentId: input.agentId, runId: input.runId, action: "ai_connection.authentication_failed",
          entityType: "tool_connection", entityId: connection.id,
          details: { provider: attribution.provider, grantId: grant.id },
        });
      });
      if (recovered) await quotaCredentialRecovery(input.companyId, input.attribution.grantId).clear()
        .catch(error => logger.warn({ err: error, grantId: input.attribution.grantId }, "Saved failed-run credential recovery cleanup pending"));
      return outcome;
    });
  }
  /** Refresh only the selected vaulted identity, serializing rotation and reconnect. */
  async function refreshQuotaCredential(row: Parameters<typeof credential>[0], failedValue: string, signal: AbortSignal) {
    return withAccountHomeSecretMutationLock(undefined, row.connection.companyId, async () => {
      const recovery = quotaCredentialRecovery(row.connection.companyId, row.grant.id);
      let replacement: { value: string; secretId: string; version: number; epoch: number; base: string; grantUpdatedAt: number; versionSelector: "latest" | number } | undefined;
      const save = () => db.transaction(async (tx) => {
        // Do not wait on a transaction that might itself be waiting for the file
        // lock. All database locks must be available before consuming OAuth tokens.
        const companyId = row.connection.companyId;
        const [grant] = await tx.select().from(connectionGrants).where(and(
          eq(connectionGrants.id, row.grant.id), eq(connectionGrants.companyId, companyId),
          eq(connectionGrants.connectionId, row.connection.id),
        )).for("update", { noWait: true });
        if (!grant || grant.status !== "active") throw new Error("credentials_unavailable");
        const ref = grant.credentialSecretRefs.find(ref => ref.configPath === "ai.credential");
        if (!ref) throw new Error("credentials_unavailable");
        const [secret] = await tx.select({ id: companySecrets.id, version: companySecrets.latestVersion, epoch: companySecrets.aiSessionEpoch }).from(companySecrets).where(and(
          eq(companySecrets.id, ref.secretId), eq(companySecrets.companyId, companyId),
        )).for("update", { noWait: true });
        if (!secret) throw new Error("credentials_unavailable");
        const current = await aiConnectionService(tx as unknown as Db).credential({ connection: row.connection, grant });
        if (replacement) {
          // A lost commit response is reconciled from the authoritative secret.
          // Reconnect, revocation and a competing saved generation always win.
          if (current === replacement.value) return current;
          if (ref.secretId !== replacement.secretId || secret.version !== replacement.version
            || secret.epoch !== replacement.epoch || current !== replacement.base
            || grant.updatedAt.getTime() !== replacement.grantUpdatedAt
            || (ref.versionSelector ?? "latest") !== replacement.versionSelector) return current;
        } else signal.throwIfAborted();
        let pending = await recovery.read();
        if (pending && (pending.secretId !== ref.secretId || pending.connectionId !== row.connection.id || pending.baseHash !== quotaCredentialHash(current))) {
          // Reconnect may reuse this grant. Once the current authorized token
          // itself expires, an older journal must not prevent refreshing it.
          await recovery.clear();
          pending = null;
        }
        // A delayed poll may have read A before B was saved and B's refresh
        // produced an uncommitted C. Recover C before returning or clearing its
        // journal; a newer database credential alone does not prove it is usable.
        if (current !== failedValue && !pending) return current;
        // An active provider may rotate this single-use token itself. Defer polling
        // until its credential write-back instead of invalidating its live copy.
        const [active] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
          .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, companyId))).where(and(
          eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.status, ["queued", "running"]),
          or(sql`${heartbeatRuns.contextSnapshot}->'aiConnection'->>'grantId' = ${grant.id}`,
            sql`${agents.runtimeConfig}->'aiConnection'->>'provider' = 'openai'`, eq(agents.adapterType, "codex_local")),
        )).limit(1);
        if (active && !pending && !replacement) throw new Error("provider_unavailable");
        let refreshed = replacement?.value ?? pending?.value;
        if (!refreshed) {
          const auth = JSON.parse(current);
          const refreshToken = auth.tokens?.refresh_token;
          if (typeof refreshToken !== "string" || !refreshToken) throw new Error("authentication_required");
          // Once exchange starts, its lifetime is independent of the dashboard's
          // shorter deadline. A consumed single-use token must still be read/saved.
          signal.throwIfAborted();
          const refreshSignal = AbortSignal.timeout(60_000);
          // Matches the Codex OAuth client (openai/codex, login/src/auth/manager.rs).
          const response = await fetch("https://auth.openai.com/oauth/token", {
            method: "POST", redirect: "error", signal: refreshSignal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ client_id: "app_EMoamEEZ73f0CkXaXp7hrann", grant_type: "refresh_token", refresh_token: refreshToken }),
          });
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error(response.status === 400 || response.status === 401 ? "authentication_required" : "provider_unavailable");
          }
          const tokens = await response.json() as Record<string, unknown>;
          if (typeof tokens.access_token !== "string" || !tokens.access_token) throw new Error("provider_unavailable");
          refreshed = JSON.stringify({ ...auth, tokens: { ...auth.tokens,
            access_token: tokens.access_token,
            ...(typeof tokens.refresh_token === "string" && tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
            ...(typeof tokens.id_token === "string" && tokens.id_token ? { id_token: tokens.id_token } : {}),
          }, last_refresh: new Date().toISOString() });
        }
        // Only this logical refresh owns the replacement. Save retries must not
        // consume another single-use token. Process loss before commit can require
        // signing in again in v1; no secondary credential vault is created.
        replacement ??= { value: refreshed, secretId: ref.secretId, version: secret.version, epoch: secret.epoch, base: current,
          grantUpdatedAt: grant.updatedAt.getTime(), versionSelector: ref.versionSelector ?? "latest" };
        // Persist the rotated token even if the quota deadline expires after the
        // successful exchange; losing it would strand all subsequent executions.
        await secretService(tx).rotate(ref.secretId, { value: refreshed, preserveAiSessionEpoch: true }, { userId: grant.subjectUserId });
        await logActivity(tx as unknown as Db, { companyId, actorType: "system", actorId: "quota",
          action: "ai_connection.credential_refreshed", entityType: "tool_connection", entityId: row.connection.id,
          details: { provider: "openai", grantId: grant.id } });
        return refreshed;
      });
      for (let attempt = 0; ; attempt++) {
        try {
          const value = await save();
          // Clear only after commit. A committed-but-lost response is detected
          // by the current credential comparison on the next attempt.
          await recovery.clear().catch((error) => logger.warn({ err: error, grantId: row.grant.id }, "Saved quota credential recovery cleanup pending"));
          return value;
        } catch (error) {
          if (!replacement || attempt >= 2) throw error;
          // Retry only the returned value. Required database reads still fail
          // closed; exhaustion is an error, never a successful refresh.
        }
      }
    });
  }
  // A quota read uses the same credential audience as execution. Operator status
  // alone never grants access to another member's personal subscription.
  async function quotaAccounts(companyId: string, userId: string, includeOtherProviders = false) {
    if (!(await membership(companyId, userId))) return [];
    const visible = await list(companyId, userId);
    const accounts = await rows(companyId);
    return accounts.flatMap(row => {
      const summary = visible.find(item => item.id === row.connection.id && item.grantId === row.grant.id);
      if (!summary || summary.method !== "subscription" || !(includeOtherProviders ? ["openai", "anthropic", "xai"] : ["openai", "anthropic"]).includes(summary.provider)) return [];
      return [{ ...row, summary }];
    });
  }
  async function updateSettings(
    companyId: string,
    userId: string,
    connectionId: string,
    input: { usePaidCredits: boolean },
    options: { canManageShared: boolean },
  ): Promise<{ connectionId: string; usePaidCredits: boolean; grantIds: string[] }> {
    const [connection] = await db
      .select()
      .from(toolConnections)
      .where(
        and(
          eq(toolConnections.id, connectionId),
          eq(toolConnections.companyId, companyId),
          eq(toolConnections.connectionPurpose, "ai"),
        ),
      )
      .limit(1);
    if (!connection) throw notFound("AI connection not found");
    const metadata = aiConnectionMetadataSchema.safeParse(connection.config?.ai);
    if (
      !metadata.success ||
      metadata.data.provider !== "google" ||
      metadata.data.method !== "subscription" ||
      metadata.data.routing
    ) {
      throw unprocessable("Paid credit settings are only available for Google Antigravity sign-in connections");
    }
    if (input.usePaidCredits) {
      await assertCompanyAiBillingPolicyAllowsConnection(db, companyId, {
        method: metadata.data.method,
        provider: metadata.data.provider,
        routing: metadata.data.routing,
        usePaidCredits: input.usePaidCredits,
      });
    }
    const grants = await db
      .select({ id: connectionGrants.id, kind: connectionGrants.kind, subjectUserId: connectionGrants.subjectUserId, status: connectionGrants.status })
      .from(connectionGrants)
      .where(and(eq(connectionGrants.companyId, companyId), eq(connectionGrants.connectionId, connectionId)));
    if (connection.credentialPolicy === "per_user") {
      const ownsPersonalGrant = grants.some(
        (grant) => grant.kind === "user" && grant.subjectUserId === userId && grant.status !== "revoked",
      );
      if (!ownsPersonalGrant) {
        throw forbidden("Only the account owner can update this connection's settings");
      }
    } else if (!options.canManageShared) {
      throw forbidden("Missing connections:configure permission");
    }
    const now = new Date();
    const { aiPaidCreditsEnabledAt: _previousEnabledAt, ...restConfig } = connection.config;
    await db
      .update(toolConnections)
      .set({
        config: {
          ...restConfig,
          ai: {
            ...metadata.data,
            usePaidCredits: input.usePaidCredits,
          },
          ...(input.usePaidCredits ? { aiPaidCreditsEnabledAt: now.toISOString() } : {}),
        },
        updatedAt: now,
      })
      .where(and(eq(toolConnections.id, connectionId), eq(toolConnections.companyId, companyId)));
    return {
      connectionId,
      usePaidCredits: input.usePaidCredits,
      grantIds: grants.filter((grant) => grant.status !== "revoked").map((grant) => grant.id),
    };
  }
  return { list, selectDecision, selectFastResponse, selectImageGeneration, selectPromptInjectionPrevention, quotaAccounts, subscriptionAccounts: (companyId: string, userId: string) => quotaAccounts(companyId, userId, true), refreshQuotaCredential, select, credential, runtimeCredential, probeUsage, accountIdentity, save, setDefault, updateSettings, membership, markAuthenticationFailed };
}
