import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { companySecrets, connectionGrants, toolApplications, toolConnections, type Db } from "@paperclipai/db";
import {
  getConnectableAppDefinition,
  GOOGLE_WORKSPACE_CONNECTOR_PROFILES,
  isGoogleWorkspaceConnectorProfileId,
  isRemoteMcpConnectorMethod,
  resolveConnectionMethodServerUrl,
  type AppDefinition,
  type ConnectionCredentialDestinations,
  type ConnectionMethodDef,
} from "@paperclipai/shared";
import { conflict, unprocessable } from "../errors.js";
import { restConnectorFor } from "./connectors/rest-registry.js";
import { connectionMethodForConnection } from "./tool-access/connection-methods.js";
import { configuredTokenBrokerExchangeUrls } from "./tool-access/token-broker/configuration.js";

/**
 * A saved credential goes only to the origins it was issued for.
 *
 * `tool_connections.credential_destinations` records those origins. A settings
 * change cannot move a connection that holds a credential, and every credential
 * read compares the current address with the record before it returns a value.
 */

type Connection = typeof toolConnections.$inferSelect;
type Settings = Pick<Connection, "config" | "transportConfig">;
type DestinationDb = Pick<Db, "select" | "update">;

export const CREDENTIAL_DESTINATION_CHANGED = "credential_destination_changed";

const OAUTH_ADDRESS_KEYS = ["tokenUrl", "authorizationUrl", "registrationUrl", "revocationUrl", "metadataUrl", "issuer", "resource"];

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** An unparsable address is kept as written, so it never compares equal to a real origin. */
function originOf(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    return new URL(value).origin;
  } catch {
    return value;
  }
}

/** Method settings that a connector or URL template turns into a host. */
const HOST_SETTINGS = [
  "clusterHost", "contentEndpoint", "deployment", "endpointRegion", "metro", "projectHost", "region", "site", "stack",
  "storeDomain", "subdomain", "workspace", "zone",
];

function hostSettings(config: Record<string, unknown>): Record<string, string> {
  const values = asRecord(config.methodConfig);
  return Object.fromEntries(HOST_SETTINGS.flatMap((key) => {
    const value = values[key];
    return typeof value === "string" && value.trim() ? [[key, value.trim()]] : [];
  }));
}

/** The origins that receive a credential under these settings. */
export function credentialDestinations(config: Record<string, unknown>): ConnectionCredentialDestinations {
  const endpoint = originOf(config.url ?? config.endpoint ?? config.remoteUrl);
  const tokenEndpoint = originOf(asRecord(config.oauth).tokenUrl);
  const broker = [...new Set(configuredTokenBrokerExchangeUrls(config).map((url) => originOf(url)!))].sort();
  const settings = hostSettings(config);
  return {
    ...(endpoint ? { endpoint } : {}),
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
    ...(broker.length ? { broker } : {}),
    ...(Object.keys(settings).length ? { settings } : {}),
  };
}

/** Sign-in discovery may find a new token endpoint. It never moves the connection's own address. */
export function destinationsAfterDiscovery(
  connection: Pick<Connection, "credentialDestinations">,
  nextConfig: Record<string, unknown>,
): ConnectionCredentialDestinations | null {
  if (!connection.credentialDestinations) return null;
  const { tokenEndpoint: _previous, ...recorded } = connection.credentialDestinations;
  const { tokenEndpoint } = credentialDestinations(nextConfig);
  return { ...recorded, ...(tokenEndpoint ? { tokenEndpoint } : {}) };
}

/** The catalog methods that may have issued this connection's credential. */
function catalogMethods(app: AppDefinition, connection: Pick<Connection, "transport"> & Settings): ConnectionMethodDef[] {
  // Without a saved method any of the app's own addresses may be the right one.
  if (typeof connection.config.connectionMethodKey !== "string") return app.methods;
  try {
    return [connectionMethodForConnection(app, connection)];
  } catch {
    return app.methods;
  }
}

