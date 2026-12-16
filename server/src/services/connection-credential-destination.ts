import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { companySecrets, connectionGrants, toolApplications, toolConnections, type Db } from "@paperclipai/db";
import {
  CONNECTABLE_APP_DEFINITIONS,
  connectionSourceSlug,
  getConnectableAppDefinition,
  GOOGLE_WORKSPACE_CONNECTOR_PROFILES,
  isGoogleWorkspaceConnectorProfileId,
  isPluginAppSlug,
  isRemoteMcpConnectorMethod,
  resolveConnectionMethodServerUrl,
  type AppDefinition,
  type ConnectionCredentialDestinations,
  type ConnectionMethodDef,
} from "@paperclipai/shared";
import { conflict, unprocessable } from "../errors.js";
import { restConnectorFor } from "./connectors/rest-registry.js";
import { connectionMethodForConnection } from "./tool-access/connection-methods.js";
import { writeToolConnectionHealthChange } from "./tool-connection-health-notifications.js";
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

/** Connection setup gives every credential it saves a key that starts with this. */
export const CONNECTION_SECRET_KEY_PREFIX = "tool_app.";

/** Where a person adds an app. */
export const ADD_APP_URL = "/apps/connect";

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

/**
 * The record to store with the result of sign-in discovery. The first token
 * endpoint found joins the record. A different one is refused while the
 * connection holds a sign-in. It never moves the connection's own address.
 */
export async function destinationsAfterDiscovery(
  db: DestinationDb,
  connection: Connection,
  nextConfig: Record<string, unknown>,
): Promise<ConnectionCredentialDestinations | null> {
  const { tokenEndpoint } = credentialDestinations(nextConfig);
  if (tokenEndpoint) await assertSignInServer(db, connection, tokenEndpoint);
  if (!connection.credentialDestinations) return null;
  return { ...connection.credentialDestinations, ...(tokenEndpoint ? { tokenEndpoint } : {}) };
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
  return appFromApplication(application, connection);
}

type ApplicationLabels = { key: string | null; metadata: unknown };

function appFromApplication(application: ApplicationLabels | null | undefined, connection: Settings): AppDefinition | null {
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
  return !credentialDestinations(connection.config).endpoint || matchesApp(await catalogApp(db, connection), connection);
}

