import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb } from "@paperclipai/db";
import { createApp } from "../app.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  CLOUD_RUNTIME_IDENTITY_AUDIENCE,
  CLOUD_RUNTIME_IDENTITY_HEADER,
  CLOUD_RUNTIME_IDENTITY_ISSUER,
  CLOUD_RUNTIME_IDENTITY_JWS_TYPE,
  getCloudRuntimeIdentity,
  initializeCloudRuntimeIdentity,
  resetCloudRuntimeIdentityForTests,
} from "../services/cloud-runtime-identity.js";
import { migrateCloudConfiguration } from "../services/cloud-configuration-migration.js";
import { initializeAdapterSettings } from "../services/adapter-settings.js";
import { initializeCloudRuntimeConfig } from "../services/cloud-runtime-config.js";
import { setCloudRuntimeConfigSnapshot } from "../services/cloud-runtime-config-snapshot.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

const STACK_ID = "stack-claimed-origin";
const POOL_ORIGIN = "https://pool-0a1b2c.paperclip.app";
const CANONICAL_ORIGIN = "https://claimed.paperclip.app";
const OTHER_ORIGIN = "https://other.paperclip.app";
const keyPair = generateKeyPairSync("ed25519");
const publicJwk = { ...keyPair.publicKey.export({ format: "jwk" }), kid: "claimed-origin-key", use: "sig", alg: "EdDSA" };

function encode(value: Record<string, unknown>) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function claimAssertion() {
  const iat = Math.floor(Date.now() / 1000);
  const header = encode({ alg: "EdDSA", typ: CLOUD_RUNTIME_IDENTITY_JWS_TYPE, kid: publicJwk.kid });
  const payload = encode({
    v: 1, iss: CLOUD_RUNTIME_IDENTITY_ISSUER, aud: CLOUD_RUNTIME_IDENTITY_AUDIENCE, sub: STACK_ID, claimId: randomUUID(),
    previousOrigin: POOL_ORIGIN, canonicalOrigin: CANONICAL_ORIGIN, stackSlug: "claimed", iat, exp: iat + 300,
  });
  return `${header}.${payload}.${sign(null, Buffer.from(`${header}.${payload}`, "ascii"), keyPair.privateKey).toString("base64url")}`;
}