/** Addresses an earlier release set up and the catalog no longer lists. Their connections keep working. */
const RETIRED_ORIGINS: Record<string, string[]> = { vercel: ["https://mcp.vercel.com"] };

/** Catalog origins for an app, or null when the catalog leaves the address to the customer. */
function catalogOrigins(app: AppDefinition, connection: Pick<Connection, "transport"> & Settings): string[] | null {
  const values = asRecord(connection.config.methodConfig) as Record<string, string | boolean>;
  const origins: string[] = [];
  for (const method of catalogMethods(app, connection)) {
    if (isRemoteMcpConnectorMethod(app.slug, method.key)) return null;
    const origin = originOf(resolveConnectionMethodServerUrl(method, values));
    if (origin) origins.push(origin);
  }
  if (connection.transport === "mcp_remote") origins.push(...RETIRED_ORIGINS[app.slug] ?? []);
  return origins.length ? origins : null;
}

function managedProfileApp(config: Record<string, unknown>): string | null {
  const profile = asRecord(config.oauth).connectorProfile;
  return typeof profile === "string" && isGoogleWorkspaceConnectorProfileId(profile)
    ? GOOGLE_WORKSPACE_CONNECTOR_PROFILES[profile].appSlug
    : null;
}

const GOOGLE_APP = /^(gmail|google-)/;

/**
 * The gallery app a connection was set up from, or null for any other connection.
 * Setup writes the app on the application once, so it outlives a later settings
 * change. A connection made through the API can name a gallery app and use its own
 * server, so its own label counts only for Google, whose address never varies.
 */
async function catalogApp(
  db: DestinationDb,
  connection: Pick<Connection, "companyId" | "applicationId"> & Settings,
): Promise<AppDefinition | null> {
  const [application] = await db.select({ key: toolApplications.applicationKey, metadata: toolApplications.metadata }).from(toolApplications)
    .where(and(eq(toolApplications.id, connection.applicationId), eq(toolApplications.companyId, connection.companyId)))
    .limit(1);
  const labels = [connection.config.sourceTemplateKey, connection.transportConfig?.sourceTemplateKey];
  for (const slug of [
    /^app-gallery:([^:]+)/.exec(application?.key ?? "")?.[1],
    asRecord(application?.metadata).galleryKey,
    managedProfileApp(connection.config),
    ...labels.filter((label) => typeof label === "string" && GOOGLE_APP.test(label)),
  ]) {
    const app = typeof slug === "string" ? getConnectableAppDefinition(slug) : null;
    if (app) return app;
  }
  return null;
}

const siteOf = (origin: string) => {
  try {
    return new URL(origin).hostname.split(".").slice(-2).join(".");
  } catch {
    return origin;
  }
};

async function matchesCatalog(
  db: DestinationDb,
  connection: Pick<Connection, "companyId" | "applicationId" | "transport"> & Settings,
): Promise<boolean> {
  const { endpoint, tokenEndpoint } = credentialDestinations(connection.config);
  if (!endpoint) return true;
  const app = await catalogApp(db, connection);
  const origins = app && catalogOrigins(app, connection);
  if (!app || !origins) return true;
  if (!origins.includes(endpoint) && !providerHost(app, connection)) return false;
  return !tokenEndpoint || declaredTokenEndpoints(app, connection).length === 0
    || providerTokenEndpoint(app, connection, tokenEndpoint);
}

const declaredTokenEndpoints = (app: AppDefinition, connection: Pick<Connection, "transport"> & Settings) =>
  catalogMethods(app, connection).flatMap((method) => method.defaults?.tokenEndpoint ?? []);

/** Discovery may pick another host of the provider, so compare the site here. */
const providerTokenEndpoint = (app: AppDefinition, connection: Pick<Connection, "transport"> & Settings, tokenEndpoint: string) =>
  [...declaredTokenEndpoints(app, connection), ...catalogOrigins(app, connection) ?? []]
    .some((allowed) => siteOf(allowed) === siteOf(tokenEndpoint));