function matchesApp(app: AppDefinition | null, connection: Pick<Connection, "transport"> & Settings): boolean {
  const { endpoint, tokenEndpoint } = credentialDestinations(connection.config);
  if (!endpoint) return true;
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

const ADDRESS_CHANGED_MESSAGE = "This app's address has changed since you signed in, so your sign-in wasn't sent. Add the app again to keep using it.";

function destinationChanged(connection: Pick<Connection, "id">) {
  return unprocessable(ADDRESS_CHANGED_MESSAGE, {
    code: CREDENTIAL_DESTINATION_CHANGED, connectionId: connection.id, setupUrl: ADD_APP_URL,
  });
}

function addressInUse(connection: Pick<Connection, "id">, what = "address") {
  return conflict(`You're already signed in to this app at its current ${what}. To use a different one, add the app again.`, {
    code: CREDENTIAL_DESTINATION_CHANGED, connectionId: connection.id, setupUrl: ADD_APP_URL,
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
export async function recordExistingCredentialDestinations(db: Db): Promise<CredentialDestinationSummary> {
  const rows = await db.select({
    connection: toolConnections,
    application: { key: toolApplications.applicationKey, metadata: toolApplications.metadata },
  }).from(toolConnections).leftJoin(toolApplications, and(
    eq(toolApplications.id, toolConnections.applicationId), eq(toolApplications.companyId, toolConnections.companyId),
  )).where(and(ne(toolConnections.status, "archived"), inArray(toolConnections.transport, ["mcp_remote", "rest_api"])));
  const found = rows.map(({ connection, application }) => {
    const app = appFromApplication(application, connection);
    return { connection, app, outcome: startupOutcome(connection, app) };
  });
  const moved = found.filter(({ outcome }) => outcome === "moved" || outcome === "differs").map(({ connection }) => connection);
  const withCredential = await connectionsHoldingSecret(db, moved);

  const summary: CredentialDestinationSummary = { recorded: 0, alreadyRecorded: 0, skipped: 0, needAttention: 0, skippedByReason: {} };
  const skip = (reason: SkipReason, connection: Connection, app: AppDefinition | null) => {
    const byApp = summary.skippedByReason[reason] ??= {};
    const type = appType(connection, app);
    summary.skipped += 1;
    byApp[type] = (byApp[type] ?? 0) + 1;
  };
  await inBatches(found, async ({ connection, app, outcome }) => {
    const holdsCredential = withCredential.has(connection.id);
    if (outcome === "record") {
      if (await recordDestinations(db, connection, credentialDestinations(connection.config))) summary.recorded += 1;
      else skip("changed_during_startup", connection, app);
    } else if (outcome === "no_address") {
      skip("no_address", connection, app);
    } else if (outcome === "differs") {
      skip(holdsCredential ? "address_differs_from_catalog" : "address_differs_without_credential", connection, app);
    } else {
      summary.alreadyRecorded += 1;
    }
    if (holdsCredential && await needsAttentionForAddress(db, connection)) summary.needAttention += 1;
  });
  return summary;
}

const STARTUP_WRITES = 10;

async function inBatches<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  for (let start = 0; start < items.length; start += STARTUP_WRITES) {
    await Promise.all(items.slice(start, start + STARTUP_WRITES).map(run));
  }
}

function startupOutcome(connection: Connection, app: AppDefinition | null): "recorded" | "moved" | "no_address" | "record" | "differs" {
  const current = credentialDestinations(connection.config);
  if (connection.credentialDestinations) return sameDestinations(connection.credentialDestinations, current) ? "recorded" : "moved";
  if (Object.keys(current).length === 0) return "no_address";
  return matchesApp(app, connection) ? "record" : "differs";
}

type SkipReason = "no_address" | "changed_during_startup" | "address_differs_from_catalog" | "address_differs_without_credential";

export interface CredentialDestinationSummary {
  recorded: number;
  alreadyRecorded: number;
  skipped: number;
  needAttention: number;
  skippedByReason: Partial<Record<SkipReason, Record<string, number>>>;
}

function appType(connection: Connection, app: AppDefinition | null): string {
  if (isPluginAppSlug(connectionSourceSlug(connection))) return "plugin";
  if (!app) return "custom";
  return CONNECTABLE_APP_DEFINITIONS.some(({ slug }) => slug === app.slug) ? app.slug : "plugin";
}

async function needsAttentionForAddress(db: Db, connection: Connection): Promise<boolean> {
  if (connection.status !== "active") return false;
  if (connection.healthStatus === "error" && connection.healthMessage === ADDRESS_CHANGED_MESSAGE) return true;
  const checkedAt = new Date();
  const updated = await writeToolConnectionHealthChange(db, connection, (tx) => tx.update(toolConnections).set({
    healthStatus: "error",
    healthMessage: ADDRESS_CHANGED_MESSAGE,
    healthCheckedAt: checkedAt,
    lastHealthAt: checkedAt,
    lastError: ADDRESS_CHANGED_MESSAGE,
    updatedAt: checkedAt,
  }).where(and(
    eq(toolConnections.id, connection.id), eq(toolConnections.companyId, connection.companyId),
    eq(toolConnections.status, "active"), eq(toolConnections.config, connection.config),
  )).returning({ id: toolConnections.id }));
  return updated.length > 0;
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

async function addressChanged(db: DestinationDb, connection: Connection): Promise<boolean> {
  return connection.credentialDestinations
    ? !sameDestinations(connection.credentialDestinations, credentialDestinations(connection.config))
    : !(await matchesCatalog(db, connection));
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

/** True when a token, key or external sign-in is saved on the connection or on anyone's grant. */
async function holdsSecret(db: DestinationDb, connection: Connection): Promise<boolean> {
  return (await connectionsHoldingSecret(db, [connection])).has(connection.id);
}

async function connectionsHoldingSecret(db: DestinationDb, connections: Connection[]): Promise<Set<string>> {
  // A client that Paperclip registered itself is replaced along with its server.
  const holdsOwn = (connection: Connection) => connection.credentialRefs.length > 0 || Boolean(connection.externalCredential)
    || connection.credentialSecretRefs.some((ref) => connection.ownership !== "dcr" || ref.configPath !== "oauth.client_secret");
  const held = new Set(connections.filter(holdsOwn).map(({ id }) => id));
  const rest = connections.filter(({ id }) => !held.has(id));
  if (rest.length === 0) return held;
  const grants = await db.select({
    connectionId: connectionGrants.connectionId, refs: connectionGrants.credentialSecretRefs, external: connectionGrants.externalCredential,
  }).from(connectionGrants).where(and(
    inArray(connectionGrants.companyId, [...new Set(rest.map(({ companyId }) => companyId))]),
    inArray(connectionGrants.connectionId, rest.map(({ id }) => id)),
  ));
  for (const grant of grants) if (grant.refs.length > 0 || grant.external) held.add(grant.connectionId);
  return held;
}

async function holdsCredential(db: DestinationDb, connection: Connection): Promise<boolean> {
  const oauth = asRecord(connection.config.oauth);
  return Boolean(oauth.clientId || oauth.tokenUrl) || holdsSecret(db, connection);
}

/**
 * Check a settings change in the transaction that writes it. Returns the record
 * to store: a connection without a credential may move, which clears the record.
 */
export async function destinationsAfterSettingsChange(
  db: DestinationDb,
  connectionId: string,
  next: Settings,
  refs: { supplied: SecretRef[]; kept: SecretRef[] },
): Promise<ConnectionCredentialDestinations | null> {
  const [existing] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId)).for("update");
  if (!existing) return null;
  const held = new Set([...existing.credentialRefs, ...existing.credentialSecretRefs].map((ref) => ref.secretId));
  // A kept reference that another request has since removed would be attached again by this write.
  await assertSecretsIssuedForAddress(db, existing.companyId, { connectionId, config: next.config },
    [...refs.supplied, ...refs.kept.filter((ref) => !held.has(ref.secretId))]);
  if (keepsAddress(existing, next)) return existing.credentialDestinations;
  if (!(await holdsCredential(db, existing))) return null;
  // Putting a catalog connection back on its catalog address repairs it.
  const recorded = existing.credentialDestinations;
  const damaged = await addressChanged(db, existing);
  const repaired = recorded
    ? sameDestinations(recorded, credentialDestinations(next.config))
    : await matchesCatalog(db, { ...existing, ...next });
  if (damaged && repaired) return recorded;
  throw addressInUse(existing);
}

/** The address a connection's credentials were saved for, or null when its address changed before that was recorded. */
async function issuedFor(db: DestinationDb, connection: Connection): Promise<ConnectionCredentialDestinations | null> {
  return connection.credentialDestinations
    ?? (await matchesCatalog(db, connection) ? credentialDestinations(connection.config) : null);
}

/**
 * Setup may reuse a connection that holds a sign-in only at the address that
 * sign-in was saved for. A different address needs a new connection.
 */
export async function destinationsAfterReconnect(
  db: DestinationDb,
  existing: Connection,
  config: Record<string, unknown>,
): Promise<ConnectionCredentialDestinations> {
  const destinations = credentialDestinations(config);
  const recorded = await issuedFor(db, existing);
  // The catalog is the issuer's own address, so returning to it never moves a credential.
  const unmoved = recorded ? sameDestinations(recorded, destinations)
    : await matchesCatalog(db, { ...existing, config, transportConfig: config });
  if (!unmoved && await holdsSecret(db, existing)) throw addressInUse(existing);
  // Setup that has not found the sign-in server yet must not drop the one on record.
  return unmoved && recorded ? { ...recorded, ...destinations } : destinations;
}

/**
 * Call before a sign-in server that discovery found is used or saved. A
 * connection with a sign-in stays at the server that issued it, so the saved
 * tokens keep refreshing there and no other server receives them.
 */
export async function assertSignInServer(db: DestinationDb, connection: Connection, tokenUrl: string): Promise<void> {
  const saved = connection.credentialDestinations?.tokenEndpoint ?? credentialDestinations(connection.config).tokenEndpoint;
  const found = originOf(tokenUrl);
  if (!saved || saved === found || !await holdsSecret(db, connection)) return;
  // The app's own definition may name its provider's new sign-in server, as Asana's does.
  const app = await catalogApp(db, connection);
  if (app && declaredTokenEndpoints(app, connection).some((declared) => originOf(declared) === found)) return;
  throw addressInUse(connection, "sign-in server");
}

/** A sign-in that started before the sign-in server changed must not store its token. */
export async function assertSignInServerUnchanged(db: DestinationDb, connection: Pick<Connection, "id">, tokenUrl: string): Promise<void> {
  const [saved] = await db.select({ config: toolConnections.config }).from(toolConnections).where(eq(toolConnections.id, connection.id));
  const { tokenEndpoint } = credentialDestinations(saved?.config ?? {});
  if (tokenEndpoint && tokenEndpoint !== originOf(tokenUrl)) {
    throw conflict("This app's sign-in page changed while you were signing in. Start the sign-in again.", { code: CREDENTIAL_DESTINATION_CHANGED, connectionId: connection.id });
  }
}

/**
 * Every write that attaches a credential to an existing connection calls this
 * first, in its own transaction. It locks the connection, so the address cannot
 * change before the credential is saved. It refuses when the address is no
 * longer the one the credential was entered or issued for, and when the
 * connection was moved away from its recorded address before this check existed.
 *
 * Lock order, for every transaction that locks more than one of these:
 * grants (by id), then the application, then the connection, then secrets.
 */
export async function lockConnectionAddress(
  tx: DestinationDb, expected: Pick<Connection, "id" | "companyId" | "config">,
): Promise<Connection | null> {
  const [locked] = await tx.select().from(toolConnections)
    .where(and(eq(toolConnections.id, expected.id), eq(toolConnections.companyId, expected.companyId))).for("update");
  if (!locked) return null;
  if (!sameDestinations(credentialDestinations(expected.config), credentialDestinations(locked.config))) {
    throw conflict("This app's address changed while you were connecting it, so nothing was saved. Check the address and try again.", {
      code: CREDENTIAL_DESTINATION_CHANGED, connectionId: expected.id,
    });
  }
  if (await addressChanged(tx, locked)) {
    throw conflict("This app's address has changed since it was set up, so nothing was saved. Remove it and add the app again.", {
      code: CREDENTIAL_DESTINATION_CHANGED, connectionId: expected.id, setupUrl: ADD_APP_URL,
    });
  }
  return locked;
}

const lockUnavailable = (error: unknown) => {
  const failure = error as { code?: string; cause?: { code?: string } };
  return (failure?.cause?.code ?? failure?.code) === "55P03";
};

/**
 * Lock a connection's grants of one kind and then the connection, and check its
 * address. Locking grants does nothing while there are none, and one may be added
 * before the connection lock is held, so read them again under it. No grant can
 * be added after that: the insert needs the connection row. The second read does
 * not wait, because waiting for a grant while holding the connection can deadlock.
 */
export async function lockGrantsThenConnection(
  tx: DestinationDb,
  expected: Pick<Connection, "id" | "companyId" | "config">,
  kind: typeof connectionGrants.$inferSelect["kind"],
): Promise<{ connection: Connection | null; grants: Array<typeof connectionGrants.$inferSelect> }> {
  const grants = () => tx.select().from(connectionGrants).where(and(
    eq(connectionGrants.companyId, expected.companyId), eq(connectionGrants.connectionId, expected.id), eq(connectionGrants.kind, kind),
  )).orderBy(connectionGrants.id);
  await grants().for("update");
  const connection = await lockConnectionAddress(tx, expected);
  try {
    return { connection, grants: await grants().for("update", { noWait: true }) };
  } catch (error) {
    if (!lockUnavailable(error)) throw error;
    throw conflict("Someone else is changing this app's sign-in right now. Try again in a moment.", { connectionId: expected.id, retryable: true });
  }
}

type SecretRef = { secretId: string };

/**
 * A saved credential keeps the address of the connection it was saved for, even
 * when another connection refers to it. Check references a caller supplies before
 * they are stored, in the transaction that stores them.
 */
export async function assertSecretsIssuedForAddress(
  db: DestinationDb,
  companyId: string,
  target: { connectionId?: string | null; config: Record<string, unknown> },
  refs: SecretRef[],
): Promise<void> {
  const destinations = credentialDestinations(target.config);
  for (const secretId of [...new Set(refs.map((ref) => ref.secretId))].sort()) {
    // Two connections that take up the same secret at once check it one after the other.
    const [secret] = await db.select({ purpose: companySecrets.systemPurpose, key: companySecrets.key }).from(companySecrets)
      .where(and(eq(companySecrets.id, secretId), eq(companySecrets.companyId, companyId))).for("no key update");
    const uses = (column: typeof toolConnections.credentialRefs | typeof toolConnections.credentialSecretRefs | typeof connectionGrants.credentialSecretRefs) =>
      sql<boolean>`${column} @> ${JSON.stringify([{ secretId }])}::jsonb`;
    const users = await db.select().from(toolConnections).where(and(
      eq(toolConnections.companyId, companyId),
      or(uses(toolConnections.credentialRefs), uses(toolConnections.credentialSecretRefs), inArray(toolConnections.id,
        db.select({ id: connectionGrants.connectionId }).from(connectionGrants)
          .where(and(eq(connectionGrants.companyId, companyId), uses(connectionGrants.credentialSecretRefs))))),
    ));
    const own = users.some((user) => user.id === target.connectionId);
    // Once no connection uses a credential that setup saved, nothing says where it may go.
    const orphaned = users.length === 0 && secret?.key.startsWith(CONNECTION_SECRET_KEY_PREFIX);
    const addresses = await Promise.all(users.map((user) => issuedFor(db, user)));
    if ((secret?.purpose && !own) || orphaned || addresses.some((address) => !address || !sameDestinations(address, destinations))) {
      throw conflict("This credential was saved for another app. Enter a credential for this app instead.", {
        code: CREDENTIAL_DESTINATION_CHANGED, connectionId: target.connectionId ?? null,
      });
    }
  }
}
