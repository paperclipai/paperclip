import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySecrets, companySecretVersions, grokBotDispatches, grokBotRoutines,
  dotRunnerAssignments, dotRunnerOperations, heartbeatRuns, principalPermissionGrants,
  createDb,
  dotAgentBindings,
  instanceSettings,
  mcpOauthClientMirrorState,
  mcpOauthClients,
  mcpOauthGrants,
  mcpOauthTokens,
  pluginCompanySettings,
  plugins,
  type Db,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { checkGrokHistoryBudget, seedSettledGrokChat } from "../__tests__/helpers/settled-grok-chat.js";
import { meterDatabaseStatements } from "../__tests__/helpers/database-statement-meter.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { deriveLocalEncryptedInstanceSecret } from "../secrets/local-encrypted-provider.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import {
  CLOUD_CONTROL_AUDIENCE,
  CLOUD_CONTROL_JWS_TYPE,
  CLOUD_RUNTIME_IDENTITY_ISSUER,
  verifyCloudControlAssertion,
} from "./cloud-runtime-identity.js";
import * as runtimeIdentity from "./cloud-runtime-identity.js";
import { readIdleGrokBindings } from "./external-bot-authority.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import type { VerifiedIdleCapabilities } from "./idle-incoming-wake-capability.js";
import { readIdleSleepSafety } from "./idle-sleep-safety.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import {
  createMcpBrokerScopedResolver,
  getMcpBrokerCacheEpoch,
  invalidateMcpBrokerIdentityCache,
} from "./mcp-broker-plugin.js";
import { pluginRegistryService } from "./plugin-registry.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import {
  registerDbPluginWorkerManager,
  unregisterDbPluginWorkerManager,
} from "./plugin-worker-registry.js";
import { mcpClientMirrorGeneration } from "./public-mcp/client-mirror-contract.js";
import {
  mcpDeviceStatusGeneration,
  mcpDeviceStatusKeyId,
} from "./public-mcp/device-status-contract.js";
import { authorizeMcpWakeAdmission } from "./public-mcp/wake-admission.js";
import { registerIdleMcpOwners } from "./public-mcp/idle-sleep-proof.js";
import {
  prepareIdleMcpBrokerIdentitySnapshot,
  readIdleMcpWakeProof,
} from "./public-mcp/idle-wake-proof.js";
import {
  mcpRevocationAuthorityId,
  mcpRevocationKeyId,
  type McpRevocationIndexReceipt,
} from "./public-mcp/revocation-index-contract.js";
import { beginIdleTrackedWork } from "./task-admission.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

const MANAGED_CATALOG_KEY = "cloud-mcp-broker";
const MANAGED_PLUGIN_KEY = "paperclip.cloud-mcp-broker";
const ORIGIN = "https://mcp-budget.example.test";
const PERSONAL_RESOURCE = `${ORIGIN}/mcp/paperclip`;
const DOT_RESOURCE = `${ORIGIN}/mcp/runner`;
const STACK_ID = "11111111-1111-4111-8111-111111111111";
const OWNER_ID = "22222222-2222-4222-8222-222222222222";
const INSTANCE_ID = "inst-pg-mcp-plugin";

function makeManifest(pluginKey: string): PaperclipPluginManifestV1 {
  return {
    id: pluginKey,
    apiVersion: 1,
    version: "1.0.0",
    displayName: pluginKey,
    description: "MCP broker Postgres query budget test plugin",
    author: "Tests",
    categories: ["connector"],
    capabilities: ["mcp.broker.provide"],
    entrypoints: { worker: "dist/worker.js" },
  };
}

function makeRevocationReceipt(grantId: string, instanceId: string): McpRevocationIndexReceipt {
  const secret = deriveLocalEncryptedInstanceSecret(
    `mcp-revocation-index:v1:${instanceId}`,
    process.env,
    { readOnly: true },
  );
  const keyId = mcpRevocationKeyId(secret);
  const authorityId = mcpRevocationAuthorityId(grantId, keyId);
  return {
    version: 1,
    authorityId,
    keyId,
    revision: 0,
    generation: createHash("sha256").update(`${authorityId}:0`).digest("hex"),
  };
}

function makeVerifiedMcpCapability(ownerId: string, stackId: string, catalog = false, grok = false): VerifiedIdleCapabilities {
  const pair = generateKeyPairSync("ed25519");
  const kid = randomUUID();
  const issued = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "EdDSA", typ: CLOUD_CONTROL_JWS_TYPE, kid });
  const payload = encode({
    v: 1,
    iss: CLOUD_RUNTIME_IDENTITY_ISSUER,
    aud: CLOUD_CONTROL_AUDIENCE,
    sub: stackId,
    action: "task-drain:read",
    requestId: randomUUID(),
    iat: issued,
    exp: issued + 60,
    idleCapabilities: {
      ...(catalog ? { deadlineCatalog: "domain_deadlines_v1" } : {}),
      incomingWake: {
        version: 1,
        ownerId,
        generation: "a".repeat(64),
        routes: ["mcp-oauth-http-v1"],
        mcpOAuthProof: { version: 1 as const, challenge: "c".repeat(64), ...(grok ? { grokBot: "runner-access-refresh-v1" } : {}) },
      },
    },
  });
  const token = `${header}.${payload}.${sign(null, Buffer.from(`${header}.${payload}`), pair.privateKey).toString("base64url")}`;
  return verifyCloudControlAssertion({
    compactJws: token,
    expectedAction: "task-drain:read",
    env: {
      PAPERCLIP_CLOUD_STACK_ID: stackId,
      PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS: JSON.stringify({
        keys: [
          {
            ...pair.publicKey.export({ format: "jwk" }),
            kid,
            use: "sig",
            alg: "EdDSA",
          },
        ],
      }),
    },
  }).idleCapabilities as VerifiedIdleCapabilities;
}

