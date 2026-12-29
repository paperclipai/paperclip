import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb, authUsers, companies, companyMemberships, agents, dotAgentBindings, dotMailboxItems, instanceSettings, mcpEventSubscriptions, mcpOauthClientMirrorState, mcpOauthDeviceRequests, mcpOauthGrants, mcpOauthRequests, mcpOauthTokens, plugins } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { createPublicMcpOAuth, publicMcpConfig, hashMcpSecret, DEVICE_GRANT } from "../services/public-mcp/oauth.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  applyCloudRuntimeIdentityAssertion, CLOUD_CONTROL_AUDIENCE, CLOUD_CONTROL_HEADER, CLOUD_CONTROL_JWS_TYPE,
  CLOUD_RUNTIME_IDENTITY_AUDIENCE, CLOUD_RUNTIME_IDENTITY_ISSUER, CLOUD_RUNTIME_IDENTITY_JWS_TYPE,
  initializeCloudRuntimeIdentity, resetCloudControlReplayFenceForTests, resetCloudRuntimeIdentityForTests,
} from "../services/cloud-runtime-identity.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../services/bundled-plugins.js";
import { distributionBundleDigest } from "../services/distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "../services/managed-config.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { registerDbPluginWorkerManager, unregisterDbPluginWorkerManager } from "../services/plugin-worker-registry.js";
import { mcpClientMirrorGeneration } from "../services/public-mcp/client-mirror-contract.js";
import { dotRunnerBroker } from "../services/dot-runner-broker.js";
import { publicMcpManagementRoutes, publicMcpIngressRoutes } from "../routes/public-mcp.js";
import { accessService } from "../services/access.js";
import { grokRoutineService } from "../services/grok-bot/routine.js";

