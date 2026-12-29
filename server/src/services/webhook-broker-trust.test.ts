import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatEndpoints,
  chatSlackRegistrations,
  companies,
  connectionGrants,
  pluginCompanySettings,
  pluginConfig,
  plugins,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import { pluginOAuthBrokerId } from "./oauth-broker-plugin.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { registerDbPluginWorkerManager } from "./plugin-worker-registry.js";
import type { CredentialMutationLeaseGuard } from "./chat-credential-mutation-lease.js";
import type { InternalSetupState } from "./chat-channels/runtime-types.js";
import {
  createSlackCloudEnrollment,
  stageSlackCloudEnrollmentIntent,
} from "./chat-channels/slack/cloud-enrollment.js";
import { createPhotonConnectorAccess } from "./chat-channels/imessage-photon/external-runtime.js";
import { createSlackFormConnectorAccess } from "./chat-channels/slack/form-owner.js";
import { createGitHubGrantContinuity } from "./tool-access/github-grant-continuity.js";
import {
  computeWebhookBrokerEventDigest,
  verifyPluginLeasedEventAuthenticity,
  WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY,
  WEBHOOK_BROKER_EVENT_JWS_AUDIENCE,
  WEBHOOK_BROKER_EVENT_JWS_TYPE,
  WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY,
} from "./webhook-broker-event-auth.js";
import {
  createWebhookBrokerConnectorFromPlugin,
  isOperatorTrustedWebhookBrokerPlugin,
  normalizeWebhookBrokerError,
} from "./webhook-broker-plugin.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const ENDPOINT_A = "33333333-3333-4333-8333-333333333333";
const CONNECTION_A = "44444444-4444-4444-8444-444444444444";
const MANAGED_CATALOG_KEY = "cloud-webhook-broker";
const MANAGED_PLUGIN_KEY = "paperclip.cloud-webhook-broker";
const THIRD_PARTY_PLUGIN_KEY = "acme.untrusted-webhook-broker";

function makeManifest(id: string): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version: "1.0.0",
    displayName: id,
    description: "Webhook broker trust test plugin",
    author: "Tests",
    categories: ["connector"],
    capabilities: ["webhooks.broker.provide"],
    webhookBroker: { channels: ["slack-events", "slack-forms", "github-app", "photon-receiver"] },
    entrypoints: { worker: "dist/worker.js" },
  };
}

function jsonValues(value: unknown): unknown[] {
  if (typeof value === "string") {
    try { return [JSON.parse(value)]; } catch { return []; }
  }
  if (!value || typeof value !== "object") return [];
  const chunks = Reflect.get(value, "queryChunks");
  return Array.isArray(chunks) ? chunks.flatMap(jsonValues) : [];
}

function createWorkerManager(
  runningIds: string[],
  callImpl: (pluginId: string, method: string, params: unknown) => Promise<unknown>,
): PluginWorkerManager {
  const running = new Set(runningIds);
  const token = Symbol("worker");
  return {
    isRunning: (id: string) => running.has(id),
    getWorker: (id: string) =>
      running.has(id)
        ? ({ pluginId: id, status: "running", processToken: token } as ReturnType<PluginWorkerManager["getWorker"]>)
        : undefined,
    call: vi.fn((id: string, method: string, params: unknown) => callImpl(id, method, params)) as PluginWorkerManager["call"],
  } as unknown as PluginWorkerManager;
}

