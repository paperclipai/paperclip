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
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { registerGitHubBotCloudIngress } from "./chat-github-cloud-ingress.js";
import {
  computeWebhookBrokerEventDigest,
  WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY,
  WEBHOOK_BROKER_EVENT_JWS_AUDIENCE,
  WEBHOOK_BROKER_EVENT_JWS_TYPE,
  WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY,
} from "./webhook-broker-event-auth.js";
import type { PaperclipCloudConnector } from "./paperclip-cloud-connector.js";

const mockLegacyConnectors = new Map<string, PaperclipCloudConnector>();
const mockDispatchedPhotonEvents: Array<Record<string, unknown>> = [];

vi.mock("./paperclip-cloud-connector.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./paperclip-cloud-connector.js")>();
  return {
    ...actual,
    createPaperclipCloudConnector: (input: { config: { instanceId: string } }) => {
      const fake = mockLegacyConnectors.get(input.config.instanceId);
      if (fake) return fake;
      return actual.createPaperclipCloudConnector(input as Parameters<typeof actual.createPaperclipCloudConnector>[0]);
    },
  };
});

vi.mock("./chat-channels/imessage-photon/external-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-channels/imessage-photon/external-runtime.js")>();
  return {
    ...actual,
    dispatchPhotonCloudEvent: vi.fn(async (_db: Db, event: Record<string, unknown>) => {
      mockDispatchedPhotonEvents.push(event);
    }),
  };
});

import {
  extractScopedEventCompanyId,
  githubConnectionEventService,
} from "./github-connection-events.js";
import { PHOTON_EXTERNAL_STATE } from "./chat-channels/imessage-photon/external-store.js";
import { photonHash } from "./chat-channels/imessage-photon/external-contract.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const ENDPOINT_A = "33333333-3333-4333-8333-333333333333";
const ENDPOINT_B = "44444444-4444-4444-8444-444444444444";
const CONNECTION_A = "55555555-5555-4555-8555-555555555555";
const MANAGED_CATALOG_KEY = "cloud-webhook-broker";
const MANAGED_PLUGIN_KEY = "paperclip.cloud-webhook-broker";
const COMPANY_PLUGIN_A_KEY = "acme.company-broker-a";
const COMPANY_PLUGIN_B_KEY = "acme.company-broker-b";
const PHOTON_STATE_KEY = `photon:${createHash("sha256").update(PHOTON_EXTERNAL_STATE).digest("hex")}`;

function makeManifest(id: string, channels: WebhookBrokerChannel[]): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version: "1.0.0",
    displayName: id,
    description: "Drain test plugin",
    author: "Tests",
    categories: ["connector"],
    capabilities: ["webhooks.broker.provide"],
    webhookBroker: { channels },
    entrypoints: { worker: "dist/worker.js" },
  };
}

function makeLegacyEnv(instanceId: string, environment: "staging" | "production" = "production"): NodeJS.ProcessEnv {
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
  const tokens = new Map(runningIds.map((id) => [id, Symbol(id)]));
  return {
    isRunning: (id: string) => running.has(id),
    getWorker: (id: string) =>
      running.has(id)
        ? ({ pluginId: id, status: "running", processToken: tokens.get(id) } as ReturnType<PluginWorkerManager["getWorker"]>)
        : undefined,
    call: vi.fn((id: string, method: string, params: unknown) => callImpl(id, method, params)) as PluginWorkerManager["call"],
  } as unknown as PluginWorkerManager;
}

function makeBotEvent(id: string, regId: string, nowIso: string) {
  const rawBody = JSON.stringify({ action: "opened", issue: { number: 1 } });
  const sig = `sha256=${createHmac("sha256", "sec").update(rawBody).digest("hex")}`;
  return {
    id,
    provider: "github" as const,
    event: "issues",
    action: "opened",
    installationId: `gateway:${regId}`,
    repositoryId: null,
    createdAt: nowIso,
    bindingIds: [`github-app:${regId}`],
    payload: {
      githubApp: {
        registrationId: regId,
        rawBody: Buffer.from(rawBody, "utf8").toString("base64"),
        headers: { "x-github-event": "issues", "x-github-delivery": id, "x-hub-signature-256": sig },
      },
    },
  };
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
    jwk,
    signEvent,
    env: {
      [WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY]: JSON.stringify({ keys: [jwk] }),
      [WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY]: instanceId,
    } as NodeJS.ProcessEnv,
  };
}

