import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatEndpoints,
  chatSdkState,
  connectionGrants,
  pluginCompanySettings,
  pluginConfig,
  plugins,
  type Db,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1, WebhookBrokerChannel } from "@paperclipai/shared";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { registerSlackCloudEventIngress } from "./chat-channels/slack/cloud-ingress.js";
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
});