const config = { origin: "https://paperclip.example", resource: "https://paperclip.example/mcp/runner" };
const callback = "https://chatgpt.com/connector_platform_oauth_redirect";
describe("Dot onboarding with an operator-issued pairing capability", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-dot-onboarding-");
    db = createDb(temp.connectionString);
  }, 120000);
  beforeEach(async () => { await instanceSettingsService(db).updateExperimental({ enablePublicMcp: true, enableOpenAiDot: true, enableGrokBot: false, enableNativeRunner: false }); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temp?.cleanup(); });
  async function fixture(authorizationOrigin?: string, lifecycleState: NonNullable<typeof agents.$inferInsert["lifecycleState"]> = "ready",
    provider: "openai_dot" | "grok_bot" = "openai_dot") {
    if (provider === "grok_bot") await instanceSettingsService(db).updateExperimental({ enableGrokBot: true, enableNativeRunner: true });
    const userId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Operator", email: userId + "@example.test", createdAt: new Date(), updatedAt: new Date() });
    const [company] = await db.insert(companies).values({ name: "Dot onboarding", issuePrefix: "DO" + randomBytes(3).toString("hex") }).returning();
    await db.insert(companyMemberships).values({ companyId: company!.id, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" });
    if (provider === "grok_bot") await accessService(db).setPrincipalPermission(company!.id, "user", userId, "agents:create", true, userId);
    const [agent] = await db.insert(agents).values({ companyId: company!.id, name: provider === "grok_bot" ? "Grok Bot" : "Dot",
      adapterType: "paperclip_runner", adapterConfig: { provider, ...(provider === "grok_bot" ? { allowUnmeteredProvider: true } : {}) },
      lifecycleState, status: lifecycleState === "ready" ? "active" : "paused" }).returning();
    const oauth = createPublicMcpOAuth(db, { ...config, ...(authorizationOrigin ? { authorizationOrigin } : {}) });
    const source = randomUUID();
    const client = await oauth.register({ client_name: "Dot", redirect_uris: [callback], grant_types: ["authorization_code", "refresh_token", DEVICE_GRANT] }, source);
    const verifier = randomBytes(32).toString("base64url");
    const input = { client_id: client.client_id, redirect_uri: callback, response_type: "code", resource: config.resource,
      scope: "paperclip:agent offline_access", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" };
    const begin = async (extra = {}) => (await oauth.authorize({ ...input, ...extra }, source)).split("/").at(-1)!;
    const pairing = await dotRunnerBroker(db).createPairing({ companyId: company!.id, agentId: agent!.id, operatorId: userId, provider });
    const id = await begin();
    return { userId, company: company!, agent: agent!, oauth, client, verifier, input, pairing, id, begin };
  }
  function exchange(f: Awaited<ReturnType<typeof fixture>>, consent: { redirectUrl: string }) {
    return f.oauth.token({ grant_type: "authorization_code", client_id: f.client.client_id,
      redirect_uri: callback, resource: config.resource, code: new URL(consent.redirectUrl).searchParams.get("code"), code_verifier: f.verifier });
  }
  async function connect(f: Awaited<ReturnType<typeof fixture>>) {
    return exchange(f, await f.oauth.consentDotPairing(f.id, f.pairing.pairingCode));
  }

  it("requires renewable access for a new Grok pairing through browser consent and the compatibility tool", async () => {
    const f = await fixture(undefined, "ready", "grok_bot");
    const id = await f.begin({ scope: "paperclip:agent" });
    expect(await f.oauth.describeDotPairing(id, f.pairing.pairingCode)).toMatchObject({
      providerKind: "grok_bot", accessDuration: expect.stringContaining("15 minutes"),
    });
    const consentError = await f.oauth.consentDotPairing(id, f.pairing.pairingCode)
      .then(() => null, error => error.code);
    expect(consentError).toBe("invalid_scope");

    const consent = await f.oauth.consent(id, { type: "board", source: "session", userId: f.userId },
      { decision: "approve", companyId: f.company.id, allowWrites: false });
    const short = await exchange(f, consent);
    expect(Boolean(short.refresh_token)).toBe(false);
    const principal = await f.oauth.authenticate(short.access_token);
    await expect(dotRunnerBroker(db).pair(principal, f.pairing.pairingCode)).rejects.toMatchObject({ code: "invalid_scope" });
    expect(await dotRunnerBroker(db).bindingForAgent(f.company.id, f.agent.id)).toMatchObject({ connected: false, status: "pairing" });

    const defaultScope = await f.begin({ scope: undefined });
    const renewable = await connect({ ...f, id: defaultScope });
    expect(Boolean(renewable.refresh_token)).toBe(true);
    expect((await f.oauth.authenticate(renewable.access_token)).actor).toMatchObject({
      type: "agent", companyId: f.company.id, agentId: f.agent.id,
    });
  });

  it.each(["openai_dot", "grok_bot"] as const)("authenticates a warm %s token within three database statements", async (provider) => {
    const f = await fixture(undefined, "ready", provider);
    const tokens = await connect(f);
    await f.oauth.authenticate(tokens.access_token);
    const meter = meterDatabaseStatements(db, temp.connectionString);
    try {
      const before = meter.read();
      meter.startLog();
      await expect(f.oauth.authenticate(tokens.access_token)).resolves.toMatchObject({
        actor: { type: "agent", source: "mcp_oauth", companyId: f.company.id, agentId: f.agent.id },
      });
      const statements = meter.stopLog();
      const after = meter.read();
      expect(after.statements - before.statements).toBeLessThanOrEqual(3);
      expect(after.waits - before.waits).toBeLessThanOrEqual(3);
      expect(statements.filter(statement => !statement.sql.includes('"instance_settings"'))).toHaveLength(2);
    } finally {
      meter.uninstall();
    }
  });

  it("rechecks the bound company and agent on each request", async () => {
    const f = await fixture();
    const tokens = await connect(f);
    const auth = () => f.oauth.authenticate(tokens.access_token);
    const { grant } = await auth();
    const [otherCompany] = await db.insert(companies).values({ name: "Other company", issuePrefix: "DOT-AUTH-OTHER" }).returning();
    await db.insert(companyMemberships).values({
      companyId: otherCompany.id, principalType: "user", principalId: f.userId, membershipRole: "owner", status: "active",
    });
    const [otherAgent] = await db.insert(agents).values({
      companyId: otherCompany.id, name: "Other company Dot", adapterType: "paperclip_runner", adapterConfig: { provider: "openai_dot" },
    }).returning();
    const membership = and(eq(companyMemberships.companyId, f.company.id), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, f.userId));
    const denied = { code: "invalid_token", status: 401 };

    await db.update(companyMemberships).set({ status: "inactive" }).where(membership);
    await expect(auth()).rejects.toMatchObject(denied);
    await db.update(companyMemberships).set({ status: "active", membershipRole: "viewer" }).where(membership);
    await expect(auth()).rejects.toMatchObject(denied);
    await db.update(companyMemberships).set({ membershipRole: null }).where(membership);
    await expect(auth()).resolves.toMatchObject({ actor: { type: "agent", agentId: f.agent.id } });

    await db.update(mcpOauthGrants).set({ agentId: otherAgent.id }).where(eq(mcpOauthGrants.id, grant.id));
    await expect(auth()).rejects.toMatchObject(denied);
    await db.update(mcpOauthGrants).set({ agentId: f.agent.id }).where(eq(mcpOauthGrants.id, grant.id));

    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
    await expect(auth()).resolves.toMatchObject({ actor: { type: "agent", agentId: f.agent.id } });
    for (const status of ["pending_approval", "terminated"]) {
      await db.update(agents).set({ status }).where(eq(agents.id, f.agent.id));
      await expect(auth()).rejects.toMatchObject(denied);
    }
    await db.update(agents).set({ status: "active" }).where(eq(agents.id, f.agent.id));

    await db.update(companies).set({ status: "archived" }).where(eq(companies.id, f.company.id));
    await expect(auth()).rejects.toMatchObject(denied);
    await db.update(companies).set({ status: "active" }).where(eq(companies.id, f.company.id));
    await expect(auth()).resolves.toMatchObject({ actor: { type: "agent", agentId: f.agent.id } });

    await db.update(mcpOauthGrants).set({ agentId: null }).where(eq(mcpOauthGrants.id, grant.id));
    await expect(auth()).resolves.toMatchObject({ actor: { type: "none", source: "mcp_oauth", companyId: f.company.id } });
    await db.update(mcpOauthGrants).set({ scopes: ["offline_access"] }).where(eq(mcpOauthGrants.id, grant.id));
    await expect(auth()).rejects.toMatchObject(denied);
    await db.update(mcpOauthGrants).set({ scopes: grant.scopes, revokedAt: new Date() }).where(eq(mcpOauthGrants.id, grant.id));
    await expect(auth()).rejects.toMatchObject(denied);
  });

  it("continues to issue explicitly time-limited credentials for Dot", async () => {
    const f = await fixture();
    const id = await f.begin({ scope: "paperclip:agent" });
    const short = await connect({ ...f, id });
    expect(short.expires_in).toBe(900);
    expect(Boolean(short.refresh_token)).toBe(false);
    expect((await f.oauth.authenticate(short.access_token)).actor).toMatchObject({ type: "agent", agentId: f.agent.id });
  });

  it("honors a legacy Grok access token until expiry and ignores another grant's live token", async () => {
    const previousKey = process.env.PAPERCLIP_SECRETS_MASTER_KEY;
    process.env.PAPERCLIP_SECRETS_MASTER_KEY = randomBytes(32).toString("base64");
    try {
      const f = await fixture(undefined, "ready", "grok_bot");
      const tokens = await connect(f);
      const principal = await f.oauth.authenticate(tokens.access_token);
      // Model the durable grant and token rows issued before renewable access was required.
      await db.update(mcpOauthGrants).set({ scopes: ["paperclip:agent"] }).where(eq(mcpOauthGrants.id, principal.grant.id));
      await db.delete(mcpOauthTokens).where(and(eq(mcpOauthTokens.grantId, principal.grant.id), eq(mcpOauthTokens.kind, "refresh")));
      const legacy = await f.oauth.authenticate(tokens.access_token);
      const scope = { companyId: f.company.id, agentId: f.agent.id, bindingId: f.pairing.bindingId };
      const deliver = vi.fn(async () => ({ delivery: "accepted" as const, httpStatus: 200 }));
      const routines = grokRoutineService(db, deliver);
      await routines.configure({ ...scope, operatorId: f.userId, expectedRevision: 0, botName: "Synthetic Grok",
        webhookUrl: "https://bot.example.test/routine", webhookKey: "synthetic-key" });
      const verification = await routines.reserve({ ...scope, sourceEventId: randomUUID(), kind: "verify" });
      await routines.send(scope.companyId, scope.agentId, verification.id);
      await routines.acknowledge(legacy, { correlationId: verification.id, bindingId: verification.bindingId,
        bindingGeneration: verification.bindingGeneration, challenge: String(verification.payload.challenge) });
      const broker = dotRunnerBroker(db);
      const ready = () => broker.canStartNewWork(scope.companyId, scope.agentId, scope.bindingId);
      expect(await ready()).toBe(true);

      const unrelated = await exchange(f, await f.oauth.consent(await f.begin({ scope: "paperclip:agent" }),
        { type: "board", source: "session", userId: f.userId },
        { decision: "approve", companyId: scope.companyId, allowWrites: false }));
      await db.update(mcpOauthTokens).set({ expiresAt: new Date(0) }).where(eq(mcpOauthTokens.grantId, principal.grant.id));
      await expect(f.oauth.authenticate(unrelated.access_token)).resolves.toMatchObject({ actor: { type: "none" } });
      await expect(f.oauth.authenticate(tokens.access_token)).rejects.toMatchObject({ code: "invalid_token" });
      expect(await broker.bindingForAgent(scope.companyId, scope.agentId)).toMatchObject({
        connected: false, wakeVerified: false, routine: { verified: false },
      });
      expect(await ready()).toBe(false);
      await expect(routines.reserve({ ...scope, sourceEventId: randomUUID(), kind: "verify" }))
        .rejects.toMatchObject({ code: "access_denied" });
      expect(deliver).toHaveBeenCalledTimes(1);
    } finally {
      if (previousKey === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY;
      else process.env.PAPERCLIP_SECRETS_MASTER_KEY = previousKey;
    }
  });

  it("invalidates setup when a broker pairing is applied or revoked", async () => {
    const f = await fixture(undefined, "verifying");
    const consent = await f.oauth.consent(f.id, { type: "board", source: "session", userId: f.userId },
      { decision: "approve", companyId: f.company.id, allowWrites: false });
    const tokens = await f.oauth.token({ grant_type: "authorization_code", client_id: f.client.client_id,
      redirect_uri: callback, resource: config.resource, code: new URL(consent.redirectUrl).searchParams.get("code"), code_verifier: f.verifier });
    const principal = await f.oauth.authenticate(tokens.access_token);
    const broker = dotRunnerBroker(db);
    await broker.pair(principal, f.pairing.pairingCode);
    const [paired] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
    expect(paired.adapterConfig.dotBindingId).toBe(f.pairing.bindingId);
    expect(paired.lifecycleVersion).toBe(f.agent.lifecycleVersion + 1);
    await expect(broker.pair(principal, f.pairing.pairingCode)).rejects.toThrow("Pairing code expired or was consumed");

    await broker.revoke(f.company.id, f.agent.id, f.userId);
    const [revoked] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
    expect(revoked.adapterConfig).not.toHaveProperty("dotBindingId");
    expect(revoked.lifecycleVersion).toBe(paired.lifecycleVersion + 1);
    await expect(f.oauth.authenticate(tokens.access_token)).rejects.toThrow();
  });
  it.each(["preparing", "verifying"] as const)("allows Dot setup during %s without allowing task access", async (state) => {
    const f = await fixture(undefined, state);
    const tokens = await connect(f);
    const principal = await f.oauth.authenticate(tokens.access_token);
    const broker = dotRunnerBroker(db);
    await db.insert(mcpEventSubscriptions).values({ id: randomUUID(), companyId: f.company.id,
      grantId: principal.grant.id, name: "paperclip.dot.mailbox_updated", bindingId: f.pairing.bindingId,
      arguments: {}, deliveryMaterial: {}, verifiedAt: new Date(), expiresAt: new Date(Date.now() + 60_000) });
    await db.insert(dotMailboxItems).values({ companyId: f.company.id, bindingId: f.pairing.bindingId,
      bindingGeneration: 1, kind: "assignment", sourceEventId: randomUUID(), references: { task: "hidden" } });
    await broker.challenge(f.company.id, f.agent.id);
    const inbox = await broker.mailbox(principal);
    expect(inbox.items.map(item => item.kind)).toEqual(["readiness_challenge"]);
    expect(inbox.nextCursor).toBe(0);
    await expect(broker.confirmChallenge(principal, String(inbox.items[0]!.references.challenge))).resolves.toEqual({
      status: "ready",
      avatarSetupInstructions: expect.stringContaining("paperclip_dot_set_avatar"),
    });
    await broker.challenge(f.company.id, f.agent.id);
    const repeat = (await broker.mailbox(principal)).items.findLast(item => item.kind === "readiness_challenge");
    expect(repeat).toBeDefined();
    await expect(broker.confirmChallenge(principal, String(repeat!.references.challenge))).resolves.toEqual({ status: "ready" });
    expect(await broker.capabilities(principal)).toMatchObject({
      ready: false,
      toolUsageInstructions: expect.stringMatching(/follow_up.*get_task_history/),
    });
    await expect(broker.tasks(principal)).rejects.toThrow("authority");
    await expect(broker.snapshot(f.company.id, f.agent.id, f.pairing.bindingId)).rejects.toThrow("authority");
    await db.update(agents).set({ lifecycleState: "paused" }).where(eq(agents.id, f.agent.id));
    expect((await broker.mailbox(principal)).items).toEqual([]);
    await expect(broker.confirmChallenge(principal, "already-used")).rejects.toThrow("authority");
  });
  it("refreshes a Dot connection after years of inactivity, still rotates and revokes on replay", async () => {
    const f = await fixture();
    const tokens = await connect(f);
    const [stored] = await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.tokenHash, hashMcpSecret(tokens.refresh_token!)));
    expect(stored!.expiresAt).toBeNull();
    const refresh = { grant_type: "refresh_token", client_id: f.client.client_id, resource: config.resource, refresh_token: tokens.refresh_token };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(Date.now() + 2 * 365 * 24 * 60 * 60_000));
      await expect(f.oauth.authenticate(tokens.access_token)).rejects.toThrow();
      const next = await f.oauth.token(refresh);
      expect(next.refresh_token).not.toBe(tokens.refresh_token);
      expect(next.expires_in).toBe(900);
      expect((await f.oauth.authenticate(next.access_token)).actor).toMatchObject({ type: "agent", agentId: f.agent.id });
      const [rotated] = await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.tokenHash, hashMcpSecret(next.refresh_token!)));
      expect(rotated!.expiresAt).toBeNull();
      await expect(f.oauth.token(refresh)).rejects.toThrow();
      await expect(f.oauth.authenticate(next.access_token)).rejects.toThrow();
      expect(await dotRunnerBroker(db).bindingForAgent(f.company.id, f.agent.id)).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it("upgrades valid Dot refresh tokens without reviving expired, used or revoked credentials", async () => {
    const f = await fixture();
    const tokens = await connect(f);
    const grant = (await f.oauth.authenticate(tokens.access_token)).grant;
    const validExpiry = new Date(Date.now() + 30 * 24 * 60 * 60_000);
    await db.update(mcpOauthTokens).set({ expiresAt: validExpiry }).where(eq(mcpOauthTokens.tokenHash, hashMcpSecret(tokens.refresh_token!)));
    const stale = await fixture();
    const staleTokens = await connect(stale);
    const expired = new Date(0);
    await db.update(mcpOauthTokens).set({ expiresAt: expired }).where(eq(mcpOauthTokens.tokenHash, hashMcpSecret(staleTokens.refresh_token!)));
    const personalId = randomUUID();
    const revokedId = randomUUID();
    const usedHash = randomUUID();
    await db.insert(mcpOauthGrants).values([
      { ...grant, id: personalId, purpose: "personal", agentId: null, resource: config.origin + "/mcp/paperclip" },
      { ...grant, id: revokedId, revokedAt: new Date() },
    ]);
    await db.insert(mcpOauthTokens).values([
      { grantId: personalId, tokenHash: randomUUID(), kind: "refresh", expiresAt: validExpiry },
      { grantId: revokedId, tokenHash: randomUUID(), kind: "refresh", expiresAt: validExpiry },
      { grantId: grant.id, tokenHash: usedHash, kind: "refresh", expiresAt: validExpiry, usedAt: new Date() },
    ]);
    const migration = await readFile(new URL("../../../packages/db/src/migrations/0319_heavy_captain_midlands.sql", import.meta.url), "utf8");
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const statement of migration.split("--> statement-breakpoint")) await db.execute(sql.raw(statement));
    }
    const [personal] = await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId, personalId));
    const [revoked] = await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId, revokedId));
    const [used] = await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.tokenHash, usedHash));
    const [staleToken] = await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.tokenHash, hashMcpSecret(staleTokens.refresh_token!)));
    expect(personal!.expiresAt).toEqual(validExpiry);
    expect(revoked!.expiresAt).toEqual(validExpiry);
    expect(used!.expiresAt).toEqual(validExpiry);
    expect(staleToken!.expiresAt).toEqual(expired);
    await expect(stale.oauth.token({ grant_type: "refresh_token", client_id: stale.client.client_id, resource: config.resource, refresh_token: staleTokens.refresh_token })).rejects.toThrow();
    const next = await f.oauth.token({ grant_type: "refresh_token", client_id: f.client.client_id, resource: config.resource, refresh_token: tokens.refresh_token });
    expect((await f.oauth.authenticate(next.access_token)).actor).toMatchObject({ type: "agent", agentId: f.agent.id });
    await f.oauth.revokeToken(next.access_token, f.client.client_id);
    await expect(f.oauth.token({ grant_type: "refresh_token", client_id: f.client.client_id, resource: config.resource, refresh_token: next.refresh_token })).rejects.toThrow();
  });
  it("mints a Dot device through the signed Cloud route only with the current acknowledgment", async () => {
    const f = await fixture();
    const stackId = "dot-mint-stack", instanceId = "dot-mint-instance", kid = "dot-mint-test";
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const jwks = JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "EdDSA" }] });
    const env = { PAPERCLIP_PUBLIC_URL: config.origin, PAPERCLIP_CLOUD_STACK_ID: stackId, PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS: jwks };
    const signed = (typ: string, aud: string, claims: Record<string, unknown>, iat: number, exp: number) => {
      const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ, kid })).toString("base64url");
      const payload = Buffer.from(JSON.stringify({ v: 1, iss: CLOUD_RUNTIME_IDENTITY_ISSUER, aud, sub: stackId, iat, exp, ...claims })).toString("base64url");
      const bytes = `${header}.${payload}`;
      return `${bytes}.${sign(null, Buffer.from(bytes, "ascii"), privateKey).toString("base64url")}`;
    };
    const now = Math.floor(Date.now() / 1_000);
    const receipt = {
      version: 1 as const, instanceId, origin: config.origin, revision: 50, enabled: true,
      frontDoor: "tenant-personal-v1" as const, dotProfile: "hosted-dot-v1" as const,
      deviceStatus: { keyId: "a".repeat(64), generation: "b".repeat(64), count: 0 }, generation: "",
    };
    receipt.generation = mcpClientMirrorGeneration(receipt);
    const mirror = {
      enabled: true, remoteResponsibility: true, revision: receipt.revision, receipt,
      dotDeviceCutover: { version: 1 as const, profile: "hosted-dot-v1" as const, stackId, instanceId, origin: config.origin },
    };
    const app = express();
    app.use(publicMcpIngressRoutes(f.oauth, vi.fn()));
    const form = { client_id: f.client.client_id, resource: config.resource, scope: "paperclip:agent offline_access",
      company_id: f.company.id, expected_instance_id: instanceId };
    const mint = (body: typeof form, signedBody = body, expiresAt = now + 60) => {
      const digest = createHash("sha256").update(JSON.stringify(["mcp-dot-device-mint-v1", signedBody.expected_instance_id,
        signedBody.resource, signedBody.client_id, signedBody.scope, signedBody.company_id])).digest("hex");
      const assertion = signed(CLOUD_CONTROL_JWS_TYPE, CLOUD_CONTROL_AUDIENCE,
        { action: "mcp-device:mint", requestId: `${randomUUID()}.${digest}` }, expiresAt - 60, expiresAt);
      return request(app).post("/mcp/runner/oauth/device_authorization").type("form").set(CLOUD_CONTROL_HEADER, assertion).send(body);
    };
    const devices = () => db.select({ clientId: mcpOauthDeviceRequests.clientId, ingressOwner: mcpOauthDeviceRequests.ingressOwner,
      requestedCompanyId: mcpOauthDeviceRequests.requestedCompanyId, scopes: mcpOauthDeviceRequests.scopes }).from(mcpOauthDeviceRequests)
      .where(eq(mcpOauthDeviceRequests.clientId, f.client.client_id));
    const catalogRoot = await mkdtemp(path.join(tmpdir(), "dot-mint-broker-"));
    const catalogKey = "cloud-mcp-broker";
    const pluginKey = "paperclip.cloud-mcp-broker";
    const pluginId = randomUUID();
    const processToken = Symbol("dot-mint-broker-worker");
    const pluginDir = path.join(catalogRoot, "distribution", catalogKey);
    await mkdir(path.join(pluginDir, "dist"), { recursive: true });
    await writeFile(
      path.join(pluginDir, "package.json"),
      JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
    );
    await writeFile(path.join(pluginDir, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(pluginDir, "dist/worker.js"), "export {};");
    await writeFile(
      path.join(catalogRoot, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [{ key: catalogKey, pluginKey, version: "1.0.0", directory: catalogKey, digest: distributionBundleDigest(pluginDir) }],
      }),
    );
    const workerManager = {
      isRunning: (id: string) => id === pluginId,
      getWorker: (id: string) =>
        id === pluginId
          ? {
              pluginId,
              processToken,
              supportedMethods: ["getMcpBrokerIdentity", "syncMcpClientMirror"],
              manifest: { id: pluginKey, capabilities: ["mcp.broker.provide"] },
            }
          : undefined,
      listRunningWorkers: () => [
        {
          pluginId,
          processToken,
          supportedMethods: ["getMcpBrokerIdentity", "syncMcpClientMirror"],
          manifest: { id: pluginKey, capabilities: ["mcp.broker.provide"] },
        },
      ],
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "getMcpBrokerIdentity") {
          return { configured: true, instanceId, environment: "test" };
        }
        return null;
      }),
    } as unknown as PluginWorkerManager;
    try {
      await db.insert(plugins).values({
        id: pluginId,
        pluginKey,
        packageName: "@paperclipai/test-cloud-mcp-broker",
        version: "1.0.0",
        apiVersion: 1,
        categories: ["connector"],
        manifestJson: {
          id: pluginKey,
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Test Cloud MCP Broker",
          description: "Test MCP broker",
          author: "Tests",
          categories: ["connector"],
          capabilities: ["mcp.broker.provide"],
          entrypoints: { worker: "./dist/worker.js" },
        },
        status: "ready",
      });
      registerDbPluginWorkerManager(db, workerManager);
      await initializeCloudRuntimeIdentity(db, env);
      await applyCloudRuntimeIdentityAssertion({ db, env, compactJws: signed(CLOUD_RUNTIME_IDENTITY_JWS_TYPE,
        CLOUD_RUNTIME_IDENTITY_AUDIENCE, { claimId: randomUUID(), previousOrigin: config.origin, canonicalOrigin: config.origin,
          stackSlug: "paperclip" }, now, now + 60) });
      vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", stackId);
      vi.stubEnv("PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS", jwks);
      vi.stubEnv(BUNDLED_CATALOG_ROOT_ENV_VAR, catalogRoot);
      vi.stubEnv(
        MANAGED_CONFIG_ENV_KEY,
        JSON.stringify({
          v: 1,
          mode: "cloud",
          catalogVersion: "1",
          features: {},
          plugins: { autoInstall: [catalogKey] },
        }),
      );
      await db.insert(mcpOauthClientMirrorState).values({ id: "public", ...mirror })
        .onConflictDoUpdate({ target: mcpOauthClientMirrorState.id, set: mirror });

      const denied = { error: "access_denied", error_description: "Cloud device authorization failed." };
      await mint({ ...form, scope: "paperclip:agent" }, form).expect(401, denied);
      await mint({ ...form, expected_instance_id: "wrong-instance" }).expect(401, denied);
      await mint(form, form, now - 1).expect(401, denied);
      expect(await devices()).toEqual([]);

      const granted = await mint(form).expect(200);
      expect(granted.body).toMatchObject({ device_code: expect.any(String), user_code: expect.any(String), expires_in: 600 });
      const durable = await devices();
      expect(durable).toEqual([{ clientId: form.client_id, ingressOwner: "cloud", requestedCompanyId: form.company_id,
        scopes: ["paperclip:agent", "offline_access"] }]);

      const stale = await mint(form).expect(503);
      expect(stale.body.error).toBe("temporarily_unavailable");
      expect(await devices()).toEqual(durable);
    } finally {
      unregisterDbPluginWorkerManager(db);
      await db.delete(plugins).where(eq(plugins.id, pluginId));
      await db.delete(instanceSettings).where(eq(instanceSettings.singletonKey, "cloud-runtime-identity/v1"));
      await db.update(mcpOauthClientMirrorState).set({ dotDeviceCutover: null, receipt: null })
        .where(eq(mcpOauthClientMirrorState.id, "public"));
      vi.unstubAllEnvs();
      resetCloudControlReplayFenceForTests();
      resetCloudRuntimeIdentityForTests();
      await rm(catalogRoot, { recursive: true, force: true });
    }
  });

  it("pins browser ingress without changing the issuer, resource or token endpoint", async () => {
    const browserOrigin = "https://paperclip-browser.example:10000";
    const f = await fixture(browserOrigin);
    const personal = createPublicMcpOAuth(db, { ...config, authorizationOrigin: browserOrigin, resource: config.origin + "/mcp/paperclip" });
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.actor = { type: "none" }; next(); });
    app.use(publicMcpIngressRoutes(f.oauth, vi.fn()));
    app.use("/api", publicMcpManagementRoutes(personal, f.oauth));
    const metadata = await request(app).get("/.well-known/oauth-authorization-server/mcp/runner/oauth");
    expect(metadata.body).toMatchObject({ issuer: config.origin + "/mcp/runner/oauth",
      authorization_endpoint: browserOrigin + "/mcp/runner/oauth/authorize", token_endpoint: config.origin + "/mcp/runner/oauth/token" });
    const authorization = await request(app).get("/mcp/runner/oauth/authorize").query(f.input);
    expect(authorization.status).toBe(303);
    expect(new URL(authorization.headers.location).origin).toBe(browserOrigin);
    expect(new URL(authorization.headers.location).pathname).toMatch(/^\/dot-connect\/pcmcp_request_[A-Za-z0-9_-]{43}$/);
    const path = `/api/mcp/requests/${f.id}/dot-pairing`;
    expect((await request(app).post(path).set("Origin", "https://other.example").send({ pairingCode: f.pairing.pairingCode })).status).toBe(403);
    const approval = await request(app).post(path).set("Origin", browserOrigin).send({ pairingCode: f.pairing.pairingCode });
    expect(approval.status).toBe(200);
    expect(new URL(approval.body.redirectUrl).searchParams.get("iss")).toBe(config.origin + "/mcp/runner/oauth");
    const device = await f.oauth.deviceAuthorize({ client_id: f.client.client_id, resource: config.resource, scope: "paperclip:agent" }, randomUUID());
    expect(device.verification_uri).toBe(browserOrigin + "/mcp-device");
    const defaultDevice = await f.oauth.deviceAuthorize({ client_id: f.client.client_id, resource: config.resource }, randomUUID());
    expect((await f.oauth.describeDevice(defaultDevice.user_code, { type: "none" })).offlineAccess).toBe(true);
  });
  it("validates a separately configured browser origin", () => {
    expect(publicMcpConfig({ PAPERCLIP_PUBLIC_URL: config.origin, PAPERCLIP_MCP_AUTHORIZATION_ORIGIN: "https://browser.example:10000" }))
      .toMatchObject({ origin: config.origin, resource: config.origin + "/mcp/paperclip", authorizationOrigin: "https://browser.example:10000" });
    for (const invalid of ["http://browser.example", "https://secret@browser.example", "https://browser.example/path", "https://browser.example?next=evil", "https://browser.example#fragment"])
      expect(() => publicMcpConfig({ PAPERCLIP_PUBLIC_URL: config.origin, PAPERCLIP_MCP_AUTHORIZATION_ORIGIN: invalid })).toThrow();
  });
  it.each(["mcp", "dot-mcp"])("connects via %s without a board session, binds the exact agent, and consumes the capability once", async prefix => {
    const f = await fixture();
    const personal = createPublicMcpOAuth(db, { ...config, resource: config.origin + "/mcp/paperclip" });
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.actor = { type: "none" }; next(); });
    app.use("/api", publicMcpManagementRoutes(personal, f.oauth));
    const path = `/api/${prefix}/requests/${f.id}/dot-pairing`;
    expect((await request(app).get(`/api/${prefix}/requests/${f.id}`)).body.agentConnection).toBe(true);
    expect((await request(app).post(path).send({ pairingCode: f.pairing.pairingCode })).status).toBe(403);
    const preview = await request(app).post(path + "/preview").set("Origin", config.origin).send({ pairingCode: f.pairing.pairingCode });
    expect(preview.status).toBe(200);
    expect(preview.body.accessDuration).toBe("Ongoing until revoked. This connection does not expire from inactivity.");
    // An explicit agent-only request gets no refresh token, so the preview must not promise ongoing access.
    const shortLived = await f.begin({ scope: "paperclip:agent" });
    const shortPreview = await request(app).post(`/api/${prefix}/requests/${shortLived}/dot-pairing/preview`).set("Origin", config.origin).send({ pairingCode: f.pairing.pairingCode });
    expect(shortPreview.status).toBe(200);
    expect(shortPreview.body.accessDuration).toBe("15 minutes. This client did not ask for ongoing access, so Paperclip cannot renew it. Reconnect it from the Dot setup prompt.");
    expect(preview.body).toMatchObject({ company: { id: f.company.id, name: f.company.name }, agent: { id: f.agent.id, name: f.agent.name } });
    expect(JSON.stringify(preview.body)).not.toContain(f.pairing.pairingCode);
    expect(await db.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.userId, f.userId))).toHaveLength(0);
    const approval = await request(app).post(path).set("Origin", config.origin).send({ pairingCode: f.pairing.pairingCode });
    expect(approval.status).toBe(200);
    const redirect = new URL(approval.body.redirectUrl);
    expect(redirect.origin + redirect.pathname).toBe(callback);
    const exchange = { grant_type: "authorization_code", client_id: f.client.client_id, redirect_uri: callback, resource: config.resource,
      code: redirect.searchParams.get("code"), code_verifier: f.verifier };
    await expect(f.oauth.token({ ...exchange, code_verifier: "x".repeat(43) })).rejects.toThrow();
    const tokens = await f.oauth.token(exchange);
    const principal = await f.oauth.authenticate(tokens.access_token);
    expect(principal.actor).toMatchObject({ type: "agent", agentId: f.agent.id, companyId: f.company.id });
    expect(principal.grant.scopes).toEqual(["paperclip:agent", "offline_access"]);
    await expect(personal.authenticate(tokens.access_token)).rejects.toThrow();
    expect(await dotRunnerBroker(db).mailbox(principal)).toMatchObject({ bindingId: f.pairing.bindingId });
    const [binding] = await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, f.pairing.bindingId));
    expect(binding).toMatchObject({ status: "connected", pairingCodeHash: null, pairingExpiresAt: null });
    expect((await db.select().from(agents).where(eq(agents.id, f.agent.id)))[0]!.adapterConfig.dotBindingId).toBe(f.pairing.bindingId);
    await expect(f.oauth.consentDotPairing(f.id, f.pairing.pairingCode)).rejects.toThrow();
    await expect(f.oauth.consentDotPairing(await f.begin(), f.pairing.pairingCode)).rejects.toThrow();
  });
  it("does not expose personal assistant requests through the public Dot pairing lane", async () => {
    const f = await fixture();
    const personal = createPublicMcpOAuth(db, { ...config, resource: config.origin + "/mcp/paperclip" });
    const client = await personal.register({ client_name: "Personal", redirect_uris: [callback], grant_types: ["authorization_code"] }, randomUUID());
    const id = (await personal.authorize({ ...f.input, client_id: client.client_id, resource: config.origin + "/mcp/paperclip", scope: "paperclip:read" })).split("/").at(-1)!;
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.actor = { type: "none" }; next(); });
    app.use("/api", publicMcpManagementRoutes(personal, f.oauth));
    expect((await request(app).get(`/api/dot-mcp/requests/${id}`)).status).toBe(404);
    for (const suffix of ["", "/preview"]) {
      expect((await request(app).post(`/api/dot-mcp/requests/${id}/dot-pairing${suffix}`).set("Origin", config.origin).send({ pairingCode: f.pairing.pairingCode })).status).toBe(404);
    }
    expect((await request(app).get(`/api/mcp/requests/${id}`)).status).toBe(200);
  });
  it.each(["expired-code", "expired-request", "revoked", "paused", "viewer", "wrong-company", "dot-disabled"])("rejects %s without creating a grant", async failure => {
    const f = await fixture();
    let id = f.id;
    if (failure === "expired-code") await db.update(dotAgentBindings).set({ pairingExpiresAt: new Date(0) }).where(eq(dotAgentBindings.id, f.pairing.bindingId));
    if (failure === "expired-request") await db.update(mcpOauthRequests).set({ expiresAt: new Date(0) }).where(eq(mcpOauthRequests.id, id));
    if (failure === "revoked") await dotRunnerBroker(db).revoke(f.company.id, f.agent.id, f.userId);
    if (failure === "paused") await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
    if (failure === "viewer") await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(and(eq(companyMemberships.companyId, f.company.id), eq(companyMemberships.principalId, f.userId)));
    if (failure === "wrong-company") id = await f.begin({ company_id: randomUUID() });
    if (failure === "dot-disabled") await instanceSettingsService(db).updateExperimental({ enableOpenAiDot: false });
    await expect(f.oauth.describeDotPairing(id, f.pairing.pairingCode)).rejects.toThrow();
    await expect(f.oauth.consentDotPairing(id, f.pairing.pairingCode)).rejects.toThrow();
    expect(await db.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.userId, f.userId))).toHaveLength(0);
  });
  it("prevents concurrent requests and the personal endpoint from spending the same capability", async () => {
    const f = await fixture();
    const personal = createPublicMcpOAuth(db, { ...config, resource: config.origin + "/mcp/paperclip" });
    await expect(personal.consentDotPairing(f.id, f.pairing.pairingCode)).rejects.toMatchObject({ status: 403 });
    const other = await f.begin();
    const results = await Promise.allSettled([f.oauth.consentDotPairing(f.id, f.pairing.pairingCode), f.oauth.consentDotPairing(other, f.pairing.pairingCode)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(await db.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.userId, f.userId))).toHaveLength(1);
  });
});
