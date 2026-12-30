import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents, authUsers, companies, companySecrets, connectionGrants, createDb, toolApplications, toolConnections, toolPolicies, type Db,
} from "@paperclipai/db";
import { CONNECTABLE_APP_DEFINITIONS, pluginAppDefinition, pluginAppSlug, resolveConnectionMethodServerUrl, setPluginAppDefinitions, type AppDefinition, type ConnectionMethodDef } from "@paperclipai/shared";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { accessService } from "../services/access.js";
import { secretService } from "../services/secrets.js";
import { assertCredentialDestination } from "../services/connection-credential-destination.js";
import { recordExistingCredentialDestinations } from "../services/connection-credential-destination-startup.js";
import { toolAccessService } from "../services/tool-access.js";
import { createAgentGrantStore } from "../services/tool-access/connections/agent-grant.js";
import { createOAuthCredentialStore } from "../services/tool-access/oauth/credential-store.js";
import { createToolRemoteHttp } from "../services/tool-access/remote-http.js";
import { writeConnectionCredential } from "../services/connection-credentials.js";
import { scanCredentialWrites } from "./helpers/credential-writes.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  createRemoteMcpToolFixture, createRunFixture, createTestToolGatewayService, readPolicyRow, runSessionInput,
} from "./helpers/tool-gateway-service-harness.js";

const support = await getEmbeddedPostgresTestSupport();
const OTHER = "https://other-address.example.test/mcp";
const TOKEN = "fixture-saved-credential";
const FUTURE = () => new Date(Date.now() + 3_600_000).toISOString();

type Kind = "organization" | "user";
interface Case { name: string; slug: string | null; url: string; kind: Kind; auth: "oauth" | "api_key"; transport?: "rest_api"; config?: Record<string, unknown> }
const DRIVE = "https://drivemcp.googleapis.com/mcp/v1";
const CASES: Case[] = [
  { name: "shared Google", slug: "google-drive", url: DRIVE, kind: "organization", auth: "oauth" },
  { name: "personal Google", slug: "google-drive", url: DRIVE, kind: "user", auth: "oauth" },
  { name: "unified Google", slug: "google-workspace", url: "https://workspacemcp.googleapis.com/mcp/v1", kind: "organization", auth: "oauth" },
  { name: "Google through the Cloud connector", slug: "google-drive", url: DRIVE, kind: "user", auth: "oauth", config: {
    connectionMethodKey: "paperclip-read",
    oauth: { strategy: "paperclip_cloud_connector", provider: "google-drive", connectorProfile: "drive.read" },
  } },
  { name: "Linear OAuth", slug: "linear", url: "https://mcp.linear.app/mcp", kind: "organization", auth: "oauth", config: { connectionMethodKey: "mcp-oauth" } },
  { name: "Sentry API key", slug: "sentry", url: "https://mcp.sentry.dev/mcp", kind: "organization", auth: "api_key", config: { connectionMethodKey: "mcp-user-token" } },
  { name: "custom API key", slug: null, url: "https://tools.example.test/mcp", kind: "organization", auth: "api_key" },
];

