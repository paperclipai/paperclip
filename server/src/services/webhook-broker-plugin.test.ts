import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatEndpoints,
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
import { PaperclipCloudConnectorError } from "./paperclip-cloud-connector.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import {
  createWebhookBrokerConnectorFromPlugin,
  normalizeWebhookBrokerError,
  redactWebhookBrokerRpcPayload,
  resolveAuthorizedWebhookBrokerPlugin,
  resolveCompanyWebhookBrokerConnector,
  resolveInstanceWebhookBrokerConnector,
} from "./webhook-broker-plugin.js";
import {
  computeWebhookBrokerEventDigest,
  WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY,
  WEBHOOK_BROKER_EVENT_JWS_AUDIENCE,
  WEBHOOK_BROKER_EVENT_JWS_TYPE,
  WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY,
} from "./webhook-broker-event-auth.js";
import { githubConnectionEventService } from "./github-connection-events.js";
import { registerGitHubBotCloudIngress } from "./chat-github-cloud-ingress.js";
import { registerSlackCloudEventIngress } from "./chat-channels/slack/cloud-ingress.js";
import { receiveSlackCloudEvent } from "./chat-channels/slack/cloud-event.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const MANAGED_CATALOG_KEY = "cloud-webhook-broker";
const MANAGED_PLUGIN_KEY = "paperclip.cloud-webhook-broker";
const THIRD_PARTY_PLUGIN_KEY = "acme.third-party-webhook-broker";

type FakePluginRow = {
  id: string;
  pluginKey: string;
  status: string;
  manifestJson: PaperclipPluginManifestV1;
};

type FakeCompanySettingRow = {
  pluginId: string;
  companyId: string;
  enabled: boolean;
};

type FakeConfigRow = {
  pluginId: string;
  companyId: string;
  configJson: Record<string, unknown>;
};

function makeManifest(
  id: string,
  overrides: Partial<PaperclipPluginManifestV1> = {},
): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version: "1.0.0",
    displayName: id,
    description: "Webhook broker test plugin",
    author: "Tests",
    categories: ["connector"],
    capabilities: ["webhooks.broker.provide"],
    entrypoints: { worker: "dist/worker.js" },
    ...overrides,
  };
}

function createFakeDb(state: {
  plugins: FakePluginRow[];
  companySettings?: FakeCompanySettingRow[];
  configs?: FakeConfigRow[];
  chatEndpoints?: Array<Record<string, unknown>>;
  githubBindings?: Array<{ grant: Record<string, unknown>; connection: Record<string, unknown> }>;
  onMutation?: (op: string) => void;
}): Db {
  const settings = state.companySettings ?? [];
  const configs = state.configs ?? [];
  const endpoints = state.chatEndpoints ?? [];
  const bindings = state.githubBindings ?? [];

  function extractStrings(node: unknown, out: string[] = []): string[] {
    if (typeof node === "string") {
      out.push(node);
      return out;
    }
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
      for (const item of node) extractStrings(item, out);
      return out;
    }
    if ("value" in node && typeof (node as { value: unknown }).value === "string") {
      out.push((node as { value: string }).value);
    }
    if ("value" in node && Array.isArray((node as { value: unknown }).value)) {
      for (const item of (node as { value: unknown[] }).value) extractStrings(item, out);
    }
    if ("queryChunks" in node && Array.isArray((node as { queryChunks: unknown[] }).queryChunks)) {
      for (const chunk of (node as { queryChunks: unknown[] }).queryChunks) extractStrings(chunk, out);
    }
    return out;
  }

  return {
    select: () => ({
      from: (table: unknown) => {
        if (table === plugins) {
          return {
            where: () => ({
              orderBy: async () =>
                state.plugins
                  .filter((p) => p.status === "ready")
                  .sort((a, b) => a.pluginKey.localeCompare(b.pluginKey) || a.id.localeCompare(b.id)),
            }),
          };
        }
        if (table === pluginCompanySettings) {
          return {
            where: async (cond: unknown) => {
              const vals = extractStrings(cond);
              return settings.filter((row) => vals.includes(row.companyId) && vals.includes(row.pluginId));
            },
          };
        }
        if (table === pluginConfig) {
          return {
            where: async (cond: unknown) => {
              const vals = extractStrings(cond);
              return configs.filter((row) => vals.includes(row.companyId) && vals.includes(row.pluginId));
            },
          };
        }
        if (table === connectionGrants) {
          return {
            innerJoin: () => ({
              where: () => Object.assign(Promise.resolve(bindings), { limit: async () => bindings.slice(0, 1) }),
            }),
          };
        }
        if (table === chatEndpoints) {
          return {
            where: () => {
              const rows = endpoints;
              return Object.assign(Promise.resolve(rows), { limit: async () => rows.slice(0, 1) });
            },
          };
        }
        if (table === toolConnections) {
          return {
            where: () => ({ limit: async () => [] }),
          };
        }
        return {
          where: () => Object.assign(Promise.resolve([]), { limit: async () => [], orderBy: () => ({ limit: async () => [] }) }),
        };
      },
    }),
    insert: () => {
      state.onMutation?.("insert");
      throw new Error("unexpected DB insert");
    },
    update: () => {
      state.onMutation?.("update");
      throw new Error("unexpected DB update");
    },
    transaction: async () => {
      state.onMutation?.("transaction");
      throw new Error("unexpected DB transaction");
    },
  } as unknown as Db;
}

