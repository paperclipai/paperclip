import { notifyGitHubCredentialChange } from "../../github-connection-notifications.js";
import { withIgnoredAssignedMcpBackgroundRefreshInvalidation } from "../../assigned-mcp-invalidation-guard.js";
import { publishActivity, type ActivityPublication } from "../../activity-log.js";
import { markGrantNeedsReauthorization } from "../../connection-grant-reauthorization.js";
import { writeToolConnectionHealthChange } from "../../tool-connection-health-notifications.js";
import type { ActorInfo, DbTransaction } from "../types.js";
import { withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import { createOAuthClientProtocol, storedOAuthTokenEndpointAuthMethod } from "./client.js";
import { oauthConfig, normalizeOauthScopes, resolveGrantedOauthScopes } from "./metadata.js";
import { GOOGLE_SIGN_IN_CLOUD_ONLY_MESSAGE, googleWorkspaceEffectiveScopes, googleWorkspaceSubmittedScopesIn, isGoogleWorkspaceScopeGrant, isGoogleWorkspaceUnifiedSlug } from "@paperclipai/shared";
import { emitConnectionUpdated } from "../../connector-telemetry.js";
import { deleteGoogleContentWhenAccessEnds } from "../connections/google-content-retention.js";
import { connectionHasOAuthCredential } from "../connections/first-sign-in.js";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { connectionGrants, companySecrets, toolConnections } from "@paperclipai/db";
import type { ToolCredentialSecretRef } from "@paperclipai/shared";
import { conflict, HttpError, unprocessable } from "../../../errors.js";
import { secretService } from "../../secrets.js";
import { isPaperclipCloudConnectorStrategy, PaperclipCloudConnectorError, type PaperclipCloudConnector } from "../../paperclip-cloud-connector.js";
import { LEGACY_OAUTH_BROKER_ID } from "../../oauth-broker-plugin.js";

import { actorForSecret, type OAuthCredentialStore } from "./credential-store.js";
import { withoutOAuthRefreshLease, type OAuthRefreshLeases } from "./refresh-leases.js";
import { managedConnectorProfile, managedConnectorSubject, oauthGrantConfig, oauthGrantExpiresAtMs, oauthSecretRef } from "./client-settings.js";
import { connectionSetupUrl, connectionReconnectUrl } from "../identifiers.js";
import { singleFlight } from "../single-flight.js";
import { usesClientCredentials } from "./client-credentials.js";
import { requireClientCredentials, type ClientCredentialsService } from "./client-credentials-service.js";
function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
  return {};
}

function grantPinnedBrokerId(
  grant: Pick<typeof connectionGrants.$inferSelect, "providerTenant">,
): string {
  const rawBrokerId = asRecord(asRecord(grant.providerTenant).oauth).brokerId;
  return typeof rawBrokerId === "string" && rawBrokerId.length > 0
    ? rawBrokerId
    : LEGACY_OAUTH_BROKER_ID;
}

type GrantRefreshDependencies = {
  now: () => Date;
  store: Pick<OAuthCredentialStore, "getOAuthGrantRow" | "resolveOAuthGrantSecret" | "createOrRotateOAuthSecret" | "oauthClientForConnection" | "syncCredentialBindings">;
  leases: Pick<OAuthRefreshLeases, "acquireOAuthGrantRefreshLease" | "clearOAuthGrantRefreshLease">;
  currentCloudConnector: (companyId?: string, pinnedBrokerId?: string) => PaperclipCloudConnector | null | Promise<PaperclipCloudConnector | null>;
  getConnectionRow(idOrUid: string, companyId?: string): Promise<typeof toolConnections.$inferSelect>;
  exchangeOAuthToken: ReturnType<typeof createOAuthClientProtocol>["exchangeOAuthToken"];
  /** Absent only in narrow test harnesses that never use machine sign-in. */
  requestClientCredentialsToken?: ClientCredentialsService["requestClientCredentialsToken"];
};

