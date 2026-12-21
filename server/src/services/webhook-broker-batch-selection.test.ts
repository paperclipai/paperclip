import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatActions,
  chatEndpoints,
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
import { listCompanyScopedWebhookBrokerPlugins } from "./webhook-broker-plugin.js";
import {
  reconcilePendingSlackCloudEnrollments,
  registerSlackCloudEnrollmentOwner,
} from "./chat-channels/slack/cloud-enrollment.js";
import {
  createSlackFormConnectorAccess,
  reconcilePendingSlackFormWork,
} from "./chat-channels/slack/form-owner.js";

const COMPANIES = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
  "44444444-4444-4444-8444-444444444444",
  "55555555-5555-4555-8555-555555555555",
  "66666666-6666-4666-8666-666666666666",
] as const;

const MANAGED_CATALOG_KEY = "cloud-webhook-broker";
const MANAGED_PLUGIN_KEY = "paperclip.cloud-webhook-broker";
const THIRD_PARTY_PLUGIN_KEY = "acme.company-broker";

function makeManifest(id: string, channels: WebhookBrokerChannel[]): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version: "1.0.0",
    displayName: id,
    description: "Batch selection test plugin",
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

describe("batched webhook broker selection and bounded Slack pending-work scans", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "webhook-broker-batch-"));
    const dir = path.join(root, "distribution", MANAGED_CATALOG_KEY);
    await mkdir(path.join(dir, "dist"), { recursive: true });
    await writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
    );
    await writeFile(path.join(dir, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(dir, "dist/worker.js"), "export {};");
    await writeFile(
      path.join(root, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [{
          key: MANAGED_CATALOG_KEY,
          pluginKey: MANAGED_PLUGIN_KEY,
          version: "1.0.0",
          directory: MANAGED_CATALOG_KEY,
          digest: distributionBundleDigest(dir),
        }],
      }),
    );
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("resolves company-scoped broker plugins across many companies in O(1) DB queries instead of per-company loops", async () => {
    const pluginRow = {
      id: "plug-third-party",
      pluginKey: THIRD_PARTY_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(THIRD_PARTY_PLUGIN_KEY, ["github-app"]),
    };
    const configRows = COMPANIES.map((companyId) => ({ pluginId: pluginRow.id, companyId }));
    const disabledRows = [{ pluginId: pluginRow.id, companyId: COMPANIES[2], enabled: false }];
    const counts = { plugins: 0, settings: 0, config: 0 };

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) {
            counts.plugins += 1;
            return { where: () => ({ orderBy: async () => [pluginRow] }) };
          }
          if (table === pluginCompanySettings) {
            counts.settings += 1;
            return {
              where: async (cond: unknown) => {
                const vals = extractStrings(cond);
                return disabledRows.filter((row) => vals.includes(row.pluginId) && vals.includes(row.companyId));
              },
            };
          }
          if (table === pluginConfig) {
            counts.config += 1;
            return {
              where: async (cond: unknown) => {
                const vals = extractStrings(cond);
                const targetCompanies = vals.filter((v) => (COMPANIES as readonly string[]).includes(v));
                return configRows.filter(
                  (row) => vals.includes(row.pluginId) && (targetCompanies.length === 0 || targetCompanies.includes(row.companyId)),
                );
              },
            };
          }
          return { where: async () => [] };
        },
      }),
    } as unknown as Db;

    const token = Symbol("third-party");
    const workerManager = {
      isRunning: (id: string) => id === pluginRow.id,
      getWorker: (id: string) => id === pluginRow.id ? { pluginId: id, status: "running", processToken: token } : undefined,
      call: vi.fn(),
    } as unknown as PluginWorkerManager;

    const discovered = await listCompanyScopedWebhookBrokerPlugins(db, {
      method: "leaseBrokerEvents",
      workerManager,
      env: {},
    });

    expect(discovered.map((entry) => entry.companyId)).toEqual(
      COMPANIES.filter((id) => id !== COMPANIES[2]),
    );
    // O(1) DB reads regardless of 6 companies: 1 plugins + 1 settings + 2 config (discovery + batched check)
    expect(counts).toEqual({ plugins: 1, settings: 1, config: 2 });
  });

  it("batches broker selection and bounds scans in reconcilePendingSlackCloudEnrollments and reconcilePendingSlackFormWork", async () => {
    const nowDate = new Date("2099-08-20T00:00:00.000Z");
    const futureAt = new Date(nowDate.getTime() + 60_000).toISOString();
    const managedRow = {
      id: "plug-managed-batch",
      pluginKey: MANAGED_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_KEY, ["slack-events", "slack-forms"]),
    };
    const counts = { plugins: 0, settings: 0, config: 0 };
    const endpointLimits: number[] = [];
    const actionLimits: number[] = [];

    const enrollmentRows = COMPANIES.map((companyId, i) => ({
      id: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${i}`,
      companyId,
      publicId: "p".repeat(43),
      connectionId: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${i}`,
      provider: "slack",
      setup: {
        runtimeGeneration: 1,
        slackCloudIntent: {
          version: 1,
          id: `intent-${i}`,
          subject: "user-1",
          instanceId: "inst-batch-managed",
          companyId,
          endpointId: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${i}`,
          publicId: "p".repeat(43),
          connectionId: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${i}`,
          runtimeGeneration: 1,
          active: true,
          attempts: 0,
          nextAttemptAt: futureAt,
        },
      },
    }));

    const formRows = COMPANIES.map((companyId, i) => ({
      id: `cccccccc-cccc-4ccc-8ccc-ccccccccccc${i}`,
      companyId,
      kind: "slack_form_grant",
      nextAttemptAt: futureAt,
      environment: "staging",
      instanceId: "inst-batch-managed",
    }));

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) {
            counts.plugins += 1;
            return { where: () => ({ orderBy: async () => [managedRow] }) };
          }
          if (table === pluginCompanySettings) {
            counts.settings += 1;
            return { where: async () => [] };
          }
          if (table === pluginConfig) {
            counts.config += 1;
            return { where: async () => [] };
          }
          if (table === chatEndpoints) {
            return {
              where: () => ({
                orderBy: () => ({
                  limit: async (n: number) => {
                    endpointLimits.push(n);
                    return enrollmentRows.slice(0, n);
                  },
                }),
              }),
            };
          }
          if (table === chatActions) {
            return {
              where: () => ({
                orderBy: () => ({
                  limit: async (n: number) => {
                    actionLimits.push(n);
                    return formRows.slice(0, n);
                  },
                }),
              }),
            };
          }
          return { where: async () => [] };
        },
      }),
    } as unknown as Db;

    let identityProbes = 0;
    const token = Symbol("managed-batch");
    const workerManager = {
      isRunning: (id: string) => id === managedRow.id,
      getWorker: (id: string) => id === managedRow.id ? { pluginId: id, status: "running", processToken: token } : undefined,
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "runChannelBrokerOperation") {
          identityProbes += 1;
          return { instanceId: "inst-batch-managed", environment: "staging" };
        }
        throw new Error(`unexpected ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    const env: NodeJS.ProcessEnv = {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: [MANAGED_CATALOG_KEY] },
      }),
    };

    const unregister = registerSlackCloudEnrollmentOwner(db, async () => {});
    try {
      const nextEnrollment = await reconcilePendingSlackCloudEnrollments(db, nowDate, { workerManager, env });
      expect(nextEnrollment).toBe(Date.parse(futureAt));
      expect(endpointLimits.length).toBeGreaterThan(0);
      expect(endpointLimits.every((n) => n > 0 && n <= 100)).toBe(true);
      // 6 companies -> still ONLY 1 plugins + 1 settings + 1 config query and 1 identity probe!
      expect(counts).toEqual({ plugins: 1, settings: 1, config: 1 });
      expect(identityProbes).toBe(1);
    } finally {
      unregister();
    }

    // Now verify Slack form work batched scan across 6 companies
    counts.plugins = 0;
    counts.settings = 0;
    counts.config = 0;
    const slackForms = createSlackFormConnectorAccess(db, { workerManager, env });
    const nextForm = await reconcilePendingSlackFormWork(
      db,
      {
        identity: (companyId) => slackForms.identity(companyId),
        identitiesForCompanies: (companyIds) => slackForms.identitiesForCompanies(companyIds),
        protocol: vi.fn(),
        resolveBotToken: async () => "xoxb-unused",
        report: vi.fn(),
      },
      nowDate,
    );
    expect(nextForm).toBe(Date.parse(futureAt));
    expect(actionLimits.length).toBeGreaterThan(0);
    expect(actionLimits.every((n) => n > 0 && n <= 100)).toBe(true);
    // 6 companies -> still ONLY 1 plugins + 1 settings + 1 config query (and zero full chatActions row loads for future due rows)!
    expect(counts).toEqual({ plugins: 1, settings: 1, config: 1 });
  });
});
