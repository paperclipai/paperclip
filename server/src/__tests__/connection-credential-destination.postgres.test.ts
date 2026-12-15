import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  authUsers, companies, connectionGrants, createDb, toolApplications, toolConnections, toolPolicies, type Db,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { accessService } from "../services/access.js";
import { secretService } from "../services/secrets.js";
import { toolAccessService } from "../services/tool-access.js";
import { createOAuthCredentialStore } from "../services/tool-access/oauth/credential-store.js";
import { createToolRemoteHttp } from "../services/tool-access/remote-http.js";
import { writeConnectionCredential } from "../services/connection-credentials.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  createRemoteMcpToolFixture, createRunFixture, createTestToolGatewayService, readPolicyRow, runSessionInput,
} from "./helpers/tool-gateway-service-harness.js";

const support = await getEmbeddedPostgresTestSupport();
const OTHER = "https://other-address.example.test/mcp";
const TOKEN = "fixture-saved-credential";
const FUTURE = () => new Date(Date.now() + 3_600_000).toISOString();

type Kind = "organization" | "user";
interface Case { name: string; slug: string | null; url: string; kind: Kind; auth: "oauth" | "api_key"; config?: Record<string, unknown> }
const DRIVE = "https://drivemcp.googleapis.com/mcp/v1";
const CASES: Case[] = [
  { name: "shared Google", slug: "google-drive", url: DRIVE, kind: "organization", auth: "oauth" },
  { name: "personal Google", slug: "google-drive", url: DRIVE, kind: "user", auth: "oauth" },
  { name: "unified Google", slug: "google-workspace", url: "https://workspacemcp.googleapis.com/mcp/v1", kind: "organization", auth: "oauth" },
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
      companyId, applicationId: application!.id, name: input.name, uid: randomUUID(), transport: "mcp_remote",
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
      expect(response.body.error).toContain("reconnect it or add a new connection");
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

  it("tells the person to reconnect when the address no longer matches", async () => {
    const { connection, owner } = await seed(CASES[0]!);
    const config = { ...connection.config, url: OTHER };
    await db.update(toolConnections).set({ config, transportConfig: config }).where(eq(toolConnections.id, connection.id));
    const response = await request(app()).post(`/api/tool-connections/${connection.id}/catalog/refresh`).set({ "x-test-session": owner }).send({});
    expect(response.status).toBe(422);
    expect(response.body.error).toContain("Reconnect it to continue");
  });

  it("puts a catalog connection back on its address when its key is replaced", async () => {
    const { connection, owner } = await seed(CASES[4]!);
    await db.update(toolConnections).set({ config: { url: OTHER }, transportConfig: { url: OTHER } }).where(eq(toolConnections.id, connection.id));
    await request(app()).post(`/api/tool-connections/${connection.id}/reconnect`).set({ "x-test-session": owner })
      .send({ credentialValues: { "credentials.authorization": "fixture-replacement" } });
    const saved = await row(connection.id);
    expect(saved.config.sourceTemplateKey).toBe("sentry");
    expect(saved.credentialDestinations).toEqual({ endpoint: "https://mcp.sentry.dev" });
    expect(misdirected()).toEqual([]);
    await toolAccessService(db, options).checkHealth(connection.id);
    expect(sent.some((item) => item.origin === "https://mcp.sentry.dev" && item.credential)).toBe(true);
  });

  it("keeps a custom connection working after upgrade, records its address and then holds it", async () => {
    const { connection, other } = await seed(CASES[5]!);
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
    const { connection, config, other, companyId } = await seed(CASES[5]!);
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
    const { connection, config, other } = await seed(CASES[3]!);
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
    const { connection, companyId, config } = await seed(CASES[3]!);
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
});
