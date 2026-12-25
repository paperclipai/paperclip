import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  chatEndpoints,
  chatSdkState,
  connectionEventDeliveries,
  connectionGrants,
  externalObjects,
  instanceSettings,
  pluginCompanySettings,
  pluginConfig,
  plugins,
  type Db,
} from "@paperclipai/db";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import type { PaperclipPluginManifestV1, WebhookBrokerChannel } from "@paperclipai/shared";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { registerSlackCloudEventIngress } from "./chat-channels/slack/cloud-ingress.js";
import { registerGitHubBotCloudIngress } from "./chat-github-cloud-ingress.js";
import { joinConnectionEventWakeEnrollment } from "./connection-event-wake.js";
import { registerGitHubConnectionEventWork } from "./github-connection-work.js";
import { PHOTON_EXTERNAL_STATE } from "./chat-channels/imessage-photon/external-store.js";
import { photonHash } from "./chat-channels/imessage-photon/external-contract.js";
import {
  computeWebhookBrokerEventDigest,
  WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY,
  WEBHOOK_BROKER_EVENT_JWS_AUDIENCE,
  WEBHOOK_BROKER_EVENT_JWS_TYPE,
  WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY,
} from "./webhook-broker-event-auth.js";
import { resolveManagedPluginsScopes } from "./github-connection-events-drains.js";

const mockDispatchedPhotonEvents: Array<Record<string, unknown>> = [];

vi.mock("./chat-channels/imessage-photon/external-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-channels/imessage-photon/external-runtime.js")>();
  return {
    ...actual,
    dispatchPhotonCloudEvent: vi.fn(async (_db: Db, event: Record<string, unknown>) => {
      mockDispatchedPhotonEvents.push(event);
    }),
  };
});

import { githubConnectionEventService } from "./github-connection-events.js";

const COMPANY_C = "33333333-3333-4333-8333-333333333333";
const ENDPOINT_SLACK = "44444444-4444-4444-8444-444444444444";
const ENDPOINT_PHOTON = "55555555-5555-4555-8555-555555555555";
const CONNECTION_PHOTON = "66666666-6666-4666-8666-666666666666";
const MANAGED_CATALOG_A = "cloud-slack-broker-a";
const MANAGED_CATALOG_B = "cloud-photon-broker-b";
const MANAGED_PLUGIN_A_KEY = "paperclip.cloud-slack-broker-a";
const MANAGED_PLUGIN_B_KEY = "paperclip.cloud-photon-broker-b";
const PHOTON_STATE_KEY = `photon:${createHash("sha256").update(PHOTON_EXTERNAL_STATE).digest("hex")}`;

function makeManifest(id: string, channels: WebhookBrokerChannel[]): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version: "1.0.0",
    displayName: id,
    description: "Channel-partitioned managed broker test plugin",
    author: "Tests",
    categories: ["connector"],
    capabilities: ["webhooks.broker.provide"],
    webhookBroker: { channels },
    entrypoints: { worker: "dist/worker.js" },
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

function makeSigner(instanceId: string, nowSec: number) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: `k-${instanceId}`, use: "sig", alg: "EdDSA" };
  const signEvent = (event: Parameters<typeof computeWebhookBrokerEventDigest>[0], leaseId: string) => {
    const hdr = Buffer.from(JSON.stringify({ alg: "EdDSA", kid: jwk.kid, typ: WEBHOOK_BROKER_EVENT_JWS_TYPE })).toString("base64url");
    const pay = Buffer.from(JSON.stringify({
      v: 1, iss: "test-broker", aud: WEBHOOK_BROKER_EVENT_JWS_AUDIENCE,
      sub: instanceId, env: "production", leaseId, iat: nowSec - 5, exp: nowSec + 300,
      eventSha256: computeWebhookBrokerEventDigest(event),
    })).toString("base64url");
    const sig = sign(null, Buffer.from(`${hdr}.${pay}`, "ascii"), privateKey).toString("base64url");
    return `${hdr}.${pay}.${sig}`;
  };
  return {
    signEvent,
    env: {
      [WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY]: JSON.stringify({ keys: [jwk] }),
      [WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY]: instanceId,
    } as NodeJS.ProcessEnv,
  };
}