/**
 * A reviewed REST connector knows its provider's other hosts, such as regional
 * sites. Some recognise a connection by its app alone, which says nothing about
 * the address, so the connector must also turn down an address it does not know.
 */
function providerHost(app: AppDefinition, connection: Pick<Connection, "transport"> & Settings): boolean {
  if (connection.transport !== "rest_api") return false;
  const { url } = connection.config;
  const connectorFor = (config: Record<string, unknown>) => restConnectorFor({ transport: "rest_api", config });
  const own = { ...connection.config, sourceTemplateKey: app.slug };
  const expected = connectorFor({ ...own, url: catalogMethods(app, connection)[0]?.defaults?.serverUrl });
  return Boolean(expected) && (connectorFor({ url }) === expected
    || (connectorFor(own) === expected && connectorFor({ ...own, url: "https://unknown.invalid/" }) !== expected));
}

const sameSettings = (left: Record<string, string> = {}, right: Record<string, string> = {}) =>
  HOST_SETTINGS.every((key) => left[key] === right[key]);

function sameDestinations(recorded: ConnectionCredentialDestinations, current: ConnectionCredentialDestinations) {
  return recorded.endpoint === current.endpoint && sameSettings(recorded.settings, current.settings)
    // An endpoint first discovered after the record was written has no earlier value to compare.
    && (!recorded.tokenEndpoint || !current.tokenEndpoint || recorded.tokenEndpoint === current.tokenEndpoint)
    && (!recorded.broker || (current.broker ?? []).every((origin) => recorded.broker!.includes(origin)));
}

function destinationChanged(connection: Pick<Connection, "id">) {
  return unprocessable("This connection's address is not the one its sign-in was saved for. Reconnect it to continue.", {
    code: CREDENTIAL_DESTINATION_CHANGED,
    connectionId: connection.id,
    reconnectUrl: `/apps/${connection.id}/permissions`,
  });
}

/** False when another writer recorded the destinations or changed the settings first. */
async function recordDestinations(
  db: DestinationDb, connection: Pick<Connection, "id" | "companyId" | "config">, destinations: ConnectionCredentialDestinations,
): Promise<boolean> {
  const rows = await db.update(toolConnections).set({ credentialDestinations: destinations }).where(and(
    eq(toolConnections.id, connection.id), eq(toolConnections.companyId, connection.companyId),
    isNull(toolConnections.credentialDestinations), eq(toolConnections.config, connection.config),
  )).returning({ id: toolConnections.id });
  return rows.length > 0;
}

/**
 * Record the destinations of connections saved before the column existed. It runs
 * at startup, before the server takes requests, so an older server that still runs
 * during a rollout cannot move a connection unnoticed. A gallery connection that
 * does not match the gallery stays unrecorded, and its credential stays unused.
 */
export async function recordExistingCredentialDestinations(db: Db): Promise<number> {
  const rows = await db.select().from(toolConnections).where(and(
    isNull(toolConnections.credentialDestinations), ne(toolConnections.status, "archived"),
    inArray(toolConnections.transport, ["mcp_remote", "rest_api"]),
  ));
  let recorded = 0;
  for (const connection of rows) {
    const destinations = credentialDestinations(connection.config);
    if (Object.keys(destinations).length === 0 || !(await matchesCatalog(db, connection))) continue;
    if (await recordDestinations(db, connection, destinations)) recorded += 1;
  }
  return recorded;
}

/**
 * Call before a saved credential is read for, or attached to, a request.
 *
 * With a record this only compares two values already in memory. Startup records
 * older connections. One that still has no record must match the gallery if it
 * came from there, and is recorded on this first use.
 */
