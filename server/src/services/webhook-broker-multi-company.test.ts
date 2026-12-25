import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatActions,
  chatEndpoints,
  connectionGrants,
  pluginCompanySettings,
  pluginConfig,
  plugins,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1, WebhookBrokerChannel } from "@paperclipai/shared";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { registerGitHubBotCloudIngress } from "./chat-github-cloud-ingress.js";
import {
  listCompanyScopedWebhookBrokerConnectors,
  type WebhookBrokerConnector,
} from "./webhook-broker-plugin.js";
import { githubConnectionEventService } from "./github-connection-events.js";
import {
  reconcilePendingSlackCloudEnrollments,
  registerSlackCloudEnrollmentOwner,
  resolveSlackEventsConnectorIdentity,
} from "./chat-channels/slack/cloud-enrollment.js";
import {
  createSlackCloudEventIngress,
  dispatchSlackCloudEvent,
} from "./chat-channels/slack/cloud-ingress.js";
import {
  createSlackFormConnectorAccess,
  reconcilePendingSlackFormWork,
} from "./chat-channels/slack/form-owner.js";
import {
  computeWebhookBrokerEventDigest,
  WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY,
  WEBHOOK_BROKER_EVENT_JWS_AUDIENCE,
  WEBHOOK_BROKER_EVENT_JWS_TYPE,
  WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY,
} from "./webhook-broker-event-auth.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const ENDPOINT_A = "33333333-3333-4333-8333-333333333333";
const ENDPOINT_B = "44444444-4444-4444-8444-444444444444";
const CONNECTION_A = "55555555-5555-4555-8555-555555555555";
const CONNECTION_B = "66666666-6666-4666-8666-666666666666";
const MANAGED_CATALOG_KEY = "cloud-webhook-broker";
const MANAGED_PLUGIN_KEY = "paperclip.cloud-webhook-broker";
const MANAGED_CATALOG_KEY_B = "cloud-webhook-broker-b";
const MANAGED_PLUGIN_KEY_B = "paperclip.cloud-webhook-broker-b";
const THIRD_PARTY_PLUGIN_KEY = "acme.company-webhook-broker";

function makeManifest(id: string, channels: WebhookBrokerChannel[]): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version: "1.0.0",
    displayName: id,
    description: "Multi-company webhook broker test plugin",
    author: "Tests",
    categories: ["connector"],
    capabilities: ["webhooks.broker.provide"],
    webhookBroker: { channels },
    entrypoints: { worker: "dist/worker.js" },
  };
}

function makeLegacyConnectorEnv(instanceId: string, environment: "staging" | "production"): NodeJS.ProcessEnv {
  const signKey = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const sealKey = generateKeyPairSync("x25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  return {
    PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: "http://127.0.0.1:1",
    PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: instanceId,
    PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: environment,
    PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: signKey,
    PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: sealKey,
  };
}

function extractStrings(node: unknown, out: string[] = []): string[] {
  if (typeof node === "string") { out.push(node); return out; }
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const item of node) extractStrings(item, out); return out; }
  if ("value" in node) extractStrings((node as { value: unknown }).value, out);
  if ("queryChunks" in node && Array.isArray((node as { queryChunks: unknown[] }).queryChunks)) {
    for (const chunk of (node as { queryChunks: unknown[] }).queryChunks) extractStrings(chunk, out);
  }
  return out;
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