function createFakeWorkerManager(
  runningIds: Iterable<string>,
  callImpl: (pluginId: string, method: string, params: unknown, timeoutMs?: number) => Promise<unknown>,
  supportedMethodsByPluginId?: Record<string, string[]>,
): PluginWorkerManager {
  const running = new Set(runningIds);
  const tokens = new Map<string, symbol>();
  for (const id of running) tokens.set(id, Symbol(id));
  return {
    isRunning: (pluginId: string) => running.has(pluginId),
    getWorker: (pluginId: string) =>
      running.has(pluginId)
        ? ({
            pluginId,
            status: "running",
            processToken: tokens.get(pluginId) ?? null,
            ...(supportedMethodsByPluginId?.[pluginId]
              ? { supportedMethods: supportedMethodsByPluginId[pluginId] }
              : {}),
          } as ReturnType<PluginWorkerManager["getWorker"]>)
        : undefined,
    call: vi.fn((pluginId: string, method: string, params: unknown, timeoutMs?: number) =>
      callImpl(pluginId, method, params, timeoutMs),
    ) as PluginWorkerManager["call"],
  } as unknown as PluginWorkerManager;
}

describe("webhook-broker-plugin", () => {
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

  function managedEnv(pluginsConfig: Record<string, unknown>, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: pluginsConfig,
      }),
      ...extra,
    };
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "webhook-broker-plugin-"));
    await writeManagedDistributionPlugin(MANAGED_CATALOG_KEY, MANAGED_PLUGIN_KEY);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("enforces fail-closed authorization for third-party plugins, per-company disablement, enabledCompanies, and instance-wide leasing", async () => {
    const managedRow: FakePluginRow = {
      id: "plug-managed",
      pluginKey: MANAGED_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_KEY, {
        webhookBroker: { channels: ["slack-events", "slack-forms", "github-app", "photon-receiver"] },
      }),
    };
    const thirdPartyRow: FakePluginRow = {
      id: "plug-third-party",
      pluginKey: THIRD_PARTY_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(THIRD_PARTY_PLUGIN_KEY),
    };
    const workerManager = createFakeWorkerManager(["plug-managed", "plug-third-party"], async () => ({}));

    // 1. Unconfigured third-party plugin fails closed for company-scoped AND instance-wide calls
    const dbThirdPartyOnly = createFakeDb({ plugins: [thirdPartyRow] });
    expect(
      await resolveAuthorizedWebhookBrokerPlugin(dbThirdPartyOnly, {
        companyId: COMPANY_A,
        workerManager,
        env: {},
      }),
    ).toBeNull();
    expect(
      await resolveAuthorizedWebhookBrokerPlugin(dbThirdPartyOnly, {
        companyId: null,
        workerManager,
        env: {},
      }),
    ).toBeNull();

    // 2. Configured third-party plugin works for its configured company ONLY, and STILL fails closed for instance-wide leasing
    const dbThirdPartyConfigured = createFakeDb({
      plugins: [thirdPartyRow],
      configs: [{ pluginId: "plug-third-party", companyId: COMPANY_A, configJson: { ok: true } }],
    });
    const companyAPlugin = await resolveAuthorizedWebhookBrokerPlugin(dbThirdPartyConfigured, {
      companyId: COMPANY_A,
      workerManager,
      env: {},
    });
    expect(companyAPlugin?.pluginId).toBe("plug-third-party");
    expect(
      await resolveAuthorizedWebhookBrokerPlugin(dbThirdPartyConfigured, {
        companyId: COMPANY_B,
        workerManager,
        env: {},
      }),
    ).toBeNull();
    expect(
      await resolveAuthorizedWebhookBrokerPlugin(dbThirdPartyConfigured, {
        companyId: null,
        workerManager,
        env: {},
      }),
    ).toBeNull();

    // 3. Per-company disablement (`pluginCompanySettings.enabled === false`) blocks even a configured or managed plugin
    const dbDisabledForA = createFakeDb({
      plugins: [managedRow],
      companySettings: [{ pluginId: "plug-managed", companyId: COMPANY_A, enabled: false }],
    });
    const envGlobalManaged = managedEnv({ autoInstall: [MANAGED_CATALOG_KEY] });
    expect(
      await resolveAuthorizedWebhookBrokerPlugin(dbDisabledForA, {
        companyId: COMPANY_A,
        workerManager,
        env: envGlobalManaged,
      }),
    ).toBeNull();
    expect(
      (
        await resolveAuthorizedWebhookBrokerPlugin(dbDisabledForA, {
          companyId: COMPANY_B,
          workerManager,
          env: envGlobalManaged,
        })
      )?.pluginId,
    ).toBe("plug-managed");

    // 4. Operator-managed `enabledCompanies` scopes company-level access to listed companies
    const dbManaged = createFakeDb({ plugins: [managedRow] });
    const envScopedManaged = managedEnv({
      autoInstall: [MANAGED_CATALOG_KEY],
      enabledCompanies: { [MANAGED_CATALOG_KEY]: [COMPANY_A] },
    });
    expect(
      (
        await resolveAuthorizedWebhookBrokerPlugin(dbManaged, {
          companyId: COMPANY_A,
          workerManager,
          env: envScopedManaged,
        })
      )?.pluginId,
    ).toBe("plug-managed");
    expect(
      await resolveAuthorizedWebhookBrokerPlugin(dbManaged, {
        companyId: COMPANY_B,
        workerManager,
        env: envScopedManaged,
      }),
    ).toBeNull();

    // 5. Instance-wide leasing succeeds ONLY for operator-managed auto-installed plugins
    const instancePlugin = await resolveAuthorizedWebhookBrokerPlugin(dbManaged, {
      companyId: null,
      workerManager,
      env: envGlobalManaged,
    });
    expect(instancePlugin?.pluginId).toBe("plug-managed");
    expect(instancePlugin?.managed).toBe(true);
  });

  it("routes all webhook & channel broker RPC operations through the authorized plugin and validates untrusted replies", async () => {
    const managedRow: FakePluginRow = {
      id: "plug-managed",
      pluginKey: MANAGED_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_KEY),
    };
    const db = createFakeDb({ plugins: [managedRow] });
    const env = managedEnv({ autoInstall: [MANAGED_CATALOG_KEY] });
    const formDeliveryId = `slack_form_${"a".repeat(64)}`;
    const calls: Array<{ method: string; params: unknown }> = [];
    const workerManager = createFakeWorkerManager(["plug-managed"], async (_id, method, params) => {
      calls.push({ method, params });
      if (method === "setWebhookBinding") return undefined;
      if (method === "leaseBrokerEvents") {
        return {
          leaseId: null,
          events: [],
          eventWakeVersion: 1,
        };
      }
      if (method === "acknowledgeBrokerEvents") {
        const p = params as { includeFormReceipts?: boolean; deliveryIds: string[] };
        return p.includeFormReceipts
          ? { acknowledged: 1, formReceipts: [{ deliveryId: formDeliveryId, receiptJws: "hdr.pay.sig" }] }
          : { acknowledged: p.deliveryIds.length };
      }
      if (method === "runChannelBrokerOperation") {
        const p = params as { channel: string; operation: Record<string, unknown> };
        if (p.operation.kind === "identity") {
          return { instanceId: "inst_plugin_1", environment: "staging" };
        }
        if (p.operation.kind === "availability") return { available: true };
        if (p.channel === "github-app" && p.operation.kind === "binding") {
          return { webhookUrl: "https://gw.example/webhook", callbackUrls: {} };
        }
        if (p.channel === "github-app" && p.operation.kind === "claim") {
          return { kind: "gateway_callback", callbackKind: "manifest", code: "abc" };
        }
        return { ok: true, channel: p.channel };
      }
      throw new Error(`unexpected ${method}`);
    });

    const broker = await resolveCompanyWebhookBrokerConnector(db, COMPANY_A, { workerManager, env });
    expect(broker).not.toBeNull();
    expect(broker!.instanceIdentity()).toEqual({ instanceId: "inst_plugin_1", environment: "staging" });

    await broker!.setWebhookBinding({
      subject: "user-1",
      companyId: COMPANY_A,
      id: "bind-1",
      installationId: "123",
      connectionId: "conn-1",
      grantId: "grant-1",
      active: true,
      accessToken: "ghu_secret_token",
    });

    // Empty lease still negotiates eventWakeVersion = 1 and returns null
    const emptyLease = await broker!.leaseEvents({ subject: "user-1", companyId: COMPANY_A, eventWakeVersion: 1 });
    expect(emptyLease).toBeNull();
    expect(broker!.eventWakeVersion()).toBe(1);

    expect(
      await broker!.acknowledgeEvents({
        subject: "user-1",
        companyId: COMPANY_A,
        leaseId: "lease-1",
        deliveryIds: ["evt-1", "evt-2"],
      }),
    ).toBe(2);

    expect(
      await broker!.acknowledgeEventsWithReceipts({
        subject: "user-1",
        companyId: COMPANY_A,
        leaseId: "lease-1",
        deliveryIds: [formDeliveryId],
      }),
    ).toEqual({
      acknowledged: 1,
      formReceipts: [{ deliveryId: formDeliveryId, receiptJws: "hdr.pay.sig" }],
    });

    expect(await broker!.slackEventsAvailable()).toBe(true);
    expect(
      await broker!.slackEventEnrollment({
        subject: "user-1",
        companyId: COMPANY_A,
        enrollment: { active: true, signingSecret: "slack_secret_xyz" },
      }),
    ).toEqual({ ok: true, channel: "slack-events" });
    expect(
      await broker!.slackFormOperation({
        subject: "user-1",
        companyId: COMPANY_A,
        operation: { kind: "enroll" },
      }),
    ).toEqual({ ok: true, channel: "slack-forms" });
    expect(await broker!.githubAppsAvailable()).toBe(true);
    expect(
      await broker!.githubApp({
        subject: "user-1",
        companyId: COMPANY_A,
        binding: { action: "start" },
      }),
    ).toMatchObject({ webhookUrl: "https://gw.example/webhook" });
    expect(
      await broker!.claimGitHubApp({
        subject: "user-1",
        companyId: COMPANY_A,
        claimId: "claim-1",
        redemptionId: "red-1",
      }),
    ).toMatchObject({ kind: "gateway_callback", code: "abc" });
    expect(await broker!.photonReceiverAvailable()).toBe(true);
    expect(
      await broker!.photonReceiverOperation({
        subject: "user-1",
        companyId: COMPANY_A,
        operation: { kind: "status" },
      }),
    ).toEqual({ ok: true, channel: "photon-receiver" });
    expect(calls.some((c) => c.method === "setWebhookBinding")).toBe(true);
  });

  it("enforces bounded RPC timeouts and redacts secrets from payloads and error diagnostics", async () => {
    const redacted = redactWebhookBrokerRpcPayload({
      companyId: COMPANY_A,
      accessToken: "gho_super_secret",
      signingSecret: "slack_signing_secret_123",
      nested: {
        botToken: "xoxb-secret-token",
        rawBody: "c2VjcmV0",
        signature: "v0=deadbeef",
        receiptJws: "a.b.c",
        safeField: "keep-me",
      },
    }) as Record<string, unknown>;
    expect(redacted.accessToken).toBe("[REDACTED]");
    expect(redacted.signingSecret).toBe("[REDACTED]");
    expect((redacted.nested as Record<string, unknown>).botToken).toBe("[REDACTED]");
    expect((redacted.nested as Record<string, unknown>).rawBody).toBe("[REDACTED]");
    expect((redacted.nested as Record<string, unknown>).signature).toBe("[REDACTED]");
    expect((redacted.nested as Record<string, unknown>).receiptJws).toBe("[REDACTED]");
    expect((redacted.nested as Record<string, unknown>).safeField).toBe("keep-me");

    const rawErr = new JsonRpcCallError({
      code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "leaked xoxb-1234567890-secret-token in worker stack",
      data: {
        status: 409,
        brokerReason: "SLACK_ENROLLMENT_GENERATION_CHANGED",
        retryAt: 1_800_000_000_000,
      },
    });
    const normalized = normalizeWebhookBrokerError(rawErr, "slack-events");
    expect(normalized).toBeInstanceOf(PaperclipCloudConnectorError);
    expect(normalized.status).toBe(409);
    expect(normalized.brokerReason).toBe("SLACK_ENROLLMENT_GENERATION_CHANGED");
    expect(normalized.retryAt).toBe(1_800_000_000_000);
    expect(normalized.message).not.toContain("xoxb-1234567890-secret-token");

    const unknownReasonErr = normalizeWebhookBrokerError(
      new JsonRpcCallError({
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: "secret_token=abc",
        data: { status: 400, brokerReason: "UNTRUSTED_ARBITRARY_SECRET" },
      }),
      "slack-events",
    );
    expect(unknownReasonErr.brokerReason).toBe("UNKNOWN_BROKER_ERROR");
    expect(unknownReasonErr.message).not.toContain("UNTRUSTED_ARBITRARY_SECRET");

    // Bounded timeout triggers CONNECTOR_UNAVAILABLE
    const hangingWorkerManager = createFakeWorkerManager(["plug-managed"], () => new Promise(() => {}));
    const connector = createWebhookBrokerConnectorFromPlugin(
      {
        pluginId: "plug-managed",
        pluginKey: MANAGED_PLUGIN_KEY,
        manifest: makeManifest(MANAGED_PLUGIN_KEY),
        workerManager: hangingWorkerManager,
        processToken: Symbol("hang"),
        managed: true,
      },
      { timeoutMs: 100 },
    );
    await expect(connector.slackEventsAvailable()).rejects.toMatchObject({
      name: "PaperclipCloudConnectorError",
      code: "CONNECTOR_UNAVAILABLE",
    });
  });

  it("still enforces canonical Core HMAC signature verification on plugin-leased Slack and GitHub bot events", async () => {
    const managedRow: FakePluginRow = {
      id: "plug-managed",
      pluginKey: MANAGED_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_KEY),
    };
    const endpointId = "33333333-3333-4333-8333-333333333333";
    const registrationId = "reg_canonical_sig_check";
    const signingSecret = "test_slack_signing_secret";
    const nowSec = Math.floor(Date.now() / 1000);
    const acceptedAt = new Date(nowSec * 1000).toISOString();
    const slackBody = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      api_app_id: "A123",
      event_id: "Ev123",
      event: { type: "app_mention", text: "hi" },
    });
    const slackRawB64 = Buffer.from(slackBody, "utf8").toString("base64");
    const validSlackSig = `v0=${createHmac("sha256", signingSecret).update(`v0:${nowSec}:`).update(Buffer.from(slackBody, "utf8")).digest("hex")}`;
    const tamperedSlackSig = `v0=${"0".repeat(64)}`;

    const bindingId = `slack-event:${"b".repeat(64)}`;
    const validSlackEventId = `slack_${bindingId.slice("slack-event:".length)}_${createHash("sha256").update("Ev123").digest("hex")}`;
    const tamperedSlackEventId = `slack_${bindingId.slice("slack-event:".length)}_${createHash("sha256").update("EvTampered").digest("hex")}`;
    const slackBinding = {
      companyId: COMPANY_A,
      endpointId,
      publicId: "pub_1234567890123456789012345678901234567890123",
      connectionId: "44444444-4444-4444-8444-444444444444",
      runtimeGeneration: 1,
      bindingId,
      teamId: "T123",
      appId: "A123",
      signingSecret,
    };

    const githubRawBody = JSON.stringify({ action: "opened", issue: { number: 1 } });
    const githubSig = `sha256=${createHmac("sha256", "gh_webhook_secret").update(githubRawBody).digest("hex")}`;

    const db = createFakeDb({
      plugins: [managedRow],
      chatEndpoints: [
        {
          id: endpointId,
          companyId: COMPANY_A,
          provider: "github",
          status: "active",
          setup: { github: { cloudRegistrationId: registrationId } },
        },
      ],
    });
    const env = managedEnv({ autoInstall: [MANAGED_CATALOG_KEY] });

    const ackedBatches: string[][] = [];
    const workerManager = createFakeWorkerManager(["plug-managed"], async (_id, method, params) => {
      if (method === "runChannelBrokerOperation") {
        return { instanceId: "inst_sig_test", environment: "test" };
      }
      if (method === "leaseBrokerEvents") {
        return {
          leaseId: "lease-sig-1",
          eventWakeVersion: 1,
          events: [
            {
              id: tamperedSlackEventId,
              provider: "slack",
              event: "event_callback",
              action: null,
              installationId: bindingId,
              repositoryId: null,
              createdAt: acceptedAt,
              bindingIds: [bindingId],
              payload: {
                slackEvent: {
                  version: 1,
                  bindingId,
                  companyId: COMPANY_A,
                  endpointId,
                  publicId: slackBinding.publicId,
                  connectionId: slackBinding.connectionId,
                  runtimeGeneration: 1,
                  teamId: "T123",
                  appId: "A123",
                  eventId: "Ev123",
                  acceptedAt,
                  rawBody: slackRawB64,
                  timestamp: String(nowSec),
                  signature: tamperedSlackSig,
                },
              },
            },
            {
              id: validSlackEventId,
              provider: "slack",
              event: "event_callback",
              action: null,
              installationId: bindingId,
              repositoryId: null,
              createdAt: acceptedAt,
              bindingIds: [bindingId],
              payload: {
                slackEvent: {
                  version: 1,
                  bindingId,
                  companyId: COMPANY_A,
                  endpointId,
                  publicId: slackBinding.publicId,
                  connectionId: slackBinding.connectionId,
                  runtimeGeneration: 1,
                  teamId: "T123",
                  appId: "A123",
                  eventId: "Ev123",
                  acceptedAt,
                  rawBody: slackRawB64,
                  timestamp: String(nowSec),
                  signature: validSlackSig,
                },
              },
            },
            {
              id: "gh_bot_evt_1",
              provider: "github",
              event: "issues",
              action: "opened",
              installationId: `gateway:${registrationId}`,
              repositoryId: null,
              createdAt: acceptedAt,
              bindingIds: [`github-app:${registrationId}`],
              payload: {
                githubApp: {
                  registrationId,
                  rawBody: Buffer.from(githubRawBody, "utf8").toString("base64"),
                  headers: {
                    "x-github-event": "issues",
                    "x-github-delivery": "gh_bot_evt_1",
                    "x-hub-signature-256": githubSig,
                  },
                },
              },
            },
          ],
        };
      }
      if (method === "acknowledgeBrokerEvents") {
        const p = params as { deliveryIds: string[] };
        ackedBatches.push(p.deliveryIds);
        return { acknowledged: p.deliveryIds.length };
      }
      throw new Error(`unexpected ${method}`);
    });

    const verifiedSlackBodies: string[] = [];
    const verifiedGitHubSignatures: string[] = [];
    const unregisterSlack = registerSlackCloudEventIngress(db, async (event) => {
      await receiveSlackCloudEvent(event, slackBinding, async (req) => {
        verifiedSlackBodies.push(await req.text());
        return new Response("ok", { status: 200 });
      });
    });
    const unregisterGitHub = registerGitHubBotCloudIngress(db, async (_endpoint, req) => {
      verifiedGitHubSignatures.push(req.headers.get("x-hub-signature-256") ?? "");
      expect(await req.text()).toBe(githubRawBody);
    });

    try {
      const eventSvc = githubConnectionEventService(db, {
        pluginWorkerManager: workerManager,
        env,
      });
      const result = await eventSvc.pollOnce();
      expect(result).toEqual({
        leased: 3,
        processed: 2,
        duplicate: 0,
        ignored: 0,
        failed: 1,
      });
      // Tampered Slack event was REJECTED by Core HMAC verification and NOT acknowledged
      expect(verifiedSlackBodies).toEqual([slackBody]);
      expect(verifiedGitHubSignatures).toEqual([githubSig]);
      expect(ackedBatches).toEqual([[validSlackEventId, "gh_bot_evt_1"]]);
    } finally {
      unregisterSlack();
      unregisterGitHub();
    }
  });

  it("falls back cleanly to legacy connector when no authorized webhooks.broker.provide plugin is active", async () => {
    const db = createFakeDb({
      plugins: [
        {
          id: "plug-third-party",
          pluginKey: THIRD_PARTY_PLUGIN_KEY,
          status: "ready",
          manifestJson: makeManifest(THIRD_PARTY_PLUGIN_KEY),
        },
      ],
    });
    const workerManager = createFakeWorkerManager(["plug-third-party"], async () => {
      throw new Error("third-party plugin must never be called for instance-wide leasing");
    });

    expect(
      await resolveInstanceWebhookBrokerConnector(db, { workerManager, env: {} }),
    ).toBeNull();
  });

  it("rejects forged/unsigned normalized GitHub and Photon events from a plugin worker before any DB mutation", async () => {
    const managedRow: FakePluginRow = {
      id: "plug-managed",
      pluginKey: MANAGED_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_KEY),
    };
    const mutations: string[] = [];
    const bindingId = "grant-1_99999";
    const db = createFakeDb({
      plugins: [managedRow],
      githubBindings: [
        {
          grant: {
            id: "grant-1",
            companyId: COMPANY_A,
            connectionId: "conn-1",
            kind: "user",
            subjectUserId: "user-1",
            subjectAgentId: null,
            status: "active",
            providerTenant: { github: { installationIds: ["99999"], repositoryCount: 3 } },
          },
          connection: {
            id: "conn-1",
            companyId: COMPANY_A,
            status: "active",
            enabled: true,
            config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } },
          },
        },
      ],
      onMutation: (op) => mutations.push(op),
    });
    const env = managedEnv({ autoInstall: [MANAGED_CATALOG_KEY] });
    const ackedBatches: string[][] = [];
    const createdAt = new Date().toISOString();
    const workerManager = createFakeWorkerManager(["plug-managed"], async (_id, method, params) => {
      if (method === "runChannelBrokerOperation") return { instanceId: "inst_forged", environment: "test" };
      if (method === "leaseBrokerEvents") {
        return {
          leaseId: "lease-forged-1",
          eventWakeVersion: 1,
          events: [
            {
              id: "forged_gh_install_del",
              provider: "github",
              event: "installation",
              action: "deleted",
              installationId: "99999",
              repositoryId: null,
              createdAt,
              bindingIds: [bindingId],
              payload: { event: "installation", action: "deleted", installationId: "99999" },
            },
            {
              id: "forged_gh_pr_merge",
              provider: "github",
              event: "pull_request",
              action: "closed",
              installationId: "99999",
              repositoryId: "42",
              createdAt,
              bindingIds: [bindingId],
              payload: { repository: "acme/repo", number: 7, state: "closed", merged: true },
            },
            {
              id: "forged_photon_msg",
              provider: "imessage-photon",
              event: "message.received",
              action: null,
              installationId: `photon-receiver:${"c".repeat(64)}`,
              repositoryId: null,
              createdAt,
              bindingIds: [`photon-receiver:${"c".repeat(64)}`],
              payload: { photonEvent: { version: 1, binding: { endpointId: "ep-1" }, rawFrame: "AAAA" } },
            },
            {
              id: "forged_gh_app_no_sig",
              provider: "github",
              event: "issues",
              action: "opened",
              installationId: "gateway:reg-1",
              repositoryId: null,
              createdAt,
              bindingIds: ["github-app:reg-1"],
              payload: { githubApp: { registrationId: "reg-1", rawBody: "e30=", headers: { "x-github-event": "issues" } } },
            },
          ],
        };
      }
      if (method === "acknowledgeBrokerEvents") {
        ackedBatches.push((params as { deliveryIds: string[] }).deliveryIds);
        return { acknowledged: (params as { deliveryIds: string[] }).deliveryIds.length };
      }
      throw new Error(`unexpected ${method}`);
    });

    const eventSvc = githubConnectionEventService(db, { pluginWorkerManager: workerManager, env });
    const result = await eventSvc.pollOnce();
    expect(result).toEqual({ leased: 4, processed: 0, duplicate: 0, ignored: 0, failed: 4 });
    expect(mutations).toEqual([]);
    expect(ackedBatches).toEqual([]);
  });

  it("accepts normalized GitHub and Photon events only with a valid host-pinned Ed25519 brokerEventJws and rejects tampered ones", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const { privateKey: wrongPrivateKey } = generateKeyPairSync("ed25519");
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "broker-key-1", use: "sig", alg: "EdDSA" };
    const nowDate = new Date("2099-05-01T00:00:00.000Z");
    const nowSec = Math.floor(nowDate.getTime() / 1000);
    const signEvent = (
      event: Parameters<typeof computeWebhookBrokerEventDigest>[0],
      key: typeof privateKey,
      overrides: Record<string, unknown> = {},
    ) => {
      const hdr = Buffer.from(JSON.stringify({ alg: "EdDSA", kid: "broker-key-1", typ: WEBHOOK_BROKER_EVENT_JWS_TYPE })).toString("base64url");
      const claims = {
        v: 1,
        iss: "paperclip-cloud",
        aud: WEBHOOK_BROKER_EVENT_JWS_AUDIENCE,
        sub: "inst_pinned_1",
        env: "production",
        leaseId: "lease-signed-1",
        iat: nowSec - 10,
        exp: nowSec + 300,
        eventSha256: computeWebhookBrokerEventDigest(event),
        ...overrides,
      };
      const pay = Buffer.from(JSON.stringify(claims)).toString("base64url");
      const sig = sign(null, Buffer.from(`${hdr}.${pay}`, "ascii"), key).toString("base64url");
      return `${hdr}.${pay}.${sig}`;
    };

    const validGhEvent = {
      id: "signed_gh_pr_1",
      provider: "github" as const,
      event: "pull_request",
      action: "closed",
      installationId: "99999",
      repositoryId: "42",
      createdAt: nowDate.toISOString(),
      bindingIds: ["grant-1_99999"],
      payload: { repository: "acme/repo", number: 7, state: "closed", merged: true },
    };
    const validPhotonEvent = {
      id: "signed_photon_1",
      provider: "imessage-photon" as const,
      event: "message.received",
      action: null,
      installationId: `photon-receiver:${"d".repeat(64)}`,
      repositoryId: null,
      createdAt: nowDate.toISOString(),
      bindingIds: [`photon-receiver:${"d".repeat(64)}`],
      payload: { photonEvent: { version: 1 } },
    };
    const tamperedGhEvent = { ...validGhEvent, id: "tampered_gh_1" };
    const tamperedJws = signEvent(tamperedGhEvent, privateKey);
    const wrongKeyEvent = { ...validGhEvent, id: "wrong_key_gh_1" };
    const wrongLeaseEvent = { ...validGhEvent, id: "wrong_lease_gh_1" };
    const expiredEvent = { ...validGhEvent, id: "expired_gh_1" };

    const env = managedEnv(
      { autoInstall: [MANAGED_CATALOG_KEY] },
      {
        [WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY]: JSON.stringify({ keys: [jwk] }),
        [WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY]: "inst_pinned_1",
      },
    );
    const managedRow: FakePluginRow = {
      id: "plug-managed",
      pluginKey: MANAGED_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_KEY),
    };
    const db = createFakeDb({ plugins: [managedRow] });
    const workerManager = createFakeWorkerManager(["plug-managed"], async (_id, method) => {
      if (method === "runChannelBrokerOperation") return { instanceId: "inst_pinned_1", environment: "production" };
      if (method === "leaseBrokerEvents") {
        return {
          leaseId: "lease-signed-1",
          eventWakeVersion: 1,
          events: [
            { ...validGhEvent, brokerEventJws: signEvent(validGhEvent, privateKey) },
            { ...validPhotonEvent, brokerEventJws: signEvent(validPhotonEvent, privateKey) },
            // Payload mutated after signing (merged flipped / action altered)
            { ...tamperedGhEvent, action: "deleted", brokerEventJws: tamperedJws },
            // Signed by wrong private key
            { ...wrongKeyEvent, brokerEventJws: signEvent(wrongKeyEvent, wrongPrivateKey) },
            // Replayed from a different leaseId
            { ...wrongLeaseEvent, brokerEventJws: signEvent(wrongLeaseEvent, privateKey, { leaseId: "lease-other" }) },
            // Expired attestation
            { ...expiredEvent, brokerEventJws: signEvent(expiredEvent, privateKey, { iat: nowSec - 600, exp: nowSec - 5 }) },
          ],
        };
      }
      throw new Error(`unexpected ${method}`);
    });

    const broker = await resolveInstanceWebhookBrokerConnector(db, {
      workerManager,
      env,
      now: () => nowDate,
    });
    const lease = await broker!.leaseEvents({ subject: "user-1", companyId: COMPANY_A, eventWakeVersion: 1 });
    expect(lease?.events.map((e) => e.id)).toEqual(["signed_gh_pr_1", "signed_photon_1"]);
    expect(lease?.failedEventIds).toEqual(["tampered_gh_1", "wrong_key_gh_1", "wrong_lease_gh_1", "expired_gh_1"]);
    // brokerEventJws is stripped from verified events and redacted in payload logs
    expect("brokerEventJws" in (lease?.events[0] ?? {})).toBe(false);
    expect(redactWebhookBrokerRpcPayload({ brokerEventJws: "a.b.c" })).toEqual({ brokerEventJws: "[REDACTED]" });
  });
});
