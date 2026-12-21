import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pluginCompanySettings,
  pluginConfig,
  plugins,
  type Db,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { createPhotonConnectorAccess } from "./chat-channels/imessage-photon/external-runtime.js";
import { createSlackFormConnectorAccess } from "./chat-channels/slack/form-owner.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const MANAGED_CATALOG_KEY = "cloud-webhook-broker";
const MANAGED_PLUGIN_KEY = "paperclip.cloud-webhook-broker";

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

function makeManifest(id: string): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version: "1.0.0",
    displayName: id,
    description: "Webhook broker test plugin",
    author: "Tests",
    categories: ["connector"],
    capabilities: ["webhooks.broker.provide"],
    webhookBroker: { channels: ["slack-events", "slack-forms", "github-app", "photon-receiver"] },
    entrypoints: { worker: "dist/worker.js" },
  };
}

function createFakeDb(state: {
  plugins: FakePluginRow[];
  companySettings: FakeCompanySettingRow[];
}): Db {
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
              return state.companySettings.filter((row) => vals.includes(row.companyId) && vals.includes(row.pluginId));
            },
          };
        }
        if (table === pluginConfig) {
          return { where: async () => [] };
        }
        return {
          where: () => Object.assign(Promise.resolve([]), { limit: async () => [] }),
        };
      },
    }),
  } as unknown as Db;
}

