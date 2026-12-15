import { and, eq, isNull } from "drizzle-orm";
import { connectionGrants, toolApplications, toolConnections, type Db } from "@paperclipai/db";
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

/** The origins that receive a credential under these settings. */
export function credentialDestinations(config: Record<string, unknown>): ConnectionCredentialDestinations {
  const endpoint = originOf(config.url ?? config.endpoint ?? config.remoteUrl);
  const tokenEndpoint = originOf(asRecord(config.oauth).tokenUrl);
  const broker = [...new Set(configuredTokenBrokerExchangeUrls(config).map((url) => originOf(url)!))].sort();
  return {
    ...(endpoint ? { endpoint } : {}),
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
    ...(broker.length ? { broker } : {}),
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
  try {
    return [connectionMethodForConnection(app, connection)];
  } catch {
    return app.methods;
  }
}

/** Catalog origins for an app, or null when the catalog leaves the address to the customer. */
function catalogOrigins(app: AppDefinition, connection: Pick<Connection, "transport"> & Settings): string[] | null {
  const values = asRecord(connection.config.methodConfig) as Record<string, string | boolean>;
  const origins: string[] = [];
  for (const method of catalogMethods(app, connection)) {
    if (isRemoteMcpConnectorMethod(app.slug, method.key)) return null;
    const origin = originOf(resolveConnectionMethodServerUrl(method, values));
    if (origin) origins.push(origin);
  }
  return origins.length ? origins : null;
}

function managedProfileApp(config: Record<string, unknown>): string | null {
  const profile = asRecord(config.oauth).connectorProfile;
  return typeof profile === "string" && isGoogleWorkspaceConnectorProfileId(profile)
    ? GOOGLE_WORKSPACE_CONNECTOR_PROFILES[profile].appSlug
    : null;
}

/**
 * The catalog app a connection was set up from. Setup writes `app-gallery:<app>:<id>`
 * on the application once, so it outlives a later settings change and comes first.
 */
async function catalogApp(
  db: DestinationDb,
  connection: Pick<Connection, "companyId" | "applicationId"> & Settings,
): Promise<AppDefinition | null> {
  const [application] = await db.select({ key: toolApplications.applicationKey }).from(toolApplications)
    .where(and(eq(toolApplications.id, connection.applicationId), eq(toolApplications.companyId, connection.companyId)))
    .limit(1);
  for (const slug of [
    /^app-gallery:([^:]+)/.exec(application?.key ?? "")?.[1],
    managedProfileApp(connection.config),
    connection.config.sourceTemplateKey,
    connection.transportConfig?.sourceTemplateKey,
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
  if (!origins.includes(endpoint)) return false;
  // Discovery may pick another host of the provider, so compare the site here.
  const declared = catalogMethods(app, connection).flatMap((method) => method.defaults?.tokenEndpoint ?? []);
  return !tokenEndpoint || declared.length === 0
    || [...declared, ...origins].some((allowed) => siteOf(allowed) === siteOf(tokenEndpoint));
}

function sameDestinations(recorded: ConnectionCredentialDestinations, current: ConnectionCredentialDestinations) {
  return recorded.endpoint === current.endpoint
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

/**
 * Call before a saved credential is read for, or attached to, a request.
 *
 * A connection saved before origins were recorded has none. A catalog
 * connection must then match the catalog. A custom connection keeps the address
 * it has, because nothing else says what it was. Either way the origins are
 * recorded on this first use.
 */
export async function assertCredentialDestination(db: DestinationDb, connection: Connection): Promise<void> {
  const current = credentialDestinations(connection.config);
  let recorded = connection.credentialDestinations;
  if (!recorded) {
    if (Object.keys(current).length === 0) return;
    if (!(await matchesCatalog(db, connection))) throw destinationChanged(connection);
    const scope = and(eq(toolConnections.id, connection.id), eq(toolConnections.companyId, connection.companyId));
    const [saved] = await db.update(toolConnections).set({ credentialDestinations: current })
      .where(and(scope, isNull(toolConnections.credentialDestinations)))
      .returning({ destinations: toolConnections.credentialDestinations });
    if (saved) return;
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

async function addressChanged(db: DestinationDb, connection: Connection): Promise<boolean> {
  return connection.credentialDestinations
    ? !sameDestinations(connection.credentialDestinations, credentialDestinations(connection.config))
    : !(await matchesCatalog(db, connection));
}

/**
 * Reconnecting a catalog connection whose address was changed puts it back on
 * the catalog address, so the new sign-in works. Other connections are returned
 * as they are.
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
    if (!app || urls.size !== 1) return saved;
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
  for (const origin of credentialDestinations(config).broker ?? []) settings.set(`broker.${origin}`, origin);
  return settings;
}

/** Removing one of these would detach the connection from its catalog entry or its address. */
const REQUIRED_SETTINGS = ["endpoint", "sourceTemplateKey", "connectionMethodKey"];

function keepsAddress(existing: Settings, next: Settings): boolean {
  const saved = addressSettings(existing.config);
  const savedTransport = addressSettings(existing.transportConfig ?? {});
  const config = addressSettings(next.config);
  if (REQUIRED_SETTINGS.some((key) => saved.has(key) && !config.has(key))) return false;
  if ([...config].some(([key, value]) => saved.get(key) !== value)) return false;
  return [...addressSettings(next.transportConfig ?? {})]
    .every(([key, value]) => saved.get(key) === value || savedTransport.get(key) === value);
}

/** A URL template turns a method setting, such as a region, into the address. */
function templateKeepsAddress(connection: Pick<Connection, "transport">, next: Settings): boolean {
  const slug = next.config.sourceTemplateKey;
  const { endpoint } = credentialDestinations(next.config);
  const app = typeof slug === "string" ? getConnectableAppDefinition(slug) : null;
  const origins = app && catalogOrigins(app, { transport: connection.transport, ...next });
  return !origins || !endpoint || origins.includes(endpoint);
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
  const unchanged = keepsAddress(existing, next);
  const methodChanged = JSON.stringify(asRecord(existing.config.methodConfig)) !== JSON.stringify(asRecord(next.config.methodConfig));
  if (unchanged && (!methodChanged || templateKeepsAddress(existing, next))) return existing.credentialDestinations;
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