export async function assertCredentialDestination(db: DestinationDb, connection: Connection): Promise<void> {
  const current = credentialDestinations(connection.config);
  let recorded = connection.credentialDestinations;
  if (!recorded) {
    if (Object.keys(current).length === 0) return;
    if (!(await matchesCatalog(db, connection))) throw destinationChanged(connection);
    if (await recordDestinations(db, connection, current)) return;
    const scope = and(eq(toolConnections.id, connection.id), eq(toolConnections.companyId, connection.companyId));
    const [latest] = await db.select({ destinations: toolConnections.credentialDestinations })
      .from(toolConnections).where(scope).limit(1);
    recorded = latest?.destinations ?? null;
    if (!recorded) return;
  }
  if (!sameDestinations(recorded, current)) throw destinationChanged(connection);
  // A destination first used after the record was written joins it.
  if ((current.tokenEndpoint && !recorded.tokenEndpoint) || (current.broker && !recorded.broker)) {
    await db.update(toolConnections).set({ credentialDestinations: { ...current, ...recorded } }).where(and(
      eq(toolConnections.id, connection.id), eq(toolConnections.companyId, connection.companyId),
      eq(toolConnections.credentialDestinations, recorded),
    ));
  }
}

async function forgetCredentials(db: DestinationDb, connection: Connection): Promise<Connection> {
  await db.update(connectionGrants).set({
    credentialSecretRefs: [], externalCredential: null, status: "needs_reauthorization", updatedAt: new Date(),
  }).where(and(
    eq(connectionGrants.companyId, connection.companyId), eq(connectionGrants.connectionId, connection.id), eq(connectionGrants.status, "active"),
  ));
  const [cleared] = await db.update(toolConnections).set({
    credentialRefs: [], credentialSecretRefs: [], credentialDestinations: credentialDestinations(connection.config), updatedAt: new Date(),
  }).where(eq(toolConnections.id, connection.id)).returning();
  return cleared!;
}

async function addressChanged(db: DestinationDb, connection: Connection): Promise<boolean> {
  return connection.credentialDestinations
    ? !sameDestinations(connection.credentialDestinations, credentialDestinations(connection.config))
    : !(await matchesCatalog(db, connection));
}

/**
 * Reconnecting a catalog connection whose address was changed puts it back on
 * the catalog address, so the new sign-in works. A custom connection keeps its
 * address and starts over without the credentials saved for the old one, which
 * were already refused. An unchanged connection is returned as it is.
 */
export async function restoreCatalogAddress(db: Db, connection: Connection): Promise<Connection> {
  if (!(await addressChanged(db, connection))) return connection;
  return db.transaction(async (tx) => {
    const [saved] = await tx.select().from(toolConnections)
      .where(and(eq(toolConnections.id, connection.id), eq(toolConnections.companyId, connection.companyId))).for("update");
    if (!saved || !(await addressChanged(tx, saved))) return saved ?? connection;
    const app = await catalogApp(tx, saved);
    const values = asRecord(saved.config.methodConfig) as Record<string, string | boolean>;
    const urls = app && catalogOrigins(app, saved)
      ? new Set(catalogMethods(app, saved).flatMap((method) => resolveConnectionMethodServerUrl(method, values) ?? []))
      : new Set<string>();
    if (!app || !catalogOrigins(app, saved)) return forgetCredentials(tx, saved);
    if (urls.size !== 1) return saved;
    const restore = (settings: Record<string, unknown>) => {
      const { endpoint: _endpoint, remoteUrl: _remoteUrl, ...rest } = settings;
      const oauth = Object.fromEntries(Object.entries(asRecord(rest.oauth)).filter(([key]) => !OAUTH_ADDRESS_KEYS.includes(key)));
      return { ...rest, url: [...urls][0], sourceTemplateKey: app.slug, ...(rest.oauth ? { oauth } : {}) };
    };
    const config = restore(saved.config);
    const [restored] = await tx.update(toolConnections).set({
      config, transportConfig: restore(saved.transportConfig ?? {}), credentialDestinations: credentialDestinations(config), updatedAt: new Date(),
    }).where(eq(toolConnections.id, saved.id)).returning();
    return restored!;
  });
}

const CONNECTOR_KEYS = ["strategy", "connectorProfile"];