function createControllableWorkerManager(
  runningIds: Set<string>,
  callImpl: (pluginId: string, method: string, params: unknown) => Promise<unknown>,
): PluginWorkerManager {
  const token = Symbol("worker");
  return {
    isRunning: (pluginId: string) => runningIds.has(pluginId),
    getWorker: (pluginId: string) =>
      runningIds.has(pluginId)
        ? ({ pluginId, status: "running", processToken: token } as ReturnType<PluginWorkerManager["getWorker"]>)
        : undefined,
    call: vi.fn((pluginId: string, method: string, params: unknown) =>
      callImpl(pluginId, method, params),
    ) as PluginWorkerManager["call"],
  } as unknown as PluginWorkerManager;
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

describe("webhook-broker channel connector access", () => {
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

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "webhook-broker-channel-access-"));
    await writeManagedDistributionPlugin(MANAGED_CATALOG_KEY, MANAGED_PLUGIN_KEY);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("starts Photon external runtime and Slack forms cleanly in plugin-only setups with NO legacy connector env vars", async () => {
    const db = createFakeDb({
      plugins: [{ id: "plug-managed", pluginKey: MANAGED_PLUGIN_KEY, status: "ready", manifestJson: makeManifest(MANAGED_PLUGIN_KEY) }],
      companySettings: [],
    });
    const running = new Set(["plug-managed"]);
    const formDeliveryId = `slack_form_${"f".repeat(64)}`;
    const workerManager = createControllableWorkerManager(running, async (_id, method, params) => {
      if (method === "acknowledgeBrokerEvents") {
        return { acknowledged: 1, formReceipts: [{ deliveryId: formDeliveryId, receiptJws: "h.p.s" }] };
      }
      const p = params as { channel: string; operation: Record<string, unknown> };
      if (p.operation.kind === "identity") {
        return { instanceId: "inst_plugin_only", environment: "staging" };
      }
      if (p.operation.kind === "availability") {
        return { available: true };
      }
      return { ok: true, channel: p.channel, op: p.operation.kind };
    });

    // Pure plugin-only env: ZERO PAPERCLIP_CLOUD_CONNECTOR_* variables set
    const env = managedEnv();

    const photonAccess = createPhotonConnectorAccess(db, { workerManager, env });
    const photonBroker = await photonAccess(COMPANY_A);
    expect(photonBroker).toBeDefined();
    expect(photonBroker!.instanceIdentity()).toEqual({ instanceId: "inst_plugin_only", environment: "staging" });
    expect(await photonBroker!.photonReceiverAvailable!()).toBe(true);
    expect(
      await photonBroker!.photonReceiverOperation({ subject: "user-1", companyId: COMPANY_A, operation: { kind: "status" } }),
    ).toEqual({ ok: true, channel: "photon-receiver", op: "status" });

    const slackForms = createSlackFormConnectorAccess(db, { workerManager, env });
    expect(await slackForms.identity()).toEqual({ instanceId: "inst_plugin_only", environment: "staging" });
    const slackConnector = await slackForms.connector(COMPANY_A);
    expect(slackConnector).not.toBeNull();
    expect(slackConnector!.instanceIdentity()).toEqual({ instanceId: "inst_plugin_only", environment: "staging" });
    expect(
      await slackForms.protocol({ subject: "user-1", companyId: COMPANY_A, operation: { kind: "enroll" } }),
    ).toEqual({ ok: true, channel: "slack-forms", op: "enroll" });
    expect(
      await slackConnector!.acknowledgeEventsWithReceipts({
        subject: "user-1",
        companyId: COMPANY_A,
        leaseId: "lease-1",
        deliveryIds: [formDeliveryId],
      }),
    ).toEqual({ acknowledged: 1, formReceipts: [{ deliveryId: formDeliveryId, receiptJws: "h.p.s" }] });
  });

  it("switches Photon and Slack form identities cleanly from plugin (instance A) to legacy connector (instance B) when plugin is disabled", async () => {
    const state = {
      plugins: [{ id: "plug-managed", pluginKey: MANAGED_PLUGIN_KEY, status: "ready", manifestJson: makeManifest(MANAGED_PLUGIN_KEY) }],
      companySettings: [] as FakeCompanySettingRow[],
    };
    const db = createFakeDb(state);
    const running = new Set(["plug-managed"]);
    const workerManager = createControllableWorkerManager(running, async (_id, _method, params) => {
      const p = params as { channel: string; operation: Record<string, unknown> };
      if (p.operation.kind === "identity") {
        return { instanceId: "inst_plugin_A", environment: "staging" };
      }
      return { ok: true, channel: p.channel };
    });

    // Mutable env object simulates legacy connector being re-enrolled as instance B
    const env: NodeJS.ProcessEnv = managedEnv();
    const photonAccess = createPhotonConnectorAccess(db, { workerManager, env });
    const slackForms = createSlackFormConnectorAccess(db, { workerManager, env });

    // 1. Initially served by active plugin under instance A
    const photonA = await photonAccess(COMPANY_A);
    expect(photonA!.instanceIdentity()).toEqual({ instanceId: "inst_plugin_A", environment: "staging" });
    expect(
      await photonA!.photonReceiverOperation({ subject: "user-1", companyId: COMPANY_A, operation: { kind: "status" } }),
    ).toEqual({ ok: true, channel: "photon-receiver" });

    expect(await slackForms.identity(COMPANY_A)).toEqual({ instanceId: "inst_plugin_A", environment: "staging" });
    expect(
      await slackForms.protocol({ subject: "user-1", companyId: COMPANY_A, operation: { kind: "enroll" } }),
    ).toEqual({ ok: true, channel: "slack-forms" });

    // 2. Disable plugin for COMPANY_A while re-enrolling legacy connector as instance B
    state.companySettings.push({ pluginId: "plug-managed", companyId: COMPANY_A, enabled: false });
    Object.assign(env, makeLegacyConnectorEnv("inst_legacy_B", "production"));

    // Company A immediately switches to legacy instance B; Company B still sees plugin instance A
    const photonBForCompanyA = await photonAccess(COMPANY_A);
    expect(photonBForCompanyA!.instanceIdentity()).toEqual({ instanceId: "inst_legacy_B", environment: "production" });
    expect((await photonAccess(COMPANY_B))!.instanceIdentity()).toEqual({ instanceId: "inst_plugin_A", environment: "staging" });

    expect(await slackForms.identity(COMPANY_A)).toEqual({ instanceId: "inst_legacy_B", environment: "production" });
    expect((await slackForms.connector(COMPANY_A))!.instanceIdentity()).toEqual({ instanceId: "inst_legacy_B", environment: "production" });
    expect(await slackForms.identity(COMPANY_B)).toEqual({ instanceId: "inst_plugin_A", environment: "staging" });

    // A previously captured plugin handle for instance A fails closed if used after plugin disablement
    await expect(
      photonA!.photonReceiverOperation({ subject: "user-1", companyId: COMPANY_A, operation: { kind: "status" } }),
    ).rejects.toThrow("Photon Cloud receiver connector is unavailable");

    // 3. Stop the plugin worker globally: instance-level lookups also switch cleanly to legacy instance B
    running.clear();
    expect((await photonAccess())!.instanceIdentity()).toEqual({ instanceId: "inst_legacy_B", environment: "production" });
    expect(await slackForms.identity()).toEqual({ instanceId: "inst_legacy_B", environment: "production" });
  });
});
