import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import { toolApplications, toolConnections, type Db } from "@paperclipai/db";
import type {
  ConnectToolAppResult,
  CreateWorkloadGrantConnection,
  ToolCatalogRefreshResult,
  ToolConnectionHealthCheckResult,
  WorkloadGrantSetupResult,
  WorkloadGrantStatus,
} from "@paperclipai/shared";
import { badRequest, conflict, HttpError, unprocessable } from "../../../errors.js";
import { credentialDestinations } from "../../connection-credential-destination.js";
import { emitConnectionCreated, emitConnectionUpdated } from "../../connector-telemetry.js";
import { splitRemoteUrlCredential } from "../../remote-url-credentials.js";
import { notifyToolConnectionHealth } from "../../tool-connection-health-notifications.js";
import { connectionActorUserId } from "../../tool-access/actor.js";
import { toApplication } from "../../tool-access/applications/projection.js";
import { groupedActions } from "../../tool-access/catalog/action-summary.js";
import type { createOrganizationGrantStore } from "../../tool-access/connections/organization-grant.js";
import { toConnection } from "../../tool-access/connections/projection.js";
import { connectionUid } from "../../tool-access/identifiers.js";
import {
  asRecord,
  canonicalResourceIndicator,
  challengeOAuthHints,
  normalizeOauthScopes,
  protectedResourceMetadataUrls,
  sameOAuthIssuer,
  wellKnownMetadataUrls,
} from "../../tool-access/oauth/metadata.js";
import type { OAuthTransport } from "../../tool-access/oauth/types.js";
import type { ActorInfo } from "../../tool-access/types.js";
import {
  workloadIdentityIssuer,
  workloadIdentityIssuerOrigin,
  workloadIdentityService,
  workloadIdentitySubject,
  WORKLOAD_GRANT_JWT_TYPE,
} from "../../workload-identity.js";
import {
  JWT_BEARER_GRANT_TYPE,
  WORKLOAD_GRANT_CONFIG_KEY,
  WORKLOAD_GRANT_PROFILE,
  WorkloadGrantError,
  isWorkloadGrantConnection,
  sharedWorkloadGrantMinter,
  workloadGrantSettings,
  workloadGrantTokenRequest,
} from "./minter.js";

type Dependencies = OAuthTransport & {
  now: () => Date;
  getConnectionRow(idOrUid: string, companyId?: string): Promise<typeof toolConnections.$inferSelect>;
  assertRemoteConnectionEndpointsAllowed(config: Record<string, unknown>): Promise<unknown>;
  ensureDefaultOrganizationGrant: ReturnType<typeof createOrganizationGrantStore>;
  checkConnectionHealth(connectionId: string, actor?: ActorInfo): Promise<ToolConnectionHealthCheckResult>;
  refreshCatalog(connectionId: string, actor?: ActorInfo, options?: { enableAllByDefault?: boolean }): Promise<ToolCatalogRefreshResult>;
  probeServerWithToken(connection: typeof toolConnections.$inferSelect, authorization: string, actor?: ActorInfo): Promise<unknown>;
  nextAvailableConnectionName(requestedName: string, existingNames: readonly string[]): string;
};

type AuthorizationServer = { issuer: string; tokenEndpoint: string; grantAdvertised: boolean };

const NOT_CONFIGURED = { code: "workload_grant_not_configured" };

function testedState(connection: typeof toolConnections.$inferSelect) {
  return {
    status: connection.status,
    enabled: connection.enabled,
    credentialPolicy: connection.credentialPolicy,
    url: connection.config.url,
    workloadGrant: connection.config[WORKLOAD_GRANT_CONFIG_KEY],
  };
}