describePostgres("public MCP origin after a warm-pool claim", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let directory: string;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  const userId = randomUUID();
  let companyId = "";

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("public-mcp-claimed-origin-");
    db = createDb(database.connectionString);
    directory = await mkdtemp(join(tmpdir(), "public-mcp-claimed-origin-"));
    vi.stubEnv("PAPERCLIP_HOME", directory);
    vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", STACK_ID);
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "claimed-origin-tenant-token");
    vi.stubEnv("PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS", JSON.stringify({ keys: [publicJwk] }));
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", POOL_ORIGIN);
    vi.stubEnv("PAPERCLIP_AUTH_PUBLIC_BASE_URL", POOL_ORIGIN);
    vi.stubEnv("PAPERCLIP_API_URL", POOL_ORIGIN);
    vi.stubEnv("PAPERCLIP_MCP_AUTHORIZATION_ORIGIN", "");
    await db.insert(authUsers).values({ id: userId, name: "Operator", email: `${userId}@example.com`, createdAt: new Date(), updatedAt: new Date() });
    const [company] = await db.insert(companies).values({ name: "Claimed Org", issuePrefix: "CLM" }).returning();
    companyId = company!.id;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" });
    await migrateCloudConfiguration(db);
    await initializeAdapterSettings(db);
    await initializeCloudRuntimeConfig(db);
    resetCloudRuntimeIdentityForTests();
    await initializeCloudRuntimeIdentity(db);
    app = await createApp(db, {
      uiMode: "none", serverPort: 0, bindHost: "127.0.0.1", allowedHostnames: [],
      deploymentMode: "authenticated", deploymentExposure: "public", authPublicBaseUrl: POOL_ORIGIN, authReady: true,
      companyDeletionEnabled: false, managedPluginAutoInstall: [],
      storageService: createStorageService(createLocalDiskStorageProvider(join(directory, "storage"))),
      decisionServiceOptions: { wakeOriginAgent: async () => null },
      resolveSession: async (req) => {
        if (req.get("x-test-operator") !== userId) return null;
        const [user] = await db.select().from(authUsers).where(eq(authUsers.id, userId));
        return user ? { session: { id: "claimed-origin-session", userId }, user } : null;
      },
    });
    await app.locals.bundledPluginsStartup;
  }, 120_000);

  afterAll(async () => {
    await app?.locals.paperclipShutdown?.();
    setCloudRuntimeConfigSnapshot(null);
    resetCloudRuntimeIdentityForTests();
    vi.unstubAllEnvs();
    await db?.$client.end();
    await database?.cleanup();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("accepts connection changes from the claimed browser origin and rejects stale pool, unrelated, and malformed origins", async () => {
    if (!app) throw new Error("Missing app");
    expect(getCloudRuntimeIdentity()).toBeNull();
    const before = await request(app).get("/.well-known/oauth-authorization-server").set("Host", new URL(POOL_ORIGIN).host);
    expect(before.status).toBe(200);
    expect(before.body.issuer).toBe(POOL_ORIGIN);

    const claim = await request(app).get("/api/health").set("Host", new URL(POOL_ORIGIN).host).set(CLOUD_RUNTIME_IDENTITY_HEADER, claimAssertion());
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    expect(getCloudRuntimeIdentity()).toMatchObject({ canonicalOrigin: CANONICAL_ORIGIN });

    const consent = (origin: string) => request(app!).post(`/api/mcp/requests/${randomUUID()}/consent`)
      .set("Host", new URL(origin).host).set("Origin", origin).set("x-test-operator", userId).send({});
    const accepted = await consent(CANONICAL_ORIGIN);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(400);
    expect(JSON.stringify(accepted.body)).toContain("Choose a company and the requested access.");

    const acceptedReferer = await request(app!).post(`/api/mcp/requests/${randomUUID()}/consent`)
      .set("Host", new URL(CANONICAL_ORIGIN).host).set("Referer", `${CANONICAL_ORIGIN}/mcp-connect/req-1`).set("x-test-operator", userId).send({});
    expect(acceptedReferer.status, JSON.stringify(acceptedReferer.body)).toBe(400);
    expect(JSON.stringify(acceptedReferer.body)).toContain("Choose a company and the requested access.");

    const malformedReferer = await request(app!).post(`/api/mcp/requests/${randomUUID()}/dot-pairing/preview`)
      .set("Host", new URL(CANONICAL_ORIGIN).host).set("Referer", "not-a-url").send({});
    expect(malformedReferer.status, JSON.stringify(malformedReferer.body)).toBe(403);
    expect(JSON.stringify(malformedReferer.body)).toContain("Connection changes require the Paperclip browser origin.");

    for (const origin of [POOL_ORIGIN, OTHER_ORIGIN]) {
      const rejected = await consent(origin);
      expect(rejected.status, origin).toBe(403);
      expect(JSON.stringify(rejected.body), origin).toContain("Connection changes require the Paperclip browser origin.");
    }
  }, 120_000);

  it("serves the claimed origin on discovery, setup, and MCP ingress", async () => {
    if (!app) throw new Error("Missing app");
    const discovery = await request(app).get("/.well-known/oauth-authorization-server").set("Host", new URL(CANONICAL_ORIGIN).host);
    expect(discovery.status).toBe(200);
    expect(discovery.body.issuer).toBe(CANONICAL_ORIGIN);
    expect(discovery.body.authorization_endpoint).toBe(CANONICAL_ORIGIN + "/mcp/oauth/authorize");
    const resource = await request(app).get("/.well-known/oauth-protected-resource/mcp/paperclip").set("Host", new URL(CANONICAL_ORIGIN).host);
    expect(resource.body.resource).toBe(CANONICAL_ORIGIN + "/mcp/paperclip");
    const setup = await request(app).get("/api/mcp/setup").set("Host", new URL(CANONICAL_ORIGIN).host).set("x-test-operator", userId);
    expect(setup.status, JSON.stringify(setup.body)).toBe(200);
    expect(setup.body.serverUrl).toBe(CANONICAL_ORIGIN + "/mcp/paperclip");
    const unauthenticated = await request(app).post("/mcp/paperclip").set("Host", new URL(CANONICAL_ORIGIN).host).set("Origin", CANONICAL_ORIGIN).send({});
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers["www-authenticate"]).toContain(`resource_metadata="${CANONICAL_ORIGIN}/.well-known/oauth-protected-resource/mcp/paperclip"`);
    const staleOriginMcp = await request(app).post("/mcp/paperclip").set("Host", new URL(POOL_ORIGIN).host).set("Origin", POOL_ORIGIN).send({});
    expect(staleOriginMcp.status).toBe(403);
  }, 120_000);

  it("completes the full Claude OAuth PKCE connection and revocation flow from the claimed origin", async () => {
    if (!app) throw new Error("Missing app");
    const host = new URL(CANONICAL_ORIGIN).host;
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const resource = `${CANONICAL_ORIGIN}/mcp/paperclip`;

    const registered = await request(app).post("/mcp/oauth/register").set("Host", host).send({
      client_name: "Claude",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
    expect(registered.status, JSON.stringify(registered.body)).toBe(201);
    const clientId = registered.body.client_id as string;

    const authorized = await request(app).get("/mcp/oauth/authorize").set("Host", host).query({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      resource,
      scope: "paperclip:read paperclip:write offline_access",
      state: "claude-state-1",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    expect(authorized.status, JSON.stringify(authorized.body)).toBe(303);
    const connectUrl = new URL(authorized.headers.location as string);
    expect(connectUrl.origin).toBe(CANONICAL_ORIGIN);
    const requestId = connectUrl.pathname.replace(/^\/mcp-connect\//, "");
    expect(requestId).toMatch(/^pcmcp_request_/);

    const consented = await request(app).post(`/api/mcp/requests/${requestId}/consent`)
      .set("Host", host).set("Origin", CANONICAL_ORIGIN).set("x-test-operator", userId)
      .send({ decision: "approve", companyId, allowWrites: true, allowConfiguration: false });
    expect(consented.status, JSON.stringify(consented.body)).toBe(200);
    const callbackUrl = new URL(consented.body.redirectUrl as string);
    expect(callbackUrl.origin + callbackUrl.pathname).toBe(redirectUri);
    expect(callbackUrl.searchParams.get("iss")).toBe(CANONICAL_ORIGIN);
    expect(callbackUrl.searchParams.get("state")).toBe("claude-state-1");
    const code = callbackUrl.searchParams.get("code");
    expect(code).toMatch(/^pcmcp_code_/);

    const tokenRes = await request(app).post("/mcp/oauth/token").set("Host", host).type("form").send({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource,
    });
    expect(tokenRes.status, JSON.stringify(tokenRes.body)).toBe(200);
    const accessToken = tokenRes.body.access_token as string;

    const connectionCall = await request(app).post("/mcp/paperclip")
      .set("Host", host).set("Authorization", `Bearer ${accessToken}`)
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "paperclip_connection", arguments: {} } });
    expect(connectionCall.status, JSON.stringify(connectionCall.body)).toBe(200);
    const connectionResult = connectionCall.body.result?.structuredContent;
    expect(connectionResult?.manageUrl).toBe(`${CANONICAL_ORIGIN}/assistant-connections`);
    const connectionId = connectionResult?.connectionId as string;
    expect(connectionId).toBeTruthy();

    const revoked = await request(app).delete(`/api/mcp/connections/${connectionId}`)
      .set("Host", host).set("Origin", CANONICAL_ORIGIN).set("x-test-operator", userId);
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(204);
  }, 120_000);

  it("serves the claimed origin on Dot, Grok, and Muse discovery and binding routes", async () => {
    if (!app) throw new Error("Missing app");
    await instanceSettingsService(db).updateExperimental({
      enableOpenAiDot: true,
      enableGrokBot: true,
      enableMuse: true,
      enableNativeRunner: true,
    });
    const host = new URL(CANONICAL_ORIGIN).host;
    const [dotAgent] = await db.insert(agents).values({
      companyId,
      name: "Dot Agent",
      role: "engineer",
      status: "active",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "openai_dot" },
    }).returning();
    const [grokAgent] = await db.insert(agents).values({
      companyId,
      name: "Grok Agent",
      role: "engineer",
      status: "active",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "grok_bot" },
    }).returning();
    const [museAgent] = await db.insert(agents).values({
      companyId,
      name: "Muse Agent",
      role: "engineer",
      status: "active",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "muse" },
    }).returning();

    const dotDiscovery = await request(app).get("/.well-known/oauth-authorization-server/mcp/runner/oauth").set("Host", host);
    expect(dotDiscovery.status, JSON.stringify(dotDiscovery.body)).toBe(200);
    expect(dotDiscovery.body.issuer).toBe(`${CANONICAL_ORIGIN}/mcp/runner/oauth`);

    const dotResource = await request(app).get("/.well-known/oauth-protected-resource/mcp/runner").set("Host", host);
    expect(dotResource.status, JSON.stringify(dotResource.body)).toBe(200);
    expect(dotResource.body.resource).toBe(`${CANONICAL_ORIGIN}/mcp/runner`);

    const dotBinding = await request(app).get(`/api/companies/${companyId}/agents/${dotAgent!.id}/dot-binding`)
      .set("Host", host).set("x-test-operator", userId);
    expect(dotBinding.status, JSON.stringify(dotBinding.body)).toBe(200);
    expect(dotBinding.body.resourceUrl).toBe(`${CANONICAL_ORIGIN}/mcp/runner`);

    const grokBinding = await request(app).get(`/api/companies/${companyId}/agents/${grokAgent!.id}/grok-binding`)
      .set("Host", host).set("x-test-operator", userId);
    expect(grokBinding.status, JSON.stringify(grokBinding.body)).toBe(200);
    expect(grokBinding.body.resourceUrl).toBe(`${CANONICAL_ORIGIN}/mcp/runner`);

    const museDiscovery = await request(app).get("/api/muse/v1/oauth/metadata").set("Host", host);
    expect(museDiscovery.status, JSON.stringify(museDiscovery.body)).toBe(200);
    expect(museDiscovery.body.issuer).toBe(`${CANONICAL_ORIGIN}/api/muse/v1/oauth`);
    expect(museDiscovery.body.resource).toBe(`${CANONICAL_ORIGIN}/api/muse/v1`);

    const museBinding = await request(app).get(`/api/companies/${companyId}/agents/${museAgent!.id}/muse-binding`)
      .set("Host", host).set("x-test-operator", userId);
    expect(museBinding.status, JSON.stringify(museBinding.body)).toBe(200);
    expect(museBinding.body.publicOrigin).toBe(CANONICAL_ORIGIN);
  }, 120_000);
});