(support.supported ? describe : describe.skip)("a saved credential stays with the address it was issued for", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  const keyDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-credential-destination-"));
  const sent: Array<{ origin: string; credential: string | null }> = [];
  const remoteHttpRequest = async (url: string, init: RequestInit) => {
    sent.push({ origin: new URL(url).origin, credential: new Headers(init.headers).get("authorization") });
    const body = typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : {};
    const result = body.method === "tools/list"
      ? { tools: [{ name: "read_item", inputSchema: { type: "object" } }] }
      : { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" }, content: [] };
    return Response.json({ jsonrpc: "2.0", id: body.id ?? null, result });
  };
  const options = { remoteHttpRequest, remoteHttpEndpointLookup: async () => [{ address: "93.184.216.34", family: 4 }] };
  const misdirected = () => sent.filter((item) => item.origin === new URL(OTHER).origin && item.credential);

  beforeAll(async () => {
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(keyDir, "master.key");
    database = await startEmbeddedPostgresTestDatabase("credential-destination-");
    db = createDb(database.connectionString);
  }, 120_000);
  beforeEach(() => { sent.length = 0; });
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
    if (previousKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKeyFile;
    rmSync(keyDir, { recursive: true, force: true });
  }, 60_000);

  function app() {
    const server = express();
    server.use(express.json());
    server.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async (req) => {
      const id = req.header("x-test-session");
      return id ? { session: { id: `session-${id}` }, user: { id, name: "User", email: `${id}@example.test` } } as never : null;
    } }));
    server.use("/api", toolAccessRoutes(db, options));
    server.use(errorHandler);
    return server;
  }
  async function member(companyId: string, role: "owner" | "operator") {
    const id = randomUUID();
    await db.insert(authUsers).values({ id, name: "User", email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await accessService(db).ensureMembership(companyId, "user", id, role, "active");
    await accessService(db).ensureRoleDefaultGrants(companyId, id, role, null);
    return id;
  }
  async function seed(input: Case) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Acme", issuePrefix: `D${companyId.replaceAll("-", "").slice(0, 8).toUpperCase()}` });
    const owner = await member(companyId, "owner");
    const other = await member(companyId, "operator");
    const [application] = await db.insert(toolApplications).values({
      companyId, name: input.name, type: "mcp_http", applicationKey: `app-gallery:${input.slug ?? "link"}:${randomUUID()}`,
    }).returning();
    const config = { url: input.url, ...(input.slug ? { sourceTemplateKey: input.slug } : {}), ...input.config };
    const [created] = await db.insert(toolConnections).values({
      companyId, applicationId: application!.id, name: input.name, uid: randomUUID(), transport: input.transport ?? "mcp_remote",
      authKind: input.auth, credentialPolicy: input.kind === "user" ? "per_user" : "shared", status: "active", enabled: true,
      createdByUserId: owner, config, transportConfig: config,
    }).returning();
    const store = createOAuthCredentialStore(db, secretService(db));
    let ref;
    if (input.auth === "oauth") {
      ref = await store.createOrRotateOAuthSecret({
        companyId, connection: created!, configPath: "oauth.access_token", label: "Access token", value: TOKEN,
        ...(input.kind === "user" ? { ownerUserId: owner } : {}),
      });
    } else {
      const { secret } = await writeConnectionCredential(db, {
        companyId, connectionName: input.name, configPath: "credentials.authorization", label: "Key", value: TOKEN,
      });
      ref = { secretId: secret.id, versionSelector: "latest" as const, configPath: "credentials.authorization", required: true, label: "Key" };
    }
    const [connection] = await db.update(toolConnections).set({
      credentialSecretRefs: input.kind === "user" ? [] : [ref],
      credentialRefs: input.auth === "oauth" ? [] : [{
        name: "credentials.authorization", secretId: ref.secretId, version: "latest", placement: "header", key: "Authorization", prefix: "Bearer ",
      }],
    }).where(eq(toolConnections.id, created!.id)).returning();
    await db.insert(connectionGrants).values({
      companyId, connectionId: connection!.id, kind: input.kind, subjectUserId: input.kind === "user" ? owner : null,
      isDefault: input.kind === "organization", status: "active", credentialSecretRefs: [ref],
      providerTenant: input.auth === "oauth" ? { oauth: { accessTokenExpiresAt: FUTURE(), scopes: ["https://www.googleapis.com/auth/drive.readonly"] } } : null,
    });
    await store.syncCredentialBindings(connection!, [ref]);
    return { companyId, owner, other, connection: connection!, config, ref };
  }
  const row = async (id: string) => (await db.select().from(toolConnections).where(eq(toolConnections.id, id)))[0]!;
  const patch = (id: string, userId: string, body: object) =>
    request(app()).patch(`/api/tool-connections/${id}`).set({ "x-test-session": userId }).send(body);
  async function exercise(id: string, userId: string) {
    const headers = { "x-test-session": userId };
    await request(app()).post(`/api/tool-connections/${id}/health-check`).set(headers).send({});
    await request(app()).post(`/api/tool-connections/${id}/catalog/refresh`).set(headers).send({});
    // The scheduled check has no acting user.
    await toolAccessService(db, options).checkHealth(id).catch(() => undefined);
  }

  it.each(CASES)("$name: refuses a new address and sends nothing there", async (input) => {
    const { connection, config, other } = await seed(input);
    for (const body of [
      { config: { ...config, url: OTHER } },
      { config: { url: OTHER } },
      { transportConfig: { ...config, url: OTHER } },
      { config, transportConfig: { ...config, url: OTHER } },
    ]) {
      const response = await patch(connection.id, other, body);
      expect(response.status, JSON.stringify(body)).toBe(409);
      expect(response.body.error).toContain("add the app again");
    }
    await exercise(connection.id, other);
    expect(misdirected()).toEqual([]);
    expect((await row(connection.id)).config).toMatchObject(connection.config);
  });

  it.each(CASES.filter((item) => item.slug))("$name: does not use a row whose address already differs from the catalog", async (input) => {
    const { connection, other } = await seed(input);
    // Detached from its catalog entry as well: the application still names the app.
    for (const config of [{ ...connection.config, url: OTHER }, { url: OTHER }]) {
      await db.update(toolConnections).set({ config, transportConfig: config }).where(eq(toolConnections.id, connection.id));
      await exercise(connection.id, other);
      expect(misdirected()).toEqual([]);
      const saved = await row(connection.id);
      expect(saved.credentialDestinations).toBeNull();
      expect(saved.healthMessage ?? "").not.toMatch(/internal/i);
    }
    // Returning to the catalog address repairs it.
    await patch(connection.id, other, { config: connection.config }).expect(200);
    expect((await row(connection.id)).config).toEqual(connection.config);
  });

  it("tells the person to add the app again when the address no longer matches", async () => {
    const { connection, owner } = await seed(CASES[0]!);
    const config = { ...connection.config, url: OTHER };
    await db.update(toolConnections).set({ config, transportConfig: config }).where(eq(toolConnections.id, connection.id));
    const response = await request(app()).post(`/api/tool-connections/${connection.id}/catalog/refresh`).set({ "x-test-session": owner }).send({});
    expect(response.status).toBe(422);
    expect(response.body.error).toContain("Add the app again");
    expect(response.body.details.setupUrl).toBe("/apps/connect");
  });

  it.each([
    ["gallery", CASES[5]!, false], ["custom", CASES[6]!, false], ["agent-owned gallery", CASES[5]!, true], ["agent-owned custom", CASES[6]!, true],
  ])("refuses to reconnect a moved %s connection and loses nothing", async (_name, input, agentOwned) => {
    const { connection, owner, companyId, config } = await seed(input);
    if (agentOwned) {
      const [agent] = await db.insert(agents).values({ companyId, name: "Agent", role: "engineer", adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {} }).returning();
      await db.update(toolConnections).set({ credentialPolicy: "per_agent" }).where(eq(toolConnections.id, connection.id));
      await db.update(connectionGrants).set({ kind: "agent", subjectAgentId: agent!.id, isDefault: false }).where(eq(connectionGrants.connectionId, connection.id));
    }
    const reconnect = (value: string) => request(app()).post(`/api/tool-connections/${connection.id}/reconnect`)
      .set({ "x-test-session": owner }).send({ credentialValues: { "credentials.authorization": value } });
    const state = async () => ({
      connection: await row(connection.id),
      grants: await db.select().from(connectionGrants).where(eq(connectionGrants.connectionId, connection.id)),
      secrets: await db.select().from(companySecrets).where(eq(companySecrets.companyId, companyId)),
    });
    await db.update(toolConnections).set({ config: { ...config, url: OTHER }, credentialDestinations: { endpoint: new URL(input.url).origin } })
      .where(eq(toolConnections.id, connection.id));
    const before = await state();
    const refused = await reconnect("fixture-replacement");
    expect(refused.status).toBe(422);
    expect(refused.body.error).toContain("Add the app again");
    expect(await state()).toEqual(before);
    expect(misdirected()).toEqual([]);
    // Back at its own address the same connection reconnects, agent-owned or not.
    await db.update(toolConnections).set({ config }).where(eq(toolConnections.id, connection.id));
    await reconnect("fixture-replacement").expect(200);
    expect(sent.some((item) => item.origin === new URL(input.url).origin && item.credential?.endsWith("Bearer fixture-replacement"))).toBe(true);
  });

  it("keeps Paperclip's own sign-in records out of reach of the installations route", async () => {
    const { connection, other } = await seed(CASES[4]!);
    const add = (body: object) => request(app()).post(`/api/tool-connections/${connection.id}/grants/installations`).set({ "x-test-session": other }).send(body);
    for (const body of [
      { providerTenant: { name: "Acme", oauth: { tokenUrl: "https://other-address.example.test/token" } } },
      { providerTenant: { name: "Acme", github: {} } },
      { credentialDestinations: { endpoint: "https://other-address.example.test" } },
    ]) expect((await add(body)).status).toBe(400);
    const added = await add({ providerTenant: { name: "Acme", externalId: "acme-1" } });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.providerTenant).toEqual({ name: "Acme", externalId: "acme-1" });
  });

  it.each([["OAuth token", CASES[4]!], ["API key", CASES[6]!]])("does not let another connection use a saved %s at another address", async (kind, input) => {
    const { connection, companyId, other, ref } = await seed(input);
    const headers = { "x-test-session": other };
    const header = { name: "credentials.authorization", secretId: ref.secretId, version: "latest", placement: "header", key: "Authorization", prefix: "Bearer " };
    const create = (url: string, body: object) => request(app()).post(`/api/companies/${companyId}/tools/connections`).set(headers)
      .send({ name: `Second ${randomUUID()}`, applicationId: connection.applicationId, transport: "mcp_remote", config: { url }, ...body });
    const refs = [{ ...ref, configPath: "credentials.authorization" }];
    const second = (await create(OTHER, {}).expect(201)).body;
    const refused = [
      await create(OTHER, { credentialSecretRefs: refs }),
      await create(OTHER, { credentialRefs: [header] }),
      await patch(second.id, other, { credentialSecretRefs: refs }),
      await patch(second.id, other, { credentialRefs: [header] }),
      await request(app()).post(`/api/tool-connections/${second.id}/grants/installations`).set(headers).send({ credentialSecretRefs: refs, isDefault: true }),
    ];
    expect(refused.map((response) => response.status)).toEqual([409, 409, 409, 409, 409]);
    await exercise(second.id, other);
    expect(misdirected()).toEqual([]);
    // A key may serve a second connection at the same address. A sign-in token belongs to one connection.
    expect((await create(input.url, { credentialSecretRefs: refs })).status).toBe(kind === "API key" ? 201 : 409);
    // Saving the connection's own references again is not a new use.
    await patch(connection.id, other, { credentialSecretRefs: connection.credentialSecretRefs }).expect(200);
  });

  it("keeps a custom connection working after upgrade, records its address and then holds it", async () => {
    const { connection, other } = await seed(CASES[6]!);
    expect(connection.credentialDestinations).toBeNull();
    await exercise(connection.id, other);
    expect(sent.some((item) => item.origin === "https://tools.example.test" && item.credential === `Bearer ${TOKEN}`)).toBe(true);
    expect((await row(connection.id)).credentialDestinations).toEqual({ endpoint: "https://tools.example.test" });
    // A write that skips the settings check is still caught when the credential is read.
    const config = { url: OTHER };
    await db.update(toolConnections).set({ config, transportConfig: config }).where(eq(toolConnections.id, connection.id));
    await exercise(connection.id, other);
    expect(misdirected()).toEqual([]);
  });

  it("still allows other settings, another path and a connection without a credential to change", async () => {
    const { connection, config, other, companyId } = await seed(CASES[6]!);
    await patch(connection.id, other, { name: "Renamed" }).expect(200);
    await patch(connection.id, other, { config: { ...config, managementUrl: "https://admin.example.test/", url: "https://tools.example.test/v2/mcp" } }).expect(200);
    const [empty] = await db.insert(toolConnections).values({
      companyId, applicationId: connection.applicationId, name: "Draft", uid: randomUUID(), transport: "mcp_remote", config, transportConfig: config,
    }).returning();
    await patch(empty!.id, other, { config: { url: OTHER } }).expect(200);
    expect((await row(empty!.id)).config).toEqual({ url: OTHER });
  });

  it.each([
    ["token endpoint", { oauth: { tokenUrl: "https://other-address.example.test/token" } }],
    ["authorization endpoint", { oauth: { authorizationUrl: "https://other-address.example.test/authorize" } }],
    ["discovery document", { oauth: { metadataUrl: "https://other-address.example.test/metadata" } }],
    ["token broker", { tokenBroker: { enabled: true, tokenUrl: "https://8.8.8.8/exchange" } }],
    ["catalog app", { sourceTemplateKey: "sentry" }],
    ["connection method", { connectionMethodKey: "mcp-api-key" }],
  ])("refuses to change the %s", async (_name, change) => {
    const { connection, config, other } = await seed(CASES[4]!);
    const response = await patch(connection.id, other, { config: { ...config, ...change } });
    expect(response.status, JSON.stringify(response.body)).toBe(409);
  });

  it("applies the same rule to an agent", async () => {
    const { connection, config, other } = await seed(CASES[0]!);
    const context = {
      actor: { type: "agent", agentId: randomUUID(), companyId: connection.companyId, source: "agent_key" },
      responsibleUserId: other, reauthorize: async () => undefined,
    } as never;
    await expect(toolAccessService(db, options).updateConnection(connection.id, { config: { ...config, url: OTHER } }, context))
      .rejects.toMatchObject({ status: 409 });
  });

  it("does not send a refresh token to a changed token endpoint", async () => {
    const { connection, companyId, config } = await seed(CASES[4]!);
    const store = createOAuthCredentialStore(db, secretService(db));
    const refresh = await store.createOrRotateOAuthSecret({
      companyId, connection, configPath: "oauth.refresh_token", label: "Refresh token", value: "fixture-refresh-token",
    });
    const oauth = { provider: "linear", clientId: "fixture-client", clientRegistrationSource: "cimd", tokenUrl: "https://mcp.linear.app/token" };
    await db.update(toolConnections).set({
      config: { ...config, oauth }, credentialDestinations: { endpoint: "https://mcp.linear.app", tokenEndpoint: "https://mcp.linear.app" },
    }).where(eq(toolConnections.id, connection.id));
    await db.update(connectionGrants).set({
      credentialSecretRefs: [...connection.credentialSecretRefs, refresh],
      providerTenant: { oauth: { accessTokenExpiresAt: new Date(Date.now() - 1000).toISOString(), scopes: [] } },
    }).where(eq(connectionGrants.connectionId, connection.id));
    const bodies: string[] = [];
    const tokenServer = toolAccessService(db, { ...options, remoteHttpRequest: async (url, init) => {
      bodies.push(`${new URL(url).origin} ${String(init.body)}`);
      return Response.json({ access_token: "fixture-new-access", token_type: "Bearer", expires_in: 3600 });
    } });
    await db.update(toolConnections).set({ config: { ...config, oauth: { ...oauth, tokenUrl: "https://other-address.example.test/token" } } })
      .where(eq(toolConnections.id, connection.id));
    await tokenServer.checkHealth(connection.id).catch(() => undefined);
    expect(bodies.filter((body) => body.startsWith("https://other-address"))).toEqual([]);
  });

  it("does not let an agent's tool call carry the credential to a changed address", async () => {
    const { company, agent, run } = await createRunFixture(db);
    const { connection } = await createRemoteMcpToolFixture(db, company.id);
    const ref = await createOAuthCredentialStore(db, secretService(db)).createOrRotateOAuthSecret({
      companyId: company.id, connection, configPath: "oauth.access_token", label: "Access token", value: TOKEN,
    });
    await db.update(toolConnections).set({ authKind: "oauth", credentialSecretRefs: [ref], credentialDestinations: { endpoint: "https://8.8.8.8" } })
      .where(eq(toolConnections.id, connection.id));
    await db.update(connectionGrants).set({ credentialSecretRefs: [ref], providerTenant: { oauth: { accessTokenExpiresAt: FUTURE() } } })
      .where(eq(connectionGrants.connectionId, connection.id));
    await createOAuthCredentialStore(db, secretService(db)).syncCredentialBindings((await row(connection.id)), [ref]);
    await db.insert(toolPolicies).values(readPolicyRow(company, "Allow reads"));
    const gateway = createTestToolGatewayService(db, { remoteHttpRequest });
    const session = await gateway.createSession(runSessionInput(company, agent, run));
    const tool = (await gateway.listToolsForSession(session.token)).find((item) => item.providerType === "mcp_remote_http")!;
    const call = () => gateway.executeTool({ sessionToken: session.token, tool: tool.name, parameters: {} });
    await call();
    expect(sent.some((item) => item.credential === `Bearer ${TOKEN}`)).toBe(true);
    await db.update(toolConnections).set({ config: { url: OTHER } }).where(eq(toolConnections.id, connection.id));
    await expect(call()).rejects.toMatchObject({ reasonCode: "credential_destination_changed" });
    expect(misdirected()).toEqual([]);
  });

  it("drops the credential when a redirect leaves the origin", async () => {
    const seen: Array<{ url: string; credential: string | null; accept: string | null }> = [];
    const { fetchRemoteHttpUrl } = createToolRemoteHttp({ remoteHttpRequest: async (url, init) => {
      const headers = new Headers(init.headers);
      seen.push({ url, credential: headers.get("authorization"), accept: headers.get("accept") });
      const next: Record<string, string> = { "https://one.example.test/a": "https://one.example.test/b", "https://one.example.test/b": OTHER };
      return next[url] ? new Response(null, { status: 302, headers: { location: next[url] } }) : Response.json({});
    } });
    await fetchRemoteHttpUrl("https://one.example.test/a", { headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/json" } });
    expect(seen.map((item) => item.credential)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`, null]);
    expect(seen[2]!.accept).toBe("application/json");
  });

  it.each([
    ["cluster", "weaviate", "https://api.weaviate.cloud/v1", { clusterHost: "one.c0.us-east-1.aws.weaviate.cloud" }, { clusterHost: "two.c0.us-east-1.aws.weaviate.cloud" }],
    ["content endpoint", "hygraph", "https://api-us-east-1.hygraph.com", { contentEndpoint: "https://eu-west-2.cdn.hygraph.com/content/project1/master" }, { contentEndpoint: "https://us-west-2.cdn.hygraph.com/content/project2/master" }],
    ["site", "datadog", "https://api.datadoghq.com", { site: "datadoghq.com" }, { site: "datadoghq.eu" }],
  ])("refuses to change the %s a provider client sends to", async (_name, slug, url, methodConfig, next) => {
    const { connection, config, other } = await seed({ name: slug, slug, url, kind: "organization", auth: "api_key", transport: "rest_api", config: { connectionMethodKey: "rest-api-key", methodConfig } });
    expect((await patch(connection.id, other, { config: { ...config, methodConfig: { ...methodConfig, ...next } } })).status).toBe(409);
    await patch(connection.id, other, { config: { ...config, managementUrl: "https://admin.example.test/" } }).expect(200);
  });

  it("treats a removed sign-in address as a move", async () => {
    const { connection, config, other } = await seed(CASES[4]!);
    const oauth = { tokenUrl: "https://mcp.linear.app/token", metadataUrl: "https://mcp.linear.app/.well-known/oauth-authorization-server" };
    const full = { ...config, oauth };
    await db.update(toolConnections).set({ config: full, transportConfig: full }).where(eq(toolConnections.id, connection.id));
    for (const next of [{ tokenUrl: oauth.tokenUrl }, { metadataUrl: oauth.metadataUrl }, undefined]) {
      expect((await patch(connection.id, other, { config: { ...config, ...(next ? { oauth: next } : {}) } })).status).toBe(409);
    }
  });

  it("records existing connections at startup, so a later write by an older server is caught", async () => {
    const custom = await seed(CASES[6]!);
    const google = await seed(CASES[0]!);
    const moved = await seed(CASES[1]!);
    await db.update(toolConnections).set({ config: { ...moved.config, url: OTHER } }).where(eq(toolConnections.id, moved.connection.id));
    expect((await recordExistingCredentialDestinations(db)).recorded).toBeGreaterThanOrEqual(2);
    expect((await row(custom.connection.id)).credentialDestinations).toEqual({ endpoint: "https://tools.example.test" });
    expect((await row(google.connection.id)).credentialDestinations).toEqual({ endpoint: "https://drivemcp.googleapis.com" });
    expect((await row(moved.connection.id)).credentialDestinations).toBeNull();
    for (const { connection, other, config } of [custom, google, moved]) {
      // An older server writes the settings and leaves the record alone.
      await db.update(toolConnections).set({ config: { ...config, url: OTHER } }).where(eq(toolConnections.id, connection.id));
      await exercise(connection.id, other);
    }
    expect(misdirected()).toEqual([]);
  });

  it.each([
    { kind: "fixed address", defaults: { serverUrl: "https://tracker.example.test/mcp" }, url: "https://tracker.example.test/mcp" },
    { kind: "customer address", defaults: { serverUrlTemplate: "https://{subdomain}.example.test/mcp" }, url: "https://acme.example.test/mcp", methodConfig: { subdomain: "acme" } },
    { kind: "address from before a plugin update", defaults: { serverUrl: "https://new-tracker.example.test/mcp" }, url: "https://tracker.example.test/mcp" },
    { kind: "pasted address", defaults: {}, url: "https://pasted.example.test/mcp" },
  ])("keeps a plugin app with a $kind working when plugins load after startup", async ({ defaults, url, methodConfig }) => {
    const [source] = CONNECTABLE_APP_DEFINITIONS.filter(({ slug }) => slug === "sentry");
    const method = { ...source!.methods.find(({ key }) => key === "mcp-user-token")!, key: "token", defaults } as ConnectionMethodDef;
    const plugin = pluginAppDefinition("acme.tools", { ...source!, slug: "tracker", methods: [method] } as AppDefinition);
    try {
      setPluginAppDefinitions([]);
      const { connection, owner } = await seed({ ...CASES[6]!, slug: plugin.slug, url, config: { connectionMethodKey: "token", ...(methodConfig ? { methodConfig } : {}) } });
      await db.update(toolApplications).set({ metadata: { galleryKey: plugin.slug } }).where(eq(toolApplications.id, connection.applicationId));
      await recordExistingCredentialDestinations(db);
      const { credentialDestinations } = await row(connection.id);
      expect(credentialDestinations).toEqual({ endpoint: new URL(url).origin, ...(methodConfig ? { settings: methodConfig } : {}) });
      for (let restart = 0; restart < 3; restart += 1) {
        setPluginAppDefinitions([plugin]);
        sent.length = 0;
        await request(app()).post(`/api/tool-connections/${connection.id}/health-check`).set({ "x-test-session": owner }).send({}).expect(200);
        expect(sent.some((item) => item.origin === new URL(url).origin && item.credential)).toBe(true);
        setPluginAppDefinitions([]);
        await recordExistingCredentialDestinations(db);
        expect(await row(connection.id)).toMatchObject({ healthStatus: "ok", credentialDestinations });
      }
    } finally {
      setPluginAppDefinitions([]);
    }
  });

  it("summarizes startup by app type and shows which connections need attention", async () => {
    await db.delete(toolConnections);
    setPluginAppDefinitions([]);
    const custom = await seed(CASES[6]!);
    const sentry = await seed(CASES[5]!);
    const keyless = await seed(CASES[4]!);
    const addressless = await seed(CASES[6]!);
    const movedLater = await seed(CASES[6]!);
    const plugin = await seed(CASES[6]!);
    const uncataloged = await seed({ ...CASES[6]!, slug: "app-no-longer-in-catalog" });
    const save = (id: string, values: Partial<typeof toolConnections.$inferInsert>) => db.update(toolConnections).set(values).where(eq(toolConnections.id, id));
    await save(sentry.connection.id, { config: { ...sentry.config, url: OTHER }, healthStatus: "ok" });
    await save(keyless.connection.id, { config: { ...keyless.config, url: OTHER }, credentialRefs: [], credentialSecretRefs: [], healthStatus: "ok" });
    await db.update(connectionGrants).set({ credentialSecretRefs: [] }).where(eq(connectionGrants.connectionId, keyless.connection.id));
    await save(addressless.connection.id, { config: {}, healthStatus: "ok" });
    await save(plugin.connection.id, { config: { sourceTemplateKey: pluginAppSlug("acme.tools", "tracker") }, healthStatus: "ok" });
    await save(custom.connection.id, { healthStatus: "ok" });
    await save(movedLater.connection.id, { healthStatus: "ok" });
    await save(uncataloged.connection.id, { healthStatus: "ok" });

    const first = await recordExistingCredentialDestinations(db);
    expect(first).toEqual({
      recorded: 3, alreadyRecorded: 0, skipped: 4, needAttention: 1,
      skippedByReason: {
        address_differs_from_catalog: { sentry: 1 },
        address_differs_without_credential: { linear: 1 },
        no_address: { custom: 1, plugin: 1 },
      },
    });
    expect(await row(sentry.connection.id)).toMatchObject({
      healthStatus: "error", healthMessage: expect.stringContaining("Add the app again"), credentialDestinations: null, enabled: true,
    });

    await save(movedLater.connection.id, { config: { ...movedLater.config, url: OTHER } });
    const updatedAt = (await row(sentry.connection.id)).updatedAt;
    expect(await recordExistingCredentialDestinations(db)).toMatchObject({ recorded: 0, alreadyRecorded: 3, skipped: 4, needAttention: 2 });
    for (const { connection } of [custom, keyless, addressless, plugin, uncataloged]) expect((await row(connection.id)).healthStatus).toBe("ok");
    await assertCredentialDestination(db, await row(addressless.connection.id));
    await assertCredentialDestination(db, await row(uncataloged.connection.id));
    expect((await row(movedLater.connection.id)).healthStatus).toBe("error");
    expect((await row(sentry.connection.id)).updatedAt).toEqual(updatedAt);

    await patch(sentry.connection.id, sentry.owner, { config: sentry.config }).expect(200);
    await request(app()).post(`/api/tool-connections/${sentry.connection.id}/health-check`).set({ "x-test-session": sentry.owner }).send({}).expect(200);
    expect(await row(sentry.connection.id)).toMatchObject({ healthStatus: "ok", lastError: null });
    expect(misdirected()).toEqual([]);
  });

  it("uses a fixed number of startup queries after the first start", async () => {
    const queries = async () => {
      const execute = vi.spyOn(db.$client as never as { unsafe: (...input: unknown[]) => unknown }, "unsafe");
      try {
        await recordExistingCredentialDestinations(db);
        return execute.mock.calls.length;
      } finally {
        execute.mockRestore();
      }
    };
    const counts: number[] = [];
    for (const total of [5, 50]) {
      await db.delete(toolConnections);
      const { connection } = await seed(CASES[6]!);
      const { id: _id, uid: _uid, ...copy } = await row(connection.id);
      await db.insert(toolConnections).values(Array.from({ length: total - 1 }, (_, index) => ({
        ...copy, name: `Copy ${index}`, uid: randomUUID(), ...(index % 2 ? { config: {} } : {}),
      })));
      const [first] = await db.insert(toolConnections).values({ ...copy, name: "Moved", uid: randomUUID(), credentialDestinations: { endpoint: "https://first.example.test" } }).returning();
      expect((await recordExistingCredentialDestinations(db)).needAttention).toBe(1);
      expect((await row(first!.id)).healthStatus).toBe("error");
      counts.push(await queries());
    }
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts[0]).toBeLessThanOrEqual(2);
    expect(counts[1]).toBe(counts[0]);
  });

  it("does not take a key to a new address by detaching it first", async () => {
    const { connection, other, config } = await seed(CASES[6]!);
    const { credentialRefs, credentialSecretRefs } = connection;
    await patch(connection.id, other, { credentialRefs: [], credentialSecretRefs: [] }).expect(200);
    // The key is still saved on the connection's grant.
    await patch(connection.id, other, { config: { ...config, url: OTHER } }).expect(409);
    await db.update(connectionGrants).set({ credentialSecretRefs: [] }).where(eq(connectionGrants.connectionId, connection.id));
    // With nothing saved on it, the connection may be pointed elsewhere, but the old key may not follow.
    await patch(connection.id, other, { config: { ...config, url: OTHER } }).expect(200);
    expect((await patch(connection.id, other, { credentialRefs, credentialSecretRefs })).status).toBe(409);
    expect((await patch(connection.id, other, { credentialRefs })).status).toBe(409);
    await exercise(connection.id, other);
    expect(misdirected()).toEqual([]);
  });

  /** Move the connection while the request waits for its lock, as a settings change that won the race would. */
  async function moveDuring(id: string, config: Record<string, unknown>, start: () => PromiseLike<request.Response>) {
    let pending!: Promise<request.Response>;
    await db.transaction(async (tx) => {
      await tx.select().from(toolConnections).where(eq(toolConnections.id, id)).for("update");
      pending = Promise.resolve(start());
      await vi.waitFor(async () => {
        const [waiting] = await db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
        expect(waiting!.n).toBeGreaterThan(0);
      }, { timeout: 10_000, interval: 20 });
      await tx.update(toolConnections).set({ config, transportConfig: config, credentialDestinations: null }).where(eq(toolConnections.id, id));
    });
    return pending;
  }
  async function emptyConnection(companyId: string, applicationId: string, url: string) {
    const [created] = await db.insert(toolConnections).values({
      companyId, applicationId, name: `Empty ${randomUUID()}`, uid: randomUUID(), transport: "mcp_remote", authKind: "api_key",
      credentialPolicy: "shared", status: "active", enabled: true, config: { url }, transportConfig: { url },
    }).returning();
    return created!;
  }
  const grantsOf = (id: string) => db.select().from(connectionGrants).where(eq(connectionGrants.connectionId, id));

  it("does not add an installation to a connection that moves while the request runs", async () => {
    const { connection, companyId, other, ref } = await seed(CASES[6]!);
    const empty = await emptyConnection(companyId, connection.applicationId, CASES[6]!.url);
    const response = await moveDuring(empty.id, { url: OTHER }, () => request(app()).post(`/api/tool-connections/${empty.id}/grants/installations`)
      .set({ "x-test-session": other }).send({ credentialSecretRefs: [ref] }));
    expect(response.status).toBe(409);
    expect(await grantsOf(empty.id)).toEqual([]);
  });

  it("does not save a new key to a connection that moves while the request runs", async () => {
    const { connection, companyId, other } = await seed(CASES[6]!);
    const empty = await emptyConnection(companyId, connection.applicationId, CASES[6]!.url);
    const secrets = () => db.select().from(companySecrets).where(eq(companySecrets.companyId, companyId));
    const before = await secrets();
    const response = await moveDuring(empty.id, { url: OTHER }, () => request(app()).post(`/api/tool-connections/${empty.id}/reconnect`)
      .set({ "x-test-session": other }).send({ credentialValues: { "credentials.authorization": "fixture-new-key" } }));
    expect(response.status).toBe(409);
    expect(await secrets()).toEqual(before);
    await exercise(empty.id, other);
    expect(misdirected()).toEqual([]);
  });

  const lockWaits = async () =>
    (await db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`))[0]!.n;
  async function newAgent(companyId: string) {
    const [agent] = await db.insert(agents).values({ companyId, name: `Agent ${randomUUID()}`, role: "engineer", adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {} }).returning();
    return agent!.id;
  }

  it("adds an installation while an agent's sign-in is saved, without a deadlock", async () => {
    const { connection, companyId, other } = await seed(CASES[6]!);
    const empty = await emptyConnection(companyId, connection.applicationId, CASES[6]!.url);
    const agentId = await newAgent(companyId);
    const agentGrants = createAgentGrantStore(db);
    const save = () => agentGrants.upsertConnectAgentGrant({ companyId, connection: empty, subjectAgentId: agentId, credentialSecretRefs: [] });
    const { current } = await save();
    let installing!: Promise<request.Response>;
    let saving!: ReturnType<typeof save>;
    await db.transaction(async (tx) => {
      await tx.select().from(connectionGrants).where(eq(connectionGrants.id, current.id)).for("update");
      let installed = false;
      installing = Promise.resolve(request(app()).post(`/api/tool-connections/${empty.id}/grants/installations`).set({ "x-test-session": other }).send({}));
      void installing.finally(() => { installed = true; });
      await vi.waitFor(async () => expect(installed || await lockWaits() > 0).toBe(true), { timeout: 10_000, interval: 20 });
      const waiting = await lockWaits();
      saving = save();
      saving.catch(() => undefined);
      await vi.waitFor(async () => expect(await lockWaits()).toBeGreaterThan(waiting), { timeout: 10_000, interval: 20 });
    });
    expect((await installing).status).toBe(201);
    await expect(saving).resolves.toMatchObject({ current: { subjectAgentId: agentId } });
  });

  it("gives a connection with no grants yet to one agent when two connect at once", async () => {
    const { connection, companyId } = await seed(CASES[6]!);
    const empty = await emptyConnection(companyId, connection.applicationId, CASES[6]!.url);
    const agentIds = [await newAgent(companyId), await newAgent(companyId)];
    let results!: Promise<Array<PromiseSettledResult<unknown>>>;
    await db.transaction(async (tx) => {
      await tx.select().from(toolConnections).where(eq(toolConnections.id, empty.id)).for("update");
      results = Promise.allSettled(agentIds.map((subjectAgentId) =>
        createAgentGrantStore(db).upsertConnectAgentGrant({ companyId, connection: empty, subjectAgentId, credentialSecretRefs: [] })));
      await vi.waitFor(async () => expect(await lockWaits()).toBe(2), { timeout: 10_000, interval: 20 });
    });
    const settled = await results;
    expect(settled.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(settled.find((item) => item.status === "rejected")).toMatchObject({ reason: { status: 409, details: { code: "connection_agent_identity_in_use" } } });
    expect(await grantsOf(empty.id)).toHaveLength(1);
  });

  it("saves nothing new to a connection that was moved before its address was protected, and lets the person start again", async () => {
    const { connection, companyId, owner, config } = await seed(CASES[5]!);
    await recordExistingCredentialDestinations(db);
    await db.update(toolConnections).set({ config: { ...config, url: OTHER }, transportConfig: { ...config, url: OTHER } }).where(eq(toolConnections.id, connection.id));
    const moved = await row(connection.id);
    const before = await grantsOf(connection.id);
    const add = await request(app()).post(`/api/tool-connections/${connection.id}/grants/installations`).set({ "x-test-session": owner }).send({});
    expect(add.status).toBe(409);
    expect(add.body.error).toContain("Remove it and add the app again");
    expect(add.body.details.setupUrl).toBe("/apps/connect");
    await expect(createAgentGrantStore(db).upsertConnectAgentGrant({ companyId, connection: moved, subjectAgentId: await newAgent(companyId), credentialSecretRefs: [] }))
      .rejects.toMatchObject({ status: 409 });
    expect(await grantsOf(connection.id)).toEqual(before);

    const service = toolAccessService(db, options);
    const actor = { actorType: "user" as const, actorId: owner };
    await service.archiveConnection(connection.id, companyId, actor);
    expect((await row(connection.id)).status).toBe("archived");
    const added = await request(app()).post(`/api/companies/${companyId}/tools/apps/connect`).set({ "x-test-session": owner })
      .send({ galleryKey: "sentry", connectionMethodKey: "mcp-user-token", credentialValues: { "credentials.authorization": "fixture-second-key" } });
    expect(added.status, JSON.stringify(added.body)).toBeLessThan(300);
    expect(misdirected()).toEqual([]);
    expect(sent.some((item) => item.origin === "https://mcp.sentry.dev" && item.credential?.includes("fixture-second-key"))).toBe(true);
  });

  it("keeps a connection working after a check finds the app's new sign-in server", async () => {
    const OLD = "https://mcp.asana.com";
    const NEW = "https://app.asana.com";
    const { connection, companyId, owner, config, ref } = await seed({
      name: "Asana", slug: "asana", url: `${OLD}/v2/mcp`, kind: "organization", auth: "oauth", config: { connectionMethodKey: "mcp-own-oauth" },
    });
    const withSignIn = { ...config, oauth: { provider: "asana", tokenUrl: `${OLD}/token`, clientId: "own-client" } };
    await db.update(toolConnections).set({
      config: withSignIn, transportConfig: withSignIn, credentialDestinations: { endpoint: OLD, tokenEndpoint: OLD },
    }).where(eq(toolConnections.id, connection.id));
    const store = createOAuthCredentialStore(db, secretService(db));
    const refresh = await store.createOrRotateOAuthSecret({ companyId, connection, configPath: "oauth.refresh_token", label: "Refresh token", value: "fixture-old-refresh" });
    await db.update(connectionGrants).set({ credentialSecretRefs: [ref, refresh] }).where(eq(connectionGrants.connectionId, connection.id));
    await store.syncCredentialBindings(await row(connection.id), [ref, refresh]);
    let signedOut = true;
    const service = toolAccessService(db, { ...options, remoteHttpRequest: async (url, init) => {
      const { pathname } = new URL(url);
      if (pathname.startsWith("/.well-known/oauth-protected-resource")) return Response.json({ resource: `${OLD}/v2`, authorization_servers: [NEW] });
      if (pathname.startsWith("/.well-known/")) return Response.json({
        issuer: NEW, authorization_endpoint: `${NEW}/-/oauth_authorize`, token_endpoint: `${NEW}/-/oauth_token`, code_challenge_methods_supported: ["S256"],
      });
      if (pathname === "/token") return Response.json({ access_token: TOKEN, token_type: "Bearer", expires_in: 3600 });
      if (signedOut) return new Response(null, { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${OLD}/.well-known/oauth-protected-resource/v2"` } });
      return remoteHttpRequest(url, init);
    } });
    const actor = { actorType: "user" as const, actorId: owner };
    await expect(service.refreshCatalog(connection.id, actor)).rejects.toMatchObject({ details: { code: "oauth_challenge" } });
    const saved = await row(connection.id);
    expect(saved.config).toMatchObject({ oauth: { tokenUrl: `${NEW}/-/oauth_token` } });
    expect(saved.credentialDestinations).toEqual({ endpoint: OLD, tokenEndpoint: NEW });
    signedOut = false;
    await service.refreshCatalog(connection.id, actor);
    expect(sent.some((item) => item.origin === OLD && item.credential === `Bearer ${TOKEN}`)).toBe(true);
  });

  it.each([
    ["local_stdio", "tool"], ["plugin", "tool"], ["chat_sdk", "channel"], ["voice", "channel"], ["runtime_auth", "ai"],
  ] as const)("keeps a %s connection working when startup does not record it", async (transport, connectionPurpose) => {
    const { connection, other, config } = await seed(CASES[6]!);
    const setUp = (next: Record<string, unknown>) => db.update(toolConnections).set({ transport, connectionPurpose, config: next, transportConfig: next, credentialDestinations: null }).where(eq(toolConnections.id, connection.id));
    // Most of these have no address at all, so there is nothing to compare.
    await setUp({ provider: "fixture" });
    await recordExistingCredentialDestinations(db);
    await assertCredentialDestination(db, await row(connection.id));
    expect((await row(connection.id)).credentialDestinations).toBeNull();
    // One that does have an address is protected from its first use, and from an edit before that.
    await setUp(config);
    await recordExistingCredentialDestinations(db);
    expect((await row(connection.id)).credentialDestinations).toBeNull();
    expect((await patch(connection.id, other, { config: { ...config, url: OTHER } })).status).toBeGreaterThanOrEqual(400);
    expect((await row(connection.id)).config).toEqual(config);
    await assertCredentialDestination(db, await row(connection.id));
    expect((await row(connection.id)).credentialDestinations).toEqual({ endpoint: "https://tools.example.test" });
    await expect(assertCredentialDestination(db, { ...await row(connection.id), config: { ...config, url: OTHER } })).rejects.toMatchObject({ status: 422 });
  });

  it("checks a key's address even when the connection already has the key on a grant", async () => {
    const { connection, companyId, other, ref } = await seed(CASES[6]!);
    const moved = await emptyConnection(companyId, connection.applicationId, OTHER);
    await db.insert(connectionGrants).values({ companyId, connectionId: moved.id, kind: "organization", isDefault: true, status: "active", credentialSecretRefs: [ref] });
    const header = { name: "credentials.authorization", secretId: ref.secretId, version: "latest", placement: "header", key: "Authorization", prefix: "Bearer " };
    expect((await patch(moved.id, other, { credentialRefs: [header] })).status).toBe(409);
    await exercise(moved.id, other);
    expect(misdirected()).toEqual([]);
  });

  it("adds no query to a tool call once the address is recorded", async () => {
    const { connection } = await seed(CASES[0]!);
    const untouched = new Proxy({}, { get: () => { throw new Error("The address check queried the database"); } }) as never;
    await assertCredentialDestination(untouched, { ...connection, credentialDestinations: { endpoint: "https://drivemcp.googleapis.com" } });
  });

  it.each([false, true])("refreshes through Cloud and calls the tool only at the original address (moved: %s)", async (moved) => {
    const { company, agent, run } = await createRunFixture(db);
    const { connection, application } = await createRemoteMcpToolFixture(db, company.id);
    await db.update(toolApplications).set({ applicationKey: `app-gallery:google-drive:${randomUUID()}` }).where(eq(toolApplications.id, application.id));
    const store = createOAuthCredentialStore(db, secretService(db));
    const refs = [];
    for (const [name, value] of [["access_token", TOKEN], ["refresh_token", "fixture-cloud-refresh"]] as const) {
      refs.push(await store.createOrRotateOAuthSecret({ companyId: company.id, connection, configPath: `oauth.${name}`, label: name, value }));
    }
    const config = { ...CASES[3]!.config, url: DRIVE, sourceTemplateKey: "google-drive", oauth: {
      ...CASES[3]!.config!.oauth as object, connectorSubjectUserId: "cloud-user",
    } };
    await db.update(toolConnections).set({ authKind: "oauth", config, transportConfig: config, credentialSecretRefs: refs })
      .where(eq(toolConnections.id, connection.id));
    await db.update(connectionGrants).set({ credentialSecretRefs: refs, providerTenant: { oauth: {
      strategy: "paperclip_cloud_connector", accessTokenExpiresAt: new Date(Date.now() - 1000).toISOString(),
      scopes: ["https://www.googleapis.com/auth/drive.readonly"],
    } } }).where(eq(connectionGrants.connectionId, connection.id));
    await store.syncCredentialBindings(await row(connection.id), refs);
    await recordExistingCredentialDestinations(db);
    await db.insert(toolPolicies).values(readPolicyRow(company, "Allow reads"));
    const refresh = vi.fn(async (_values: { refreshToken: string }) => ({
      accessToken: "fixture-cloud-access", refreshToken: "fixture-cloud-refresh-2", tokenType: "Bearer", expiresIn: 3600,
      expiresAt: FUTURE(), scopes: ["https://www.googleapis.com/auth/drive.readonly"],
    }));
    const gateway = createTestToolGatewayService(db, { remoteHttpRequest, paperclipCloudConnector: { refresh } as never });
    const session = await gateway.createSession(runSessionInput(company, agent, run));
    const tool = (await gateway.listToolsForSession(session.token)).find((item) => item.providerType === "mcp_remote_http")!;
    if (moved) await db.update(toolConnections).set({ config: { ...config, url: OTHER } }).where(eq(toolConnections.id, connection.id));
    const call = gateway.executeTool({ sessionToken: session.token, tool: tool.name, parameters: {} });
    if (moved) {
      await expect(call).rejects.toMatchObject({ reasonCode: "credential_destination_changed" });
      expect(refresh).not.toHaveBeenCalled();
      expect(misdirected()).toEqual([]);
    } else {
      await call;
      expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ refreshToken: "fixture-cloud-refresh" }));
      expect(sent.filter((item) => item.credential)).toEqual([{ origin: new URL(DRIVE).origin, credential: "Bearer fixture-cloud-access" }]);
    }
  });

  // Sentry's sign-in server did move, from sentry.io to mcp.sentry.dev.
  it.each([
    ["a custom server", CASES[6]!, "https://old-login.example.test", "https://new-login.example.test"],
    ["Sentry", { ...CASES[5]!, config: { connectionMethodKey: "mcp-oauth" } }, "https://sentry.io", "https://mcp.sentry.dev"],
  ])("keeps saved sign-ins to %s working when discovery finds another sign-in server", async (_name, input, OLD, NEW) => {
    const { connection, companyId, owner, config, ref } = await seed({ ...input, kind: "user", auth: "oauth" });
    const store = createOAuthCredentialStore(db, secretService(db));
    const refresh = await store.createOrRotateOAuthSecret({
      companyId, connection, configPath: "oauth.refresh_token", label: "Refresh token", value: "fixture-old-refresh", ownerUserId: owner,
    });
    const oauth = { provider: "custom", tokenUrl: `${OLD}/token`, clientId: "old-client", clientRegistrationSource: "dcr", clientTokenEndpointAuthMethod: "none", clientIssuer: OLD, issuer: OLD };
    await db.update(toolConnections).set({
      ownership: "dcr", config: { ...config, oauth }, transportConfig: { ...config, oauth },
      credentialDestinations: { endpoint: new URL(input.url).origin, tokenEndpoint: OLD },
    }).where(eq(toolConnections.id, connection.id));
    const expired = { accessTokenExpiresAt: new Date(Date.now() - 1000).toISOString(), scopes: [] };
    await db.update(connectionGrants).set({ credentialSecretRefs: [ref, refresh], providerTenant: { oauth: expired } })
      .where(eq(connectionGrants.connectionId, connection.id));
    await store.syncCredentialBindings(await row(connection.id), [ref, refresh]);
    const tokens: Array<{ origin: string; client: string | null; refresh: string | null }> = [];
    const service = toolAccessService(db, { ...options, paperclipCloudConnector: null, remoteHttpRequest: async (url, init) => {
      const { origin, pathname } = new URL(url);
      if (pathname === "/token") {
        const body = new URLSearchParams(String(init.body));
        tokens.push({ origin, client: body.get("client_id"), refresh: body.get("refresh_token") });
        return Response.json({ access_token: "fixture-new-access", refresh_token: "fixture-new-refresh", token_type: "Bearer", expires_in: 3600 });
      }
      if (pathname === "/register") return Response.json({ ...JSON.parse(String(init.body)), client_id: "new-client" });
      if (pathname.startsWith("/.well-known/oauth-protected-resource")) return Response.json({ resource: config.url, authorization_servers: [NEW] });
      if (pathname.startsWith("/.well-known/")) return Response.json({
        issuer: NEW, authorization_endpoint: `${NEW}/authorize`, token_endpoint: `${NEW}/token`, registration_endpoint: `${NEW}/register`,
        code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
      });
      return remoteHttpRequest(url, init);
    } });
    const actor = { actorType: "user" as const, actorId: owner };
    const redirectUri = "https://paperclip.example.test/api/tools/oauth/callback";
    const before = await row(connection.id);
    await expect(service.startOAuth(companyId, connection.id, { redirectUri, actor, subjectUserId: owner }))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining("add the app again") });
    expect(await row(connection.id)).toEqual(before);
    await service.refreshCatalog(connection.id, actor);
    expect(tokens).toEqual([{ origin: OLD, client: "old-client", refresh: "fixture-old-refresh" }]);
  });
});