describe("webhook broker operator-trust gate, tx staging, and strict JWKS auth", () => {
  let root: string;

  async function writeManagedDistributionPlugin(key: string, pluginKey: string) {
    const directory = path.join(root, "distribution", key);
    await mkdir(path.join(directory, "dist"), { recursive: true });
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
    );
    await writeFile(path.join(directory, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(directory, "dist/worker.js"), "export {};");
    await writeFile(
      path.join(root, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            key,
            pluginKey,
            version: "1.0.0",
            directory: key,
            digest: distributionBundleDigest(directory),
          },
        ],
      }),
    );
  }

  function managedEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: [MANAGED_CATALOG_KEY] },
      }),
      ...extra,
    };
  }

  function createSlackFixture(state: {
    pluginRows: Array<{ id: string; pluginKey: string; status: string; manifestJson: PaperclipPluginManifestV1 }>;
    configs?: Array<{ pluginId: string; companyId: string }>;
    initialIntent?: InternalSetupState["slackCloudIntent"];
  }) {
    const endpoint = {
      id: ENDPOINT_A,
      companyId: COMPANY_A,
      connectionId: CONNECTION_A,
      publicId: "p".repeat(43),
      provider: "slack",
      status: "active",
      providerAccountId: "TTEST",
      setup: {
        runtimeGeneration: 1,
        ...(state.initialIntent ? { slackCloudIntent: state.initialIntent } : {}),
      } as InternalSetupState,
    };
    const connection = { status: "active", enabled: true };

    const makeQueryable = (): Db => {
      const update = vi.fn((_table: object) => ({
        set: (values: { setup?: unknown }) => ({
          where: () => {
            const write = () => {
              const priorIntent = endpoint.setup.slackCloudIntent;
              for (const value of jsonValues(values.setup)) {
                if (value && typeof value === "object" && "active" in value && "id" in value) {
                  endpoint.setup.slackCloudIntent = value as NonNullable<InternalSetupState["slackCloudIntent"]>;
                } else if (value && typeof value === "object" && "bindingId" in value) {
                  delete endpoint.setup.slackCloudIntent;
                  delete endpoint.setup.slackCloudRetiredGeneration;
                  endpoint.setup.slackCloudEvents = value as NonNullable<InternalSetupState["slackCloudEvents"]>;
                  endpoint.setup.slackCloudInstanceId = priorIntent!.instanceId;
                  endpoint.setup.slackCloudSubject = priorIntent!.subject;
                }
              }
              return [{ id: endpoint.id }];
            };
            return {
              then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(write()).then(resolve),
              returning: async () => write(),
            };
          },
        }),
      }));
      const select = () => {
        let table: unknown;
        let joined = false;
        const rows = () => {
          if (table === plugins) return state.pluginRows.filter((p) => p.status === "ready");
          if (table === pluginCompanySettings) return [];
          if (table === pluginConfig) return state.configs ?? [];
          if (table === chatSlackRegistrations) return [{ appId: "ATEST" }];
          if (joined) return [{ endpoint: structuredClone(endpoint), connection: structuredClone(connection) }];
          if (table === chatEndpoints) return [structuredClone(endpoint)];
          return [];
        };
        const query = {
          from: (t: unknown) => { table = t; return query; },
          innerJoin: () => { joined = true; return query; },
          where: () => query,
          orderBy: async () => rows(),
          limit: async () => rows(),
          then: (resolve: (r: unknown[]) => unknown) => Promise.resolve(rows()).then(resolve),
        };
        return query;
      };
      return {
        select,
        update,
        // Deliberately pass a brand-new `tx` object (distinct from root `db`) to mirror Drizzle transactions!
        transaction: async (work: (tx: unknown) => Promise<unknown>) => work(makeQueryable()),
      } as unknown as Db;
    };

    const db = makeQueryable();
    return { db, endpoint };
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "webhook-broker-trust-"));
    await writeManagedDistributionPlugin(MANAGED_CATALOG_KEY, MANAGED_PLUGIN_KEY);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("never exposes signingSecret, botToken, or webhookSecret to non-managed third-party broker plugins", async () => {
    const rpcCalls: Array<{ pluginId: string; method: string; params: unknown }> = [];
    const workerManager = createWorkerManager(["plug-third-party"], async (pluginId, method, params) => {
      rpcCalls.push({ pluginId, method, params });
      return { instanceId: "inst_untrusted", environment: "test", available: true };
    });

    const thirdPartyRow = {
      id: "plug-third-party",
      pluginKey: THIRD_PARTY_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(THIRD_PARTY_PLUGIN_KEY),
    };
    const { db, endpoint } = createSlackFixture({
      pluginRows: [thirdPartyRow],
      configs: [{ pluginId: "plug-third-party", companyId: COMPANY_A }],
      initialIntent: {
        version: 1,
        id: "intent-1",
        subject: "user-1",
        instanceId: "inst_untrusted",
        companyId: COMPANY_A,
        endpointId: ENDPOINT_A,
        publicId: "p".repeat(43),
        connectionId: CONNECTION_A,
        runtimeGeneration: 1,
        active: true,
        appId: "ATEST",
        teamId: "TTEST",
        attempts: 0,
        nextAttemptAt: new Date().toISOString(),
      },
    });

    const emptyEnv: NodeJS.ProcessEnv = {};
    expect(isOperatorTrustedWebhookBrokerPlugin(THIRD_PARTY_PLUGIN_KEY, emptyEnv)).toBe(false);
    expect(isOperatorTrustedWebhookBrokerPlugin(MANAGED_PLUGIN_KEY, managedEnv())).toBe(true);

    // 1. createSlackCloudEnrollment skips untrusted third-party plugin and never sends signingSecret
    const resolveCredentials = vi.fn(async () => ({ signingSecret: "slack_top_secret" }));
    const lease = { assertOwned: vi.fn(async () => {}) } as unknown as CredentialMutationLeaseGuard;
    const runEnrollment = createSlackCloudEnrollment(db, {
      resolveCredentials,
      runtimeGeneration: (s) => Number(s.runtimeGeneration),
      workerManager,
      env: emptyEnv,
    });
    await runEnrollment(ENDPOINT_A, undefined, lease);
    expect(resolveCredentials).not.toHaveBeenCalled();
    expect(rpcCalls).toEqual([]);
    expect(endpoint.setup.slackCloudEvents).toBeUndefined();

    // 2. createSlackFormConnectorAccess skips untrusted third-party plugin and never sends botToken
    const slackForms = createSlackFormConnectorAccess(db, { workerManager, env: emptyEnv });
    expect(await slackForms.identity(COMPANY_A)).toBeNull();
    await expect(
      slackForms.protocol({
        subject: "user-1",
        companyId: COMPANY_A,
        operation: { kind: "enroll", botToken: "xoxb-top-secret" },
      }),
    ).rejects.toMatchObject({ code: "form_connector_unavailable" });
    expect(rpcCalls).toEqual([]);

    // 3. Defense-in-depth directly on WebhookBrokerConnector refuses secret fields on non-managed plugins
    const directUntrusted = createWebhookBrokerConnectorFromPlugin({
      pluginId: "plug-third-party",
      pluginKey: THIRD_PARTY_PLUGIN_KEY,
      manifest: makeManifest(THIRD_PARTY_PLUGIN_KEY),
      workerManager,
      processToken: Symbol("untrusted"),
      managed: false,
    });
    await expect(
      directUntrusted.slackEventEnrollment({
        subject: "user-1",
        companyId: COMPANY_A,
        enrollment: { active: true, signingSecret: "slack_top_secret" },
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CONFIG_INVALID", status: 403 });
    await expect(
      directUntrusted.slackFormOperation({
        subject: "user-1",
        companyId: COMPANY_A,
        operation: { kind: "enroll", botToken: "xoxb-top-secret" },
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CONFIG_INVALID", status: 403 });
    await expect(
      directUntrusted.githubApp({
        subject: "user-1",
        companyId: COMPANY_A,
        binding: { webhookSecret: "whsec_top_secret" },
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CONFIG_INVALID", status: 403 });
    await expect(
      directUntrusted.setWebhookBinding({
        subject: "user-1",
        companyId: COMPANY_A,
        id: "grant-1_101",
        installationId: "101",
        connectionId: CONNECTION_A,
        grantId: "grant-1",
        active: true,
        accessToken: "gho_top_secret_oauth_token",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CONFIG_INVALID", status: 403 });
    await expect(
      directUntrusted.photonReceiverOperation({
        subject: "user-1",
        companyId: COMPANY_A,
        operation: {
          kind: "enroll",
          enrollment: {
            companyId: COMPANY_A,
            endpointId: ENDPOINT_A,
            projectSecret: "photon_top_secret_key",
          },
        },
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CONFIG_INVALID", status: 403 });
    expect(rpcCalls).toEqual([]);
  });

  it("blocks non-operator-trusted plugins in createPhotonConnectorAccess and syncGitHubGrantBindings so projectSecret and accessToken never leak", async () => {
    const rpcCalls: Array<{ pluginId: string; method: string; params: unknown }> = [];
    const workerManager = createWorkerManager(["plug-third-party"], async (pluginId, method, params) => {
      rpcCalls.push({ pluginId, method, params });
      return { instanceId: "inst_untrusted", environment: "test", available: true };
    });

    const thirdPartyRow = {
      id: "plug-third-party",
      pluginKey: THIRD_PARTY_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(THIRD_PARTY_PLUGIN_KEY),
    };
    const emptyEnv: NodeJS.ProcessEnv = {};

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) return { where: () => ({ orderBy: async () => [thirdPartyRow] }) };
          if (table === pluginCompanySettings) return { where: async () => [] };
          if (table === pluginConfig) return { where: async () => [{ pluginId: "plug-third-party", companyId: COMPANY_A }] };
          if (table === companies) return { where: () => ({ for: () => ({ limit: async () => [{ status: "active" }] }) }) };
          if (table === connectionGrants) return { where: () => ({ for: () => ({ limit: async () => [] }) }) };
          if (table === toolConnections) return { where: () => ({ for: () => ({ limit: async () => [] }) }) };
          return { where: async () => [] };
        },
      }),
      transaction: async (work: (tx: unknown) => Promise<unknown>) => work(db),
    } as unknown as Db;
    registerDbPluginWorkerManager(db, workerManager);

    // 1. Photon connector access refuses untrusted third-party plugin (returns undefined with no legacy env)
    const photonAccess = createPhotonConnectorAccess(db, { workerManager, env: emptyEnv });
    expect(await photonAccess(COMPANY_A)).toBeUndefined();
    expect(await photonAccess()).toBeUndefined();
    expect(rpcCalls).toEqual([]);

    // 2. GitHub grant continuity binding sync refuses untrusted third-party plugin (never sends accessToken)
    const continuity = createGitHubGrantContinuity(db, {
      now: () => new Date("2099-06-01T00:00:00.000Z"),
      currentCloudConnector: () => null,
      refreshOAuthGrantCredentials: vi.fn() as never,
      resolveOAuthGrantSecret: vi.fn(async () => ({ value: "gho_never_leak_token" })) as never,
    });
    const fakeConnection = {
      id: CONNECTION_A,
      companyId: COMPANY_A,
      status: "active",
      enabled: true,
      config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } },
    } as unknown as typeof toolConnections.$inferSelect;
    const fakeGrant = {
      id: "grant-1",
      companyId: COMPANY_A,
      connectionId: CONNECTION_A,
      kind: "user",
      subjectUserId: "user-1",
      subjectAgentId: null,
      status: "active",
      credentialSecretRefs: [{ configPath: "oauth.access_token", secretId: "sec-1" }],
      providerTenant: {
        github: {
          installationIds: ["101"],
          bindingSync: { id: "sync-1", removeInstallationIds: [] },
        },
      },
    } as unknown as typeof connectionGrants.$inferSelect;

    await expect(
      continuity.syncGitHubGrantBindings(fakeConnection, fakeGrant, undefined, "gho_never_leak_token"),
    ).rejects.toThrow("GitHub webhook delivery is not configured");
    expect(rpcCalls).toEqual([]);
  });

  it("allows an operator-managed broker plugin to stage inside db.transaction(tx) with no legacy env vars and complete Slack enrollment", async () => {
    const env = managedEnv();
    const receivedSecrets: string[] = [];
    const workerManager = createWorkerManager(["plug-managed"], async (_id, method, params) => {
      if (method !== "runChannelBrokerOperation") throw new Error(`unexpected ${method}`);
      const p = params as { operation: Record<string, unknown> };
      if (p.operation.kind === "identity") return { instanceId: "inst_cloud_managed", environment: "staging" };
      if (p.operation.kind === "availability") return { available: true };
      if (p.operation.kind === "enrollment") {
        const enrollment = p.operation.enrollment as Record<string, unknown>;
        receivedSecrets.push(String(enrollment.signingSecret));
        const { active: _active, signingSecret: _secret, ...identity } = enrollment;
        return {
          version: 1,
          instanceId: "inst_cloud_managed",
          ...identity,
          bindingId: `slack-event:${"a".repeat(64)}`,
        };
      }
      throw new Error(`unexpected op ${String(p.operation.kind)}`);
    });

    const { db, endpoint } = createSlackFixture({
      pluginRows: [{ id: "plug-managed", pluginKey: MANAGED_PLUGIN_KEY, status: "ready", manifestJson: makeManifest(MANAGED_PLUGIN_KEY) }],
    });
    // Register on root db ONLY — transaction yields a brand-new `tx` object!
    registerDbPluginWorkerManager(db, workerManager);

    // Clear all legacy connector env vars to prove plugin-only tx staging works
    for (const key of ["BASE_URL", "INSTANCE_ID", "SIGN_PRIVATE_KEY", "SEAL_PRIVATE_KEY", "ENVIRONMENT"]) {
      vi.stubEnv(`PAPERCLIP_CLOUD_CONNECTOR_${key}`, "");
    }

    // Stage inside db.transaction(tx => ...) without legacy env vars
    await db.transaction(async (tx) => {
      await stageSlackCloudEnrollmentIntent(tx as unknown as Db, ENDPOINT_A, "user-operator", { env });
    });

    expect(endpoint.setup.slackCloudIntent).toMatchObject({
      instanceId: "inst_cloud_managed",
      companyId: COMPANY_A,
      endpointId: ENDPOINT_A,
      active: true,
      subject: "user-operator",
    });

    // Complete enrollment via the operator-managed plugin
    const resolveCredentials = vi.fn(async () => ({ signingSecret: "slack_managed_secret" }));
    const lease = { assertOwned: vi.fn(async () => {}) } as unknown as CredentialMutationLeaseGuard;
    const runEnrollment = createSlackCloudEnrollment(db, {
      resolveCredentials,
      runtimeGeneration: (s) => Number(s.runtimeGeneration),
      env,
    });
    await runEnrollment(ENDPOINT_A, undefined, lease);

    expect(receivedSecrets).toEqual(["slack_managed_secret"]);
    expect(endpoint.setup.slackCloudIntent).toBeUndefined();
    expect(endpoint.setup.slackCloudEvents).toMatchObject({
      version: 1,
      bindingId: `slack-event:${"a".repeat(64)}`,
      runtimeGeneration: 1,
    });
  });

  it("rejects Slack events without valid brokerEventJws when PAPERCLIP_WEBHOOK_BROKER_JWKS is configured, even with a valid Slack HMAC", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "broker-k1", use: "sig", alg: "EdDSA" };
    const nowDate = new Date("2099-06-01T00:00:00.000Z");
    const nowSec = Math.floor(nowDate.getTime() / 1000);
    const rawBody = JSON.stringify({ type: "event_callback", event_id: "Ev99" });
    const validSlackSig = `v0=${createHmac("sha256", "signing_secret").update(`v0:${nowSec}:`).update(rawBody).digest("hex")}`;

    const slackEvent = {
      id: "slack_evt_1",
      provider: "slack" as const,
      event: "event_callback",
      action: null,
      installationId: `slack-event:${"b".repeat(64)}`,
      repositoryId: null,
      createdAt: nowDate.toISOString(),
      bindingIds: [`slack-event:${"b".repeat(64)}`],
      payload: {
        slackEvent: {
          rawBody: Buffer.from(rawBody, "utf8").toString("base64"),
          timestamp: String(nowSec),
          signature: validSlackSig,
        },
      },
    };

    // Without PAPERCLIP_WEBHOOK_BROKER_JWKS, Slack HMAC passes through to Core verifier
    expect(
      verifyPluginLeasedEventAuthenticity({
        event: slackEvent,
        leaseId: "lease-1",
        env: {},
        now: nowDate,
      }),
    ).toEqual({ ok: true, mode: "provider_signature" });

    // With PAPERCLIP_WEBHOOK_BROKER_JWKS set, missing brokerEventJws is REJECTED fail-closed!
    const pinnedEnv: NodeJS.ProcessEnv = {
      [WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY]: JSON.stringify({ keys: [jwk] }),
      [WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY]: "inst_pinned",
    };
    expect(
      verifyPluginLeasedEventAuthenticity({
        event: slackEvent,
        leaseId: "lease-1",
        env: pinnedEnv,
        now: nowDate,
      }),
    ).toEqual({ ok: false, reason: "missing_required_broker_jws" });

    // With valid brokerEventJws signed by the pinned JWKS, it succeeds
    const hdr = Buffer.from(JSON.stringify({ alg: "EdDSA", kid: "broker-k1", typ: WEBHOOK_BROKER_EVENT_JWS_TYPE })).toString("base64url");
    const pay = Buffer.from(
      JSON.stringify({
        v: 1,
        iss: "paperclip-cloud",
        aud: WEBHOOK_BROKER_EVENT_JWS_AUDIENCE,
        sub: "inst_pinned",
        env: "production",
        leaseId: "lease-1",
        iat: nowSec - 5,
        exp: nowSec + 300,
        eventSha256: computeWebhookBrokerEventDigest(slackEvent),
      }),
    ).toString("base64url");
    const sig = sign(null, Buffer.from(`${hdr}.${pay}`, "ascii"), privateKey).toString("base64url");
    expect(
      verifyPluginLeasedEventAuthenticity({
        event: slackEvent,
        brokerEventJws: `${hdr}.${pay}.${sig}`,
        leaseId: "lease-1",
        env: pinnedEnv,
        now: nowDate,
      }),
    ).toEqual({ ok: true, mode: "broker_jws" });
  });

  it("normalizes ISO string retryAt and brokerErrorCode from JsonRpcCallError", () => {
    const retryAtIso = "2099-03-01T12:00:00.000Z";
    const normalized = normalizeWebhookBrokerError(
      new JsonRpcCallError({
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: "rate limited",
        data: {
          status: 429,
          brokerReason: "RATE_LIMITED",
          retryAt: retryAtIso,
          brokerErrorCode: "CONNECTOR_REQUEST_FAILED",
        },
      }),
      "slack-events",
    );
    expect(normalized.status).toBe(429);
    expect(normalized.brokerReason).toBe("RATE_LIMITED");
    expect(normalized.code).toBe("CONNECTOR_REQUEST_FAILED");
    expect(normalized.retryAt).toBe(Date.parse(retryAtIso));
  });

  it("binds GitHub webhooks only when a plugin-brokered grant matches the operator-trusted webhook broker plugin", async () => {
    const prevManaged = process.env[MANAGED_CONFIG_ENV_KEY];
    const prevCatalogRoot = process.env[BUNDLED_CATALOG_ROOT_ENV_VAR];
    const env = managedEnv();
    process.env[MANAGED_CONFIG_ENV_KEY] = env[MANAGED_CONFIG_ENV_KEY];
    process.env[BUNDLED_CATALOG_ROOT_ENV_VAR] = env[BUNDLED_CATALOG_ROOT_ENV_VAR];
    try {
      const rpcCalls: Array<{ pluginId: string; method: string; params: unknown }> = [];
      const workerManager = createWorkerManager(["plug-managed"], async (pluginId, method, params) => {
        rpcCalls.push({ pluginId, method, params });
        return undefined;
      });
      const managedRow = {
        id: "plug-managed",
        pluginKey: MANAGED_PLUGIN_KEY,
        status: "ready",
        manifestJson: makeManifest(MANAGED_PLUGIN_KEY),
      };
      const fakeConnection = {
        id: CONNECTION_A,
        companyId: COMPANY_A,
        status: "active",
        enabled: true,
        config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } },
      } as unknown as typeof toolConnections.$inferSelect;

      const makeContinuityDb = (initialGrant: typeof connectionGrants.$inferSelect) => {
        let currentGrant = initialGrant;
        const db = {
          execute: async () => [],
          select: () => ({
            from: (table: unknown) => {
              if (table === plugins) return { where: () => ({ orderBy: async () => [managedRow] }) };
              if (table === pluginCompanySettings) return { where: async () => [] };
              if (table === pluginConfig) return { where: async () => [] };
              if (table === companies) return { where: () => ({ for: () => ({ limit: async () => [{ status: "active" }] }) }) };
              if (table === connectionGrants) return { where: () => ({ for: () => ({ limit: async () => [currentGrant] }) }) };
              if (table === toolConnections) return { where: () => ({ for: () => ({ limit: async () => [fakeConnection] }) }) };
              return { where: async () => [] };
            },
          }),
          update: () => ({
            set: () => ({
              where: () => ({
                returning: async () => {
                  const github = currentGrant.providerTenant?.github ? { ...currentGrant.providerTenant.github } : undefined;
                  if (github) {
                    delete (github as Record<string, unknown>).bindingSync;
                    delete (github as Record<string, unknown>).continuityRetry;
                  }
                  currentGrant = {
                    ...currentGrant,
                    providerTenant: { ...(currentGrant.providerTenant ?? {}), ...(github ? { github } : {}) },
                  };
                  return [currentGrant];
                },
              }),
            }),
          }),
          transaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
        } as unknown as Db;
        registerDbPluginWorkerManager(db, workerManager);
        return db;
      };

      const makeGrant = (brokerId: string) => ({
        id: "grant-1",
        companyId: COMPANY_A,
        connectionId: CONNECTION_A,
        kind: "user",
        subjectUserId: "user-1",
        subjectAgentId: null,
        status: "active",
        credentialSecretRefs: [{ configPath: "oauth.access_token", secretId: "sec-1" }],
        providerTenant: {
          oauth: { strategy: "paperclip_cloud_connector", brokerId },
          github: {
            installationIds: ["101"],
            bindingSync: { id: "sync-1", removeInstallationIds: [] },
          },
        },
      }) as unknown as typeof connectionGrants.$inferSelect;

      // 1. Same operator-trusted plugin owns both OAuth and webhook brokerage: delegates setWebhookBinding.
      const matchingGrant = makeGrant(pluginOAuthBrokerId(MANAGED_PLUGIN_KEY));
      const legacyConnectorSpy = vi.fn(() => null);
      const matchingContinuity = createGitHubGrantContinuity(makeContinuityDb(matchingGrant), {
        now: () => new Date("2099-06-01T00:00:00.000Z"),
        currentCloudConnector: legacyConnectorSpy,
        refreshOAuthGrantCredentials: vi.fn() as never,
        resolveOAuthGrantSecret: vi.fn() as never,
      });
      const settledMatching = await matchingContinuity.syncGitHubGrantBindings(
        fakeConnection,
        matchingGrant,
        undefined,
        "gho_same_plugin_token",
      );
      expect(settledMatching.providerTenant?.github?.bindingSync).toBeUndefined();
      expect(legacyConnectorSpy).not.toHaveBeenCalled();
      expect(rpcCalls.filter((call) => call.method === "setWebhookBinding")).toEqual([
        expect.objectContaining({
          pluginId: "plug-managed",
          method: "setWebhookBinding",
          params: expect.objectContaining({
            companyId: COMPANY_A,
            installationId: "101",
            active: true,
            accessToken: "gho_same_plugin_token",
          }),
        }),
      ]);

      // 2. Different OAuth broker plugin: never forwards token to the webhook broker plugin or legacy; clears debt.
      rpcCalls.length = 0;
      const otherGrant = makeGrant(pluginOAuthBrokerId("acme.other-oauth-broker"));
      const otherContinuity = createGitHubGrantContinuity(makeContinuityDb(otherGrant), {
        now: () => new Date("2099-06-01T00:00:00.000Z"),
        currentCloudConnector: legacyConnectorSpy,
        refreshOAuthGrantCredentials: vi.fn() as never,
        resolveOAuthGrantSecret: vi.fn() as never,
      });
      const settledOther = await otherContinuity.syncGitHubGrantBindings(
        fakeConnection,
        otherGrant,
        undefined,
        "gho_other_plugin_secret",
      );
      expect(settledOther.providerTenant?.github?.bindingSync).toBeUndefined();
      expect(legacyConnectorSpy).not.toHaveBeenCalled();
      expect(rpcCalls.filter((call) => call.method === "setWebhookBinding")).toEqual([]);
      expect(JSON.stringify(rpcCalls)).not.toContain("gho_other_plugin_secret");
    } finally {
      if (prevManaged === undefined) delete process.env[MANAGED_CONFIG_ENV_KEY];
      else process.env[MANAGED_CONFIG_ENV_KEY] = prevManaged;
      if (prevCatalogRoot === undefined) delete process.env[BUNDLED_CATALOG_ROOT_ENV_VAR];
      else process.env[BUNDLED_CATALOG_ROOT_ENV_VAR] = prevCatalogRoot;
    }
  });

  it("resolves a grant's saved managed broker B directly even when another eligible managed broker A sorts first", async () => {
    const prevManaged = process.env[MANAGED_CONFIG_ENV_KEY];
    const prevCatalogRoot = process.env[BUNDLED_CATALOG_ROOT_ENV_VAR];
    const catalogA = "cloud-webhook-broker-a";
    const catalogB = "cloud-webhook-broker-b";
    const pluginKeyA = "paperclip.cloud-webhook-broker-a";
    const pluginKeyB = "paperclip.cloud-webhook-broker-b";
    const entries = [
      { key: catalogA, pluginKey: pluginKeyA },
      { key: catalogB, pluginKey: pluginKeyB },
    ];
    const pluginsCatalog = [];
    for (const entry of entries) {
      const dir = path.join(root, "distribution", entry.key);
      await mkdir(path.join(dir, "dist"), { recursive: true });
      await writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
      );
      await writeFile(path.join(dir, "dist/manifest.js"), "export default {};");
      await writeFile(path.join(dir, "dist/worker.js"), "export {};");
      pluginsCatalog.push({
        key: entry.key,
        pluginKey: entry.pluginKey,
        version: "1.0.0",
        directory: entry.key,
        digest: distributionBundleDigest(dir),
      });
    }
    await writeFile(
      path.join(root, "distribution/catalog.json"),
      JSON.stringify({ schemaVersion: 1, plugins: pluginsCatalog }),
    );
    process.env[BUNDLED_CATALOG_ROOT_ENV_VAR] = root;
    process.env[MANAGED_CONFIG_ENV_KEY] = JSON.stringify({
      v: 1,
      mode: "cloud",
      catalogVersion: "1",
      features: {},
      plugins: { autoInstall: [catalogA, catalogB] },
    });

    try {
      const rpcCalls: Array<{ pluginId: string; method: string; params: unknown }> = [];
      const workerManager = createWorkerManager(["plug-managed-a", "plug-managed-b"], async (pluginId, method, params) => {
        rpcCalls.push({ pluginId, method, params });
        if (method === "runChannelBrokerOperation") {
          return { instanceId: `inst-${pluginId}`, environment: "production" };
        }
        return undefined;
      });
      const managedRowA = {
        id: "plug-managed-a",
        pluginKey: pluginKeyA,
        status: "ready",
        manifestJson: makeManifest(pluginKeyA),
      };
      const managedRowB = {
        id: "plug-managed-b",
        pluginKey: pluginKeyB,
        status: "ready",
        manifestJson: makeManifest(pluginKeyB),
      };
      const fakeConnection = {
        id: CONNECTION_A,
        companyId: COMPANY_A,
        status: "active",
        enabled: true,
        config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } },
      } as unknown as typeof toolConnections.$inferSelect;

      let currentGrant = {
        id: "grant-pinned-b",
        companyId: COMPANY_A,
        connectionId: CONNECTION_A,
        kind: "user",
        subjectUserId: "user-1",
        subjectAgentId: null,
        status: "active",
        credentialSecretRefs: [{ configPath: "oauth.access_token", secretId: "sec-1" }],
        providerTenant: {
          oauth: { strategy: "paperclip_cloud_connector", brokerId: pluginOAuthBrokerId(pluginKeyB) },
          github: {
            installationIds: ["202"],
            bindingSync: { id: "sync-b-1", removeInstallationIds: [] },
          },
        },
      } as unknown as typeof connectionGrants.$inferSelect;

      const db = {
        execute: async () => [],
        select: () => ({
          from: (table: unknown) => {
            if (table === plugins) return { where: () => ({ orderBy: async () => [managedRowA, managedRowB] }) };
            if (table === pluginCompanySettings) return { where: async () => [] };
            if (table === pluginConfig) return { where: async () => [] };
            if (table === companies) return { where: () => ({ for: () => ({ limit: async () => [{ status: "active" }] }) }) };
            if (table === connectionGrants) return { where: () => ({ for: () => ({ limit: async () => [currentGrant] }) }) };
            if (table === toolConnections) return { where: () => ({ for: () => ({ limit: async () => [fakeConnection] }) }) };
            return { where: async () => [] };
          },
        }),
        update: () => ({
          set: (values: { providerTenant?: unknown }) => ({
            where: () => ({
              returning: async () => {
                if (values.providerTenant && typeof values.providerTenant === "object" && "github" in values.providerTenant) {
                  currentGrant = { ...currentGrant, providerTenant: values.providerTenant as typeof currentGrant.providerTenant };
                  return [currentGrant];
                }
                const github = currentGrant.providerTenant?.github ? { ...currentGrant.providerTenant.github } : undefined;
                if (github) {
                  delete (github as Record<string, unknown>).bindingSync;
                  delete (github as Record<string, unknown>).continuityRetry;
                }
                currentGrant = {
                  ...currentGrant,
                  providerTenant: { ...(currentGrant.providerTenant ?? {}), ...(github ? { github } : {}) },
                };
                return [currentGrant];
              },
            }),
          }),
        }),
        transaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
      } as unknown as Db;
      registerDbPluginWorkerManager(db, workerManager);

      const legacyConnectorSpy = vi.fn(() => null);
      const continuity = createGitHubGrantContinuity(db, {
        now: () => new Date("2099-06-01T00:00:00.000Z"),
        currentCloudConnector: legacyConnectorSpy,
        refreshOAuthGrantCredentials: vi.fn(async () => currentGrant) as never,
        resolveOAuthGrantSecret: vi.fn(async () => ({ value: "gho_pinned_b_token" })) as never,
      });

      // syncGitHubGrantBindings MUST pick broker B (not A which sorts first) and bind installation 202 on B
      const settled = await continuity.syncGitHubGrantBindings(
        fakeConnection,
        currentGrant,
        undefined,
        "gho_pinned_b_token",
      );
      expect(settled.providerTenant?.github?.bindingSync).toBeUndefined();
      expect(legacyConnectorSpy).not.toHaveBeenCalled();
      expect(rpcCalls.filter((call) => call.method === "setWebhookBinding")).toEqual([
        expect.objectContaining({
          pluginId: "plug-managed-b",
          method: "setWebhookBinding",
          params: expect.objectContaining({
            companyId: COMPANY_A,
            installationId: "202",
            active: true,
            accessToken: "gho_pinned_b_token",
          }),
        }),
      ]);
      expect(rpcCalls.filter((call) => call.pluginId === "plug-managed-a")).toEqual([]);

      // refreshManagedGitHubGrantAccess MUST also resolve broker B directly and register bindings on B
      rpcCalls.length = 0;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/user")) {
          return new Response(JSON.stringify({ id: 1, login: "octocat" }), { status: 200 });
        }
        if (url.includes("/user/installations/303/repositories")) {
          return new Response(JSON.stringify({ repositories: [{ id: 10, full_name: "acme/repo" }] }), { status: 200 });
        }
        if (url.includes("/user/installations")) {
          return new Response(
            JSON.stringify({
              installations: [{
                id: 303,
                repository_selection: "selected",
                account: { login: "acme" },
                html_url: "https://github.com/organizations/acme/settings/installations/303",
              }],
            }),
            { status: 200 },
          );
        }
        throw new Error(`unexpected fetch ${url}`);
      });
      try {
        await continuity.refreshManagedGitHubGrantAccess(fakeConnection, currentGrant, undefined, undefined, "always");
      } finally {
        fetchSpy.mockRestore();
      }
      expect(rpcCalls.filter((call) => call.method === "setWebhookBinding")).toEqual([
        expect.objectContaining({
          pluginId: "plug-managed-b",
          method: "setWebhookBinding",
          params: expect.objectContaining({ companyId: COMPANY_A, installationId: "303", active: true }),
        }),
        expect.objectContaining({
          pluginId: "plug-managed-b",
          method: "setWebhookBinding",
          params: expect.objectContaining({ companyId: COMPANY_A, installationId: "202", active: false }),
        }),
      ]);
      expect(rpcCalls.filter((call) => call.pluginId === "plug-managed-a")).toEqual([]);
    } finally {
      if (prevManaged === undefined) delete process.env[MANAGED_CONFIG_ENV_KEY];
      else process.env[MANAGED_CONFIG_ENV_KEY] = prevManaged;
      if (prevCatalogRoot === undefined) delete process.env[BUNDLED_CATALOG_ROOT_ENV_VAR];
      else process.env[BUNDLED_CATALOG_ROOT_ENV_VAR] = prevCatalogRoot;
    }
  });
});