export function createWorkloadGrantSetup(db: Db, deps: Dependencies) {
  const { now, fetchRemoteHttpUrl, assertOAuthEndpointUrl } = deps;
  const minter = sharedWorkloadGrantMinter(db, (input) => workloadIdentityService(db).signWorkloadGrant(input));

  async function fetchJson(url: string): Promise<Record<string, unknown> | null> {
    try {
      const response = await fetchRemoteHttpUrl(assertOAuthEndpointUrl("metadata", url), { headers: { accept: "application/json" } });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      const parsed = asRecord(await response.json().catch(() => null));
      return Object.keys(parsed).length ? parsed : null;
    } catch {
      return null;
    }
  }

  async function authorizationServerMetadata(issuer: string): Promise<AuthorizationServer | null> {
    for (const url of wellKnownMetadataUrls(issuer)) {
      const metadata = await fetchJson(url);
      if (!metadata || typeof metadata.token_endpoint !== "string") continue;
      if (typeof metadata.issuer !== "string" || !sameOAuthIssuer(metadata.issuer, issuer)) continue;
      const profiles = normalizeOauthScopes(metadata.authorization_grant_profiles_supported);
      const grants = normalizeOauthScopes(metadata.grant_types_supported);
      return {
        issuer: metadata.issuer.trim(),
        tokenEndpoint: assertOAuthEndpointUrl("token", metadata.token_endpoint),
        grantAdvertised: profiles.includes(WORKLOAD_GRANT_PROFILE) || grants.includes(JWT_BEARER_GRANT_TYPE),
      };
    }
    return null;
  }

  async function advertisedAuthorizationServers(serverUrl: string): Promise<string[]> {
    let hinted: string | null = null;
    try {
      const response = await fetchRemoteHttpUrl(serverUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "paperclip-workload-grant-probe", method: "server/discover", params: {} }),
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401) hinted = challengeOAuthHints(response.headers.get("www-authenticate") ?? "").metadataUrl;
    } catch {
      hinted = null;
    }
    for (const url of new Set([...(hinted ? [hinted] : []), ...protectedResourceMetadataUrls(new URL(serverUrl))])) {
      const metadata = await fetchJson(url);
      const servers = Array.isArray(metadata?.authorization_servers)
        ? metadata.authorization_servers.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        : [];
      if (servers.length > 0) return servers.map((value) => value.trim());
    }
    return [];
  }

  async function discoverAuthorizationServer(serverUrl: string, authorizationServer?: string): Promise<AuthorizationServer> {
    const candidates = authorizationServer
      ? [authorizationServer]
      : [...await advertisedAuthorizationServers(serverUrl), new URL(serverUrl).origin];
    for (const issuer of candidates) {
      const found = await authorizationServerMetadata(issuer);
      if (found) return found;
    }
    throw unprocessable(
      "Paperclip couldn't find this server's authorization server. Enter its address from the provider's docs.",
      { code: "workload_grant_server_not_found" },
    );
  }

  function statusFor(connection: typeof toolConnections.$inferSelect): WorkloadGrantStatus {
    const settings = workloadGrantSettings(connection);
    if (!settings.trustedIssuer) throw unprocessable("This connection's workload identity settings are incomplete.", NOT_CONFIGURED);
    const origin = workloadIdentityIssuerOrigin();
    const currentIssuer = origin.available ? workloadIdentityIssuer(origin.origin, connection.companyId) : null;
    return {
      connectionId: connection.id,
      issuer: settings.trustedIssuer,
      jwksUri: `${settings.trustedIssuer}/jwks.json`,
      discoveryUrl: `${settings.trustedIssuer}/.well-known/openid-configuration`,
      issuerChanged: currentIssuer !== settings.trustedIssuer,
      grantAdvertised: asRecord(asRecord(connection.config)[WORKLOAD_GRANT_CONFIG_KEY]).grantAdvertised === true,
      authorizationServerIssuer: settings.authorizationServerIssuer,
      tokenEndpoint: settings.tokenEndpoint,
      resource: settings.resource,
      agentSubjectPrefix: "agent:",
      connectionSubject: workloadIdentitySubject(connection.id),
    };
  }

  async function workloadGrantConnection(companyId: string, connectionId: string) {
    const connection = await deps.getConnectionRow(connectionId, companyId);
    if (connection.status === "archived") {
      throw unprocessable("This connection was removed. Set up workload identity again to reconnect.", {
        code: "workload_grant_connection_removed",
      });
    }
    if (!isWorkloadGrantConnection(connection)) {
      throw unprocessable("This connection doesn't use workload identity.", NOT_CONFIGURED);
    }
    return connection;
  }

  async function createWorkloadGrantConnection(
    companyId: string,
    input: CreateWorkloadGrantConnection,
    actor?: ActorInfo,
  ): Promise<WorkloadGrantSetupResult> {
    await actor?.managementContext?.reauthorize();
    const split = splitRemoteUrlCredential(input.link);
    if (split?.secretUrl) {
      throw badRequest("Remove the key from the server address. Workload identity sends no stored keys.");
    }
    const serverUrl = split?.publicUrl ?? input.link;
    const resource = canonicalResourceIndicator(serverUrl);
    if (!resource || new URL(serverUrl).protocol !== "https:") {
      throw badRequest("Workload identity needs the server's https address.");
    }
    const origin = workloadIdentityIssuerOrigin();
    if (!origin.available) {
      throw unprocessable("This Paperclip instance needs a public HTTPS address before servers can trust its workload identity.", {
        code: "workload_identity_unavailable", reason: origin.reason,
      });
    }
    const config: Record<string, unknown> = { url: serverUrl, quarantineNewEntries: false, unverifiedServer: true };
    await deps.assertRemoteConnectionEndpointsAllowed(config);
    const authorizationServer = await discoverAuthorizationServer(serverUrl, input.authorizationServer);
    config[WORKLOAD_GRANT_CONFIG_KEY] = {
      authorizationServerIssuer: authorizationServer.issuer,
      tokenEndpoint: authorizationServer.tokenEndpoint,
      resource,
      trustedIssuer: workloadIdentityIssuer(origin.origin, companyId),
      grantAdvertised: authorizationServer.grantAdvertised,
      jwtType: WORKLOAD_GRANT_JWT_TYPE,
    };

    const [applicationNames, connectionNames] = await Promise.all([
      db.select({ name: toolApplications.name }).from(toolApplications).where(eq(toolApplications.companyId, companyId)),
      db.select({ name: toolConnections.name }).from(toolConnections).where(eq(toolConnections.companyId, companyId)),
    ]);
    const requestedName = input.name ?? new URL(serverUrl).host.replace(/^www\./, "");
    const name = deps.nextAvailableConnectionName(requestedName, [...applicationNames, ...connectionNames].map((row) => row.name));

    const connection = await db.transaction(async (tx) => {
      let application: typeof toolApplications.$inferSelect | undefined;
      if (input.applicationId) {
        [application] = await tx.select().from(toolApplications)
          .where(and(eq(toolApplications.id, input.applicationId), eq(toolApplications.companyId, companyId)));
        if (!application) throw badRequest("The app for this connection was not found");
      } else {
        [application] = await tx.insert(toolApplications).values({
          companyId,
          applicationKey: `app-gallery:link:${randomUUID()}`,
          name,
          description: `Connected app at ${serverUrl}`,
          type: "mcp_http",
          status: "draft",
          metadata: { source: "link" },
        }).returning();
      }
      const connectionId = randomUUID();
      const [row] = await tx.insert(toolConnections).values({
        id: connectionId,
        companyId,
        applicationId: application!.id,
        name,
        uid: connectionUid(application!.applicationKey ?? application!.name, name, connectionId),
        connectionKind: "managed",
        ownership: "customer",
        authKind: "api_key",
        credentialSource: "paperclip_vault",
        transport: "mcp_remote",
        status: "draft",
        enabled: false,
        config,
        transportConfig: config,
        credentialRefs: [],
        credentialSecretRefs: [],
        credentialPolicy: "shared",
        credentialDestinations: credentialDestinations(config),
        createdByAgentId: actor?.actorType === "agent" ? (actor.actorId ?? null) : null,
        createdByUserId: connectionActorUserId(actor),
      }).returning();
      return row!;
    });
    await workloadIdentityService(db).ensureActiveKey(companyId);
    emitConnectionCreated(connection, "gallery");
    return { connectionId: connection.id, connection: toConnection(connection), workloadGrant: statusFor(connection) };
  }

  async function getWorkloadGrant(companyId: string, connectionId: string): Promise<WorkloadGrantStatus> {
    return statusFor(await workloadGrantConnection(companyId, connectionId));
  }

  async function testWorkloadGrant(companyId: string, connectionId: string, actor?: ActorInfo): Promise<ConnectToolAppResult> {
    await actor?.managementContext?.reauthorize();
    let connection = await workloadGrantConnection(companyId, connectionId);
    let headers: Record<string, string>;
    try {
      headers = await minter.authorization({
        companyId,
        connectionId,
        agentId: null,
        settings: workloadGrantSettings(connection),
        postTokenRequest: workloadGrantTokenRequest(fetchRemoteHttpUrl),
        forceRefresh: true,
      });
    } catch (error) {
      if (!(error instanceof WorkloadGrantError)) throw error;
      throw new HttpError(error.status, error.message, { code: error.code, ...(error.oauthError ? { oauthError: error.oauthError } : {}) });
    }
    await deps.probeServerWithToken(connection, headers.Authorization!, actor);
    await deps.ensureDefaultOrganizationGrant(connection);
    await deps.checkConnectionHealth(connection.id, actor);
    const before = connection;
    connection = await db.transaction(async (tx) => {
      await notifyToolConnectionHealth(tx, before);
      const connectionScope = and(eq(toolConnections.id, before.id), eq(toolConnections.companyId, companyId));
      const [current] = await tx.select().from(toolConnections).where(connectionScope).for("update");
      if (!current || !isDeepStrictEqual(testedState(current), testedState(before))) {
        throw conflict("This connection changed while the test ran. Reload it and try again.", { code: "workload_grant_changed" });
      }
      const [active] = await tx.update(toolConnections)
        .set({ status: "active", enabled: true, updatedAt: now() })
        .where(connectionScope)
        .returning();
      await tx.update(toolApplications)
        .set({ status: "active", updatedAt: now() })
        .where(and(eq(toolApplications.id, before.applicationId), eq(toolApplications.companyId, companyId)));
      return active!;
    });
    emitConnectionUpdated(connection, before, "gallery");
    const refresh = await deps.refreshCatalog(connection.id, actor, { enableAllByDefault: false });
    const [application] = await db.select().from(toolApplications).where(eq(toolApplications.id, connection.applicationId));
    return {
      connectionId: refresh.connection.id,
      application: toApplication(application!),
      connection: refresh.connection,
      catalog: refresh.catalog,
      actions: groupedActions(refresh.catalog),
      suggestedDefaults: { access: "all_agents", askFirstRiskLevels: [] },
      auth: null,
    };
  }

  return { createWorkloadGrantConnection, getWorkloadGrant, testWorkloadGrant };
}
