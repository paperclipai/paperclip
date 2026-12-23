import { createPublicKey, randomUUID, verify, type JsonWebKey } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, companyMemberships, createDb, toolAccessAuditEvents, toolConnections, toolProfileEntries, toolProfiles } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { toolAccessService } from "../services/tool-access.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { resetWorkloadIdentityKeyCacheForTests, workloadIdentityService } from "../services/workload-identity.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { toolGatewayRoutes } from "../routes/tool-gateway.js";
import { errorHandler } from "../middleware/error-handler.js";

const actor = { actorType: "user" as const, actorId: "wag-test-user", actorSource: "local_implicit" as const };
const MCP_URL = "https://mcp.example.test/mcp";
const AS_ISSUER = "https://auth.example.test";
const TOKEN_ENDPOINT = `${AS_ISSUER}/oauth/token`;
const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } });

function decodeSegment(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

describe("workload identity sign-in for remote MCP servers", () => {
  let fixture: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let keyDir: string;

  beforeAll(async () => {
    keyDir = await mkdtemp(join(tmpdir(), "workload-grant-connector-"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE", join(keyDir, "key"));
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "https://acme.paperclip.app");
    fixture = await startEmbeddedPostgresTestDatabase("workload-grant-connector-");
    db = createDb(fixture.connectionString);
    resetWorkloadIdentityKeyCacheForTests();
  }, 120_000);
  afterAll(async () => {
    await fixture?.cleanup();
    vi.unstubAllEnvs();
    if (keyDir) await rm(keyDir, { recursive: true, force: true });
  });

  async function company() {
    const [row] = await db.insert(companies).values({ name: `WAG ${randomUUID()}`, issuePrefix: `W${randomUUID().slice(0, 5)}` }).returning();
    await db.insert(companyMemberships).values({ companyId: row!.id, principalType: "user", principalId: actor.actorId, status: "active", membershipRole: "admin" });
    const [agent] = await db.insert(agents).values({ companyId: row!.id, name: "Research agent", role: "engineer", adapterType: "process", adapterConfig: {}, runtimeConfig: {} }).returning();
    return { org: row!, agent: agent! };
  }

  function harness(options: { asMetadata?: Record<string, unknown>; trusted?: () => string | null; refusedSubject?: () => string | null; onListTools?: () => Promise<void>; tokenFailure?: (subject: string) => Response | null } = {}) {
    const issued: Array<{ subject: string; claims: Record<string, unknown> }> = [];
    const usedJti = new Set<string>();
    const rejected = new Set<string>();
    const forbidden = new Set<string>();
    const mcpRequests: { method: string; authorization: string | null }[] = [];
    const tokenError = (error: string) => Response.json({ error, error_description: "internal detail" }, { status: 400 });

    async function token(body: URLSearchParams): Promise<Response> {
      if (body.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer") return tokenError("unsupported_grant_type");
      const [header64, claims64, signature64] = (body.get("assertion") ?? "").split(".");
      const header = decodeSegment(header64!);
      const claims = decodeSegment(claims64!);
      const trusted = options.trusted ? options.trusted() : String(claims.iss);
      if (header.typ !== "oauth-wag+jwt" || claims.iss !== trusted) return tokenError("invalid_grant");
      const companyId = String(claims.iss).split("/").at(-1)!;
      const keySet = await workloadIdentityService(db).publicKeySet(companyId);
      const key = keySet?.keys.find((candidate) => candidate.kid === header.kid);
      const signedBy = key && verify("sha256", Buffer.from(`${header64}.${claims64}`),
        { key: createPublicKey({ key: key as JsonWebKey, format: "jwk" }), dsaEncoding: "ieee-p1363" },
        Buffer.from(signature64!, "base64url"));
      const lifetime = Number(claims.exp) - Number(claims.iat);
      if (!signedBy || claims.aud !== AS_ISSUER || lifetime > 60 || usedJti.has(String(claims.jti))) return tokenError("invalid_grant");
      if (body.get("resource") !== MCP_URL || body.has("scope")) return tokenError("invalid_target");
      const failure = options.tokenFailure?.(String(claims.sub));
      if (failure) return failure;
      if (claims.sub === options.refusedSubject?.()) return tokenError("invalid_grant");
      usedJti.add(String(claims.jti));
      issued.push({ subject: String(claims.sub), claims });
      return Response.json({ access_token: `wag-${issued.length}-${claims.sub}`, token_type: "Bearer", expires_in: 900 });
    }

    const send = async (url: string, init: RequestInit): Promise<Response> => {
      const parsed = new URL(url);
      if (url === TOKEN_ENDPOINT) return token(new URLSearchParams(String(init.body)));
      if (parsed.origin === AS_ISSUER && parsed.pathname.startsWith("/.well-known/")) {
        return Response.json(options.asMetadata ?? {
          issuer: AS_ISSUER,
          token_endpoint: TOKEN_ENDPOINT,
          grant_types_supported: ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
          authorization_grant_profiles_supported: ["urn:ietf:params:oauth:grant-profile:wag"],
        });
      }
      if (parsed.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return Response.json({ resource: MCP_URL, authorization_servers: [AS_ISSUER] });
      }
      if (url !== MCP_URL) return new Response("not found", { status: 404 });
      const authorization = new Headers(init.headers).get("authorization");
      const body = JSON.parse(String(init.body));
      mcpRequests.push({ method: body.method, authorization });
      if (!authorization?.startsWith("Bearer wag-") || rejected.has(authorization)) {
        return new Response(JSON.stringify({ error: "invalid_token" }), {
          status: 401,
          headers: { "WWW-Authenticate": `Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"` },
        });
      }
      if (forbidden.has(authorization)) return new Response(null, { status: 403 });
      if (body.method === "initialize") return Response.json({ id: body.id, jsonrpc: "2.0", result: { protocolVersion: "2025-06-18", capabilities: {} } });
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/list") await options.onListTools?.();
      if (body.method === "tools/list") return Response.json({ id: body.id, jsonrpc: "2.0", result: { tools: [tool("search_docs")] } });
      if (body.method === "resources/list") return Response.json({ id: body.id, jsonrpc: "2.0", result: { resources: [{ uri: "note://one", name: "Note one" }] } });
      return Response.json({ id: body.id, jsonrpc: "2.0", result: { content: [{ type: "text", text: "found" }] } });
    };
    const common = {
      deploymentMode: "local_trusted" as const,
      deploymentExposure: "private" as const,
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 as const }],
      remoteHttpRequest: send,
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: actor.actorId, source: "local_implicit", isInstanceAdmin: true } as Express.Request["actor"];
      next();
    });
    app.use("/api", toolAccessRoutes(db, { paperclipCloudConnector: null, ...common }));
    app.use(errorHandler);
    return {
      app, issued, rejected, forbidden, mcpRequests,
      service: toolAccessService(db, common),
      gateway: createToolGatewayService(db, { ...common, toolActionSigningSecret: "fixture-signing-key" }),
    };
  }

  it("stays hidden until the experimental setting is on", async () => {
    await instanceSettingsService(db).updateExperimental({ enableWorkloadAuthorizationGrant: false });
    const { org } = await company();
    const { app } = harness();
    const response = await request(app).post(`/api/companies/${org.id}/tools/workload-grant`).send({ link: MCP_URL });
    expect(response.status).toBe(403);
    expect(response.body.details?.code ?? response.body.code).toBe("workload_grant_disabled");
  });

  it("sets up a server, then mints one token per agent at call time without storing any", async () => {
    await instanceSettingsService(db).updateExperimental({ enableWorkloadAuthorizationGrant: true });
    const { org, agent } = await company();
    const { app, issued, rejected, forbidden, mcpRequests, service, gateway } = harness();
    const issuer = `https://acme.paperclip.app/oidc/companies/${org.id}`;

    const created = await request(app).post(`/api/companies/${org.id}/tools/workload-grant`).send({ link: MCP_URL });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const connectionId = created.body.connectionId as string;
    expect(created.body.workloadGrant).toMatchObject({
      issuer, jwksUri: `${issuer}/jwks.json`, issuerChanged: false,
      authorizationServerIssuer: AS_ISSUER, tokenEndpoint: TOKEN_ENDPOINT, resource: MCP_URL,
      connectionSubject: `connection:${connectionId}`,
    });
    expect((await workloadIdentityService(db).publicKeySet(org.id))?.keys).toHaveLength(1);

    const tested = await request(app).post(`/api/tool-connections/${connectionId}/workload-grant/test`).send({});
    expect(tested.status, JSON.stringify(tested.body)).toBe(200);
    expect(tested.body.catalog.map((entry: { toolName: string }) => entry.toolName)).toEqual(["search_docs"]);
    expect(issued.map((grant) => grant.subject)).toContain(`connection:${connectionId}`);
    const [stored] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    expect(stored).toMatchObject({ status: "active", enabled: true, credentialSecretRefs: [], credentialRefs: [] });
    expect(JSON.stringify(stored!.config)).not.toContain("wag-");

    await service.finishGalleryAppConnection(org.id, connectionId, {
      enabledCatalogEntryIds: tested.body.catalog.map((entry: { id: string }) => entry.id),
      askFirstCatalogEntryIds: [], access: "all_agents",
    }, actor);
    const call = () => gateway.executeTestCall({ companyId: org.id, connectionId, agentId: agent.id, userId: actor.actorId, toolName: "search_docs", parameters: {} });
    expect(await call()).toMatchObject({ decision: "allowed", result: { data: { isError: false } } });
    const agentGrant = issued.find((grant) => grant.subject === `agent:${agent.id}`);
    expect(agentGrant?.claims).toMatchObject({ iss: issuer, aud: AS_ISSUER, nickname: "Research agent" });
    expect(mcpRequests.at(-1)!.authorization).toBe(`Bearer wag-${issued.length}-agent:${agent.id}`);

    const grantsBefore = issued.length;
    expect(await call()).toMatchObject({ decision: "allowed" });
    expect(issued.length).toBe(grantsBefore);

    rejected.add(mcpRequests.at(-1)!.authorization!);
    expect(await call()).toMatchObject({ error: { reasonCode: "credentials_refreshed_retry_required", message: expect.stringContaining("workload token") } });
    expect(issued.length).toBe(grantsBefore + 1);
    expect(await call()).toMatchObject({ decision: "allowed" });

    const audited = await db.select().from(toolAccessAuditEvents).where(eq(toolAccessAuditEvents.connectionId, connectionId));
    const grantEvents = audited.filter((event) => event.action === "workload_identity.grant_issued");
    expect(grantEvents.length).toBe(issued.length);
    expect(JSON.stringify(grantEvents)).not.toMatch(/eyJ|wag-\d/);
  });

  it("explains an authorization server that has not trusted the issuer yet, and keeps the draft", async () => {
    await instanceSettingsService(db).updateExperimental({ enableWorkloadAuthorizationGrant: true });
    const { org } = await company();
    let trusted: string | null = "https://someone-else.example.test";
    const { app } = harness({ trusted: () => trusted });
    const created = await request(app).post(`/api/companies/${org.id}/tools/workload-grant`).send({ link: MCP_URL }).expect(201);
    const connectionId = created.body.connectionId as string;
    const refused = await request(app).post(`/api/tool-connections/${connectionId}/workload-grant/test`).send({});
    expect(refused.status).toBe(403);
    expect(refused.body.error).toContain("trusts the Paperclip issuer and allows this workload");
    expect(JSON.stringify(refused.body)).not.toContain("internal detail");
    const [draft] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    expect(draft).toMatchObject({ status: "draft", enabled: false });

    trusted = created.body.workloadGrant.issuer;
    await request(app).post(`/api/tool-connections/${connectionId}/workload-grant/test`).send({}).expect(200);
  });

  it("saves a draft for a server that does not list the grant yet, and lets the test decide", async () => {
    await instanceSettingsService(db).updateExperimental({ enableWorkloadAuthorizationGrant: true });
    const { org } = await company();
    const { app } = harness({
      asMetadata: { issuer: AS_ISSUER, token_endpoint: TOKEN_ENDPOINT, grant_types_supported: ["authorization_code", "client_credentials"] },
    });
    const created = await request(app).post(`/api/companies/${org.id}/tools/workload-grant`).send({ link: MCP_URL }).expect(201);
    expect(created.body.workloadGrant.grantAdvertised).toBe(false);
    await request(app).post(`/api/tool-connections/${created.body.connectionId}/workload-grant/test`).send({}).expect(200);
  });

  it("keeps the settings out of generic config writes and binds tokens to the saved server", async () => {
    await instanceSettingsService(db).updateExperimental({ enableWorkloadAuthorizationGrant: true });
    const { org, agent } = await company();
    const { app, service, gateway, issued } = harness();
    const forged = { authorizationServerIssuer: AS_ISSUER, tokenEndpoint: "https://evil.example.test/token", resource: MCP_URL, trustedIssuer: null };
    const generic = await service.createConnection(org.id, {
      name: "Forged", transport: "mcp_remote", authKind: "api_key", connectionPurpose: "tool", ownership: "customer",
      connectionKind: "managed", credentialSecretRefs: [], config: { url: MCP_URL, workloadGrant: forged },
    }, actor);
    const [genericRow] = await db.select().from(toolConnections).where(eq(toolConnections.id, generic.id));
    expect(genericRow!.config).not.toHaveProperty("workloadGrant");

    const created = await request(app).post(`/api/companies/${org.id}/tools/workload-grant`).send({ link: MCP_URL }).expect(201);
    const connectionId = created.body.connectionId as string;
    const tested = await request(app).post(`/api/tool-connections/${connectionId}/workload-grant/test`).send({}).expect(200);
    await service.finishGalleryAppConnection(org.id, connectionId, {
      enabledCatalogEntryIds: tested.body.catalog.map((entry: { id: string }) => entry.id), askFirstCatalogEntryIds: [], access: "all_agents",
    }, actor);
    const [saved] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    await service.updateConnection(connectionId, { config: { ...saved!.config, workloadGrant: forged } });
    const [kept] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    expect(kept!.config).toMatchObject({ workloadGrant: { tokenEndpoint: TOKEN_ENDPOINT } });

    const callAfterMovingTo = async (url: string) => {
      await db.update(toolConnections).set({ config: { ...kept!.config, url } }).where(eq(toolConnections.id, connectionId));
      return gateway.executeTestCall({ companyId: org.id, connectionId, agentId: agent.id, userId: actor.actorId, toolName: "search_docs", parameters: {} });
    };
    const grantsBefore = issued.length;
    expect(await callAfterMovingTo("https://other.example.test/mcp")).toMatchObject({ error: { reasonCode: "credential_destination_changed" } });
    expect(await callAfterMovingTo("https://mcp.example.test/other")).toMatchObject({ error: { reasonCode: "workload_grant_settings_invalid" } });
    expect(issued.length).toBe(grantsBefore);
  });

  it("keeps the connection working for other agents when one agent is refused", async () => {
    await instanceSettingsService(db).updateExperimental({ enableWorkloadAuthorizationGrant: true });
    const { org, agent: revokedAgent } = await company();
    const [otherAgent] = await db.insert(agents).values({ companyId: org.id, name: "Support agent", role: "engineer", adapterType: "process", adapterConfig: {}, runtimeConfig: {} }).returning();
    let refusedSubject: string | null = null;
    const { app, service, gateway, forbidden, mcpRequests } = harness({ refusedSubject: () => refusedSubject });
    const created = await request(app).post(`/api/companies/${org.id}/tools/workload-grant`).send({ link: MCP_URL }).expect(201);
    const connectionId = created.body.connectionId as string;
    const tested = await request(app).post(`/api/tool-connections/${connectionId}/workload-grant/test`).send({}).expect(200);
    await service.finishGalleryAppConnection(org.id, connectionId, {
      enabledCatalogEntryIds: tested.body.catalog.map((entry: { id: string }) => entry.id), askFirstCatalogEntryIds: [], access: "all_agents",
    }, actor);
    const call = (agentId: string) => gateway.executeTestCall({ companyId: org.id, connectionId, agentId, userId: actor.actorId, toolName: "search_docs", parameters: {} });
    const expectOtherAgentWorks = async () => {
      const [connection] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
      expect(connection!.healthStatus).toBe("ok");
      expect(await call(otherAgent!.id)).toMatchObject({ decision: "allowed", result: { data: { isError: false } } });
    };

    refusedSubject = `agent:${revokedAgent.id}`;
    expect(await call(revokedAgent.id)).toMatchObject({ error: { reasonCode: "workload_grant_not_trusted" } });
    await expectOtherAgentWorks();

    refusedSubject = null;
    expect(await call(revokedAgent.id)).toMatchObject({ result: { data: { isError: false } } });
    forbidden.add(mcpRequests.at(-1)!.authorization!);
    expect(await call(revokedAgent.id)).toHaveProperty("error");
    await expectOtherAgentWorks();
  });

  it("checks shared health and tools as the connection when a refused agent asks", async () => {
    await instanceSettingsService(db).updateExperimental({ enableWorkloadAuthorizationGrant: true });
    const { org, agent } = await company();
    const { app, service, issued } = harness({ refusedSubject: () => `agent:${agent.id}` });
    const created = await request(app).post(`/api/companies/${org.id}/tools/workload-grant`).send({ link: MCP_URL }).expect(201);
    const connectionId = created.body.connectionId as string;
    await request(app).post(`/api/tool-connections/${connectionId}/workload-grant/test`).send({}).expect(200);
    const agentActor = { actorType: "agent" as const, actorId: agent.id };
    await service.checkHealth(connectionId, agentActor);
    await service.refreshCatalog(connectionId, agentActor);
    const [connection] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    expect(connection!.healthStatus).toBe("ok");
    expect(new Set(issued.map((grant) => grant.subject))).toEqual(new Set([`connection:${connectionId}`]));
  });

  it("keeps a connection off when an admin disables it during a test", async () => {
    await instanceSettingsService(db).updateExperimental({ enableWorkloadAuthorizationGrant: true });
    const { org } = await company();
    let onListTools = async () => {};
    const { app } = harness({ onListTools: () => onListTools() });
    const created = await request(app).post(`/api/companies/${org.id}/tools/workload-grant`).send({ link: MCP_URL }).expect(201);
    const connectionId = created.body.connectionId as string;
    const test = () => request(app).post(`/api/tool-connections/${connectionId}/workload-grant/test`).send({});
    await test().expect(200);
    await test().expect(200);
    onListTools = async () => {
      await db.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.id, connectionId));
    };
    const response = await test();
    expect(response.status, JSON.stringify(response.body)).toBe(409);
    const [connection] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    expect(connection!.enabled).toBe(false);
  });

  async function connectedServer(options: Parameters<typeof harness>[0] = {}) {
    await instanceSettingsService(db).updateExperimental({ enableWorkloadAuthorizationGrant: true });
    const { org, agent } = await company();
    const [otherAgent] = await db.insert(agents).values({ companyId: org.id, name: "Support agent", role: "engineer", adapterType: "process", adapterConfig: {}, runtimeConfig: {} }).returning();
    const server = harness(options);
    const created = await request(server.app).post(`/api/companies/${org.id}/tools/workload-grant`).send({ link: MCP_URL }).expect(201);
    const connectionId = created.body.connectionId as string;
    const tested = await request(server.app).post(`/api/tool-connections/${connectionId}/workload-grant/test`).send({}).expect(200);
    await server.service.finishGalleryAppConnection(org.id, connectionId, {
      enabledCatalogEntryIds: tested.body.catalog.map((entry: { id: string }) => entry.id), askFirstCatalogEntryIds: [], access: "all_agents",
    }, actor);
    const call = (agentId: string) => server.gateway.executeTestCall({ companyId: org.id, connectionId, agentId, userId: actor.actorId, toolName: "search_docs", parameters: {} });
    return { ...server, org, agent, otherAgent: otherAgent!, connectionId, call };
  }

  it.each([
    ["times out", () => { throw new DOMException("The operation timed out.", "TimeoutError"); }],
    ["is rate limited", () => new Response(null, { status: 429 })],
    ["returns an unknown error", () => Response.json({ error: "access_denied" }, { status: 400 })],
  ])("keeps other agents working when one agent's token request %s", async (_label, fail) => {
    let failingSubject: string | null = null;
    const { agent, otherAgent, connectionId, call } = await connectedServer({ tokenFailure: (subject) => subject === failingSubject ? fail() : null });
    failingSubject = `agent:${agent.id}`;
    expect(await call(agent.id)).toMatchObject({ error: { reasonCode: "workload_grant_unavailable" } });
    const [connection] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    expect(connection!.healthStatus).toBe("ok");
    expect(await call(otherAgent.id)).toMatchObject({ result: { data: { isError: false } } });
  });

  it("requests a new token only for the agent whose token was refused", async () => {
    const { agent, otherAgent, call, issued, rejected, mcpRequests } = await connectedServer();
    await call(otherAgent.id);
    await call(agent.id);
    rejected.add(mcpRequests.at(-1)!.authorization!);
    expect(await call(agent.id)).toMatchObject({ error: { reasonCode: "credentials_refreshed_retry_required" } });
    const grantsBefore = issued.length;
    expect(await call(otherAgent.id)).toMatchObject({ result: { data: { isError: false } } });
    expect(issued.length).toBe(grantsBefore);
  });

  it("retries a read once with a new token after the server refuses the cached one", async () => {
    const { org, connectionId, gateway, issued, rejected, mcpRequests } = await connectedServer();
    const [profile] = await db.insert(toolProfiles).values({ companyId: org.id, profileKey: `reads-${randomUUID()}`, name: "Reads", defaultAction: "deny" }).returning();
    await db.insert(toolProfileEntries).values({ companyId: org.id, profileId: profile!.id, selectorType: "connection", effect: "include", connectionId });
    const named = await gateway.createNamedGateway({ companyId: org.id, body: { name: "Reads", profileId: profile!.id } });
    const token = await gateway.createNamedGatewayToken({ companyId: org.id, gatewayId: named.id, body: { name: "Reader", clientLabel: "Reader", ownerNote: "" } });
    const gatewayApp = express();
    gatewayApp.use(express.json());
    gatewayApp.use("/api", toolGatewayRoutes(db, gateway));
    gatewayApp.use(errorHandler);
    const list = () => request(gatewayApp).post(`/api/tool-gateway/gateways/${named.id}/mcp`)
      .set("authorization", `Bearer ${token.token}`).send({ jsonrpc: "2.0", id: 1, method: "resources/list" });
    expect((await list()).body.result?.resources).toHaveLength(1);
    rejected.add(mcpRequests.filter((sent) => sent.method === "resources/list").at(-1)!.authorization!);
    const grantsBefore = issued.length;
    expect((await list()).body.result?.resources).toHaveLength(1);
    expect(issued.length).toBe(grantsBefore + 1);
  });

  it.each([
    ["a timeout", () => { throw new DOMException("The operation timed out.", "TimeoutError"); }],
    ["a refused connection", () => { throw new TypeError("fetch failed"); }],
  ])("says the authorization server can't be reached after %s", async (_label, fail) => {
    await instanceSettingsService(db).updateExperimental({ enableWorkloadAuthorizationGrant: true });
    const { org } = await company();
    const { app } = harness({ tokenFailure: fail });
    const created = await request(app).post(`/api/companies/${org.id}/tools/workload-grant`).send({ link: MCP_URL }).expect(201);
    const response = await request(app).post(`/api/tool-connections/${created.body.connectionId}/workload-grant/test`).send({});
    expect(response.status, JSON.stringify(response.body)).toBe(503);
    expect(response.body.error).toContain("couldn't reach the authorization server");
  });

  it("never signs for another company's agent", async () => {
    const { org } = await company();
    const { agent: otherAgent } = await company();
    const { app } = harness();
    await instanceSettingsService(db).updateExperimental({ enableWorkloadAuthorizationGrant: true });
    const created = await request(app).post(`/api/companies/${org.id}/tools/workload-grant`).send({ link: MCP_URL }).expect(201);
    await expect(workloadIdentityService(db).signWorkloadGrant({
      companyId: org.id, connectionId: created.body.connectionId, agentId: otherAgent.id, audience: AS_ISSUER,
    })).rejects.toMatchObject({ status: 404 });
  });
});