describe("webhook broker multi-company leasing, Slack work reconciliation, and slack-events callback identity", () => {
  let root: string;

  async function writeManagedDistributionPlugins(entries: Array<{ key: string; pluginKey: string }>) {
    const catalogPlugins: Array<{
      key: string;
      pluginKey: string;
      version: string;
      directory: string;
      digest: string;
    }> = [];
    for (const { key, pluginKey } of entries) {
      const directory = path.join(root, "distribution", key);
      await mkdir(path.join(directory, "dist"), { recursive: true });
      await writeFile(
        path.join(directory, "package.json"),
        JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
      );
      await writeFile(path.join(directory, "dist/manifest.js"), "export default {};");
      await writeFile(path.join(directory, "dist/worker.js"), "export {};");
      catalogPlugins.push({
        key,
        pluginKey,
        version: "1.0.0",
        directory: key,
        digest: distributionBundleDigest(directory),
      });
    }
    await writeFile(
      path.join(root, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: catalogPlugins,
      }),
    );
  }

  async function writeManagedDistributionPlugin(key: string, pluginKey: string) {
    await writeManagedDistributionPlugins([{ key, pluginKey }]);
  }

  function managedEnv(extra: NodeJS.ProcessEnv = {}, autoInstall: readonly string[] = [MANAGED_CATALOG_KEY]): NodeJS.ProcessEnv {
    return {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: [...autoInstall] },
      }),
      ...extra,
    };
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "webhook-broker-multi-company-"));
    await writeManagedDistributionPlugin(MANAGED_CATALOG_KEY, MANAGED_PLUGIN_KEY);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("drains a company-configured third-party broker for Company A and rejects cross-company events targeting Company B", async () => {
    const nowDate = new Date("2099-07-01T00:00:00.000Z");
    const nowSec = Math.floor(nowDate.getTime() / 1000);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k-company-a", use: "sig", alg: "EdDSA" };

    const regA = "reg_company_a";
    const regB = "reg_company_b";
    const rawBodyA = JSON.stringify({ action: "opened", issue: { number: 10 } });
    const rawBodyB = JSON.stringify({ action: "opened", issue: { number: 20 } });
    const sigA = `sha256=${createHmac("sha256", "sec-a").update(rawBodyA).digest("hex")}`;
    const sigB = `sha256=${createHmac("sha256", "sec-b").update(rawBodyB).digest("hex")}`;

    const endpointRows = [
      { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: regA } } },
      { id: ENDPOINT_B, companyId: COMPANY_B, provider: "github", status: "active", setup: { github: { cloudRegistrationId: regB } } },
    ];
    const bindingRows = [
      {
        grant: { id: "grant-a", companyId: COMPANY_A, connectionId: CONNECTION_A, kind: "user", subjectUserId: "u-a", subjectAgentId: null, status: "active", providerTenant: { github: { installationIds: ["111"] } } },
        connection: { id: CONNECTION_A, companyId: COMPANY_A, status: "active", enabled: true, config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } } },
      },
      {
        grant: { id: "grant-b", companyId: COMPANY_B, connectionId: CONNECTION_B, kind: "user", subjectUserId: "u-b", subjectAgentId: null, status: "active", providerTenant: { github: { installationIds: ["222"] } } },
        connection: { id: CONNECTION_B, companyId: COMPANY_B, status: "active", enabled: true, config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } } },
      },
    ];
    const thirdPartyPlugin = {
      id: "plug-third-party-a",
      pluginKey: THIRD_PARTY_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(THIRD_PARTY_PLUGIN_KEY, ["github-app"]),
    };

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) {
            return { where: () => ({ orderBy: async () => [thirdPartyPlugin] }) };
          }
          if (table === pluginCompanySettings) {
            return { where: async () => [] };
          }
          if (table === pluginConfig) {
            return {
              where: async (cond: unknown) => {
                const vals = extractStrings(cond);
                const row = { pluginId: "plug-third-party-a", companyId: COMPANY_A };
                if (vals.includes(COMPANY_B) && !vals.includes(COMPANY_A)) return [];
                return vals.includes(row.pluginId) ? [row] : [];
              },
            };
          }
          if (table === connectionGrants) {
            return { innerJoin: () => ({ where: () => Object.assign(Promise.resolve(bindingRows), { limit: async () => bindingRows.slice(0, 1) }) }) };
          }
          if (table === chatEndpoints) {
            return {
              where: (cond: unknown) => {
                const vals = extractStrings(cond);
                const matches = vals.includes(regA)
                  ? endpointRows.filter((e) => e.id === ENDPOINT_A)
                  : vals.includes(regB)
                    ? endpointRows.filter((e) => e.id === ENDPOINT_B)
                    : endpointRows;
                return Object.assign(Promise.resolve(matches), {
                  limit: async () => matches.slice(0, 1),
                  orderBy: async () => [],
                });
              },
            };
          }
          return { where: () => Object.assign(Promise.resolve([]), { limit: async () => [], orderBy: () => Object.assign(Promise.resolve([]), { limit: async () => [] }) }) };
        },
      }),
    } as unknown as Db;

    const signEvent = (event: Parameters<typeof computeWebhookBrokerEventDigest>[0], leaseId: string) => {
      const hdr = Buffer.from(JSON.stringify({ alg: "EdDSA", kid: "k-company-a", typ: WEBHOOK_BROKER_EVENT_JWS_TYPE })).toString("base64url");
      const pay = Buffer.from(JSON.stringify({
        v: 1, iss: "third-party-broker", aud: WEBHOOK_BROKER_EVENT_JWS_AUDIENCE,
        sub: "inst_third_party", env: "production", leaseId, iat: nowSec - 5, exp: nowSec + 300,
        eventSha256: computeWebhookBrokerEventDigest(event),
      })).toString("base64url");
      const sig = sign(null, Buffer.from(`${hdr}.${pay}`, "ascii"), privateKey).toString("base64url");
      return `${hdr}.${pay}.${sig}`;
    };

    const companyABotEvent = {
      id: "evt_company_a_bot",
      provider: "github" as const,
      event: "issues",
      action: "opened",
      installationId: `gateway:${regA}`,
      repositoryId: null,
      createdAt: nowDate.toISOString(),
      bindingIds: [`github-app:${regA}`],
      payload: {
        githubApp: {
          registrationId: regA,
          rawBody: Buffer.from(rawBodyA, "utf8").toString("base64"),
          headers: { "x-github-event": "issues", "x-github-delivery": "evt_company_a_bot", "x-hub-signature-256": sigA },
        },
      },
    };
    const crossCompanyBotEvent = {
      id: "evt_company_b_bot_forged",
      provider: "github" as const,
      event: "issues",
      action: "opened",
      installationId: `gateway:${regB}`,
      repositoryId: null,
      createdAt: nowDate.toISOString(),
      bindingIds: [`github-app:${regB}`],
      payload: {
        githubApp: {
          registrationId: regB,
          rawBody: Buffer.from(rawBodyB, "utf8").toString("base64"),
          headers: { "x-github-event": "issues", "x-github-delivery": "evt_company_b_bot_forged", "x-hub-signature-256": sigB },
        },
      },
    };
    const crossCompanyBindingEvent = {
      id: "evt_company_b_binding_forged",
      provider: "github" as const,
      event: "pull_request",
      action: "closed",
      installationId: "222",
      repositoryId: "99",
      createdAt: nowDate.toISOString(),
      bindingIds: ["grant-b_222"],
      payload: { repository: "other/repo", number: 5, state: "closed", merged: true },
    };

    const ackedBatches: string[][] = [];
    const leasedForCompanies: string[] = [];
    const workerManager = createWorkerManager(["plug-third-party-a"], async (_id, method, params) => {
      if (method === "runChannelBrokerOperation") return { instanceId: "inst_third_party", environment: "production" };
      if (method === "leaseBrokerEvents") {
        leasedForCompanies.push((params as { companyId: string }).companyId);
        return {
          leaseId: "lease-company-a",
          eventWakeVersion: 1,
          events: [
            { ...companyABotEvent, brokerEventJws: signEvent(companyABotEvent, "lease-company-a") },
            { ...crossCompanyBotEvent, brokerEventJws: signEvent(crossCompanyBotEvent, "lease-company-a") },
            { ...crossCompanyBindingEvent, brokerEventJws: signEvent(crossCompanyBindingEvent, "lease-company-a") },
          ],
        };
      }
      if (method === "acknowledgeBrokerEvents") {
        const ids = (params as { deliveryIds: string[] }).deliveryIds;
        ackedBatches.push(ids);
        return { acknowledged: ids.length };
      }
      throw new Error(`unexpected ${method}`);
    });

    const deliveredEndpoints: string[] = [];
    const unregisterGh = registerGitHubBotCloudIngress(db, async (ep) => {
      deliveredEndpoints.push(ep.companyId);
    });

    try {
      const env: NodeJS.ProcessEnv = {
        [WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY]: JSON.stringify({ keys: [jwk] }),
        [WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY]: "inst_third_party",
      };
      const service = githubConnectionEventService(db, {
        pluginWorkerManager: workerManager,
        env,
        now: () => nowDate,
      });
      const result = await service.pollOnce();
      expect(leasedForCompanies).toEqual([COMPANY_A]);
      // Company A's bot event processed; BOTH Company B events rejected and NOT acknowledged!
      expect(result).toEqual({ leased: 3, processed: 1, duplicate: 0, ignored: 0, failed: 2 });
      expect(deliveredEndpoints).toEqual([COMPANY_A]);
      expect(ackedBatches).toEqual([["evt_company_a_bot"]]);
    } finally {
      unregisterGh();
    }
  });

  it("reconciles BOTH Company A (managed plugin identity A) and Company B (managed plugin identity B) for Slack form work and enrollment recovery", async () => {
    await writeManagedDistributionPlugins([
      { key: MANAGED_CATALOG_KEY, pluginKey: MANAGED_PLUGIN_KEY },
      { key: MANAGED_CATALOG_KEY_B, pluginKey: MANAGED_PLUGIN_KEY_B },
    ]);
    const nowDate = new Date("2099-08-01T12:00:00.000Z");
    const dueAt = new Date("2099-08-01T11:59:00.000Z").toISOString();
    const managedRow = {
      id: "plug-managed",
      pluginKey: MANAGED_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_KEY, ["slack-events", "slack-forms"]),
    };
    const companyBPluginRow = {
      id: "plug-managed-b",
      pluginKey: MANAGED_PLUGIN_KEY_B,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_KEY_B, ["slack-events", "slack-forms"]),
    };
    const env = managedEnv(
      makeLegacyConnectorEnv("inst_legacy_unused", "production"),
      [MANAGED_CATALOG_KEY, MANAGED_CATALOG_KEY_B],
    );
    const workerManager = createWorkerManager(["plug-managed", "plug-managed-b"], async (pluginId, _method, params) => {
      const p = params as { operation: Record<string, unknown> };
      if (p.operation.kind === "identity") {
        return pluginId === "plug-managed"
          ? { instanceId: "inst_plugin_A", environment: "staging" }
          : { instanceId: "inst_plugin_B", environment: "production" };
      }
      return { ok: true };
    });

    // Company A uses managed plugin A (inst_plugin_A / staging);
    // Company B disables managed plugin A and uses managed plugin B (inst_plugin_B / production).
    const companySettings = [{ pluginId: "plug-managed", companyId: COMPANY_B, enabled: false }];
    const companyConfigs: Array<{ pluginId: string; companyId: string }> = [];

    // 1. Multi-company Slack enrollment recovery (connector_configuration_unavailable)
    const enrollmentEndpoints = [
      {
        id: ENDPOINT_A,
        companyId: COMPANY_A,
        provider: "slack",
        publicId: "a".repeat(43),
        connectionId: CONNECTION_A,
        setup: {
          runtimeGeneration: 1,
          slackCloudIntent: {
            version: 1, id: "intent-a", subject: "user-a", instanceId: "inst_plugin_A",
            companyId: COMPANY_A, endpointId: ENDPOINT_A, publicId: "a".repeat(43), connectionId: CONNECTION_A,
            runtimeGeneration: 1, active: false, attempts: 0, nextAttemptAt: null,
            failureCode: "connector_configuration_unavailable",
          },
        },
      },
      {
        id: ENDPOINT_B,
        companyId: COMPANY_B,
        provider: "slack",
        publicId: "b".repeat(43),
        connectionId: CONNECTION_B,
        setup: {
          runtimeGeneration: 1,
          slackCloudIntent: {
            version: 1, id: "intent-b", subject: "user-b", instanceId: "inst_plugin_B",
            companyId: COMPANY_B, endpointId: ENDPOINT_B, publicId: "b".repeat(43), connectionId: CONNECTION_B,
            runtimeGeneration: 1, active: false, attempts: 0, nextAttemptAt: null,
            failureCode: "connector_configuration_unavailable",
          },
        },
      },
    ];

    // 2. Multi-company Slack form work rows (Company A on inst_plugin_A, Company B on inst_plugin_B)
    const makeBinding = (companyId: string, endpointId: string, connectionId: string, instanceId: string) => ({
      version: 1,
      instanceId,
      companyId,
      endpointId,
      publicId: "p".repeat(43),
      connectionId,
      runtimeGeneration: 1,
      eventBindingId: `slack-event:${"c".repeat(64)}`,
      teamId: "T1",
      appId: "A1",
      credentialFingerprint: "d".repeat(64),
    });
    const formActions: Array<Record<string, unknown>> = [
      {
        id: "77777777-7777-4777-8777-777777777771",
        companyId: COMPANY_A,
        endpointId: ENDPOINT_A,
        kind: "slack_form_grant",
        status: "issued",
        payload: {
          environment: "staging",
          subject: "user-a",
          binding: makeBinding(COMPANY_A, ENDPOINT_A, CONNECTION_A, "inst_plugin_A"),
          grant: { grantId: "grant-a" },
        },
        result: { phase: "staged", nextAttemptAt: dueAt },
      },
      {
        id: "77777777-7777-4777-8777-777777777772",
        companyId: COMPANY_B,
        endpointId: ENDPOINT_B,
        kind: "slack_form_grant",
        status: "issued",
        payload: {
          environment: "production",
          subject: "user-b",
          binding: makeBinding(COMPANY_B, ENDPOINT_B, CONNECTION_B, "inst_plugin_B"),
          grant: { grantId: "grant-b" },
        },
        result: { phase: "staged", nextAttemptAt: dueAt },
      },
    ];

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) return { where: () => ({ orderBy: async () => [managedRow, companyBPluginRow] }) };
          if (table === pluginCompanySettings) {
            return {
              where: async (cond: unknown) => {
                const vals = extractStrings(cond);
                return companySettings.filter((row) => vals.includes(row.companyId) && vals.includes(row.pluginId));
              },
            };
          }
          if (table === pluginConfig) {
            return {
              where: async (cond: unknown) => {
                const vals = extractStrings(cond);
                return companyConfigs.filter((row) => vals.includes(row.companyId) && vals.includes(row.pluginId));
              },
            };
          }
          if (table === chatEndpoints) {
            return {
              where: (cond: unknown) => {
                const vals = extractStrings(cond);
                const specific = enrollmentEndpoints.filter((e) => vals.includes(e.id));
                const list = specific.length > 0 ? specific : enrollmentEndpoints.filter((e) => Boolean(e.setup.slackCloudIntent));
                return Object.assign(Promise.resolve(list), {
                  orderBy: () => Object.assign(Promise.resolve(list), { limit: async (n: number) => list.slice(0, n) }),
                  limit: async () => list.slice(0, 1),
                });
              },
            };
          }
          if (table === chatActions) {
            return {
              where: (cond: unknown) => {
                const vals = extractStrings(cond);
                const byId = formActions.filter((row) => vals.includes(String(row.id)));
                const pending = formActions.filter((row) => (row.result as { nextAttemptAt?: string | null })?.nextAttemptAt !== null);
                const rows = byId.length > 0 ? byId : pending;
                return Object.assign(Promise.resolve(rows), {
                  orderBy: () => Object.assign(Promise.resolve(rows), { limit: async (n: number) => rows.slice(0, n) }),
                  limit: async () => rows.slice(0, 1),
                  for: async () => rows,
                });
              },
            };
          }
          return { where: () => Object.assign(Promise.resolve([]), { limit: async () => [], orderBy: () => Object.assign(Promise.resolve([]), { limit: async () => [] }) }) };
        },
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: (cond: unknown) => {
            if (table === chatActions) {
              const vals = extractStrings(cond);
              for (const row of formActions) {
                if (vals.includes(String(row.id))) {
                  row.status = values.status ?? row.status;
                  row.result = values.result ?? row.result;
                }
              }
            }
            return Promise.resolve([]);
          },
        }),
      }),
      transaction: async (work: (tx: unknown) => Promise<unknown>) => work(db),
    } as unknown as Db;

    // Verify BOTH Company A and Company B enrollment recovery intents run across two passes
    const recoveredEndpoints: string[] = [];
    const unregisterOwner = registerSlackCloudEnrollmentOwner(db, async (endpointId) => {
      recoveredEndpoints.push(endpointId);
      const target = enrollmentEndpoints.find((e) => e.id === endpointId);
      if (target) delete (target.setup as { slackCloudIntent?: unknown }).slackCloudIntent;
    });
    try {
      await reconcilePendingSlackCloudEnrollments(db, nowDate, { workerManager, env });
      await reconcilePendingSlackCloudEnrollments(db, nowDate, { workerManager, env });
      expect(recoveredEndpoints).toEqual([ENDPOINT_A, ENDPOINT_B]);
    } finally {
      unregisterOwner();
    }

    // Verify BOTH Company A (managed plugin A) and Company B (company-scoped plugin B) form work reconcile cleanly!
    const slackForms = createSlackFormConnectorAccess(db, { workerManager, env });
    expect(await slackForms.identity(COMPANY_A)).toEqual({ instanceId: "inst_plugin_A", environment: "staging" });
    expect(await slackForms.identity(COMPANY_B)).toEqual({ instanceId: "inst_plugin_B", environment: "production" });

    const publishedGrants: string[] = [];
    const formProtocol = vi.fn(async (input: { companyId: string; operation: Record<string, unknown> }) => {
      publishedGrants.push(`${input.companyId}:${String((input.operation.grant as { grantId: string }).grantId)}`);
      return { grant: input.operation.grant };
    });
    const report = vi.fn();

    await reconcilePendingSlackFormWork(
      db,
      {
        identity: (companyId) => slackForms.identity(companyId),
        protocol: formProtocol,
        resolveBotToken: async () => "xoxb-unused",
        report,
      },
      nowDate,
    );
    await reconcilePendingSlackFormWork(
      db,
      {
        identity: (companyId) => slackForms.identity(companyId),
        protocol: formProtocol,
        resolveBotToken: async () => "xoxb-unused",
        report,
      },
      nowDate,
    );

    expect(report).not.toHaveBeenCalled();
    expect(publishedGrants).toEqual([`${COMPANY_A}:grant-a`, `${COMPANY_B}:grant-b`]);
  });

  it("handles slackCallback deliveries with a broker plugin declaring ONLY slack-events (not slack-forms)", async () => {
    const eventsOnlyPlugin = {
      id: "plug-slack-events-only",
      pluginKey: MANAGED_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_KEY, ["slack-events"]),
    };
    const env = managedEnv();
    const workerManager = createWorkerManager(["plug-slack-events-only"], async (_id, _method, params) => {
      const p = params as { operation: Record<string, unknown> };
      if (p.operation.kind === "identity") return { instanceId: "inst_events_only", environment: "staging" };
      return { available: true };
    });

    const signingSecret = "slack_callback_signing_secret";
    const bindingId = `slack-event:${"e".repeat(64)}`;
    const endpoint = {
      id: ENDPOINT_A,
      companyId: COMPANY_A,
      publicId: "q".repeat(43),
      connectionId: CONNECTION_A,
      provider: "slack",
      status: "active",
      providerAccountId: "T123",
      setup: {
        runtimeGeneration: 1,
        slackCloudInstanceId: "inst_events_only",
        slackCloudEvents: {
          version: 1,
          bindingId,
          runtimeGeneration: 1,
          teamId: "T123",
          appId: "A123",
        },
      },
    };

    const db = {
      select: () => {
        let table: unknown;
        let joined = false;
        const rows = () => {
          if (table === plugins) return [eventsOnlyPlugin];
          if (table === pluginCompanySettings || table === pluginConfig) return [];
          if (joined) return [{ endpoint, connection: { status: "active", enabled: true } }];
          if (table === chatEndpoints) return [endpoint];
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
      },
    } as unknown as Db;

    // Verify slackForms.identity skips this plugin (does NOT declare slack-forms),
    // while resolveSlackEventsConnectorIdentity resolves it cleanly!
    const slackForms = createSlackFormConnectorAccess(db, { workerManager, env });
    expect(await slackForms.identity(COMPANY_A)).toBeNull();
    expect(await resolveSlackEventsConnectorIdentity(db, COMPANY_A, { workerManager, env })).toEqual({
      instanceId: "inst_events_only",
      environment: "staging",
    });

    const receivedWebhooks: string[] = [];
    const unregisterIngress = createSlackCloudEventIngress(db, {
      connectorIdentity: async (companyId?: string) =>
        (await resolveSlackEventsConnectorIdentity(db, companyId, { workerManager, env })) ?? undefined,
      withCredentialMutationLease: async (_ep, work) =>
        work({ assertOwned: async () => {} } as Parameters<typeof work>[0]),
      resolveCredentials: async () => ({ signingSecret }),
      runtimeGeneration: () => 1,
      handleWebhook: async (_publicId, _provider, request) => {
        receivedWebhooks.push(await request.text());
        return new Response("ok", { status: 200 });
      },
    });

    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const acceptedAt = new Date(nowSec * 1000).toISOString();
      const commandBody = new URLSearchParams({
        command: "/paperclip",
        text: "status",
        trigger_id: "trig_1",
        team_id: "T123",
        api_app_id: "A123",
        user_id: "U123",
        channel_id: "C123",
      }).toString();
      const rawBody = Buffer.from(commandBody, "utf8").toString("base64");
      const signature = `v0=${createHmac("sha256", signingSecret).update(`v0:${nowSec}:`).update(Buffer.from(commandBody, "utf8")).digest("hex")}`;
      const digest = createHash("sha256").update(JSON.stringify([bindingId, String(nowSec), rawBody])).digest("hex");

      await dispatchSlackCloudEvent(db, {
        id: `slack_callback_${digest}`,
        provider: "slack",
        event: "command",
        installationId: bindingId,
        bindingIds: [bindingId],
        createdAt: acceptedAt,
        payload: {
          slackCallback: {
            version: 1,
            lane: "command",
            teamId: "T123",
            appId: "A123",
            userId: "U123",
            channelId: "C123",
            instanceId: "inst_events_only",
            environment: "staging",
            bindingId,
            companyId: COMPANY_A,
            endpointId: ENDPOINT_A,
            publicId: endpoint.publicId,
            connectionId: CONNECTION_A,
            runtimeGeneration: 1,
            acceptedAt,
            timestamp: String(nowSec),
            signature,
            rawBody,
          },
        },
      });

      expect(receivedWebhooks).toEqual([commandBody]);
    } finally {
      unregisterIngress();
    }
  });

  it("deduplicates and caches plugin broker identity probes across multiple companies and invalidates on worker restart", async () => {
    let time = Date.parse("2099-09-01T00:00:00.000Z");
    const sharedPlugin = {
      id: "plug-shared-multi",
      pluginKey: THIRD_PARTY_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(THIRD_PARTY_PLUGIN_KEY, ["github-app"]),
    };
    const companies = [
      "11111111-1111-4111-8111-111111111101",
      "11111111-1111-4111-8111-111111111102",
      "11111111-1111-4111-8111-111111111103",
      "11111111-1111-4111-8111-111111111104",
      "11111111-1111-4111-8111-111111111105",
    ];
    const configRows = companies.map((companyId) => ({ pluginId: sharedPlugin.id, companyId }));
    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) return { where: () => ({ orderBy: async () => [sharedPlugin] }) };
          if (table === pluginCompanySettings) return { where: async () => [] };
          if (table === pluginConfig) {
            return {
              where: async (cond: unknown) => {
                const vals = extractStrings(cond);
                const targeted = companies.filter((id) => vals.includes(id));
                if (targeted.length > 0) {
                  return configRows.filter((row) => targeted.includes(row.companyId));
                }
                return vals.includes(sharedPlugin.id) ? configRows : [];
              },
            };
          }
          return { where: () => Object.assign(Promise.resolve([]), { limit: async () => [], orderBy: () => Object.assign(Promise.resolve([]), { limit: async () => [] }) }) };
        },
      }),
    } as unknown as Db;

    let currentToken = Symbol("worker-gen-1");
    let identityProbes = 0;
    const workerManager = {
      isRunning: (id: string) => id === sharedPlugin.id,
      getWorker: (id: string) =>
        id === sharedPlugin.id
          ? ({ pluginId: id, status: "running", processToken: currentToken } as ReturnType<PluginWorkerManager["getWorker"]>)
          : undefined,
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "runChannelBrokerOperation") {
          identityProbes += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return { instanceId: `inst_shared_${identityProbes}`, environment: "production" };
        }
        throw new Error(`unexpected ${method}`);
      }) as PluginWorkerManager["call"],
    } as unknown as PluginWorkerManager;

    // Pass 1: 5 companies sharing 1 plugin trigger AT MOST 1 concurrent identity probe
    const pass1 = await listCompanyScopedWebhookBrokerConnectors(db, {
      method: "leaseBrokerEvents",
      workerManager,
      env: {},
      now: () => new Date(time),
    });
    expect(pass1).toHaveLength(5);
    expect(identityProbes).toBe(1);
    for (const entry of pass1) {
      expect(entry.connector.instanceIdentity()).toEqual({ instanceId: "inst_shared_1", environment: "production" });
    }

    // Pass 2 (within TTL): cache hit -> ZERO additional probes, and cachedConnectors reused directly
    const cachedMap = new Map<string, WebhookBrokerConnector>(pass1.map((e) => [e.companyId, e.connector]));
    const pass2 = await listCompanyScopedWebhookBrokerConnectors(db, {
      method: "leaseBrokerEvents",
      workerManager,
      env: {},
      now: () => new Date(time + 5_000),
      cachedConnectors: cachedMap,
    });
    expect(identityProbes).toBe(1);
    expect(pass2.map((e) => e.connector)).toEqual(pass1.map((e) => e.connector));

    // Worker restart (new processToken): invalidates cache and probes once across all 5 companies
    currentToken = Symbol("worker-gen-2");
    time += 10_000;
    const pass3 = await listCompanyScopedWebhookBrokerConnectors(db, {
      method: "leaseBrokerEvents",
      workerManager,
      env: {},
      now: () => new Date(time),
      cachedConnectors: cachedMap,
    });
    expect(identityProbes).toBe(2);
    for (const entry of pass3) {
      expect(entry.connector.instanceIdentity()).toEqual({ instanceId: "inst_shared_2", environment: "production" });
    }
  });

  it("does not let a slow/hanging broker identity probe for Company A delay Company B's webhook drain", async () => {
    const nowDate = new Date("2099-09-02T00:00:00.000Z");
    const nowSec = Math.floor(nowDate.getTime() / 1000);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k-fast-b", use: "sig", alg: "EdDSA" };

    const slowPlugin = {
      id: "plug-slow-a",
      pluginKey: "acme.slow-broker-a",
      status: "ready",
      manifestJson: makeManifest("acme.slow-broker-a", ["photon-receiver"]),
    };
    const fastPlugin = {
      id: "plug-fast-b",
      pluginKey: "acme.fast-broker-b",
      status: "ready",
      manifestJson: makeManifest("acme.fast-broker-b", ["github-app"]),
    };
    const regB = "reg_fast_b";
    const rawBodyB = JSON.stringify({ action: "opened", issue: { number: 7 } });
    const sigB = `sha256=${createHmac("sha256", "sec-b").update(rawBodyB).digest("hex")}`;
    const evtB = {
      id: "evt_fast_b_1",
      provider: "github" as const,
      event: "issues",
      action: "opened",
      installationId: `gateway:${regB}`,
      repositoryId: null,
      createdAt: nowDate.toISOString(),
      bindingIds: [`github-app:${regB}`],
      payload: {
        githubApp: {
          registrationId: regB,
          rawBody: Buffer.from(rawBodyB, "utf8").toString("base64"),
          headers: { "x-github-event": "issues", "x-github-delivery": "evt_fast_b_1", "x-hub-signature-256": sigB },
        },
      },
    };
    const hdr = Buffer.from(JSON.stringify({ alg: "EdDSA", kid: "k-fast-b", typ: WEBHOOK_BROKER_EVENT_JWS_TYPE })).toString("base64url");
    const pay = Buffer.from(JSON.stringify({
      v: 1, iss: "fast-broker", aud: WEBHOOK_BROKER_EVENT_JWS_AUDIENCE,
      sub: "inst_fast_b", env: "production", leaseId: "lease-fast-b", iat: nowSec - 5, exp: nowSec + 300,
      eventSha256: computeWebhookBrokerEventDigest(evtB),
    })).toString("base64url");
    const signedEvtB = {
      ...evtB,
      brokerEventJws: `${hdr}.${pay}.${sign(null, Buffer.from(`${hdr}.${pay}`, "ascii"), privateKey).toString("base64url")}`,
    };

    const configRows = [
      { pluginId: slowPlugin.id, companyId: COMPANY_A },
      { pluginId: fastPlugin.id, companyId: COMPANY_B },
    ];
    const endpointB = { id: ENDPOINT_B, companyId: COMPANY_B, provider: "github", status: "active", setup: { github: { cloudRegistrationId: regB } } };
    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) return { where: () => ({ orderBy: async () => [slowPlugin, fastPlugin] }) };
          if (table === pluginCompanySettings) return { where: async () => [] };
          if (table === pluginConfig) {
            return {
              where: async (cond: unknown) => {
                const vals = extractStrings(cond);
                return configRows.filter((row) =>
                  vals.includes(row.pluginId) && (!vals.some((v) => v === COMPANY_A || v === COMPANY_B) || vals.includes(row.companyId)),
                );
              },
            };
          }
          if (table === connectionGrants) {
            return { innerJoin: () => ({ where: () => Object.assign(Promise.resolve([]), { limit: async () => [] }) }) };
          }
          if (table === chatEndpoints) {
            return {
              where: () => Object.assign(Promise.resolve([endpointB]), {
                limit: async () => [endpointB],
                orderBy: () => Object.assign(Promise.resolve([endpointB]), { limit: async () => [endpointB] }),
              }),
            };
          }
          if (table === chatActions) {
            const retainedRow = { id: "act_slow_a", companyId: COMPANY_A, kind: "slack_form_owner", payload: { binding: { instanceId: "inst_slow_a" } }, result: {} };
            return {
              where: (cond: unknown) => {
                const vals = extractStrings(cond);
                const rows = vals.includes(COMPANY_A) ? [retainedRow] : [];
                return Object.assign(Promise.resolve(rows), {
                  limit: async () => rows,
                  orderBy: () => Object.assign(Promise.resolve(rows), { limit: async () => rows }),
                });
              },
            };
          }
          return { where: () => Object.assign(Promise.resolve([]), { limit: async () => [], orderBy: () => Object.assign(Promise.resolve([]), { limit: async () => [] }) }) };
        },
      }),
    } as unknown as Db;

    let releaseSlowIdentity!: () => void;
    let slowIdentityStarted = false;
    let slowIdentityResolved = false;
    let slowIdentityCalls = 0;
    const slowIdentityGate = new Promise<void>((resolve) => { releaseSlowIdentity = resolve; });

    let notifyFastAcked!: () => void;
    const fastAckedPromise = new Promise<void>((resolve) => { notifyFastAcked = resolve; });
    const ackedB: string[][] = [];
    const delivered: string[] = [];

    const workerManager = createWorkerManager([slowPlugin.id, fastPlugin.id], async (id, method, params) => {
      if (method === "runChannelBrokerOperation") {
        if (id === slowPlugin.id) {
          slowIdentityStarted = true;
          slowIdentityCalls += 1;
          await slowIdentityGate;
          slowIdentityResolved = true;
          return { instanceId: "inst_slow_a", environment: "production" };
        }
        return { instanceId: "inst_fast_b", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        if (id === fastPlugin.id) {
          return { leaseId: "lease-fast-b", eventWakeVersion: 1, events: [signedEvtB] };
        }
        return { leaseId: null, eventWakeVersion: 1, events: [] };
      }
      if (method === "acknowledgeBrokerEvents") {
        const ids = (params as { deliveryIds: string[] }).deliveryIds;
        ackedB.push(ids);
        notifyFastAcked();
        return { acknowledged: ids.length };
      }
      throw new Error(`unexpected ${method}`);
    });

    const unregisterGh = registerGitHubBotCloudIngress(db, async (ep) => {
      delivered.push(ep.companyId);
    });
    try {
      const service = githubConnectionEventService(db, {
        pluginWorkerManager: workerManager,
        env: {
          [WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY]: JSON.stringify({ keys: [jwk] }),
          [WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY]: "inst_fast_b",
        },
        now: () => nowDate,
      });
      const pollPromise = service.pollOnce();
      // Company B MUST complete delivery and ack while Company A's identity probe is STILL blocked!
      await fastAckedPromise;
      expect(slowIdentityStarted).toBe(true);
      expect(slowIdentityResolved).toBe(false);
      expect(delivered).toEqual([COMPANY_B]);
      expect(ackedB).toEqual([["evt_fast_b_1"]]);

      releaseSlowIdentity();
      const res = await pollPromise;
      expect(res).toEqual({ leased: 1, processed: 1, duplicate: 0, ignored: 0, failed: 0 });
      expect(slowIdentityResolved).toBe(true);

      // Subsequent delivery pass reuses cached identity for Company A (no second identity probe)
      await service.pollOnce({ forDelivery: true });
      expect(slowIdentityCalls).toBe(1);
    } finally {
      releaseSlowIdentity();
      unregisterGh();
    }
  });
});