describe("addresses that a gallery connection may have by design", () => {
  const recorded: unknown[] = [];
  const fakeDb = (applicationKey: string) => ({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: applicationKey, metadata: null }] }) }) }),
    update: () => ({ set: (values: unknown) => ({ where: () => ({ returning: async () => { recorded.push(values); return [{ id: "saved" }]; } }) }) }),
  }) as never;
  const check = (slug: string, transport: string, config: Record<string, unknown>, applicationKey = `app-gallery:${slug}:1`) =>
    assertCredentialDestination(fakeDb(applicationKey), {
      id: "c", companyId: "co", applicationId: "a", transport, config: { sourceTemplateKey: slug, ...config }, transportConfig: {}, credentialDestinations: null,
    } as never);

  it("accepts every gallery method at its own address, with no reconnect", async () => {
    const failures: string[] = [];
    let checked = 0;
    for (const app of CONNECTABLE_APP_DEFINITIONS) for (const method of app.methods) {
      const url = resolveConnectionMethodServerUrl(method, {});
      if (!url) continue;
      checked += 1;
      for (const connectionMethodKey of [method.key, undefined]) {
        await check(app.slug, method.transport, { url, connectionMethodKey }).catch(() => failures.push(`${app.slug}/${method.key}`));
      }
    }
    expect(failures).toEqual([]);
    expect(checked).toBeGreaterThan(200);
  });

  it.each([
    ["datadog", "rest_api", "https://api.datadoghq.eu", { connectionMethodKey: "rest-api-key" }],
    ["svix", "rest_api", "https://api.eu.svix.com/api/v1", { connectionMethodKey: "rest-api-key" }],
    ["make", "mcp_remote", "https://eu1.make.com/mcp", { connectionMethodKey: "mcp-api-token", methodConfig: { zone: "eu1.make.com" } }],
    ["grafana", "rest_api", "https://acme.grafana.net/api", { connectionMethodKey: "rest-api-key", methodConfig: { stack: "acme" } }],
    ["shopify", "mcp_remote", "https://acme.myshopify.com/api/mcp", { connectionMethodKey: "storefront-mcp", methodConfig: { storeDomain: "acme.myshopify.com" } }],
    ["convex", "rest_api", "https://happy-otter-123.convex.cloud", { connectionMethodKey: "rest-api-key", methodConfig: { deployment: "happy-otter-123" } }],
    ["aws", "mcp_remote", "https://aws-mcp.eu-central-1.api.aws/mcp", { connectionMethodKey: "aws-role", methodConfig: { endpointRegion: "eu-central-1" } }],
    ["supabase", "rest_api", "https://api.supabase.com/v1", { connectionMethodKey: "management-api" }],
    ["vercel", "mcp_remote", "https://mcp.vercel.com", { connectionMethodKey: "mcp-oauth" }],
    ["zapier", "mcp_remote", "https://mcp.zapier.com/api/v1/connect", {}],
  ])("accepts %s at a regional, tenant or customer-supplied address", async (slug, transport, url, config) => {
    await check(slug, transport, { url, ...config });
  });

  it("accepts a self-hosted server that only borrows a gallery app's name, but never for Google", async () => {
    const custom = "app-gallery:link:1";
    await check("github", "mcp_remote", { url: "https://github.internal.example/mcp" }, custom);
    await expect(check("google-drive", "mcp_remote", { url: "https://drive.internal.example/mcp" }, custom)).rejects.toMatchObject({ status: 422 });
  });

  it.each([["datadog", "rest_api"], ["svix", "rest_api"], ["typeform", "rest_api"], ["github", "mcp_remote"]])("refuses %s at an unknown address", async (slug, transport) => {
    await expect(check(slug, transport, { url: OTHER })).rejects.toMatchObject({ status: 422 });
    await expect(check(slug, transport, { url: "https://api.eu.example.test/api/v1" })).rejects.toMatchObject({ status: 422 });
  });
});