function makePhotonFixture(instanceId: string, companyId: string, nowIso: string) {
  const credentialFingerprint = "d".repeat(64);
  const bindingId = `photon-receiver:${photonHash([instanceId, companyId, ENDPOINT_PHOTON, CONNECTION_PHOTON, 1, credentialFingerprint])}`;
  const binding = {
    version: 1,
    bindingId,
    instanceId,
    environment: "production",
    companyId,
    endpointId: ENDPOINT_PHOTON,
    connectionId: CONNECTION_PHOTON,
    runtimeGeneration: 1,
    projectId: "proj-photon",
    lineId: "line-photon",
    phoneNumber: "+15550003333",
    allocation: "dedicated",
    credentialFingerprint,
    intakeAfter: "2099-08-01T00:00:00.000Z",
    maxFrameBytes: 65_536,
  };
  return {
    sdkRow: {
      id: "sdk-photon-c",
      companyId,
      endpointId: ENDPOINT_PHOTON,
      connectionId: CONNECTION_PHOTON,
      stateKey: PHOTON_STATE_KEY,
      value: {
        version: 1,
        handoffId: "99999999-9999-4999-8999-999999999999",
        phase: "external",
        identity: {
          companyId,
          endpointId: ENDPOINT_PHOTON,
          connectionId: CONNECTION_PHOTON,
          runtimeGeneration: 1,
          credentialReferences: credentialFingerprint,
          subject: "photon-user-c",
        },
        binding,
        localResourceId: null,
        acceptedRetirement: null,
        initialSequence: 0,
        joinedSequence: 0,
        acceptedSequence: 0,
        pending: null,
        failure: null,
      },
    },
    event: {
      id: "photon_evt_c",
      provider: "imessage-photon" as const,
      event: "photon.message",
      action: null,
      installationId: bindingId,
      repositoryId: null,
      createdAt: nowIso,
      bindingIds: [bindingId],
      payload: {
        photonEvent: {
          version: 1,
          sequence: 1,
          previousSequence: 0,
          binding,
          frame: { type: "message" },
        },
      },
    },
  };
}

function makeSlackEvent(id: string, companyId: string, nowSec: number, nowIso: string) {
  const rawBody = JSON.stringify({ type: "event_callback", event_id: id });
  const sig = `v0=${createHmac("sha256", "sec").update(`v0:${nowSec}:`).update(rawBody).digest("hex")}`;
  return {
    id,
    provider: "slack" as const,
    event: "event_callback",
    action: null,
    installationId: `slack-event:${"a".repeat(64)}`,
    repositoryId: null,
    createdAt: nowIso,
    bindingIds: [`slack-event:${"a".repeat(64)}`],
    payload: {
      slackEvent: {
        companyId,
        endpointId: ENDPOINT_SLACK,
        rawBody: Buffer.from(rawBody, "utf8").toString("base64"),
        timestamp: String(nowSec),
        signature: sig,
      },
    },
  };
}