/** Every setting that decides, directly or through discovery, where a credential goes. */
function addressSettings(config: Record<string, unknown>): Map<string, string> {
  const settings = new Map<string, string>();
  const add = (key: string, value: unknown) => {
    if (typeof value === "string" && value.trim()) settings.set(key, value);
  };
  add("endpoint", originOf(config.url ?? config.endpoint ?? config.remoteUrl));
  for (const key of ["sourceTemplateKey", "connectionMethodKey"]) add(key, config[key]);
  const oauth = asRecord(config.oauth);
  for (const key of OAUTH_ADDRESS_KEYS) add(`oauth.${key}`, originOf(oauth[key]));
  for (const key of CONNECTOR_KEYS) add(`oauth.${key}`, oauth[key]);
  if (oauth.signInServer) settings.set("oauth.signInServer", JSON.stringify(oauth.signInServer));
  for (const [key, value] of Object.entries(hostSettings(config))) settings.set(`setting.${key}`, value);
  for (const origin of credentialDestinations(config).broker ?? []) settings.set(`broker.${origin}`, origin);
  return settings;
}

function keepsAddress(existing: Settings, next: Settings): boolean {
  const saved = addressSettings(existing.config);
  const savedTransport = addressSettings(existing.transportConfig ?? {});
  const config = addressSettings(next.config);
  // Removing a setting moves the connection too: sign-in would look the address up again.
  if ([...saved.keys()].some((key) => !config.has(key) && !key.startsWith("broker."))) return false;
  if ([...config].some(([key, value]) => saved.get(key) !== value)) return false;
  return [...addressSettings(next.transportConfig ?? {})]
    .every(([key, value]) => saved.get(key) === value || savedTransport.get(key) === value);
}

async function holdsCredential(db: DestinationDb, connection: Connection): Promise<boolean> {
  const oauth = asRecord(connection.config.oauth);
  if (connection.credentialRefs.length || connection.credentialSecretRefs.length || connection.externalCredential
    || oauth.clientId || oauth.tokenUrl) return true;
  const grants = await db.select({ refs: connectionGrants.credentialSecretRefs, external: connectionGrants.externalCredential })
    .from(connectionGrants).where(and(
      eq(connectionGrants.companyId, connection.companyId), eq(connectionGrants.connectionId, connection.id),
    ));
  return grants.some((grant) => grant.refs.length > 0 || grant.external);
}

/**
 * Check a settings change in the transaction that writes it. Returns the record
 * to store: a connection without a credential may move, which clears the record.
 */
export async function destinationsAfterSettingsChange(
  db: DestinationDb,
  connectionId: string,
  next: Settings,
): Promise<ConnectionCredentialDestinations | null> {
  const [existing] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId)).for("update");
  if (!existing) return null;
  if (keepsAddress(existing, next)) return existing.credentialDestinations;
  if (!(await holdsCredential(db, existing))) return null;
  // Putting a catalog connection back on its catalog address repairs it.
  const recorded = existing.credentialDestinations;
  const damaged = await addressChanged(db, existing);
  const repaired = recorded
    ? sameDestinations(recorded, credentialDestinations(next.config))
    : await matchesCatalog(db, { ...existing, ...next });
  if (damaged && repaired) return recorded;
  throw conflict("This connection has a saved sign-in for its current address. To use another address, reconnect it or add a new connection.", {
    code: CREDENTIAL_DESTINATION_CHANGED,
    connectionId: existing.id,
    reconnectUrl: `/apps/${existing.id}/permissions`,
  });
}

/**
 * Setup may point an existing connection at a new address only when every saved
 * credential on it is being replaced. Another identity's sign-in belongs to the
 * old address, so it blocks the move.
 */