function makeFakeDb(state: {
  pluginRows: Array<{ id: string; pluginKey: string; status: string; manifestJson: PaperclipPluginManifestV1 }>;
  companySettings?: Array<{ pluginId: string; companyId: string; enabled: boolean }>;
  pluginConfigs?: Array<{ pluginId: string; companyId: string }>;
  endpoints?: Array<{ id: string; companyId: string; provider: string; status: string; setup: Record<string, unknown> }>;
  photonSdkRows?: Array<{ id: string; companyId: string; endpointId: string; connectionId: string; stateKey: string; value: Record<string, unknown> }>;
}): Db {
  return {
    select: () => ({
      from: (table: unknown) => {
        if (table === plugins) {
          return {
            where: () => ({
              orderBy: async () => state.pluginRows.filter((p) => p.status === "ready"),
            }),
          };
        }
        if (table === pluginCompanySettings) {
          return {
            where: async (cond: unknown) => {
              const vals = extractStrings(cond);
              return (state.companySettings ?? []).filter((row) =>
                vals.includes(row.pluginId) && (vals.length === 1 || vals.includes(row.companyId) || !vals.some((v) => v === COMPANY_A || v === COMPANY_B)),
              );
            },
          };
        }
        if (table === pluginConfig) {
          return {
            where: async (cond: unknown) => {
              const vals = extractStrings(cond);
              return (state.pluginConfigs ?? []).filter((row) =>
                vals.includes(row.pluginId) && (!vals.some((v) => v === COMPANY_A || v === COMPANY_B) || vals.includes(row.companyId)),
              );
            },
          };
        }
        if (table === connectionGrants) {
          return {
            innerJoin: () => ({
              where: () => Object.assign(Promise.resolve([]), { limit: async () => [] }),
            }),
          };
        }
        if (table === chatEndpoints) {
          return {
            where: (cond: unknown) => {
              const vals = extractStrings(cond);
              const endpoints = state.endpoints ?? [];
              const byReg = endpoints.filter((ep) => {
                const regId = (ep.setup?.github as { cloudRegistrationId?: string } | undefined)?.cloudRegistrationId;
                return regId ? vals.includes(regId) : false;
              });
              const byProvider = byReg.length > 0
                ? byReg
                : vals.includes("github") && !vals.includes("slack")
                  ? endpoints.filter((ep) => ep.provider === "github")
                  : vals.includes("slack") && !vals.includes("github")
                    ? endpoints.filter((ep) => ep.provider === "slack")
                    : endpoints;
              return Object.assign(Promise.resolve(byProvider), {
                limit: async () => byProvider.slice(0, 1),
                orderBy: () => Object.assign(Promise.resolve(byProvider), { limit: async (n: number) => byProvider.slice(0, n) }),
              });
            },
          };
        }
        if (table === chatSdkState) {
          const rows = state.photonSdkRows ?? [];
          const filterRows = (cond: unknown) => {
            const vals = extractStrings(cond);
            return rows.filter((row) =>
              (!vals.some((v) => v === COMPANY_A || v === COMPANY_B) || vals.includes(row.companyId))
              && (!vals.includes(PHOTON_STATE_KEY) || row.stateKey === PHOTON_STATE_KEY),
            );
          };
          return {
            where: (cond: unknown) => ({
              orderBy: () => ({
                limit: async (n: number) => filterRows(cond).slice(0, n),
              }),
            }),
            innerJoin: () => ({
              where: (cond: unknown) => ({
                orderBy: () => ({
                  limit: async (n: number) => filterRows(cond).slice(0, n),
                }),
              }),
            }),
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
}

describe("githubConnectionEventService multi-transport drains, wake enrollment, retries, and Photon scoping", () => {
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
        plugins: [{ key, pluginKey, version: "1.0.0", directory: key, digest: distributionBundleDigest(directory) }],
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
    mockLegacyConnectors.clear();
    mockDispatchedPhotonEvents.length = 0;
    root = await mkdtemp(path.join(tmpdir(), "gh-events-drains-"));
    await writeManagedDistributionPlugin(MANAGED_CATALOG_KEY, MANAGED_PLUGIN_KEY);
  });

  afterEach(async () => {
    mockLegacyConnectors.clear();
    mockDispatchedPhotonEvents.length = 0;
    await rm(root, { recursive: true, force: true });
  });

  it("drains BOTH Company A's managed plugin queue and Company B's legacy fallback queue when Company B disables the managed plugin", async () => {
    const nowDate = new Date("2099-07-01T00:00:00.000Z");
    const nowSec = Math.floor(nowDate.getTime() / 1000);
    const signer = makeSigner("inst_plugin_A", nowSec);
    const managedRow = {
      id: "plug-managed",
      pluginKey: MANAGED_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_KEY, ["github-app"]),
    };
    const db = makeFakeDb({
      pluginRows: [managedRow],
      companySettings: [{ pluginId: "plug-managed", companyId: COMPANY_B, enabled: false }],
      endpoints: [
        { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_a" } } },
        { id: ENDPOINT_B, companyId: COMPANY_B, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_b" } } },
      ],
    });

    const evtA = makeBotEvent("evt_plugin_a", "reg_a", nowDate.toISOString());
    const strayEvtBOnPlugin = makeBotEvent("evt_stray_b_on_plugin", "reg_b", nowDate.toISOString());
    const evtB = makeBotEvent("evt_legacy_b", "reg_b", nowDate.toISOString());
    const strayEvtAOnLegacy = makeBotEvent("evt_stray_a_on_legacy", "reg_a", nowDate.toISOString());

    const pluginAcks: string[][] = [];
    const legacyAcks: string[][] = [];
    const workerManager = createWorkerManager(["plug-managed"], async (_id, method, params) => {
      if (method === "runChannelBrokerOperation") return { instanceId: "inst_plugin_A", environment: "production" };
      if (method === "leaseBrokerEvents") {
        return {
          leaseId: "lease-plugin-a",
          eventWakeVersion: 1,
          events: [
            { ...evtA, brokerEventJws: signer.signEvent(evtA, "lease-plugin-a") },
            { ...strayEvtBOnPlugin, brokerEventJws: signer.signEvent(strayEvtBOnPlugin, "lease-plugin-a") },
          ],
        };
      }
      if (method === "acknowledgeBrokerEvents") {
        const ids = (params as { deliveryIds: string[] }).deliveryIds;
        pluginAcks.push(ids);
        return { acknowledged: ids.length };
      }
      throw new Error(`unexpected ${method}`);
    });

    let legacyWake: 1 | null = null;
    mockLegacyConnectors.set("inst_legacy_B", {
      instanceIdentity: () => ({ instanceId: "inst_legacy_B", environment: "production" }),
      eventWakeVersion: () => legacyWake,
      leaseEvents: vi.fn(async () => {
        legacyWake = 1;
        return { leaseId: "lease-legacy-b", events: [evtB, strayEvtAOnLegacy] };
      }),
      acknowledgeEvents: vi.fn(async (values: { deliveryIds: string[] }) => {
        legacyAcks.push(values.deliveryIds);
        return values.deliveryIds.length;
      }),
      acknowledgeEventsWithReceipts: vi.fn(),
    } as unknown as PaperclipCloudConnector);

    const delivered: string[] = [];
    const unregister = registerGitHubBotCloudIngress(db, async (ep) => {
      delivered.push(`${ep.companyId}:${ep.id}`);
    });
    try {
      const env = managedEnv({ ...makeLegacyEnv("inst_legacy_B", "production"), ...signer.env });
      const service = githubConnectionEventService(db, {
        pluginWorkerManager: workerManager,
        env,
        now: () => nowDate,
      });
      const result = await service.pollOnce();
      expect(result).toEqual({ leased: 4, processed: 2, duplicate: 0, ignored: 0, failed: 2 });
      expect([...delivered].sort()).toEqual([`${COMPANY_A}:${ENDPOINT_A}`, `${COMPANY_B}:${ENDPOINT_B}`]);
      expect(pluginAcks).toEqual([["evt_plugin_a"]]);
      expect(legacyAcks).toEqual([["evt_legacy_b"]]);
    } finally {
      unregister();
    }
  });

  it("confirms wake enrollment through a company-selected broker when no instance plugin or legacy connector exists", async () => {
    const nowDate = new Date("2099-07-01T00:00:00.000Z");
    const companyPlugin = {
      id: "plug-company-a",
      pluginKey: COMPANY_PLUGIN_A_KEY,
      status: "ready",
      manifestJson: makeManifest(COMPANY_PLUGIN_A_KEY, ["photon-receiver", "github-app"]),
    };
    const db = makeFakeDb({
      pluginRows: [companyPlugin],
      pluginConfigs: [{ pluginId: "plug-company-a", companyId: COMPANY_A }],
      endpoints: [
        { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_a" } } },
      ],
    });
    let acceptPush = true;
    const workerManager = createWorkerManager(["plug-company-a"], async (_id, method) => {
      if (method === "runChannelBrokerOperation") return { instanceId: "inst_co_a", environment: "production" };
      if (method === "leaseBrokerEvents") {
        return { leaseId: "lease-co-a", eventWakeVersion: acceptPush ? 1 : null, events: [] };
      }
      throw new Error(`unexpected ${method}`);
    });

    const service = githubConnectionEventService(db, {
      pluginWorkerManager: workerManager,
      env: {},
      now: () => nowDate,
    });
    const abort = new AbortController();
    const joined = service.joinEventWakeEnrollment(abort.signal, { companyId: COMPANY_A });
    expect(service.nextPollAt()).not.toBeNull();
    await service.pollOnce({ forDelivery: true });
    await expect(joined).resolves.toBeUndefined();
    expect(service.nextPollAt()).toBeNull();

    // Subsequent join immediately returns confirmed once the company broker negotiated eventWakeVersion = 1
    await expect(service.joinEventWakeEnrollment(abort.signal, { companyId: COMPANY_A })).resolves.toBeUndefined();

    // A company whose broker rejects push wakes (eventWakeVersion = null) rejects cleanly
    acceptPush = false;
    const service2 = githubConnectionEventService(db, {
      pluginWorkerManager: workerManager,
      env: {},
      now: () => nowDate,
    });
    const rejected = service2.joinEventWakeEnrollment(abort.signal, { companyId: COMPANY_A });
    await service2.pollOnce({ forDelivery: true });
    await expect(rejected).rejects.toThrow("Cloud did not accept event-wake enrollment");
  });

  it("extracts photonEvent.binding.companyId and drains a Photon-only company queue without GitHub or Slack endpoints", async () => {
    const nowDate = new Date("2099-07-01T00:00:00.000Z");
    const nowSec = Math.floor(nowDate.getTime() / 1000);
    const signer = makeSigner("inst_photon_a", nowSec);
    const companyPlugin = {
      id: "plug-photon-a",
      pluginKey: COMPANY_PLUGIN_A_KEY,
      status: "ready",
      manifestJson: makeManifest(COMPANY_PLUGIN_A_KEY, ["photon-receiver"]),
    };

    const credentialFingerprint = "c".repeat(64);
    const bindingId = `photon-receiver:${photonHash([
      "inst_photon_a",
      COMPANY_A,
      ENDPOINT_A,
      CONNECTION_A,
      1,
      credentialFingerprint,
    ])}`;
    const photonBinding = {
      version: 1,
      bindingId,
      instanceId: "inst_photon_a",
      environment: "production",
      companyId: COMPANY_A,
      endpointId: ENDPOINT_A,
      connectionId: CONNECTION_A,
      runtimeGeneration: 1,
      projectId: "proj-1",
      lineId: "line-1",
      phoneNumber: "+15550001111",
      allocation: "dedicated",
      credentialFingerprint,
      intakeAfter: "2099-06-30T00:00:00.000Z",
      maxFrameBytes: 65_536,
    };
    const retainedState = {
      version: 1,
      handoffId: "88888888-8888-4888-8888-888888888888",
      phase: "external",
      identity: {
        companyId: COMPANY_A,
        endpointId: ENDPOINT_A,
        connectionId: CONNECTION_A,
        runtimeGeneration: 1,
        credentialReferences: credentialFingerprint,
        subject: "photon-user-a",
      },
      binding: photonBinding,
      localResourceId: null,
      acceptedRetirement: null,
      initialSequence: 0,
      joinedSequence: 0,
      acceptedSequence: 0,
      pending: null,
      failure: null,
    };

    const validPhotonEvent = {
      id: "photon_evt_valid",
      provider: "imessage-photon" as const,
      event: "photon.message",
      action: null,
      installationId: photonBinding.bindingId,
      repositoryId: null,
      createdAt: nowDate.toISOString(),
      bindingIds: [photonBinding.bindingId],
      payload: {
        photonEvent: {
          version: 1,
          sequence: 1,
          previousSequence: 0,
          binding: photonBinding,
          frame: { type: "message" },
        },
      },
    };
    const crossCompanyPhotonEvent = {
      ...validPhotonEvent,
      id: "photon_evt_wrong_company",
      payload: {
        photonEvent: {
          version: 1,
          sequence: 2,
          previousSequence: 1,
          binding: { ...photonBinding, companyId: COMPANY_B },
          frame: { type: "message" },
        },
      },
    };

    // Direct unit check on extractScopedEventCompanyId with real photonEvent.binding shape
    expect(extractScopedEventCompanyId(validPhotonEvent)).toBe(COMPANY_A);
    expect(extractScopedEventCompanyId(crossCompanyPhotonEvent)).toBe(COMPANY_B);

    const db = makeFakeDb({
      pluginRows: [companyPlugin],
      pluginConfigs: [{ pluginId: "plug-photon-a", companyId: COMPANY_A }],
      endpoints: [], // ZERO GitHub or Slack endpoints!
      photonSdkRows: [
        {
          id: "sdk-row-1",
          companyId: COMPANY_A,
          endpointId: ENDPOINT_A,
          connectionId: CONNECTION_A,
          stateKey: PHOTON_STATE_KEY,
          value: retainedState,
        },
      ],
    });

    const leasedParams: unknown[] = [];
    const acked: string[][] = [];
    const workerManager = createWorkerManager(["plug-photon-a"], async (_id, method, params) => {
      if (method === "runChannelBrokerOperation") return { instanceId: "inst_photon_a", environment: "production" };
      if (method === "leaseBrokerEvents") {
        leasedParams.push(params);
        return {
          leaseId: "lease-photon-a",
          eventWakeVersion: 1,
          events: [
            { ...validPhotonEvent, brokerEventJws: signer.signEvent(validPhotonEvent, "lease-photon-a") },
            { ...crossCompanyPhotonEvent, brokerEventJws: signer.signEvent(crossCompanyPhotonEvent, "lease-photon-a") },
          ],
        };
      }
      if (method === "acknowledgeBrokerEvents") {
        const ids = (params as { deliveryIds: string[] }).deliveryIds;
        acked.push(ids);
        return { acknowledged: ids.length };
      }
      throw new Error(`unexpected ${method}`);
    });

    const service = githubConnectionEventService(db, {
      pluginWorkerManager: workerManager,
      env: signer.env,
      now: () => nowDate,
    });
    const result = await service.pollOnce();
    expect(leasedParams).toEqual([
      { subject: "photon-user-a", companyId: COMPANY_A, eventWakeVersion: 1 },
    ]);
    expect(result).toEqual({ leased: 2, processed: 1, duplicate: 0, ignored: 0, failed: 1 });
    expect(mockDispatchedPhotonEvents.map((e) => e.id)).toEqual(["photon_evt_valid"]);
    expect(acked).toEqual([["photon_evt_valid"]]);
  });

  it("lets company-scoped brokers drain in the same pass even when the global drain fails", async () => {
    const nowDate = new Date("2099-07-01T00:00:00.000Z");
    const nowSec = Math.floor(nowDate.getTime() / 1000);
    const signer = makeSigner("inst_co_b", nowSec);
    const managedRow = {
      id: "plug-managed",
      pluginKey: MANAGED_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_KEY, ["github-app"]),
    };
    const companyBRow = {
      id: "plug-company-b",
      pluginKey: COMPANY_PLUGIN_B_KEY,
      status: "ready",
      manifestJson: makeManifest(COMPANY_PLUGIN_B_KEY, ["github-app"]),
    };
    const db = makeFakeDb({
      pluginRows: [managedRow, companyBRow],
      companySettings: [{ pluginId: "plug-managed", companyId: COMPANY_B, enabled: false }],
      pluginConfigs: [{ pluginId: "plug-company-b", companyId: COMPANY_B }],
      endpoints: [
        { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_a" } } },
        { id: ENDPOINT_B, companyId: COMPANY_B, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_b" } } },
      ],
    });

    const evtB = makeBotEvent("evt_b_ok", "reg_b", nowDate.toISOString());
    const ackedB: string[][] = [];
    const workerManager = createWorkerManager(["plug-managed", "plug-company-b"], async (id, method, params) => {
      if (method === "runChannelBrokerOperation") {
        return { instanceId: id === "plug-managed" ? "inst_global" : "inst_co_b", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        if (id === "plug-managed") {
          throw new JsonRpcCallError({
            code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
            message: "global broker down",
            data: { status: 503, retryAt: nowDate.getTime() + 20_000 },
          });
        }
        return {
          leaseId: "lease-b",
          eventWakeVersion: 1,
          events: [{ ...evtB, brokerEventJws: signer.signEvent(evtB, "lease-b") }],
        };
      }
      if (method === "acknowledgeBrokerEvents") {
        const ids = (params as { deliveryIds: string[] }).deliveryIds;
        ackedB.push(ids);
        return { acknowledged: ids.length };
      }
      throw new Error(`unexpected ${method}`);
    });

    const delivered: string[] = [];
    const unregister = registerGitHubBotCloudIngress(db, async (ep) => {
      delivered.push(ep.companyId);
    });
    try {
      const service = githubConnectionEventService(db, {
        pluginWorkerManager: workerManager,
        env: managedEnv(signer.env),
        now: () => nowDate,
        random: () => 0.5,
      });
      const result = await service.pollOnce();
      expect(result).toEqual({ leased: 1, processed: 1, duplicate: 0, ignored: 0, failed: 0 });
      expect(delivered).toEqual([COMPANY_B]);
      expect(ackedB).toEqual([["evt_b_ok"]]);
      // Global drain's retryAt deadline is retained
      expect(service.nextPollAt()).toBe(nowDate.getTime() + 20_000);
    } finally {
      unregister();
    }
  });

  it("enforces per-company broker retryAt backoff even when another company wakes the worker", async () => {
    let time = Date.parse("2099-07-01T00:00:00.000Z");
    const retryAt = time + 30_000;
    const pluginA = {
      id: "plug-co-a",
      pluginKey: COMPANY_PLUGIN_A_KEY,
      status: "ready",
      manifestJson: makeManifest(COMPANY_PLUGIN_A_KEY, ["github-app"]),
    };
    const pluginB = {
      id: "plug-co-b",
      pluginKey: COMPANY_PLUGIN_B_KEY,
      status: "ready",
      manifestJson: makeManifest(COMPANY_PLUGIN_B_KEY, ["github-app"]),
    };
    const db = makeFakeDb({
      pluginRows: [pluginA, pluginB],
      pluginConfigs: [
        { pluginId: "plug-co-a", companyId: COMPANY_A },
        { pluginId: "plug-co-b", companyId: COMPANY_B },
      ],
      endpoints: [
        { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_a" } } },
        { id: ENDPOINT_B, companyId: COMPANY_B, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_b" } } },
      ],
    });

    const leaseCalls = { a: 0, b: 0 };
    const workerManager = createWorkerManager(["plug-co-a", "plug-co-b"], async (id, method) => {
      if (method === "runChannelBrokerOperation") {
        return { instanceId: id === "plug-co-a" ? "inst_a" : "inst_b", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        if (id === "plug-co-a") {
          leaseCalls.a += 1;
          if (leaseCalls.a === 1) {
            throw new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
              message: "rate limited",
              data: { status: 429, brokerReason: "RATE_LIMITED", retryAt },
            });
          }
          return { leaseId: "lease-a-2", eventWakeVersion: 1, events: [] };
        }
        leaseCalls.b += 1;
        return { leaseId: `lease-b-${leaseCalls.b}`, eventWakeVersion: 1, events: [] };
      }
      throw new Error(`unexpected ${method}`);
    });

    const service = githubConnectionEventService(db, {
      pluginWorkerManager: workerManager,
      env: {},
      now: () => new Date(time),
      random: () => 0.5,
    });

    // Pass 1: Company A is rate-limited until retryAt (+30s); Company B succeeds with push wake
    await service.pollOnce();
    expect(leaseCalls).toEqual({ a: 1, b: 1 });
    expect(service.nextPollAt()).toBe(retryAt);

    // +5s: Company B wakes the worker via forDelivery; Company A MUST be skipped until retryAt!
    time += 5_000;
    await service.pollOnce({ forDelivery: true });
    expect(leaseCalls).toEqual({ a: 1, b: 2 });
    expect(service.nextPollAt()).toBe(retryAt);

    // +25s (now === retryAt): scheduled pollOnce retries Company A and succeeds
    time = retryAt;
    await service.pollOnce();
    expect(leaseCalls).toEqual({ a: 2, b: 2 });
    expect(service.nextPollAt()).toBeNull();
  });

  it("retains per-drain retry deadlines (with and without retryAt) when push-wake acknowledgement fails on a secondary drain", async () => {
    let time = Date.parse("2099-07-02T00:00:00.000Z");
    const retryAt = time + 25_000;
    const signer = makeSigner("inst_ack_sec", Math.floor(time / 1000));
    const pluginA = {
      id: "plug-ack-a",
      pluginKey: COMPANY_PLUGIN_A_KEY,
      status: "ready",
      manifestJson: makeManifest(COMPANY_PLUGIN_A_KEY, ["github-app"]),
    };
    const pluginB = {
      id: "plug-ack-b",
      pluginKey: COMPANY_PLUGIN_B_KEY,
      status: "ready",
      manifestJson: makeManifest(COMPANY_PLUGIN_B_KEY, ["github-app"]),
    };
    const db = makeFakeDb({
      pluginRows: [pluginA, pluginB],
      pluginConfigs: [
        { pluginId: "plug-ack-a", companyId: COMPANY_A },
        { pluginId: "plug-ack-b", companyId: COMPANY_B },
      ],
      endpoints: [
        { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_a" } } },
        { id: ENDPOINT_B, companyId: COMPANY_B, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_b" } } },
      ],
    });

    const evtA = makeBotEvent("evt_sec_ack_a", "reg_a", new Date(time).toISOString());
    let ackAttemptsA = 0;
    const leaseCalls = { a: 0, b: 0 };
    const workerManager = createWorkerManager(["plug-ack-a", "plug-ack-b"], async (id, method, params) => {
      if (method === "runChannelBrokerOperation") {
        return { instanceId: "inst_ack_sec", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        if (id === "plug-ack-a") {
          leaseCalls.a += 1;
          const leaseId = `lease-a-${leaseCalls.a}`;
          return {
            leaseId,
            eventWakeVersion: 1,
            events: [{ ...evtA, brokerEventJws: signer.signEvent(evtA, leaseId) }],
          };
        }
        leaseCalls.b += 1;
        return { leaseId: `lease-b-${leaseCalls.b}`, eventWakeVersion: 1, events: [] };
      }
      if (method === "acknowledgeBrokerEvents") {
        if (id === "plug-ack-a") {
          ackAttemptsA += 1;
          if (ackAttemptsA === 1) {
            throw new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
              message: "ack rate limited",
              data: { status: 429, brokerReason: "RATE_LIMITED", retryAt },
            });
          }
          if (ackAttemptsA === 2) {
            throw new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
              message: "ack transient failure",
              data: { status: 500 },
            });
          }
        }
        return { acknowledged: (params as { deliveryIds: string[] }).deliveryIds.length };
      }
      throw new Error(`unexpected ${method}`);
    });

    const unregister = registerGitHubBotCloudIngress(db, async () => {});
    try {
      const service = githubConnectionEventService(db, {
        pluginWorkerManager: workerManager,
        env: signer.env,
        now: () => new Date(time),
        random: () => 0.5,
      });

      // Pass 1: push-wake lease succeeds (setting nextPollAt = Infinity), then ack fails WITH retryAt
      await service.pollOnce();
      expect(leaseCalls).toEqual({ a: 1, b: 1 });
      expect(service.nextPollAt()).toBe(retryAt);

      // Interim wake from Company B does not hammer Company A before retryAt
      time += 5_000;
      await service.pollOnce({ forDelivery: true });
      expect(leaseCalls).toEqual({ a: 1, b: 2 });
      expect(service.nextPollAt()).toBe(retryAt);

      // Pass 2 at retryAt: push-wake lease succeeds, then ack fails WITHOUT retryAt -> backoff recorded (3_750ms at random=0.5)
      time = retryAt;
      await service.pollOnce();
      expect(leaseCalls).toEqual({ a: 2, b: 2 });
      const secondDeadline = retryAt + 3_750;
      expect(service.nextPollAt()).toBe(secondDeadline);

      // Pass 3 at backoff deadline: ack succeeds -> worker goes idle (null)
      time = secondDeadline;
      await service.pollOnce();
      expect(leaseCalls).toEqual({ a: 3, b: 2 });
      expect(service.nextPollAt()).toBeNull();
    } finally {
      unregister();
    }
  });

  it("retains primary drain retry deadline (with and without retryAt) when push-wake acknowledgement fails while secondary drains exist", async () => {
    let time = Date.parse("2099-07-03T00:00:00.000Z");
    const retryAt = time + 22_000;
    const signer = makeSigner("inst_ack_pri", Math.floor(time / 1000));
    const managedRow = {
      id: "plug-managed",
      pluginKey: MANAGED_PLUGIN_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_KEY, ["github-app"]),
    };
    const companyBRow = {
      id: "plug-company-b",
      pluginKey: COMPANY_PLUGIN_B_KEY,
      status: "ready",
      manifestJson: makeManifest(COMPANY_PLUGIN_B_KEY, ["github-app"]),
    };
    const db = makeFakeDb({
      pluginRows: [managedRow, companyBRow],
      companySettings: [{ pluginId: "plug-managed", companyId: COMPANY_B, enabled: false }],
      pluginConfigs: [{ pluginId: "plug-company-b", companyId: COMPANY_B }],
      endpoints: [
        { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_a" } } },
        { id: ENDPOINT_B, companyId: COMPANY_B, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_b" } } },
      ],
    });

    const evtA = makeBotEvent("evt_pri_ack_a", "reg_a", new Date(time).toISOString());
    const evtB = makeBotEvent("evt_sec_ok_b", "reg_b", new Date(time).toISOString());
    let primaryAckAttempts = 0;
    let primaryLeaseCalls = 0;
    const secondaryAcks: string[][] = [];
    const workerManager = createWorkerManager(["plug-managed", "plug-company-b"], async (id, method, params) => {
      if (method === "runChannelBrokerOperation") {
        return { instanceId: "inst_ack_pri", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        if (id === "plug-managed") {
          primaryLeaseCalls += 1;
          const leaseId = `lease-pri-${primaryLeaseCalls}`;
          return {
            leaseId,
            eventWakeVersion: 1,
            events: [{ ...evtA, brokerEventJws: signer.signEvent(evtA, leaseId) }],
          };
        }
        return {
          leaseId: "lease-sec-b",
          eventWakeVersion: 1,
          events: [{ ...evtB, brokerEventJws: signer.signEvent(evtB, "lease-sec-b") }],
        };
      }
      if (method === "acknowledgeBrokerEvents") {
        const ids = (params as { deliveryIds: string[] }).deliveryIds;
        if (id === "plug-managed") {
          primaryAckAttempts += 1;
          if (primaryAckAttempts === 1) {
            throw new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
              message: "primary ack overloaded",
              data: { status: 503, retryAt },
            });
          }
          if (primaryAckAttempts === 2) {
            throw new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
              message: "primary ack failure without retryAt",
              data: { status: 500 },
            });
          }
          return { acknowledged: ids.length };
        }
        secondaryAcks.push(ids);
        return { acknowledged: ids.length };
      }
      throw new Error(`unexpected ${method}`);
    });

    const unregister = registerGitHubBotCloudIngress(db, async () => {});
    try {
      const service = githubConnectionEventService(db, {
        pluginWorkerManager: workerManager,
        env: managedEnv(signer.env),
        now: () => new Date(time),
        random: () => 0.5,
      });

      // Pass 1: primary push-wake lease succeeds, primary ack fails WITH retryAt; secondary drain succeeds
      const pass1 = await service.pollOnce();
      expect(pass1.processed).toBe(1);
      expect(secondaryAcks).toEqual([["evt_sec_ok_b"]]);
      expect(service.nextPollAt()).toBe(retryAt);

      // Pass 2 at retryAt: primary push-wake lease succeeds, primary ack fails WITHOUT retryAt -> backoff recorded
      time = retryAt;
      await service.pollOnce();
      const secondDeadline = retryAt + 3_750;
      expect(service.nextPollAt()).toBe(secondDeadline);

      // Pass 3 at backoff deadline: primary ack succeeds -> idle
      time = secondDeadline;
      await service.pollOnce();
      expect(primaryLeaseCalls).toBe(3);
      expect(service.nextPollAt()).toBeNull();
    } finally {
      unregister();
    }
  });
});