describe("channel-partitioned managed webhook broker drains", () => {
  let root: string;

  async function writeManagedCatalog(entries: Array<{ key: string; pluginKey: string }>) {
    const pluginsList = [];
    for (const entry of entries) {
      const directory = path.join(root, "distribution", entry.key);
      await mkdir(path.join(directory, "dist"), { recursive: true });
      await writeFile(
        path.join(directory, "package.json"),
        JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
      );
      await writeFile(path.join(directory, "dist/manifest.js"), "export default {};");
      await writeFile(path.join(directory, "dist/worker.js"), "export {};");
      pluginsList.push({
        key: entry.key,
        pluginKey: entry.pluginKey,
        version: "1.0.0",
        directory: entry.key,
        digest: distributionBundleDigest(directory),
      });
    }
    await writeFile(
      path.join(root, "distribution/catalog.json"),
      JSON.stringify({ schemaVersion: 1, plugins: pluginsList }),
    );
  }

  beforeEach(async () => {
    mockDispatchedPhotonEvents.length = 0;
    root = await mkdtemp(path.join(tmpdir(), "gh-events-channel-drains-"));
    await writeManagedCatalog([
      { key: MANAGED_CATALOG_A, pluginKey: MANAGED_PLUGIN_A_KEY },
      { key: MANAGED_CATALOG_B, pluginKey: MANAGED_PLUGIN_B_KEY },
    ]);
  });

  afterEach(async () => {
    mockDispatchedPhotonEvents.length = 0;
    await rm(root, { recursive: true, force: true });
  });

  it("drains BOTH managed broker A (slack-events) and managed broker B (photon-receiver) for the same company and isolates cross-channel deliveries", async () => {
    const nowDate = new Date("2099-08-10T00:00:00.000Z");
    const nowSec = Math.floor(nowDate.getTime() / 1000);
    const signer = makeSigner("inst_channel_split", nowSec);

    const managedSlack = {
      id: "plug-managed-slack",
      pluginKey: MANAGED_PLUGIN_A_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_A_KEY, ["slack-events"]),
    };
    const managedPhoton = {
      id: "plug-managed-photon",
      pluginKey: MANAGED_PLUGIN_B_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_B_KEY, ["photon-receiver"]),
    };

    const photon = makePhotonFixture("inst_channel_split", COMPANY_C, nowDate.toISOString());
    const slackEvent = makeSlackEvent("slack_evt_c", COMPANY_C, nowSec, nowDate.toISOString());
    const strayPhotonOnSlack = { ...photon.event, id: "stray_photon_on_slack" };
    const straySlackOnPhoton = { ...slackEvent, id: "stray_slack_on_photon" };

    const slackEndpoint = {
      id: ENDPOINT_SLACK,
      companyId: COMPANY_C,
      provider: "slack",
      status: "active",
      setup: { slackCloudEvents: { version: 1, bindingId: `slack-event:${"a".repeat(64)}`, runtimeGeneration: 1 } },
    };

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) {
            return {
              where: () => ({
                orderBy: async () => [managedPhoton, managedSlack].sort((a, b) => a.pluginKey.localeCompare(b.pluginKey)),
              }),
            };
          }
          if (table === pluginCompanySettings || table === pluginConfig) {
            return { where: async () => [] };
          }
          if (table === connectionGrants) {
            return { innerJoin: () => ({ where: () => Object.assign(Promise.resolve([]), { limit: async () => [] }) }) };
          }
          if (table === chatEndpoints) {
            return {
              where: (cond: unknown) => {
                const vals = extractStrings(cond);
                const rows = vals.includes("github") && !vals.includes("slack")
                  ? []
                  : vals.includes("slack") && !vals.includes("github")
                    ? [slackEndpoint]
                    : [];
                return Object.assign(Promise.resolve(rows), {
                  limit: async () => rows.slice(0, 1),
                  orderBy: () => Object.assign(Promise.resolve(rows), { limit: async () => [] }),
                });
              },
            };
          }
          if (table === chatSdkState) {
            return {
              where: () => ({ orderBy: () => ({ limit: async () => [photon.sdkRow] }) }),
              innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [photon.sdkRow] }) }) }),
            };
          }
          return {
            where: () => Object.assign(Promise.resolve([]), {
              limit: async () => [],
              orderBy: () => Object.assign(Promise.resolve([]), { limit: async () => [] }),
            }),
          };
        },
      }),
    } as unknown as Db;

    const env: NodeJS.ProcessEnv = {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: [MANAGED_CATALOG_A, MANAGED_CATALOG_B] },
      }),
      ...signer.env,
    };

    // 1. Direct scope check: BOTH unscoped channel brokers get non-empty scopes for the same companies
    const scopes = await resolveManagedPluginsScopes(
      db,
      [
        { pluginId: managedSlack.id, pluginKey: managedSlack.pluginKey, channels: ["slack-events"] },
        { pluginId: managedPhoton.id, pluginKey: managedPhoton.pluginKey, channels: ["photon-receiver"] },
      ],
      new Set(),
      env,
    );
    expect(scopes.managedScopes).toEqual([
      { pluginId: managedSlack.id, scope: { mode: "all" } },
      { pluginId: managedPhoton.id, scope: { mode: "all" } },
    ]);
    expect(scopes.managedChannelScopes.get(managedSlack.id)).toEqual({
      "slack-events": { mode: "all" },
    });
    expect(scopes.managedChannelScopes.get(managedPhoton.id)).toEqual({
      "photon-receiver": { mode: "all" },
    });

    // 2. End-to-end pollOnce: BOTH brokers drain Company C for their own channel and reject cross-channel events
    const leasedByPlugin = new Map<string, Array<{ subject: string; companyId: string }>>();
    const ackedByPlugin = new Map<string, string[][]>();
    const tokens = new Map([[managedSlack.id, Symbol("slack")], [managedPhoton.id, Symbol("photon")]]);
    const workerManager = {
      isRunning: (id: string) => tokens.has(id),
      getWorker: (id: string) => tokens.has(id) ? { pluginId: id, status: "running", processToken: tokens.get(id) } : undefined,
      call: vi.fn(async (id: string, method: string, params: unknown) => {
        if (method === "runChannelBrokerOperation") {
          return { instanceId: "inst_channel_split", environment: "production" };
        }
        if (method === "leaseBrokerEvents") {
          const p = params as { subject: string; companyId: string };
          leasedByPlugin.set(id, [...(leasedByPlugin.get(id) ?? []), { subject: p.subject, companyId: p.companyId }]);
          if (id === managedSlack.id) {
            return {
              leaseId: "lease-slack",
              eventWakeVersion: 1,
              events: [
                { ...slackEvent, brokerEventJws: signer.signEvent(slackEvent, "lease-slack") },
                { ...strayPhotonOnSlack, brokerEventJws: signer.signEvent(strayPhotonOnSlack, "lease-slack") },
              ],
            };
          }
          return {
            leaseId: "lease-photon",
            eventWakeVersion: 1,
            events: [
              { ...photon.event, brokerEventJws: signer.signEvent(photon.event, "lease-photon") },
              { ...straySlackOnPhoton, brokerEventJws: signer.signEvent(straySlackOnPhoton, "lease-photon") },
            ],
          };
        }
        if (method === "acknowledgeBrokerEvents") {
          const ids = (params as { deliveryIds: string[] }).deliveryIds;
          ackedByPlugin.set(id, [...(ackedByPlugin.get(id) ?? []), ids]);
          return { acknowledged: ids.length };
        }
        throw new Error(`unexpected ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    const dispatchedSlack: string[] = [];
    const unregisterSlack = registerSlackCloudEventIngress(db, async (event) => {
      dispatchedSlack.push(event.id);
    });
    try {
      const service = githubConnectionEventService(db, {
        pluginWorkerManager: workerManager,
        env,
        now: () => nowDate,
      });
      const result = await service.pollOnce();
      expect(leasedByPlugin.get(managedSlack.id)).toEqual([{ subject: "github-bot-events", companyId: COMPANY_C }]);
      expect(leasedByPlugin.get(managedPhoton.id)).toEqual([{ subject: "photon-user-c", companyId: COMPANY_C }]);
      expect(result).toEqual({ leased: 4, processed: 2, duplicate: 0, ignored: 0, failed: 2 });
      expect(dispatchedSlack).toEqual(["slack_evt_c"]);
      expect(mockDispatchedPhotonEvents.map((e) => e.id)).toEqual(["photon_evt_c"]);
      expect(ackedByPlugin.get(managedSlack.id)).toEqual([["slack_evt_c"]]);
      expect(ackedByPlugin.get(managedPhoton.id)).toEqual([["photon_evt_c"]]);
    } finally {
      unregisterSlack();
    }
  });

  it("drains ordinary GitHub bindings and leased GitHub events through a managed slack-events plugin that supports setWebhookBinding while keeping github-app bot setup channels scoped by github-app", async () => {
    const nowDate = new Date("2099-08-11T00:00:00.000Z");
    const nowSec = Math.floor(nowDate.getTime() / 1000);
    const signer = makeSigner("inst_slack_gh_bindings", nowSec);
    const GRANT_C = "77777777-7777-4777-8777-777777777777";
    const CONNECTION_GH = "88888888-8888-4888-8888-888888888888";
    const ENDPOINT_GH_BOT = "99999999-9999-4999-8999-999999999991";

    const managedSlack = {
      id: "plug-managed-slack-gh",
      pluginKey: MANAGED_PLUGIN_A_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_A_KEY, ["slack-events"]),
    };

    const grantRows = [{
      grant: {
        id: GRANT_C,
        companyId: COMPANY_C,
        connectionId: CONNECTION_GH,
        kind: "user",
        subjectUserId: "user-gh-c",
        subjectAgentId: null,
        status: "active",
        providerTenant: {
          github: {
            installationIds: ["404"],
            repositoryCount: 1,
            installationCount: 1,
            repositorySelection: "selected",
          },
        },
      },
      connection: {
        id: CONNECTION_GH,
        companyId: COMPANY_C,
        config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } },
      },
    }];
    const githubBotEndpoint = {
      id: ENDPOINT_GH_BOT,
      companyId: COMPANY_C,
      provider: "github",
      status: "active",
      setup: { github: { cloudRegistrationId: "reg_gh_c" } },
    };

    const deliveries = new Map<string, { id: string; companyId: string; providerDeliveryId: string; status: string }>();
    const insertedDeliveryCompanies: string[] = [];
    const updatedGrantConditions: string[][] = [];
    const activityCompanies: string[] = [];

    const surface = {
      execute: vi.fn(async () => [{ xid: "1" }]),
      transaction: async <T>(fn: (tx: Db) => Promise<T>): Promise<T> => fn(surface as unknown as Db),
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) {
            return { where: () => ({ orderBy: async () => [managedSlack] }) };
          }
          if (table === pluginCompanySettings || table === pluginConfig) {
            return { where: async () => [] };
          }
          if (table === connectionGrants) {
            return { innerJoin: () => ({ where: () => Object.assign(Promise.resolve(grantRows), { limit: async () => grantRows.slice(0, 1) }) }) };
          }
          if (table === connectionEventDeliveries) {
            return {
              where: (cond: unknown) => {
                const vals = extractStrings(cond);
                const matched = [...deliveries.values()].filter(
                  (row) => vals.includes(row.companyId) && vals.includes(row.providerDeliveryId),
                );
                return {
                  limit: async () => matched.slice(0, 1),
                  for: () => ({ limit: async () => matched.slice(0, 1) }),
                };
              },
            };
          }
          if (table === chatEndpoints) {
            return {
              where: (cond: unknown) => {
                const vals = extractStrings(cond);
                const rows = vals.includes("reg_gh_c") || (vals.includes("github") && !vals.includes("slack"))
                  ? [githubBotEndpoint]
                  : [];
                return Object.assign(Promise.resolve(rows), {
                  limit: async () => rows.slice(0, 1),
                  orderBy: () => Object.assign(Promise.resolve(rows), { limit: async () => [] }),
                });
              },
            };
          }
          if (table === instanceSettings) {
            const row = { id: "inst-settings-1", singletonKey: "default", general: { censorUsernameInLogs: false }, experimental: {} };
            return Object.assign(Promise.resolve([row]), {
              limit: async () => [row],
              where: () => Object.assign(Promise.resolve([row]), { limit: async () => [row] }),
            });
          }
          return Object.assign(Promise.resolve([]), {
            limit: async () => [],
            orderBy: () => Object.assign(Promise.resolve([]), { limit: async () => [] }),
            where: () => Object.assign(Promise.resolve([]), {
              limit: async () => [],
              orderBy: () => Object.assign(Promise.resolve([]), { limit: async () => [] }),
            }),
          });
        },
      }),
      insert: (table: unknown) => ({
        values: (values: Record<string, unknown>) => {
          if (table === connectionEventDeliveries) {
            const companyId = String(values.companyId);
            const providerDeliveryId = String(values.providerDeliveryId);
            const key = `${companyId}:${providerDeliveryId}`;
            insertedDeliveryCompanies.push(companyId);
            return {
              onConflictDoNothing: () => ({
                returning: async () => {
                  if (deliveries.has(key)) return [];
                  const row = { id: `del_${deliveries.size + 1}`, companyId, providerDeliveryId, status: "received" };
                  deliveries.set(key, row);
                  return [row];
                },
              }),
            };
          }
          if (table === activityLog) {
            activityCompanies.push(String(values.companyId));
            return Object.assign(Promise.resolve([]), { returning: async () => [{ id: "act_1", ...values }] });
          }
          return Object.assign(Promise.resolve([]), { returning: async () => [] });
        },
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: async (cond: unknown) => {
            const vals = extractStrings(cond);
            if (table === connectionGrants) updatedGrantConditions.push(vals);
            if (table === connectionEventDeliveries && typeof values.status === "string") {
              for (const row of deliveries.values()) {
                if (vals.includes(row.companyId) && vals.includes(row.providerDeliveryId)) {
                  row.status = values.status;
                }
              }
            }
            if (table === externalObjects) return [];
            return [];
          },
        }),
      }),
    };
    const db = installDatabaseWorkSignals(surface) as unknown as Db;

    const env: NodeJS.ProcessEnv = {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: [MANAGED_CATALOG_A] },
      }),
      ...signer.env,
    };

    // Scope check: slack-events plugin WITH setWebhookBinding gets githubBindingsScope = all,
    // while its channelScopes still contains ONLY slack-events (NOT github-app).
    const withBindingScopes = await resolveManagedPluginsScopes(
      db,
      [{ pluginId: managedSlack.id, pluginKey: managedSlack.pluginKey, channels: ["slack-events"], supportsSetWebhookBinding: true }],
      new Set(),
      env,
    );
    expect(withBindingScopes.managedChannelScopes.get(managedSlack.id)).toEqual({ "slack-events": { mode: "all" } });
    expect(withBindingScopes.managedGitHubBindingsScopes.get(managedSlack.id)).toEqual({ mode: "all" });
    expect(withBindingScopes.legacyFallbackGitHubBindingsScope).toBeNull();

    // Scope check: if a plugin explicitly lacks setWebhookBinding, githubBindings falls back to legacy instead.
    const withoutBindingScopes = await resolveManagedPluginsScopes(
      db,
      [{ pluginId: managedSlack.id, pluginKey: managedSlack.pluginKey, channels: ["slack-events"], supportsSetWebhookBinding: false }],
      new Set(),
      env,
    );
    expect(withoutBindingScopes.managedGitHubBindingsScopes.get(managedSlack.id)).toBeUndefined();
    expect(withoutBindingScopes.legacyFallbackGitHubBindingsScope).toEqual({ mode: "all" });

    const prEvent = {
      id: "gh_pr_via_slack_broker",
      provider: "github" as const,
      event: "pull_request",
      action: "opened",
      installationId: "404",
      repositoryId: "555",
      createdAt: nowDate.toISOString(),
      bindingIds: [`${GRANT_C}_404`],
      payload: {
        event: "pull_request",
        action: "opened",
        installationId: "404",
        repositoryId: "555",
        repository: "acme/app",
        number: 7,
        state: "open",
        merged: false,
        updatedAt: nowDate.toISOString(),
      },
    };
    const rawBotBody = JSON.stringify({ action: "opened", issue: { number: 1 } });
    const botSig = `sha256=${createHmac("sha256", "sec").update(rawBotBody).digest("hex")}`;
    const strayGitHubAppBotEvent = {
      id: "stray_gh_app_on_slack_broker",
      provider: "github" as const,
      event: "issues",
      action: "opened",
      installationId: "gateway:reg_gh_c",
      repositoryId: null,
      createdAt: nowDate.toISOString(),
      bindingIds: ["github-app:reg_gh_c"],
      payload: {
        githubApp: {
          registrationId: "reg_gh_c",
          rawBody: Buffer.from(rawBotBody, "utf8").toString("base64"),
          headers: { "x-github-event": "issues", "x-github-delivery": "stray_gh_app_on_slack_broker", "x-hub-signature-256": botSig },
        },
      },
    };

    const leasedParams: Array<{ subject: string; companyId: string }> = [];
    const acked: string[][] = [];
    const token = Symbol("slack-with-gh-bind");
    const workerManager = {
      isRunning: (id: string) => id === managedSlack.id,
      getWorker: (id: string) => id === managedSlack.id
        ? {
            pluginId: id,
            status: "running",
            processToken: token,
            supportedMethods: ["setWebhookBinding", "leaseBrokerEvents", "acknowledgeBrokerEvents", "runChannelBrokerOperation"],
          }
        : undefined,
      call: vi.fn(async (_id: string, method: string, params: unknown) => {
        if (method === "runChannelBrokerOperation") {
          return { instanceId: "inst_slack_gh_bindings", environment: "production" };
        }
        if (method === "leaseBrokerEvents") {
          const p = params as { subject: string; companyId: string };
          leasedParams.push({ subject: p.subject, companyId: p.companyId });
          return {
            leaseId: "lease-slack-gh",
            eventWakeVersion: 1,
            events: [
              { ...prEvent, brokerEventJws: signer.signEvent(prEvent, "lease-slack-gh") },
              { ...strayGitHubAppBotEvent, brokerEventJws: signer.signEvent(strayGitHubAppBotEvent, "lease-slack-gh") },
            ],
          };
        }
        if (method === "acknowledgeBrokerEvents") {
          const ids = (params as { deliveryIds: string[] }).deliveryIds;
          acked.push(ids);
          return { acknowledged: ids.length };
        }
        throw new Error(`unexpected ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    const botDispatched: string[] = [];
    const unregisterGhBot = registerGitHubBotCloudIngress(db, async (ep) => {
      botDispatched.push(ep.id);
    });
    try {
      const service = githubConnectionEventService(db, {
        pluginWorkerManager: workerManager,
        env,
        now: () => nowDate,
      });
      const result = await service.pollOnce();
      // Ordinary GitHub binding discovered as consumer identity even with zero Slack endpoints
      expect(leasedParams).toEqual([{ subject: "user-gh-c", companyId: COMPANY_C }]);
      // Ordinary GitHub PR event processed & acked; github-app bot event rejected fail-closed
      expect(result).toEqual({ leased: 2, processed: 1, duplicate: 0, ignored: 0, failed: 1 });
      expect(acked).toEqual([["gh_pr_via_slack_broker"]]);
      expect(insertedDeliveryCompanies).toEqual([COMPANY_C]);
      expect(activityCompanies).toEqual([COMPANY_C]);
      expect(updatedGrantConditions).toHaveLength(1);
      expect(updatedGrantConditions[0]).toContain(GRANT_C);
      expect(botDispatched).toEqual([]);
    } finally {
      unregisterGhBot();
    }
  });

  it("matches Photon wake enrollment strictly to the photon-receiver broker so a failing or non-push slack-events broker for the same company never rejects Photon", async () => {
    const nowDate = new Date("2099-08-12T00:00:00.000Z");
    const nowSec = Math.floor(nowDate.getTime() / 1000);
    const signer = makeSigner("inst_photon_wake_split", nowSec);

    const managedSlack = {
      id: "plug-managed-slack-wake",
      pluginKey: MANAGED_PLUGIN_A_KEY, // sorts first -> primary drain
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_A_KEY, ["slack-events"]),
    };
    const managedPhoton = {
      id: "plug-managed-photon-wake",
      pluginKey: MANAGED_PLUGIN_B_KEY, // sorts second -> secondary drain
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_B_KEY, ["photon-receiver"]),
    };

    const photon = makePhotonFixture("inst_photon_wake_split", COMPANY_C, nowDate.toISOString());
    const slackEndpoint = {
      id: ENDPOINT_SLACK,
      companyId: COMPANY_C,
      provider: "slack",
      status: "active",
      setup: { slackCloudEvents: { version: 1, bindingId: `slack-event:${"b".repeat(64)}`, runtimeGeneration: 1 } },
    };

    const env: NodeJS.ProcessEnv = {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: [MANAGED_CATALOG_A, MANAGED_CATALOG_B] },
      }),
      ...signer.env,
    };

    for (const slackMode of ["no_push", "rpc_error", "no_consumer"] as const) {
      const surface = {
        execute: vi.fn(async () => [{ xid: "1" }]),
        transaction: async <T>(fn: (tx: Db) => Promise<T>): Promise<T> => fn(surface as unknown as Db),
        select: () => ({
          from: (table: unknown) => {
            if (table === plugins) {
              return { where: () => ({ orderBy: async () => [managedSlack, managedPhoton] }) };
            }
            if (table === pluginCompanySettings || table === pluginConfig) {
              return { where: async () => [] };
            }
            if (table === connectionGrants) {
              return { innerJoin: () => ({ where: () => Object.assign(Promise.resolve([]), { limit: async () => [] }) }) };
            }
            if (table === chatEndpoints) {
              return {
                where: (cond: unknown) => {
                  const vals = extractStrings(cond);
                  const rows = slackMode !== "no_consumer" && vals.includes("slack") && !vals.includes("github")
                    ? [slackEndpoint]
                    : [];
                  return Object.assign(Promise.resolve(rows), {
                    limit: async () => rows.slice(0, 1),
                    orderBy: () => Object.assign(Promise.resolve(rows), { limit: async () => [] }),
                  });
                },
              };
            }
            if (table === chatSdkState) {
              return {
                where: () => ({ orderBy: () => ({ limit: async () => [photon.sdkRow] }) }),
                innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [photon.sdkRow] }) }) }),
              };
            }
            return {
              where: () => Object.assign(Promise.resolve([]), {
                limit: async () => [],
                orderBy: () => Object.assign(Promise.resolve([]), { limit: async () => [] }),
              }),
            };
          },
        }),
      };
      const db = installDatabaseWorkSignals(surface) as unknown as Db;

      const tokens = new Map([[managedSlack.id, Symbol(`slack-${slackMode}`)], [managedPhoton.id, Symbol(`photon-${slackMode}`)]]);
      let releasePhotonLease!: () => void;
      const photonGate = new Promise<void>((resolve) => { releasePhotonLease = resolve; });
      const workerManager = {
        isRunning: (id: string) => tokens.has(id),
        getWorker: (id: string) => tokens.has(id) ? { pluginId: id, status: "running", processToken: tokens.get(id) } : undefined,
        call: vi.fn(async (id: string, method: string) => {
          if (method === "runChannelBrokerOperation") {
            return { instanceId: "inst_photon_wake_split", environment: "production" };
          }
          if (method === "leaseBrokerEvents") {
            if (id === managedSlack.id) {
              if (slackMode === "rpc_error") {
                throw new JsonRpcCallError({
                  code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
                  message: "slack broker unavailable",
                  data: { status: 503 },
                });
              }
              // Slack broker settles FIRST without push support!
              return { leaseId: "lease-slack-no-push", eventWakeVersion: null, events: [] };
            }
            // Photon broker answers AFTER Slack broker settles
            await photonGate;
            return { leaseId: "lease-photon-ok", eventWakeVersion: 1, events: [] };
          }
          throw new Error(`unexpected ${method}`);
        }),
      } as unknown as PluginWorkerManager;

      const service = githubConnectionEventService(db, {
        pluginWorkerManager: workerManager,
        env,
        now: () => nowDate,
      });
      const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: () => {} });
      const worker = registerGitHubConnectionEventWork(db, coordinator, service, () => true);
      try {
        const joined = joinConnectionEventWakeEnrollment(db, { companyId: COMPANY_C, channel: "photon-receiver" });
        let settledEarly = false;
        void joined.then(() => { settledEarly = true; }, () => { settledEarly = true; });
        // Give Slack broker time to fail/settle before releasing Photon broker
        await vi.waitFor(() => {
          const calls = vi.mocked(workerManager.call).mock.calls;
          if (slackMode === "no_consumer") {
            expect(calls.some(([id, m]) => id === managedPhoton.id && m === "leaseBrokerEvents")).toBe(true);
          } else {
            expect(calls.some(([id, m]) => id === managedSlack.id && m === "leaseBrokerEvents")).toBe(true);
          }
        });
        expect(settledEarly).toBe(false);
        releasePhotonLease();
        await expect(joined).resolves.toBeUndefined();
      } finally {
        releasePhotonLease();
        await worker.stop();
        await coordinator.stop();
      }
    }

    // Negative check: when the photon-receiver broker itself lacks push support,
    // a healthy slack-events broker with eventWakeVersion = 1 must NOT confirm Photon's join.
    const negDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) return { where: () => ({ orderBy: async () => [managedSlack, managedPhoton] }) };
          if (table === pluginCompanySettings || table === pluginConfig) return { where: async () => [] };
          if (table === connectionGrants) return { innerJoin: () => ({ where: () => Object.assign(Promise.resolve([]), { limit: async () => [] }) }) };
          if (table === chatEndpoints) {
            return {
              where: (cond: unknown) => {
                const vals = extractStrings(cond);
                const rows = vals.includes("slack") && !vals.includes("github") ? [slackEndpoint] : [];
                return Object.assign(Promise.resolve(rows), {
                  limit: async () => rows.slice(0, 1),
                  orderBy: () => Object.assign(Promise.resolve(rows), { limit: async () => [] }),
                });
              },
            };
          }
          if (table === chatSdkState) {
            return {
              where: () => ({ orderBy: () => ({ limit: async () => [photon.sdkRow] }) }),
              innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [photon.sdkRow] }) }) }),
            };
          }
          return { where: () => Object.assign(Promise.resolve([]), { limit: async () => [], orderBy: () => Object.assign(Promise.resolve([]), { limit: async () => [] }) }) };
        },
      }),
    } as unknown as Db;
    const negTokens = new Map([[managedSlack.id, Symbol("slack-ok")], [managedPhoton.id, Symbol("photon-no-push")]]);
    const negWm = {
      isRunning: (id: string) => negTokens.has(id),
      getWorker: (id: string) => negTokens.has(id) ? { pluginId: id, status: "running", processToken: negTokens.get(id) } : undefined,
      call: vi.fn(async (id: string, method: string) => {
        if (method === "runChannelBrokerOperation") return { instanceId: "inst_photon_wake_split", environment: "production" };
        if (method === "leaseBrokerEvents") {
          return { leaseId: `lease-${id}`, eventWakeVersion: id === managedSlack.id ? 1 : null, events: [] };
        }
        throw new Error(`unexpected ${method}`);
      }),
    } as unknown as PluginWorkerManager;
    const negService = githubConnectionEventService(negDb, { pluginWorkerManager: negWm, env, now: () => nowDate });
    const abort = new AbortController();
    const rejectedPhoton = negService.joinEventWakeEnrollment(abort.signal, { companyId: COMPANY_C, channel: "photon-receiver" });
    await negService.pollOnce({ forDelivery: true });
    await expect(rejectedPhoton).rejects.toThrow("Cloud did not accept event-wake enrollment");
  });
});