export async function destinationsAfterReconnect(
  db: DestinationDb,
  existing: Connection,
  next: { config: Record<string, unknown>; retainsCredential: boolean; replacesGrant: (grant: typeof connectionGrants.$inferSelect) => boolean },
): Promise<{ destinations: ConnectionCredentialDestinations; replacedGrants: Array<typeof connectionGrants.$inferSelect> }> {
  const destinations = credentialDestinations(next.config);
  const recorded = existing.credentialDestinations
    ?? (await matchesCatalog(db, existing) ? credentialDestinations(existing.config) : null);
  // The catalog is the issuer's own address, so returning to it never moves a credential.
  const unmoved = recorded ? sameDestinations(recorded, destinations)
    : await matchesCatalog(db, { ...existing, config: next.config, transportConfig: next.config });
  if (unmoved) return { destinations, replacedGrants: [] };
  const grants = (await db.select().from(connectionGrants).where(and(
    eq(connectionGrants.companyId, existing.companyId), eq(connectionGrants.connectionId, existing.id),
  ))).filter((grant) => grant.credentialSecretRefs.length > 0 || grant.externalCredential);
  if (next.retainsCredential || grants.some((grant) => !next.replacesGrant(grant))) {
    throw conflict("This connection has a saved sign-in for its current address. Add a new connection for the new address.", {
      code: CREDENTIAL_DESTINATION_CHANGED, connectionId: existing.id,
    });
  }
  return { destinations, replacedGrants: grants };
}

/** Settings that name the sign-in server a token came from and the client it was issued to. */
const SIGN_IN_SERVER_KEYS = [
  "provider", "tokenUrl", "issuer", "resource", "clientId", "clientRegistrationSource", "clientTokenEndpointAuthMethod", "clientIssuer",
];
const CLIENT_SECRET_PATH = "oauth.client_secret";
const REFRESH_TOKEN_PATH = "oauth.refresh_token";

/**
 * The connection as a saved token must see it. A token issued before the
 * connection moved to another sign-in server keeps refreshing at its own.
 * `tokenOauth` is the token owner's OAuth record: a grant's, or the connection's.
 */
export function connectionForToken(connection: Connection, tokenOauth: Record<string, unknown>): Connection {
  const { settings, clientSecretRef } = asRecord(tokenOauth.signInServer);
  if (!settings) return connection;
  const oauth = Object.fromEntries(Object.entries(asRecord(connection.config.oauth)).filter(([key]) => !SIGN_IN_SERVER_KEYS.includes(key)));
  const config = { ...connection.config, oauth: { ...oauth, ...asRecord(settings) } };
  return {
    ...connection,
    config,
    credentialSecretRefs: [
      ...connection.credentialSecretRefs.filter((ref) => ref.configPath !== CLIENT_SECRET_PATH),
      ...(clientSecretRef ? [clientSecretRef as Connection["credentialSecretRefs"][number]] : []),
    ],
    credentialDestinations: destinationsAfterDiscovery(connection, config),
  };
}

type SignInServer = { tokenUrl: string; authorizationUrl: string; registrationUrl?: string | null; metadataUrl?: string | null; issuer?: string | null };

/**
 * Call when sign-in discovery returns, before anything else is saved. If the
 * token endpoint has another origin than the saved one, each saved token keeps
 * the server and client it was issued by, in the same transaction that moves
 * the connection. An abandoned sign-in then leaves those tokens working, and no
 * saved token reaches the new server. A completed sign-in replaces its own token.
 */