describeDb("MCP broker O(1) query budget and held-worker idle sleep proof (Postgres)", () => {
  let pg: EmbeddedPostgresTestDatabase;
  let db: Db;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let root: string;
  let clientId: string;

  async function measure<T>(work: () => Promise<T>) {
    const before = meter.read();
    meter.startLog();
    try {
      const result = await work();
      const statements = meter.stopLog();
      const after = meter.read();
      return {
        result,
        statements,
        statementCount: after.statements - before.statements,
        waits: after.waits - before.waits,
      };
    } catch (error) {
      meter.stopLog();
      throw error;
    }
  }

  async function seedPlugin(pluginKey: string): Promise<string> {
    const id = randomUUID();
    await db.insert(plugins).values({
      id,
      pluginKey,
      packageName: `@test/${pluginKey}`,
      version: "1.0.0",
      apiVersion: 1,
      categories: ["connector"],
      manifestJson: makeManifest(pluginKey),
      status: "ready",
    });
    return id;
  }

  async function seedCompanyWithActiveGrant(index: number, instanceId: string, dot = false): Promise<{
    companyId: string;
    grantId: string;
  }> {
    const companyId = randomUUID();
    const userId = `user-${randomUUID()}`;
    const grantId = randomUUID();
    const tokenExpiry = new Date("2099-08-20T00:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: `MCP Budget Co ${index}`,
      issuePrefix: `M${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: `Operator ${index}`,
      email: `${userId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      membershipRole: "owner",
      status: "active",
    });
    const agentId = dot ? randomUUID() : null;
    if (agentId) {
      await db.insert(agents).values({
        id: agentId, companyId, name: "Dot", status: "idle", adapterType: "paperclip_runner",
        adapterConfig: { provider: "openai_dot" },
      });
    }
    await db.insert(mcpOauthGrants).values({
      id: grantId,
      companyId,
      userId,
      clientId,
      agentId,
      resource: dot ? DOT_RESOURCE : PERSONAL_RESOURCE,
      purpose: dot ? "agent" : "personal",
      scopes: dot ? ["paperclip:agent"] : ["paperclip:read"],
      revokedAt: null,
      revocationRevision: 0,
      revocationIndexReceipt: makeRevocationReceipt(grantId, instanceId),
    });
    await db.insert(mcpOauthTokens).values({
      id: randomUUID(),
      grantId,
      tokenHash: createHash("sha256").update(`token-${grantId}`).digest("hex"),
      kind: "access",
      usedAt: null,
      revocationRevision: 0,
      expiresAt: tokenExpiry,
    });
    if (agentId) {
      await db.insert(dotAgentBindings).values({
        companyId, agentId, operatorId: userId, grantId, providerKind: "openai_dot", status: "ready",
      });
    }
    return { companyId, grantId };
  }

  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("paperclip-mcp-broker-budget-");
    db = createDb(pg.connectionString);
    meter = meterDatabaseStatements(db, pg.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "mcp-broker-budget-"));
    const dir = path.join(root, "distribution", MANAGED_CATALOG_KEY);
    await mkdir(path.join(dir, "dist"), { recursive: true });
    await writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({
        version: "1.0.0",
        paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" },
      }),
    );
    await writeFile(path.join(dir, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(dir, "dist/worker.js"), "export {};");
    await writeFile(
      path.join(root, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            key: MANAGED_CATALOG_KEY,
            pluginKey: MANAGED_PLUGIN_KEY,
            version: "1.0.0",
            directory: MANAGED_CATALOG_KEY,
            digest: distributionBundleDigest(dir),
          },
        ],
      }),
    );

    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
    vi.stubEnv(BUNDLED_CATALOG_ROOT_ENV_VAR, root);
    vi.stubEnv(
      MANAGED_CONFIG_ENV_KEY,
      JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: [MANAGED_CATALOG_KEY] },
      }),
    );
    vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", STACK_ID);
    vi.stubEnv("PAPERCLIP_CLOUD_CANONICAL_ORIGIN", ORIGIN);
    vi.stubEnv("PAPERCLIP_CLOUD_STACK_CLAIM_ID", "33333333-3333-4333-8333-333333333333");

    clientId = `client-${randomUUID()}`;
    await db.insert(mcpOauthClients).values({
      id: clientId,
      name: "Budget Test Client",
      redirectUris: ["https://client.example.test/callback"],
    });
  });

  afterEach(async () => {
    unregisterDbPluginWorkerManager(db);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await db.delete(mcpOauthTokens);
    await db.delete(mcpOauthGrants);
    await db.delete(mcpOauthClients);
    await db.delete(mcpOauthClientMirrorState);
    await db.delete(companyMemberships);
    await db.delete(authUsers);
    await db.delete(pluginCompanySettings);
    await db.delete(plugins);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
    await rm(root, { recursive: true, force: true });
  });

  afterAll(async () => {
    meter?.uninstall();
    await db?.$client.end({ timeout: 5 });
    await pg?.cleanup();
  });

  it("keeps statements and waits strictly O(1) across 1 vs 6 companies for createMcpBrokerScopedResolver, prepareIdleMcpBrokerIdentitySnapshot, and readIdleMcpWakeProof on Postgres", async () => {
    const pluginId = await seedPlugin(MANAGED_PLUGIN_KEY);
    const processToken = Symbol("mcp-broker-budget-token");
    const workerManager = {
      isRunning: (id: string) => id === pluginId,
      getWorker: (id: string) =>
        id === pluginId
          ? {
              pluginId: id,
              status: "running",
              processToken,
              supportedMethods: ["getMcpBrokerIdentity", "syncMcpRevocationIndex"],
              manifest: makeManifest(MANAGED_PLUGIN_KEY),
            }
          : undefined,
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "getMcpBrokerIdentity") {
          return { configured: true, instanceId: INSTANCE_ID, environment: "test" };
        }
        throw new Error(`unexpected ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    const first = await seedCompanyWithActiveGrant(1, INSTANCE_ID);
    const proofNow = Date.parse("2099-08-19T00:00:00.000Z");

    // 1-company baseline: createMcpBrokerScopedResolver
    invalidateMcpBrokerIdentityCache(workerManager);
    const scopedOne = await measure(async () => {
      const resolver = await createMcpBrokerScopedResolver(db, {
        method: "syncMcpRevocationIndex",
        workerManager,
      });
      return resolver.resolveClientForCompany(first.companyId);
    });
    expect(scopedOne.result.client?.identity.instanceId).toBe(INSTANCE_ID);
    expect(scopedOne.statementCount).toBe(2);
    expect(scopedOne.waits).toBe(2);

    // 1-company baseline: prepareIdleMcpBrokerIdentitySnapshot + readIdleMcpWakeProof
    invalidateMcpBrokerIdentityCache(workerManager);
    const snapshotOne = await measure(() =>
      prepareIdleMcpBrokerIdentitySnapshot(db, { workerManager }),
    );
    expect(snapshotOne.result?.hasCandidatePlugins).toBe(true);
    expect(snapshotOne.statementCount).toBe(3);
    expect(snapshotOne.waits).toBe(3);

    const wakeOne = await measure(() =>
      readIdleMcpWakeProof(db, {
        brokerOwner: db,
        workerManager,
        brokerIdentitySnapshot: snapshotOne.result,
        stackId: STACK_ID,
        ownerId: OWNER_ID,
        capabilityGeneration: "a".repeat(64),
        challenge: "c".repeat(64),
        personalResource: PERSONAL_RESOURCE,
        dotResource: DOT_RESOURCE,
        personalEnabled: true,
        dotEnabled: false,
        now: proofNow,
      }),
    );
    expect(wakeOne.result.grantIds).toEqual([first.grantId]);
    expect(wakeOne.statementCount).toBe(4);
    expect(wakeOne.waits).toBe(4);

    // Seed 5 more companies (6 total), each with its own active grant + token.
    const seeded = [first];
    for (let i = 2; i <= 6; i += 1) {
      seeded.push(await seedCompanyWithActiveGrant(i, INSTANCE_ID));
    }

    // 6-company measurement: createMcpBrokerScopedResolver -> identical O(1) statements & waits
    invalidateMcpBrokerIdentityCache(workerManager);
    const scopedSix = await measure(async () => {
      const resolver = await createMcpBrokerScopedResolver(db, {
        method: "syncMcpRevocationIndex",
        workerManager,
      });
      return Promise.all(seeded.map((entry) => resolver.resolveClientForCompany(entry.companyId)));
    });
    expect(scopedSix.result).toHaveLength(6);
    expect(scopedSix.result.every((entry) => entry.client?.identity.instanceId === INSTANCE_ID)).toBe(true);
    expect(scopedSix.statementCount).toBe(scopedOne.statementCount);
    expect(scopedSix.waits).toBe(scopedOne.waits);

    // 6-company measurement: prepareIdleMcpBrokerIdentitySnapshot -> identical O(1) statements & waits
    invalidateMcpBrokerIdentityCache(workerManager);
    const snapshotSix = await measure(() =>
      prepareIdleMcpBrokerIdentitySnapshot(db, { workerManager }),
    );
    expect(snapshotSix.result?.resolutionsByCompany.size).toBe(6);
    expect(snapshotSix.statementCount).toBe(snapshotOne.statementCount);
    expect(snapshotSix.waits).toBe(snapshotOne.waits);

    // 6-company measurement: readIdleMcpWakeProof -> identical O(1) statements & waits
    const wakeSix = await measure(() =>
      readIdleMcpWakeProof(db, {
        brokerOwner: db,
        workerManager,
        brokerIdentitySnapshot: snapshotSix.result,
        stackId: STACK_ID,
        ownerId: OWNER_ID,
        capabilityGeneration: "a".repeat(64),
        challenge: "c".repeat(64),
        personalResource: PERSONAL_RESOURCE,
        dotResource: DOT_RESOURCE,
        personalEnabled: true,
        dotEnabled: false,
        now: proofNow,
      }),
    );
    expect(wakeSix.result.grantIds).toEqual(seeded.map((entry) => entry.grantId).sort());
    expect(wakeSix.result.admission.revocationAuthorities).toHaveLength(6);
    expect(wakeSix.statementCount).toBe(wakeOne.statementCount);
    expect(wakeSix.waits).toBe(wakeOne.waits);
    // Confirm plugins and plugin_company_settings are each queried only once even with 6 distinct companies.
    const pluginSelects = wakeSix.statements.filter((s) => s.sql.includes('"plugins"'));
    const companySettingsSelects = wakeSix.statements.filter((s) => s.sql.includes('"plugin_company_settings"'));
    expect(pluginSelects).toHaveLength(1);
    expect(companySettingsSelects).toHaveLength(1);
  });

  async function seedPublishedMirror(now: number, dot = false) {
    vi.spyOn(runtimeIdentity, "getCloudRuntimeIdentity").mockReturnValue({
      stackId: STACK_ID,
      claimId: "33333333-3333-4333-8333-333333333333",
      previousOrigin: ORIGIN,
      canonicalOrigin: ORIGIN,
      stackSlug: "mcp-budget",
      appliedAt: new Date(now - 10_000),
    });
    const deviceStatusKey = deriveLocalEncryptedInstanceSecret(
      `mcp-device-status:v1:${INSTANCE_ID}`,
      process.env,
      { readOnly: true },
    );
    const keyId = mcpDeviceStatusKeyId(deviceStatusKey);
    const mirror = {
      version: 1 as const,
      instanceId: INSTANCE_ID,
      origin: ORIGIN,
      revision: 1,
      enabled: true,
      frontDoor: "tenant-personal-v1" as const,
      ...(dot ? { dotProfile: "hosted-dot-v1" as const } : {}),
      deviceStatus: {
        keyId,
        generation: mcpDeviceStatusGeneration({ instanceId: INSTANCE_ID, origin: ORIGIN, revision: 1, keyId }, []),
        count: 0,
      },
    };
    await db.insert(mcpOauthClientMirrorState).values({
      id: "public",
      enabled: true,
      remoteResponsibility: true,
      revision: 1,
      deviceCutoverStackId: STACK_ID,
      deviceCutoverAt: new Date(now - 10_000),
      receipt: { ...mirror, generation: mcpClientMirrorGeneration(mirror) },
    });
  }

  it.each([
    { mode: "ordinary", scheduled: false, catalog: false },
    { mode: "scheduled v2", scheduled: true, catalog: false },
    { mode: "domain deadlines", scheduled: true, catalog: true },
  ])("requires the local Dot cutover for $mode sleep even with a published mirror", async ({ scheduled, catalog }) => {
    const now = Date.parse("2099-08-19T00:00:00.000Z");
    const capabilities = makeVerifiedMcpCapability(OWNER_ID, STACK_ID, catalog);
    const hold = () => ({
      ownerId: OWNER_ID,
      draining: true,
      startedAt: new Date(now - 1_000),
      expiresAt: new Date(now + 300_000),
      activeRuns: 0,
      pendingWakes: 0,
    });
    const inspect = (collectDiagnostics?: true) => readIdleSleepSafety(
      db, hold, () => now, OWNER_ID, async () => "none", undefined, undefined, scheduled, scheduled,
      { incomingWake: capabilities, deadlineCapability: catalog ? capabilities : undefined, collectDiagnostics },
    );
    const [settings] = await db.select().from(instanceSettings);
    const experimental = { enableOpenAiDot: true };
    await seedCompanyWithActiveGrant(1, INSTANCE_ID, true);
    await seedPublishedMirror(now, true);
    const unregister = registerIdleMcpOwners(db, {
      config: { origin: ORIGIN, resource: PERSONAL_RESOURCE },
      personal: null,
      dot: null,
      clientMirrorInstanceId: INSTANCE_ID,
    });
    try {
      await db.insert(instanceSettings).values({ experimental })
        .onConflictDoUpdate({ target: instanceSettings.singletonKey, set: { experimental } });
      const incomplete = await inspect();
      expect(incomplete.backgroundWork).toBe("present");
      expect(incomplete.mcpWakeAdmission).toBeUndefined();
      const diagnostic = await inspect(true);
      expect(diagnostic.backgroundWork).toBe("present");
      expect(diagnostic.mcpWakeAdmission).toBeUndefined();
      expect(diagnostic.diagnostics?.checks).toContainEqual({
        reason: catalog ? "deadlines.catalog" : "mcp.schedule",
        state: "present",
      });

      await db.update(mcpOauthClientMirrorState).set({
        dotDeviceCutover: { version: 1, profile: "hosted-dot-v1", stackId: STACK_ID, instanceId: INSTANCE_ID, origin: ORIGIN },
      });
      const ready = await inspect();
      expect(ready.backgroundWork).toBe("none");
      expect(ready.mcpWakeAdmission?.lanes).toMatchObject([{ profile: "dot-mcp", tokenKind: "access" }]);
      expect(ready.mcpWakeAdmission?.lanes[0]?.keys).toHaveLength(1);
    } finally {
      unregister();
      if (settings) await db.update(instanceSettings).set({ experimental: settings.experimental });
      else await db.delete(instanceSettings);
    }
  });

  it("bounds Grok receipt reads per assignment and isolates missing receipts across chats", async () => {
    const { companyId } = await seedCompanyWithActiveGrant(1, INSTANCE_ID, true);
    const [binding] = await db.update(dotAgentBindings).set({ providerKind: "grok_bot" })
      .where(eq(dotAgentBindings.companyId, companyId)).returning();
    await checkGrokHistoryBudget(db, binding!);
  });

  it("requires explicit Runner coverage and a quiet verified Grok routine for sleep", async () => {
    const now = Date.parse("2099-08-19T00:00:00.000Z");
    const dt = new Date(now - 1_000);
    const [settings] = await db.select().from(instanceSettings);
    const experimental = { enableGrokBot: true, enableOpenAiDot: true };
    const { companyId, grantId } = await seedCompanyWithActiveGrant(1, INSTANCE_ID, true);
    const [binding] = await db.update(dotAgentBindings).set({ providerKind: "grok_bot", readyAt: dt }).returning();
    const { agentId, id: bindingId } = binding!;
    const adapterConfig = { provider: "grok_bot", externalBindingId: bindingId };
    await db.update(agents).set({ lifecycleState: "ready", adapterConfig });
    const scopes = ["paperclip:agent", "offline_access"];
    await db.update(mcpOauthGrants).set({ scopes }).where(eq(mcpOauthGrants.id, grantId));
    const access = `token-${grantId}`, refresh = `refresh-${grantId}`;
    await db.insert(mcpOauthTokens).values({ grantId, kind: "refresh", expiresAt: null,
      tokenHash: createHash("sha256").update(refresh).digest("hex"), revocationRevision: 0 });
    const secretId = randomUUID(), routineId = randomUUID();
    const unregister = registerIdleMcpOwners(db, {
      config: { origin: ORIGIN, resource: PERSONAL_RESOURCE }, personal: null, dot: null, clientMirrorInstanceId: INSTANCE_ID,
    });
    const inspect = async (grok = true, catalog = true) => {
      const capabilities = makeVerifiedMcpCapability(OWNER_ID, STACK_ID, catalog, grok);
      return readIdleSleepSafety(db, () => ({
        ownerId: OWNER_ID, draining: true, startedAt: dt, expiresAt: new Date(now + 300_000), activeRuns: 0, pendingWakes: 0,
      }), () => now, OWNER_ID, async () => "none", undefined, undefined, true, true,
      { incomingWake: capabilities, deadlineCapability: catalog ? capabilities : undefined, collectDiagnostics: true });
    };
    const held = async (reason?: string, grok = true, catalog = true) => {
      const result = await inspect(grok, catalog);
      if (reason) expect(result.diagnostics?.checks).toContainEqual({ reason, state: "present" });
      expect(result.backgroundWork).toBe("present");
      expect(result.mcpWakeAdmission).toBeUndefined();
      return result;
    };
    const quiet = async () => {
      const result = await inspect();
      expect(result.diagnostics?.checks.filter(check => check.state !== "none")).toEqual([]);
      expect(result.backgroundWork).toBe("none");
      expect(result.mcpWakeAdmission).toBeDefined();
      return result;
    };
    try {
      await db.insert(instanceSettings).values({ experimental })
        .onConflictDoUpdate({ target: instanceSettings.singletonKey, set: { experimental } });
      await seedPublishedMirror(now, true);
      await db.update(mcpOauthClientMirrorState).set({
        dotDeviceCutover: { version: 1, profile: "hosted-dot-v1", stackId: STACK_ID, instanceId: INSTANCE_ID, origin: ORIGIN },
      });
      await db.insert(companySecrets).values({ id: secretId, companyId, key: "GROK_TEST", name: "Test reference" });
      await db.insert(companySecretVersions).values({ secretId, version: 1, material: {}, valueSha256: "a".repeat(64), fingerprintSha256: "b".repeat(64) });
      await db.insert(grokBotRoutines).values({ id: routineId, companyId, agentId, bindingId, bindingGeneration: 1,
        botName: "Test", secretId, secretVersion: 1, verifiedGrantId: grantId, verifiedAt: dt, lastContactAt: dt });
      const dispatch = { companyId, routineId, bindingId, bindingGeneration: 1, grantId, routineRevision: 1,
        payload: {}, expiresAt: new Date(now + 60_000), sentAt: dt, acknowledgedAt: dt, status: "acknowledged" as const };
      await db.insert(grokBotDispatches).values({ ...dispatch, sourceEventId: "verify", kind: "verify" });
      await db.insert(principalPermissionGrants).values({ companyId, principalType: "user",
        principalId: "unrelated", permissionKey: "agents:create" });
      await held("dot_agent_bindings");
      await db.update(principalPermissionGrants).set({ principalId: binding!.operatorId });
      await held("deadlines.catalog", false);
      await held("mcp.schedule", true, false);
      await db.update(instanceSettings).set({ experimental: { ...experimental, enableOpenAiDot: false } });
      await held("deadlines.catalog");
      await db.update(instanceSettings).set({ experimental: { ...experimental, enableClaudeDuet: true } });
      await held("deadlines.catalog");
      await db.update(instanceSettings).set({ experimental });
      await db.update(mcpOauthClientMirrorState).set({ deviceCutoverStackId: randomUUID() });
      await held("deadlines.catalog");
      await db.update(mcpOauthClientMirrorState).set({ deviceCutoverStackId: STACK_ID });
      const operators = await measure(() => readIdleGrokBindings(db, () => {}));
      expect([...operators.result.keys()]).toEqual([grantId]);
      expect([operators.statementCount, operators.waits]).toEqual([1, 1]);
      await db.update(companySecretVersions).set({ revokedAt: dt });
      expect((await readIdleGrokBindings(db, () => {})).size).toBe(0);
      await held("grok_bot_routines");
      await db.update(companySecretVersions).set({ revokedAt: null });
      const ready = await quiet();
      const claim = (token: string, tokenKind: "access" | "refresh", client = clientId) =>
        authorizeMcpWakeAdmission(ready.mcpWakeAdmission!, { stackId: STACK_ID, profile: "dot-mcp", now, token, tokenKind, clientId: client });
      expect(claim(access, "access")).toBeDefined();
      expect(claim(refresh, "refresh")).toBeDefined();
      expect(claim(refresh, "refresh", "other")).toBeUndefined();
      expect(claim(refresh, "access")).toBeUndefined();
      expect(claim("unrelated", "access")).toBeUndefined();
      await db.update(grokBotRoutines).set({ lastContactAt: new Date(now) });
      expect((await quiet()).deadlineProof?.generation).not.toEqual(ready.deadlineProof!.generation);
      await db.update(grokBotRoutines).set({ recoveryRequiredAt: dt, recoveryReason: "work_session" });
      await held("grok_bot_routines");
      await db.update(grokBotRoutines).set({ recoveryRequiredAt: null, recoveryReason: null, verifiedAt: null });
      await held("grok_bot_routines");
      await db.update(grokBotRoutines).set({ verifiedAt: dt });
      await db.update(dotAgentBindings).set({ generation: 2 });
      await held("dot_agent_bindings");
      await db.update(dotAgentBindings).set({ generation: 1 });
      await db.update(mcpOauthGrants).set({ scopes: ["paperclip:agent"] });
      await held("mcp_oauth_grants");
      await db.update(mcpOauthGrants).set({ scopes, revokedAt: dt });
      await held("dot_agent_bindings");
      await db.update(mcpOauthGrants).set({ revokedAt: null, revocationRevision: 1 });
      await db.update(mcpOauthTokens).set({ revocationRevision: 1 });
      await held("mcp_oauth_grants");
      await db.update(mcpOauthGrants).set({ revocationRevision: 0 });
      await held("mcp_oauth_grants");
      await db.update(mcpOauthTokens).set({ revocationRevision: 0 });
      const { runId, assignmentId, operations } = await seedSettledGrokChat(db, companyId, agentId, bindingId, dt);
      await db.insert(grokBotDispatches).values({ ...dispatch, assignmentId, sourceEventId: assignmentId, kind: "mailbox_updated" });
      await quiet();
      const mailbox = eq(grokBotDispatches.assignmentId, assignmentId);
      for (const status of ["prepared", "sending", "accepted", "unknown"] as const) {
        await db.update(grokBotDispatches).set({ status, acknowledgedAt: null }).where(mailbox);
        await held("grok_bot_dispatches");
      }
      await db.update(grokBotDispatches).set({ status: "acknowledged", acknowledgedAt: dt }).where(mailbox);
      for (const op of [operations[0]!, operations[2]!]) {
        const match = eq(dotRunnerOperations.requestId, op.requestId);
        await db.update(dotRunnerOperations).set({ sourceEventId: null }).where(match);
        const checks = (await held()).diagnostics?.checks;
        for (const reason of ["dot_runner_assignments", "dot_runner_operations", "dot_mailbox_items"]) {
          expect(checks).toContainEqual({ reason, state: "present" });
        }
        await db.update(dotRunnerOperations).set({ sourceEventId: op.sourceEventId }).where(match);
      }
      await db.update(dotRunnerOperations).set({ status: "unknown" }).where(eq(dotRunnerOperations.requestId, operations[1]!.requestId));
      await held("dot_runner_operations");
      await db.update(dotRunnerOperations).set({ status: "completed" });
      await db.update(dotRunnerAssignments).set({ status: "accepted", settledAt: null });
      await held();
      await db.update(dotRunnerAssignments).set({ status: "settled", settledAt: dt });
      await db.update(heartbeatRuns).set({ costAccountingPending: true });
      await held("dot_runner_assignments");
      await db.update(heartbeatRuns).set({ costAccountingPending: false });
      const resultJson = { workspaceRestoreFailure: "restore_failed", workspaceRestoreRecovery: {
        schema: "paperclip.workspace-restore-recovery.v1", runId, leaseIds: [],
      } };
      await db.update(heartbeatRuns).set({ resultJson });
      await held("grok_bot_routines");
      await db.update(heartbeatRuns).set({ resultJson: null });
      const recovery = randomUUID();
      await db.insert(heartbeatRuns).values({ id: recovery, companyId, agentId, driverKind: "grok_bot_mcp",
        status: "failed", finishedAt: dt, resultJson });
      await held("grok_bot_routines");
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, recovery));
      const retired = randomUUID();
      await db.insert(dotAgentBindings).values({ id: retired, providerKind: "grok_bot", companyId, agentId,
        operatorId: binding!.operatorId, generation: 2, status: "revoked", revokedAt: dt });
      await db.insert(grokBotRoutines).values({ companyId, agentId, bindingId: retired, bindingGeneration: 1,
        botName: "Retired", secretId, secretVersion: 1, recoveryRequiredAt: dt, recoveryReason: "dispatch" });
      await held("grok_bot_routines");
      await db.delete(dotAgentBindings).where(eq(dotAgentBindings.id, retired));
      const renew = eq(mcpOauthTokens.kind, "refresh");
      await db.update(mcpOauthTokens).set({ usedAt: dt }).where(renew);
      await held("mcp_oauth_grants");
      await db.update(mcpOauthTokens).set({ usedAt: null, expiresAt: new Date(now + 1000) }).where(renew);
      await held("mcp_oauth_grants");
      await db.update(mcpOauthTokens).set({ expiresAt: null }).where(renew);
      await quiet();
      await db.update(mcpOauthTokens).set({ expiresAt: dt }).where(eq(mcpOauthTokens.kind, "access"));
      expect((await quiet()).mcpWakeAdmission!.lanes.map(lane => lane.tokenKind)).toEqual(["refresh"]);
      await db.update(mcpOauthTokens).set({ usedAt: dt }).where(renew);
      await held("mcp_oauth_grants");
      await db.update(mcpOauthTokens).set({ usedAt: null }).where(renew);
      await db.update(heartbeatRuns).set({ status: "cancelled" });
      await db.delete(dotRunnerOperations).where(eq(dotRunnerOperations.requestId, operations[1]!.requestId));
      await db.update(dotRunnerOperations).set({ command: { action: "paperclip_grok_decline_reply" },
        sourceEventId: null, outcome: { status: "declined" } }).where(eq(dotRunnerOperations.requestId, operations[2]!.requestId));
      await held("dot_runner_assignments");
      await db.delete(dotRunnerOperations).where(eq(dotRunnerOperations.assignmentId, assignmentId));
      await db.update(dotRunnerAssignments).set({ status: "fenced", acceptedAt: null, settledAt: null });
      await db.update(grokBotDispatches).set({ status: "rejected", acknowledgedAt: null, httpStatus: 429 }).where(mailbox);
      await held("dot_runner_assignments");
      await db.update(grokBotDispatches).set({ status: "cancelled", httpStatus: null }).where(mailbox);
      await held("grok_bot_dispatches");
    } finally {
      unregister();
      await db.delete(principalPermissionGrants);
      await db.delete(grokBotRoutines);
      await db.delete(companySecrets);
      if (settings) await db.update(instanceSettings).set({ experimental: settings.experimental });
      else await db.delete(instanceSettings);
    }
  });

  it("refreshes expired 60s plugin identities before holding workers for idle sleep so held workers do not block sleep, and fails closed on stale or invalidated snapshots", async () => {
    const pluginId = await seedPlugin(MANAGED_PLUGIN_KEY);
    const seeded = await seedCompanyWithActiveGrant(1, INSTANCE_ID);
    const baseNow = Date.parse("2099-08-19T00:00:00.000Z");
    let currentNow = baseNow;
    let processToken = Symbol("held-worker-token-v1");
    let heldForIdleSleep = false;
    let rpcCallsWhileHeld = 0;
    let totalIdentityRpcs = 0;

    await seedPublishedMirror(baseNow);

    // Real-style worker manager: tracks idle work like plugin-worker-manager.ts
    // and rejects any RPC once held for idle sleep.
    const workerManager = {
      isRunning: (id: string) => id === pluginId,
      getWorker: (id: string) =>
        id === pluginId
          ? {
              pluginId: id,
              status: "running",
              processToken,
              supportedMethods: ["getMcpBrokerIdentity", "syncMcpRevocationIndex", "prepareIdleSleep"],
              manifest: makeManifest(MANAGED_PLUGIN_KEY),
            }
          : undefined,
      call: vi.fn(async (_id: string, method: string) => {
        if (heldForIdleSleep) {
          rpcCallsWhileHeld += 1;
          throw new Error("Plugin is held for idle sleep");
        }
        const finishIdle = beginIdleTrackedWork();
        try {
          if (method === "getMcpBrokerIdentity") {
            totalIdentityRpcs += 1;
            return { configured: true, instanceId: INSTANCE_ID, environment: "test" };
          }
          throw new Error(`unexpected ${method}`);
        } finally {
          finishIdle();
        }
      }),
    } as unknown as PluginWorkerManager;

    registerDbPluginWorkerManager(db, workerManager);
    const unregisterOwners = registerIdleMcpOwners(db, {
      config: {
        origin: ORIGIN,
        resource: PERSONAL_RESOURCE,
      } as never,
      personal: {
        reconciliationSnapshot: () => ({ revision: "rev-1", reconciled: true }),
        createIdleDestinationInspector: () => async () => true,
      } as never,
      dot: null,
      clientMirrorInstanceId: () => INSTANCE_ID,
    });

    try {
      // 1. Warm the identity cache at t = baseNow.
      const warmup = await createMcpBrokerScopedResolver(db, {
        method: "syncMcpRevocationIndex",
        workerManager,
        now: () => new Date(currentNow),
      });
      expect((await warmup.resolveClientForCompany(seeded.companyId)).client?.identity.instanceId).toBe(INSTANCE_ID);
      expect(totalIdentityRpcs).toBe(1);

      // 2. Advance past the 60s identity cache TTL.
      currentNow = baseNow + 65_000;

      // 3. Prove that calling readIdleMcpWakeProof WITHOUT a pre-hold snapshot fails closed once held.
      heldForIdleSleep = true;
      await expect(
        readIdleMcpWakeProof(db, {
          brokerOwner: db,
          workerManager,
          stackId: STACK_ID,
          ownerId: OWNER_ID,
          capabilityGeneration: "a".repeat(64),
          challenge: "c".repeat(64),
          personalResource: PERSONAL_RESOURCE,
          dotResource: DOT_RESOURCE,
          personalEnabled: true,
          dotEnabled: false,
          now: currentNow,
        }),
      ).rejects.toThrow("MCP revocation key rotation is incomplete");
      expect(rpcCallsWhileHeld).toBe(1);

      // 4. Release hold, advance past the 15s failure cache TTL, and run full readIdleSleepSafety!
      //    readIdleSleepSafety must refresh expired identities BEFORE inspectPlugins holds workers,
      //    then perform zero worker RPCs while workers are held, and authorize idle sleep ("none").
      heldForIdleSleep = false;
      rpcCallsWhileHeld = 0;
      currentNow += 20_000;
      const rpcsBeforeSleepSafety = totalIdentityRpcs;

      const capabilities = makeVerifiedMcpCapability(OWNER_ID, STACK_ID);
      const drainHold = () => ({
        ownerId: OWNER_ID,
        draining: true,
        startedAt: new Date(currentNow - 1_000),
        expiresAt: new Date(currentNow + 300_000),
        activeRuns: 0,
        pendingWakes: 0,
      });

      const safety = await readIdleSleepSafety(
        db,
        drainHold,
        () => currentNow,
        OWNER_ID,
        async () => "none",
        async () => {
          // Hold the worker just like PluginWorkerManager.inspectIdleSleep does.
          heldForIdleSleep = true;
          return {
            backgroundWork: "none",
            pluginIds: [pluginId],
          };
        },
        undefined,
        false,
        false,
        { incomingWake: capabilities },
      );

      expect(safety.backgroundWork).toBe("none");
      expect(safety.version).toBe(3);
      expect(safety.mcpWakeAdmission?.revocationAuthorities).toHaveLength(1);
      expect(totalIdentityRpcs).toBe(rpcsBeforeSleepSafety + 1);
      expect(rpcCallsWhileHeld).toBe(0);

      // 5. Fail-closed check: invalidating the broker cache epoch after pre-hold snapshot capture
      //    must reject readIdleMcpWakeProof cleanly rather than allowing stale sleep.
      heldForIdleSleep = false;
      const preHoldSnapshot = await prepareIdleMcpBrokerIdentitySnapshot(db, {
        workerManager,
        now: () => new Date(currentNow),
      });
      expect(preHoldSnapshot).toBeDefined();
      heldForIdleSleep = true;
      invalidateMcpBrokerIdentityCache(workerManager);
      await expect(
        readIdleMcpWakeProof(db, {
          brokerOwner: db,
          workerManager,
          brokerIdentitySnapshot: preHoldSnapshot,
          stackId: STACK_ID,
          ownerId: OWNER_ID,
          capabilityGeneration: "a".repeat(64),
          challenge: "c".repeat(64),
          personalResource: PERSONAL_RESOURCE,
          dotResource: DOT_RESOURCE,
          personalEnabled: true,
          dotEnabled: false,
          now: currentNow,
        }),
      ).rejects.toThrow("MCP revocation key rotation is incomplete");
      expect(rpcCallsWhileHeld).toBe(0);

      // 6. Fail-closed check: worker restart (processToken change) after pre-hold snapshot capture
      //    must also reject cleanly without calling the held worker.
      heldForIdleSleep = false;
      const preRestartSnapshot = await prepareIdleMcpBrokerIdentitySnapshot(db, {
        workerManager,
        now: () => new Date(currentNow),
      });
      heldForIdleSleep = true;
      processToken = Symbol("held-worker-token-v2");
      await expect(
        readIdleMcpWakeProof(db, {
          brokerOwner: db,
          workerManager,
          brokerIdentitySnapshot: preRestartSnapshot,
          stackId: STACK_ID,
          ownerId: OWNER_ID,
          capabilityGeneration: "a".repeat(64),
          challenge: "c".repeat(64),
          personalResource: PERSONAL_RESOURCE,
          dotResource: DOT_RESOURCE,
          personalEnabled: true,
          dotEnabled: false,
          now: currentNow,
        }),
      ).rejects.toThrow("MCP revocation key rotation is incomplete");
      expect(rpcCallsWhileHeld).toBe(0);

      // 7. Fail-closed check: disabling the plugin for a company in Postgres after pre-hold
      //    snapshot capture (even without an in-process cache invalidation) must reject
      //    readIdleMcpWakeProof cleanly rather than allowing stale sleep.
      heldForIdleSleep = false;
      const preDisableSnapshot = await prepareIdleMcpBrokerIdentitySnapshot(db, {
        workerManager,
        now: () => new Date(currentNow),
      });
      heldForIdleSleep = true;
      await db.insert(pluginCompanySettings).values({
        pluginId,
        companyId: seeded.companyId,
        enabled: false,
        settingsJson: {},
      });
      await expect(
        readIdleMcpWakeProof(db, {
          brokerOwner: db,
          workerManager,
          brokerIdentitySnapshot: preDisableSnapshot,
          stackId: STACK_ID,
          ownerId: OWNER_ID,
          capabilityGeneration: "a".repeat(64),
          challenge: "c".repeat(64),
          personalResource: PERSONAL_RESOURCE,
          dotResource: DOT_RESOURCE,
          personalEnabled: true,
          dotEnabled: false,
          now: currentNow,
        }),
      ).rejects.toThrow("MCP revocation key rotation is incomplete");
      expect(rpcCallsWhileHeld).toBe(0);

      // 8. Re-enabling via pluginRegistryService.upsertCompanySettings must immediately
      //    bump the MCP broker identity cache epoch so in-flight authorities invalidate.
      const epochBeforeToggle = getMcpBrokerCacheEpoch(workerManager);
      await pluginRegistryService(db).upsertCompanySettings(pluginId, seeded.companyId, {
        enabled: true,
        settingsJson: {},
      });
      expect(getMcpBrokerCacheEpoch(workerManager)).toBeGreaterThan(epochBeforeToggle);
    } finally {
      unregisterOwners();
    }
  });
});