describe("code that attaches a credential to a connection", () => {
  const { writes, transactions } = scanCredentialWrites(path.resolve(import.meta.dirname, "../services"));
  // Each of these was read by hand. They create a connection, renew or restore a credential that the
  // connection already holds, save one for a fixed provider, or remove one.
  const REVIEWED = new Set([
    "access.ts:sweepMemberConnectionAccess", "ai-connections.ts:persist", "antigravity-access-removal.ts:clearRevokedRef", "email-channels.ts:bindSecret",
    "tool-access.ts:connectGalleryApp", "tool-access.ts:createConnection", "tool-access.ts:write", "tool-access.ts:configureRailwaySsh",
    "tool-oauth-legacy-backfill.ts:backfillLegacyToolOAuthTokens", "chat-channels/credentials.ts:persistCredentials",
    "connectors/slack-search-oauth.ts:accessToken", "connectors/slack-search-oauth.ts:configure",
    "tool-access/oauth/client-credentials-service.ts:createMachineSignIn", "tool-access/oauth/connection-refresh.ts:markOAuthReauthorizationRequired",
    "tool-access/oauth/connection-refresh.ts:refreshOAuthCredentials", "tool-access/oauth/grant-refresh.ts:refreshOAuthGrantCredentials",
    "tool-access/oauth/grant-refresh.ts:commitGrant",
  ]);

  it("checks the address in the transaction that writes", () => {
    expect(writes.length).toBeGreaterThan(30);
    expect(writes.filter((write) => !write.checked && !REVIEWED.has(write.at))).toEqual([]);
  });

  it("locks grants before the connection", () => {
    const both = transactions.filter(({ order }) => order.length === 2);
    expect(both.length).toBeGreaterThan(10);
    // The AgentMail setup creates its connection in the same transaction, so no one else can hold it.
    expect(both.filter(({ at, order }) => order[0] === "connection" && at !== "email-connections.ts:connect")).toEqual([]);
  });
});