export async function moveSignInServer(db: Db, connection: Connection, server: SignInServer): Promise<Connection> {
  const next = originOf(server.tokenUrl);
  const previous = (row: Connection) => row.credentialDestinations?.tokenEndpoint ?? credentialDestinations(row.config).tokenEndpoint;
  const moves = (row: Connection) => Boolean(previous(row)) && previous(row) !== next;
  if (!moves(connection)) return connection;
  return db.transaction(async (tx) => {
    const grants = await tx.select().from(connectionGrants).where(and(
      eq(connectionGrants.companyId, connection.companyId), eq(connectionGrants.connectionId, connection.id),
    )).orderBy(connectionGrants.id).for("update");
    const [saved] = await tx.select().from(toolConnections)
      .where(and(eq(toolConnections.id, connection.id), eq(toolConnections.companyId, connection.companyId))).for("update");
    if (!saved || !moves(saved)) return saved ?? connection;
    const oauth = asRecord(saved.config.oauth);
    const secretRef = saved.credentialSecretRefs.find((ref) => ref.configPath === CLIENT_SECRET_PATH);
    const app = await catalogApp(tx, saved);
    const sameIssuer = originOf(oauth.clientIssuer ?? oauth.issuer) !== undefined
      && originOf(oauth.clientIssuer ?? oauth.issuer) === originOf(server.issuer);
    // A client the customer registered, once used, belongs to the server it was used with.
    if (oauth.clientRegistrationSource === "manual" && saved.ownership !== "dcr" && oauth.clientCompanyId
      && !sameIssuer && !(app && providerTokenEndpoint(app, saved, next!))) {
      throw unprocessable(
        "This connection's sign-in details no longer match the server it points at. Re-enter the client ID and secret to continue.",
        { code: "oauth_manual_client_rebinding_required" },
      );
    }
    const settings = Object.fromEntries(SIGN_IN_SERVER_KEYS.filter((key) => oauth[key] != null).map((key) => [key, oauth[key]]));
    // A token endpoint that was changed without a sign-in issued none of these tokens.
    if (credentialDestinations(saved.config).tokenEndpoint !== previous(saved)) delete settings.tokenUrl;
    const [secret] = secretRef ? await tx.select({ version: companySecrets.latestVersion }).from(companySecrets)
      .where(and(eq(companySecrets.id, secretRef.secretId), eq(companySecrets.companyId, saved.companyId))) : [];
    const signInServer = {
      settings, ...(secretRef && secret ? { clientSecretRef: { ...secretRef, versionSelector: secret.version } } : {}),
    };
    for (const grant of grants) {
      const grantOauth = asRecord(asRecord(grant.providerTenant).oauth);
      if (grantOauth.signInServer || !grant.credentialSecretRefs.some((ref) => ref.configPath === REFRESH_TOKEN_PATH)) continue;
      await tx.update(connectionGrants).set({
        providerTenant: { ...grant.providerTenant, oauth: { ...grantOauth, signInServer } } as typeof grant.providerTenant,
      }).where(eq(connectionGrants.id, grant.id));
    }
    const keepsToken = !oauth.signInServer && saved.credentialSecretRefs.some((ref) => ref.configPath === REFRESH_TOKEN_PATH);
    const moved = (value: Record<string, unknown>) => ({
      ...value,
      oauth: {
        ...asRecord(value.oauth),
        ...(keepsToken ? { signInServer } : {}),
        tokenUrl: server.tokenUrl, authorizationUrl: server.authorizationUrl,
        registrationUrl: server.registrationUrl ?? null, metadataUrl: server.metadataUrl ?? null, issuer: server.issuer ?? null,
      },
    });
    const config = moved(saved.config);
    const [updated] = await tx.update(toolConnections).set({
      config, transportConfig: moved(saved.transportConfig ?? {}), credentialDestinations: destinationsAfterDiscovery(saved, config), updatedAt: new Date(),
    }).where(eq(toolConnections.id, saved.id)).returning();
    return updated!;
  });
}

/** A sign-in that started before the connection moved to another server must not store its token. */
export async function assertSignInServerUnchanged(db: DestinationDb, connection: Pick<Connection, "id">, tokenUrl: string): Promise<void> {
  const [saved] = await db.select({ config: toolConnections.config }).from(toolConnections).where(eq(toolConnections.id, connection.id));
  const { tokenEndpoint } = credentialDestinations(saved?.config ?? {});
  if (tokenEndpoint && tokenEndpoint !== originOf(tokenUrl)) {
    throw conflict("This connection's sign-in server changed. Start the sign-in again.", { code: CREDENTIAL_DESTINATION_CHANGED, connectionId: connection.id });
  }
}