export function createOAuthGrantRefresh(db: Db, { now, store, leases, currentCloudConnector, getConnectionRow, exchangeOAuthToken, requestClientCredentialsToken }: GrantRefreshDependencies) {
  const oauthGrantRefreshFlights = new Map<string, Promise<unknown>>();
  const { getOAuthGrantRow, resolveOAuthGrantSecret, createOrRotateOAuthSecret, oauthClientForConnection, syncCredentialBindings } = store;
  const { acquireOAuthGrantRefreshLease, clearOAuthGrantRefreshLease } = leases;
  async function markConnectionNeedsSignInWhenNoGrantIsActive(tx: Db, connection: typeof toolConnections.$inferSelect) {
    return writeToolConnectionHealthChange(tx, connection, async inner => {
      const connectionScope = and(eq(toolConnections.id, connection.id), eq(toolConnections.companyId, connection.companyId));
      await inner.select({ id: toolConnections.id }).from(toolConnections).where(connectionScope).for("update");
      const [active] = await inner.select({ id: connectionGrants.id }).from(connectionGrants).where(and(
        eq(connectionGrants.companyId, connection.companyId),
        eq(connectionGrants.connectionId, connection.id),
        eq(connectionGrants.status, "active"),
      )).limit(1);
      if (active) return null;
      const [updated] = await inner
        .update(toolConnections)
        .set({
          healthStatus: "error",
          healthMessage: "Access to this app ended. Reconnect to continue.",
          lastError: "oauth_reauthorization_required",
          updatedAt: now(),
        })
        .where(connectionScope)
        .returning();
      return updated ?? null;
    });
  }
  async function refreshOAuthGrantCredentials(input: {
    companyId: string;
    connectionId: string;
    grantId: string;
    forceRefresh?: boolean;
    actor?: ActorInfo;
    issueId?: string | null;
    heartbeatRunId?: string | null;
  }): Promise<typeof connectionGrants.$inferSelect> {
    const connection = await getConnectionRow(
      input.connectionId,
      input.companyId,
    );
    const initialGrant = await getOAuthGrantRow(input);
    const oauth = oauthConfig(connection);
    const oauthProvider =
      typeof oauth.provider === "string" ? oauth.provider : null;
    const oauthTokenUrl =
      typeof oauth.tokenUrl === "string" ? oauth.tokenUrl : null;
    if (
      connection.authKind === "oauth" &&
      connection.credentialSource === "paperclip_vault" &&
      isPaperclipCloudConnectorStrategy(oauth.strategy)
    ) {
      const grantOauth = oauthGrantConfig(initialGrant);
      const expiresAt =
        typeof grantOauth.accessTokenExpiresAt === "string"
          ? Date.parse(grantOauth.accessTokenExpiresAt)
          : Number.NaN;
      const refreshedAt =
        typeof grantOauth.refreshedAt === "string"
          ? Date.parse(grantOauth.refreshedAt)
          : Number.NaN;
      const nowMs = now().getTime();
      const hasRefreshToken = initialGrant.credentialSecretRefs.some(
        (ref) => ref.configPath === "oauth.refresh_token",
      );
      // Managed providers without a refresh token (such as LinkedIn's 60-day
      // self-serve access tokens) cannot rotate ahead of expiry; skip
      // age-based rotation and require reconnect only when the access token
      // approaches expiry.
      const rotationDue =
        hasRefreshToken &&
        Number.isFinite(expiresAt) &&
        (!Number.isFinite(refreshedAt) ||
          refreshedAt <= nowMs - 30 * 24 * 60 * 60_000);
      const refreshDue =
        Number.isFinite(expiresAt) && expiresAt <= nowMs + 60 * 60_000;
      // A GitHub App can deliberately issue a non-expiring ghu_ token. Its
      // continuity is checked against /user below; only an expiring token pair
      // enters this rotation path.
      if (!input.forceRefresh && !refreshDue && !rotationDue)
        return initialGrant;
      if (!Number.isFinite(expiresAt)) return initialGrant;

      return singleFlight(
        oauthGrantRefreshFlights,
        initialGrant.id,
        async () => {
          const lease = await acquireOAuthGrantRefreshLease(
            connection,
            initialGrant,
            true,
          );
          if (!lease.leaseId) return lease.grant;
          try {
            const grant = lease.grant;
            const profile = managedConnectorProfile(
              typeof oauth.connectorProfile === "string"
                ? oauth.connectorProfile
                : undefined,
            );
            const pinnedBrokerId = grantPinnedBrokerId(grant);
            const cloudConnector = await currentCloudConnector(connection.companyId, pinnedBrokerId);
            const connectorSubject = managedConnectorSubject(grant, oauth);
            const accessRef = grant.credentialSecretRefs.find(
              (ref) => ref.configPath === "oauth.access_token",
            );
            const refreshRef = grant.credentialSecretRefs.find(
              (ref) => ref.configPath === "oauth.refresh_token",
            );
            if (
              !profile ||
              !cloudConnector ||
              !connectorSubject ||
              !accessRef ||
              !refreshRef
            ) {
              throw unprocessable("Managed authorization must be reconnected", {
                code: "oauth_reauthorization_required",
                setupUrl: connectionSetupUrl(connection),
                reconnectUrl: connectionReconnectUrl(connection),
              });
            }
            if (cloudConnector.brokerId && cloudConnector.brokerId !== pinnedBrokerId) {
              throw conflict("OAuth credentials changed while refresh was in progress", {
                code: "oauth_refresh_superseded",
                retryable: true,
              });
            }
            // Hold a FOR SHARE lock on the grant row while resolving its
            // "latest" refresh secret so a concurrent reauthorization (which
            // takes FOR UPDATE before rotating the secret and replacing
            // providerTenant.oauth.brokerId) can never swap a new broker's
            // refresh token into this refresh call for the old broker.
            const refreshSecret = await db.transaction(async (tx) => {
              const [currentGrant] = await tx
                .select()
                .from(connectionGrants)
                .where(
                  and(
                    eq(connectionGrants.id, grant.id),
                    eq(connectionGrants.companyId, grant.companyId),
                    eq(connectionGrants.connectionId, grant.connectionId),
                  ),
                )
                .limit(1)
                .for("share");
              const currentAccessRef = currentGrant?.credentialSecretRefs.find(
                (ref) => ref.configPath === "oauth.access_token",
              );
              const currentRefreshRef = currentGrant?.credentialSecretRefs.find(
                (ref) => ref.configPath === "oauth.refresh_token",
              );
              if (
                !currentGrant ||
                currentGrant.status !== "active" ||
                asRecord(oauthGrantConfig(currentGrant).refreshLease).id !== lease.leaseId ||
                grantPinnedBrokerId(currentGrant) !== pinnedBrokerId ||
                !currentAccessRef ||
                currentAccessRef.secretId !== accessRef.secretId ||
                !currentRefreshRef ||
                currentRefreshRef.secretId !== refreshRef.secretId
              ) {
                throw conflict("OAuth credentials changed while refresh was in progress", {
                  code: "oauth_refresh_superseded",
                  retryable: true,
                });
              }
              return resolveOAuthGrantSecret(
                connection,
                currentGrant,
                currentRefreshRef,
                input.actor,
                input,
                tx as unknown as DbTransaction,
              );
            });
            let credentials;
            try {
              credentials = await cloudConnector.refresh({
                subject: connectorSubject,
                companyId: connection.companyId,
                profile: profile.id,
                refreshToken: refreshSecret.value,
              });
              if (profile.id === "workspace.all") {
                const requested = googleWorkspaceSubmittedScopesIn(normalizeOauthScopes(oauthGrantConfig(grant).requestedScopes ?? oauthGrantConfig(grant).scopes));
                credentials.scopes = googleWorkspaceEffectiveScopes(requested, googleWorkspaceSubmittedScopesIn(credentials.scopes));
              }
              if (profile.id === "workspace.all" && !isGoogleWorkspaceScopeGrant(credentials.scopes)) {
                throw new PaperclipCloudConnectorError("Google did not return verifiable permissions", "REAUTHORIZATION_REQUIRED");
              }
            } catch (error) {
              const cloudOnly = error instanceof PaperclipCloudConnectorError
                && profile.provider === "google"
                && error.brokerReason === "PROVIDER_CLOUD_ONLY";
              if (
                error instanceof PaperclipCloudConnectorError &&
                (error.code === "REAUTHORIZATION_REQUIRED" || cloudOnly)
              ) {
                const accessEndedAtGoogle = profile.provider === "google"
                  && error.code === "REAUTHORIZATION_REQUIRED"
                  && error.brokerReason === "PROVIDER_REAUTHORIZATION_REQUIRED";
                const postCommitPublications: ActivityPublication[] = [];
                const needsSignIn = await db.transaction(async (tx) => {
                  const marked = await markGrantNeedsReauthorization(tx, {
                    companyId: grant.companyId,
                    grantId: grant.id,
                    reason: cloudOnly
                      ? "google_sign_in_cloud_only"
                      : (error.brokerReason ? error.brokerReason.toLowerCase() : "provider_reauthorization_required"),
                    updatedAt: now(),
                    actorType: input.actor?.actorType,
                    actorId: input.actor?.actorId ?? undefined,
                    agentId: input.actor?.actorType === "agent" ? input.actor.actorId : undefined,
                    runId: input.heartbeatRunId,
                    issueId: input.issueId,
                    inTransaction: true,
                    postCommitPublications,
                    additionalWhere: and(
                      eq(connectionGrants.status, "active"),
                      sql`${connectionGrants.providerTenant} -> 'oauth' -> 'refreshLease' ->> 'id' = ${lease.leaseId}`,
                    ),
                  });
                  if (marked && accessEndedAtGoogle) await deleteGoogleContentWhenAccessEnds(tx as unknown as Db, connection, "provider_access_ended");
                  return marked ? markConnectionNeedsSignInWhenNoGrantIsActive(tx as unknown as Db, connection) : null;
                });
                for (const publication of postCommitPublications) publishActivity(publication);
                if (needsSignIn) emitConnectionUpdated(needsSignIn, connection, "credential_refresh");
                throw unprocessable(
                  cloudOnly ? `Reconnect required. ${GOOGLE_SIGN_IN_CLOUD_ONLY_MESSAGE}` : "Managed authorization must be reconnected",
                  {
                    code: "oauth_reauthorization_required",
                    ...(cloudOnly ? { reason: "google_sign_in_cloud_only" } : {}),
                    setupUrl: connectionSetupUrl(connection),
                    reconnectUrl: connectionReconnectUrl(connection),
                  },
                );
              }
              throw error;
            }
            const credentialActor: ActorInfo | undefined =
              grant.kind === "user" && grant.subjectUserId
                ? { actorType: "user", actorId: grant.subjectUserId }
                : input.actor;
            const oauthUpdates = {
                strategy: "paperclip_cloud_connector",
                accessTokenExpiresAt: credentials.accessTokenExpiresAt,
                scopes: credentials.scopes,
                tokenType: credentials.tokenType,
                refreshedAt: now().toISOString(),
                ...(credentials.refreshTokenExpiresAt
                  ? { refreshTokenExpiresAt: credentials.refreshTokenExpiresAt }
                  : {}),
            };
            const updated = await withAccountHomeSecretMutationLock(undefined, connection.companyId, () =>
              db.transaction(async (tx) => {
              await notifyGitHubCredentialChange(tx, connection);
              const [current] = await tx
                .select({
                  id: connectionGrants.id,
                  providerTenant: connectionGrants.providerTenant,
                })
                .from(connectionGrants)
                .where(and(eq(connectionGrants.id, grant.id), eq(connectionGrants.companyId, grant.companyId),
                  eq(connectionGrants.status, "active"),
                  sql`${connectionGrants.providerTenant} -> 'oauth' -> 'refreshLease' ->> 'id' = ${lease.leaseId}`))
                .for("update");
              if (!current || grantPinnedBrokerId(current) !== pinnedBrokerId) throw conflict("OAuth credentials changed while refresh was in progress", {
                code: "oauth_refresh_superseded", retryable: true,
              });
              const txSecrets = secretService(tx);
              await txSecrets.rotate(
                accessRef.secretId,
                { value: credentials.accessToken, preserveAiSessionEpoch: true },
                actorForSecret(credentialActor),
              );
              if (credentials.refreshToken) {
                await txSecrets.rotate(
                  refreshRef.secretId,
                  { value: credentials.refreshToken, preserveAiSessionEpoch: true },
                  actorForSecret(credentialActor),
                );
              }
              const [committed] = await withIgnoredAssignedMcpBackgroundRefreshInvalidation(() =>
                tx
                  .update(connectionGrants)
                  .set({
                    providerTenant: sql`jsonb_set(coalesce(${connectionGrants.providerTenant}, '{}'::jsonb), '{oauth}', (coalesce(${connectionGrants.providerTenant}->'oauth', '{}'::jsonb) || ${JSON.stringify(oauthUpdates)}::jsonb) - 'refreshLease')`,
                    status: "active",
                    updatedAt: now(),
                  })
                  .where(
                    and(
                      eq(connectionGrants.id, grant.id),
                      eq(connectionGrants.companyId, grant.companyId),
                      eq(connectionGrants.status, "active"),
                      sql`${connectionGrants.providerTenant} -> 'oauth' -> 'refreshLease' ->> 'id' = ${lease.leaseId}`,
                    ),
                  )
                  .returning(),
              );
              return committed;
            }),
            );
            if (!updated)
              throw conflict(
                "OAuth credentials changed while refresh was in progress",
                {
                  code: "oauth_refresh_superseded",
                  retryable: true,
                },
              );
            return updated;
          } finally {
            await clearOAuthGrantRefreshLease(lease.grant, lease.leaseId).catch(
              () => undefined,
            );
          }
        },
      );
    }
    if (
      connection.authKind !== "oauth" ||
      connection.credentialSource !== "paperclip_vault" ||
      !oauthTokenUrl ||
      !oauthProvider
    ) {
      return initialGrant;
    }
    const expiresAtMs = oauthGrantExpiresAtMs(initialGrant, connection);
    if (
      !input.forceRefresh &&
      (expiresAtMs === null || expiresAtMs > Date.now() + 60_000)
    ) {
      return initialGrant;
    }

    return singleFlight(oauthGrantRefreshFlights, initialGrant.id, async () => {
      const lease = await acquireOAuthGrantRefreshLease(
        connection,
        initialGrant,
        input.forceRefresh === true,
      );
      if (!lease.leaseId) return lease.grant;
      try {
        const grant = lease.grant;
        // Machine sign-in has no refresh token: it simply asks for a new access
        // token with the connection's own client credentials.
        const machineSignIn = usesClientCredentials(connection);
        const refreshRef = machineSignIn ? undefined : grant.credentialSecretRefs.find(
          (ref) => ref.configPath === "oauth.refresh_token",
        );
        if (!machineSignIn && !refreshRef) {
          if (!connectionHasOAuthCredential(connection, [grant])) {
            throw unprocessable("This app needs you to sign in.", {
              code: "oauth_challenge",
              setupUrl: connectionSetupUrl(connection),
              reconnectUrl: connectionReconnectUrl(connection),
            });
          }
          throw unprocessable(
            "OAuth credentials have expired and no refresh token is available",
            {
              code: "oauth_refresh_missing",
              setupUrl: connectionSetupUrl(connection),
              reconnectUrl: connectionReconnectUrl(connection),
            },
          );
        }
        const refreshSecret = refreshRef ? await resolveOAuthGrantSecret(
          connection,
          grant,
          refreshRef,
          input.actor,
          input,
        ) : null;
        const credentialActor: ActorInfo | undefined =
          grant.kind === "user" && grant.subjectUserId
            ? { actorType: "user", actorId: grant.subjectUserId }
            : input.actor;
        const grantOauth = oauthGrantConfig(grant);
        let token: Awaited<ReturnType<typeof exchangeOAuthToken>>;
        try {
          if (machineSignIn) {
            token = await requireClientCredentials(requestClientCredentialsToken)(connection, input.actor);
          } else {
          const client = await oauthClientForConnection(
            connection,
            oauthProvider,
            oauthTokenUrl,
            credentialActor,
          );
          if (!client.clientId)
            throw unprocessable(
              `OAuth client id is not configured for ${oauthProvider}`,
              { code: "oauth_client_not_configured" },
            );
          token = await exchangeOAuthToken({
            tokenUrl: oauthTokenUrl,
            clientId: client.clientId,
            clientSecret: client.clientSecret,
            tokenEndpointAuthMethod: storedOAuthTokenEndpointAuthMethod(
              oauth,
              client.clientSecret,
            ),
            grantType: "refresh_token",
            scopes:
              normalizeOauthScopes(grantOauth.scopes).length > 0
                ? normalizeOauthScopes(grantOauth.scopes)
                : normalizeOauthScopes(oauth.scopes).length > 0
                  ? normalizeOauthScopes(oauth.scopes)
                  : normalizeOauthScopes(oauth.scope),
            refreshToken: refreshSecret!.value,
            resource:
              typeof oauth.resource === "string" && oauth.resource
                ? oauth.resource
                : null,
          });
          }
        } catch (error) {
          if (
            refreshRef && refreshSecret &&
            error instanceof HttpError &&
            asRecord(error.details).code === "oauth_reauthorization_required"
          ) {
            const retainedCredentialSecretRefs =
              grant.credentialSecretRefs.filter(
                (ref) =>
                  ref.configPath !== "oauth.access_token" &&
                  ref.configPath !== "oauth.refresh_token",
              );
            const accessEndedAtGoogle = asRecord(error.details).providerError === "invalid_grant";
            const postCommitPublications: ActivityPublication[] = [];
            const [marked] = await db.transaction(async (tx) => {
              const updatedGrant = await markGrantNeedsReauthorization(tx, {
                companyId: grant.companyId,
                grantId: grant.id,
                reason: accessEndedAtGoogle ? "provider_invalid_grant" : "oauth_reauthorization_required",
                updatedAt: now(),
                actorType: input.actor?.actorType,
                actorId: input.actor?.actorId ?? undefined,
                agentId: input.actor?.actorType === "agent" ? input.actor.actorId : undefined,
                runId: input.heartbeatRunId,
                issueId: input.issueId,
                inTransaction: true,
                postCommitPublications,
                set: {
                  providerTenant: sql`${connectionGrants.providerTenant} #- '{oauth,refreshLease}' #- '{oauth,accessTokenExpiresAt}'`,
                  credentialSecretRefs: retainedCredentialSecretRefs,
                },
                additionalWhere: and(
                  eq(connectionGrants.status, "active"),
                  sql`${connectionGrants.providerTenant} -> 'oauth' -> 'refreshLease' ->> 'id' = ${lease.leaseId}`,
                  sql`exists (
                select 1 from ${companySecrets}
                where ${companySecrets.id} = ${refreshRef.secretId}
                  and ${companySecrets.companyId} = ${connection.companyId}
                  and ${companySecrets.latestVersion} = ${refreshSecret.latestVersion}
              )`,
                ),
              });
              if (updatedGrant && accessEndedAtGoogle) await deleteGoogleContentWhenAccessEnds(tx as unknown as Db, connection, "provider_access_ended");
              return updatedGrant ? [updatedGrant] : [];
            });
            for (const publication of postCommitPublications) publishActivity(publication);
            if (!marked) {
              const latest = await getOAuthGrantRow(input);
              const latestExpiresAt = oauthGrantExpiresAtMs(latest, connection);
              if (
                latest.status === "active" &&
                latestExpiresAt &&
                latestExpiresAt > Date.now() + 60_000
              )
                return latest;
              throw conflict(
                "OAuth credentials changed while refresh was in progress. Retry the request.",
                {
                  code: "oauth_refresh_superseded",
                  retryable: true,
                },
              );
            }
            if (marked.kind === "organization") {
              const latestConnection = await getConnectionRow(
                connection.id,
                connection.companyId,
              );
              const [reauthorizationRequired] = await writeToolConnectionHealthChange(db, latestConnection, tx => tx
                .update(toolConnections)
                .set({
                  status: "draft",
                  enabled: false,
                  credentialSecretRefs:
                    latestConnection.credentialSecretRefs.filter(
                      (ref) =>
                        ref.configPath !== "oauth.access_token" &&
                        ref.configPath !== "oauth.refresh_token",
                    ),
                  credentialRefs: latestConnection.credentialRefs.filter(
                    (ref) =>
                      ref.name !== "oauth.access_token" &&
                      ref.name !== "oauth.refresh_token",
                  ),
                  updatedAt: now(),
                })
                .where(
                  and(
                    eq(toolConnections.id, latestConnection.id),
                    eq(toolConnections.companyId, latestConnection.companyId),
                  ),
                )
                .returning());
              await syncCredentialBindings(reauthorizationRequired);
              emitConnectionUpdated(
                reauthorizationRequired,
                latestConnection,
                "credential_refresh",
              );
            } else {
              const needsSignIn = await markConnectionNeedsSignInWhenNoGrantIsActive(db, connection);
              if (needsSignIn) emitConnectionUpdated(needsSignIn, connection, "credential_refresh");
              const activeGrantRefs = await db
                .select({
                  refs: connectionGrants.credentialSecretRefs,
                })
                .from(connectionGrants)
                .where(
                  and(
                    eq(connectionGrants.companyId, connection.companyId),
                    eq(connectionGrants.connectionId, connection.id),
                    eq(connectionGrants.status, "active"),
                  ),
                );
              await syncCredentialBindings(
                connection,
                activeGrantRefs.flatMap((row) => row.refs),
              );
            }
            throw new HttpError(error.status, error.message, {
              ...asRecord(error.details),
              setupUrl: connectionSetupUrl(connection),
              reconnectUrl: connectionReconnectUrl(connection),
            });
          }
          throw error;
        }

        if (isGoogleWorkspaceUnifiedSlug(connection.config.sourceTemplateKey)) {
          token.scope = googleWorkspaceSubmittedScopesIn(normalizeOauthScopes(token.scope)).join(" ");
        }
        if (isGoogleWorkspaceUnifiedSlug(connection.config.sourceTemplateKey)
          && !isGoogleWorkspaceScopeGrant(normalizeOauthScopes(token.scope))) {
          await markGrantNeedsReauthorization(db, {
            companyId: connection.companyId,
            grantId: grant.id,
            reason: "google_workspace_scopes_missing",
            updatedAt: now(),
            actorType: input.actor?.actorType,
            actorId: input.actor?.actorId ?? undefined,
            agentId: input.actor?.actorType === "agent" ? input.actor.actorId : undefined,
            runId: input.heartbeatRunId,
            issueId: input.issueId,
          });
          throw unprocessable("Google did not return verifiable permissions. Reconnect Google Workspace.", { code: "oauth_reauthorization_required" });
        }
        let nextRefreshRef: ToolCredentialSecretRef | null = null;
        if (token.refreshToken) {
          nextRefreshRef = await createOrRotateOAuthSecret({
            companyId: connection.companyId,
            connection,
            configPath: "oauth.refresh_token",
            label: "OAuth refresh token",
            value: token.refreshToken,
            preserveOAuthIdentity: true,
            actor: credentialActor,
            existingRefs: grant.credentialSecretRefs,
            ownerUserId:
              grant.kind === "user"
                ? (grant.subjectUserId ?? undefined)
                : undefined,
          });
        }
        const writeAccessToken = (client?: DbTransaction) => createOrRotateOAuthSecret({
          companyId: connection.companyId,
          connection,
          configPath: "oauth.access_token",
          label: "OAuth access token",
          value: token.accessToken,
          preserveOAuthIdentity: true,
          actor: credentialActor,
          existingRefs: grant.credentialSecretRefs,
          ownerUserId:
            grant.kind === "user"
              ? (grant.subjectUserId ?? undefined)
              : undefined,
        }, client ? { dbClient: client, secretClient: secretService(client) } : undefined);
        // Machine sign-in may take over a lease abandoned by a paused server, so
        // its token is written only inside the commit that proves this refresh
        // still owns the lease (below). Other grants keep their existing order.
        const accessRef = machineSignIn ? null : await writeAccessToken();
        const credentialSecretRefsWith = (access: ToolCredentialSecretRef) => [
          ...grant.credentialSecretRefs.filter(
            (ref) =>
              ref.configPath !== "oauth.access_token" &&
              (!nextRefreshRef || ref.configPath !== "oauth.refresh_token"),
          ),
          access,
          ...(nextRefreshRef ? [nextRefreshRef] : []),
        ];
        const expiresAt = token.expiresIn
          ? new Date(Date.now() + token.expiresIn * 1000).toISOString()
          : null;
        // A refresh carries no fresh authorization request, so the baseline stays what
        // Paperclip asked for when *this* grant was authorized. Judging the response against
        // the grant's own scopes instead would let an over-grant that the provider re-asserts
        // on every refresh read back as clean, because the widened grant would have become
        // its own baseline. The connection-level list is only a fallback for grants created
        // before the per-grant baseline existed — it is whichever callback ran last, so on a
        // connection two users authorized with different scopes it is the wrong baseline for
        // at least one of them.
        const refreshed = resolveGrantedOauthScopes({
          tokenScope: token.scope,
          requestedScopes:
            grantOauth.requestedScopes ??
            oauth.scopes ??
            oauth.scope ??
            grantOauth.scopes,
          previous: {
            scopes: grantOauth.scopes,
            scopeSource: grantOauth.scopeSource,
            unrequestedScopes: grantOauth.unrequestedScopes,
          },
        });
        if (isGoogleWorkspaceUnifiedSlug(connection.config.sourceTemplateKey)) {
          refreshed.scopes = googleWorkspaceEffectiveScopes(normalizeOauthScopes(grantOauth.requestedScopes ?? grantOauth.scopes), refreshed.scopes);
        }
        const oauthUpdates = {
            strategy:
              typeof grantOauth.strategy === "string"
                ? grantOauth.strategy
                : "direct_oauth",
            accessTokenExpiresAt: expiresAt ?? null,
            scopes: refreshed.scopes,
            scopeSource: refreshed.scopeSource,
            unrequestedScopes: refreshed.unrequestedScopes,
            tokenType: token.tokenType,
            refreshedAt: now().toISOString(),
        };
        const commitGrant = (tx: Db, access: ToolCredentialSecretRef) =>
          withIgnoredAssignedMcpBackgroundRefreshInvalidation(() =>
            tx
              .update(connectionGrants)
              .set({
                providerTenant: sql`jsonb_set(coalesce(${connectionGrants.providerTenant}, '{}'::jsonb), '{oauth}', (coalesce(${connectionGrants.providerTenant}->'oauth', '{}'::jsonb) || ${JSON.stringify(oauthUpdates)}::jsonb) - 'refreshLease')`,
                credentialSecretRefs: credentialSecretRefsWith(access),
                status: "active",
                updatedAt: now(),
              })
              .where(
                and(
                  eq(connectionGrants.id, grant.id),
                  eq(connectionGrants.companyId, grant.companyId),
                  eq(connectionGrants.status, "active"),
                  sql`${connectionGrants.providerTenant} -> 'oauth' -> 'refreshLease' ->> 'id' = ${lease.leaseId}`,
                ),
              )
              .returning(),
          );
        const [updated] = machineSignIn
          ? await withAccountHomeSecretMutationLock(undefined, connection.companyId, () =>
            writeToolConnectionHealthChange(db, connection, async (tx) => {
              const [owned] = await tx.select({ id: connectionGrants.id }).from(connectionGrants)
                .where(and(
                  eq(connectionGrants.id, grant.id),
                  eq(connectionGrants.companyId, grant.companyId),
                  eq(connectionGrants.status, "active"),
                  sql`${connectionGrants.providerTenant} -> 'oauth' -> 'refreshLease' ->> 'id' = ${lease.leaseId}`,
                ))
                .for("update");
              if (!owned) return [];
              return commitGrant(tx, await writeAccessToken(tx as unknown as DbTransaction));
            }))
          : await writeToolConnectionHealthChange(db, connection, (tx) => commitGrant(tx, accessRef!));
        if (!updated) {
          throw conflict(
            "OAuth credentials changed while refresh was in progress. Retry the request.",
            {
              code: "oauth_refresh_superseded",
              retryable: true,
            },
          );
        }
        if (grant.kind === "organization") {
          const latestConnection = await getConnectionRow(
            connection.id,
            connection.companyId,
          );
          const latestOauth = oauthConfig(latestConnection);
          const nextConfig = {
            ...latestConnection.config,
            oauth: {
              ...withoutOAuthRefreshLease(latestOauth),
              expiresAt,
              scope: token.scope ?? latestOauth.scope ?? null,
              tokenType: token.tokenType,
              refreshedAt: now().toISOString(),
            },
            providerMetadata: {
              ...asRecord(latestConnection.config.providerMetadata),
              oauth: {
                expiresAt,
                scope: token.scope ?? latestOauth.scope ?? null,
                // Carry the same provenance the grant just recorded. Without it a connection
                // read reverts to a bare scope with no source and no over-grant warning after
                // the first ordinary refresh, while the grant read still has both.
                scopeSource: refreshed.scopeSource,
                unrequestedScopes: refreshed.unrequestedScopes,
                tokenType: token.tokenType,
              },
            },
          };
          await withIgnoredAssignedMcpBackgroundRefreshInvalidation(() =>
            db
              .update(toolConnections)
              .set({
                config: nextConfig,
                transportConfig: nextConfig,
                updatedAt: now(),
              })
              .where(
                and(
                  eq(toolConnections.id, latestConnection.id),
                  eq(toolConnections.companyId, latestConnection.companyId),
                ),
              ),
          );
        }
        const previousKeys = new Set(
          grant.credentialSecretRefs.map(
            (ref) => `${ref.secretId}:${ref.configPath}`,
          ),
        );
        const nextKeys = new Set(
          updated.credentialSecretRefs.map(
            (ref) => `${ref.secretId}:${ref.configPath}`,
          ),
        );
        if (
          previousKeys.size !== nextKeys.size ||
          [...previousKeys].some((key) => !nextKeys.has(key))
        ) {
          const activeGrantRefs = await db
            .select({
              refs: connectionGrants.credentialSecretRefs,
            })
            .from(connectionGrants)
            .where(
              and(
                eq(connectionGrants.companyId, connection.companyId),
                eq(connectionGrants.connectionId, connection.id),
                eq(connectionGrants.status, "active"),
              ),
            );
          await syncCredentialBindings(
            connection,
            activeGrantRefs.flatMap((row) => row.refs),
          );
        }
        return updated;
      } finally {
        await clearOAuthGrantRefreshLease(lease.grant, lease.leaseId).catch(
          () => undefined,
        );
      }
    });
  }
  return refreshOAuthGrantCredentials;
}
