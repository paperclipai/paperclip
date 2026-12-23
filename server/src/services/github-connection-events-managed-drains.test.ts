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
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import type { PaperclipPluginManifestV1, WebhookBrokerChannel } from "@paperclipai/shared";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { registerGitHubBotCloudIngress } from "./chat-github-cloud-ingress.js";
import { registerGitHubConnectionEventWork } from "./github-connection-work.js";
import {
  computeWebhookBrokerEventDigest,
  WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY,
  WEBHOOK_BROKER_EVENT_JWS_AUDIENCE,
  WEBHOOK_BROKER_EVENT_JWS_TYPE,
  WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY,
} from "./webhook-broker-event-auth.js";
import { PHOTON_EXTERNAL_STATE } from "./chat-channels/imessage-photon/external-store.js";
import { photonHash } from "./chat-channels/imessage-photon/external-contract.js";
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

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const COMPANY_C = "33333333-3333-4333-8333-333333333333";
const ENDPOINT_A = "44444444-4444-4444-8444-444444444444";
const ENDPOINT_B = "55555555-5555-4555-8555-555555555555";
const CONNECTION_A = "66666666-6666-4666-8666-666666666666";
const MANAGED_CATALOG_A = "cloud-webhook-broker-a";
const MANAGED_CATALOG_B = "cloud-webhook-broker-b";
const MANAGED_PLUGIN_A_KEY = "paperclip.cloud-webhook-broker-a";
const MANAGED_PLUGIN_B_KEY = "paperclip.cloud-webhook-broker-b";
const PHOTON_STATE_KEY = `photon:${createHash("sha256").update(PHOTON_EXTERNAL_STATE).digest("hex")}`;

function makeManifest(id: string, channels: WebhookBrokerChannel[]): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version: "1.0.0",
    displayName: id,
    description: "Managed broker drain test plugin",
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

function createWorkerManager(
  runningIds: string[],
  callImpl: (pluginId: string, method: string, params: unknown) => Promise<unknown>,
) {
  const running = new Set(runningIds);
  const tokens = new Map(runningIds.map((id) => [id, Symbol(id)]));
  const configAppliedListeners = new Set<() => void>();
  const manager = {
    isRunning: (id: string) => running.has(id),
    getWorker: (id: string) =>
      running.has(id)
        ? ({ pluginId: id, status: "running", processToken: tokens.get(id) } as ReturnType<PluginWorkerManager["getWorker"]>)
        : undefined,
    call: vi.fn((id: string, method: string, params: unknown) => callImpl(id, method, params)) as PluginWorkerManager["call"],
    onConfigApplied: (listener: () => void) => {
      configAppliedListeners.add(listener);
      return () => { configAppliedListeners.delete(listener); };
    },
    setStopped: (id: string) => { running.delete(id); },
    emitConfigApplied: () => {
      for (const listener of [...configAppliedListeners]) listener();
    },
  };
  return manager as unknown as PluginWorkerManager & {
    setStopped: (id: string) => void;
    emitConfigApplied: () => void;
  };
}

function makePhotonFixture(instanceId: string, companyId: string, endpointId: string, nowIso: string, phase: "external" | "retired" = "external") {
  const credentialFingerprint = "d".repeat(64);
  const bindingId = `photon-receiver:${photonHash([instanceId, companyId, endpointId, CONNECTION_A, 1, credentialFingerprint])}`;
  const binding = {
    version: 1,
    bindingId,
    instanceId,
    environment: "production",
    companyId,
    endpointId,
    connectionId: CONNECTION_A,
    runtimeGeneration: 1,
    projectId: `proj-${instanceId}`,
    lineId: `line-${instanceId}`,
    phoneNumber: "+15550002222",
    allocation: "dedicated",
    credentialFingerprint,
    intakeAfter: "2099-08-01T00:00:00.000Z",
    maxFrameBytes: 65_536,
  };
  const retainedState = {
    version: 1,
    handoffId: "99999999-9999-4999-8999-999999999999",
    phase,
    identity: {
      companyId,
      endpointId,
      connectionId: CONNECTION_A,
      runtimeGeneration: 1,
      credentialReferences: credentialFingerprint,
      subject: "photon-retry-user",
    },
    binding,
    localResourceId: null,
    acceptedRetirement: null,
    initialSequence: 0,
    joinedSequence: 0,
    acceptedSequence: 0,
    pending: null,
    failure: null,
  };
  const event = {
    id: `photon_evt_${instanceId}`,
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
  };
  return {
    sdkRow: {
      id: `sdk-row-${instanceId}`,
      companyId,
      endpointId,
      connectionId: CONNECTION_A,
      stateKey: PHOTON_STATE_KEY,
      value: retainedState,
    },
    event,
  };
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
  const surface = {
    execute: vi.fn(async () => [{ xid: "1" }]),
    transaction: async <T>(fn: (tx: Db) => Promise<T>): Promise<T> => fn(surface as unknown as Db),
    select: () => ({
      from: (table: unknown) => {
        if (table === plugins) {
          return {
            where: () => ({
              orderBy: async () =>
                [...state.pluginRows]
                  .filter((p) => p.status === "ready")
                  .sort((a, b) => a.pluginKey.localeCompare(b.pluginKey) || a.id.localeCompare(b.id)),
            }),
          };
        }
        if (table === pluginCompanySettings) {
          return {
            where: async (cond: unknown) => {
              const vals = extractStrings(cond);
              const companyTargets: string[] = vals.filter((v) => v === COMPANY_A || v === COMPANY_B || v === COMPANY_C);
              return (state.companySettings ?? []).filter((row) =>
                vals.includes(row.pluginId) && (companyTargets.length === 0 || companyTargets.includes(row.companyId)),
              );
            },
          };
        }
        if (table === pluginConfig) {
          return {
            where: async (cond: unknown) => {
              const vals = extractStrings(cond);
              const companyTargets: string[] = vals.filter((v) => v === COMPANY_A || v === COMPANY_B || v === COMPANY_C);
              return (state.pluginConfigs ?? []).filter((row) =>
                vals.includes(row.pluginId) && (companyTargets.length === 0 || companyTargets.includes(row.companyId)),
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
            const companyTargets: string[] = vals.filter((v) => v === COMPANY_A || v === COMPANY_B || v === COMPANY_C);
            return rows.filter((row) =>
              (companyTargets.length === 0 || companyTargets.includes(row.companyId))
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
  };
  return installDatabaseWorkSignals(surface) as unknown as Db;
}

describe("multi-managed broker drain partitioning and transient Photon identity retry", () => {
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

  function managedEnv(
    enabledCompanies: Record<string, string[]>,
    extra: NodeJS.ProcessEnv = {},
  ): NodeJS.ProcessEnv {
    return {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: {
          autoInstall: [MANAGED_CATALOG_A, MANAGED_CATALOG_B],
          enabledCompanies,
        },
      }),
      ...extra,
    };
  }

  beforeEach(async () => {
    mockDispatchedPhotonEvents.length = 0;
    root = await mkdtemp(path.join(tmpdir(), "gh-events-managed-drains-"));
    await writeManagedCatalog([
      { key: MANAGED_CATALOG_A, pluginKey: MANAGED_PLUGIN_A_KEY },
      { key: MANAGED_CATALOG_B, pluginKey: MANAGED_PLUGIN_B_KEY },
    ]);
  });

  afterEach(async () => {
    vi.useRealTimers();
    mockDispatchedPhotonEvents.length = 0;
    await rm(root, { recursive: true, force: true });
  });

  it("drains BOTH operator-managed brokers with disjoint enabledCompanies and keeps their company scopes isolated", async () => {
    const nowDate = new Date("2099-08-01T00:00:00.000Z");
    const nowSec = Math.floor(nowDate.getTime() / 1000);
    const signer = makeSigner("inst_multi_managed", nowSec);
    const managedA = {
      id: "plug-managed-a",
      pluginKey: MANAGED_PLUGIN_A_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_A_KEY, ["github-app"]),
    };
    const managedB = {
      id: "plug-managed-b",
      pluginKey: MANAGED_PLUGIN_B_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_B_KEY, ["github-app"]),
    };
    const db = makeFakeDb({
      pluginRows: [managedB, managedA],
      endpoints: [
        { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_a" } } },
        { id: ENDPOINT_B, companyId: COMPANY_B, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_b" } } },
      ],
    });
    const env = managedEnv(
      { [MANAGED_CATALOG_A]: [COMPANY_A], [MANAGED_CATALOG_B]: [COMPANY_B] },
      signer.env,
    );

    // Verify exact disjoint scope partitioning (including overlapping allowlists where higher-priority broker wins)
    const disjoint = await resolveManagedPluginsScopes(
      db,
      [
        { pluginId: managedA.id, pluginKey: managedA.pluginKey },
        { pluginId: managedB.id, pluginKey: managedB.pluginKey },
      ],
      new Set(),
      env,
    );
    expect(disjoint.managedScopes).toEqual([
      { pluginId: "plug-managed-a", scope: { mode: "only", companyIds: new Set([COMPANY_A]) } },
      { pluginId: "plug-managed-b", scope: { mode: "only", companyIds: new Set([COMPANY_B]) } },
    ]);
    expect(disjoint.legacyFallbackScope).toEqual({
      mode: "exclude",
      companyIds: new Set([COMPANY_A, COMPANY_B]),
    });

    const overlapEnv = managedEnv(
      { [MANAGED_CATALOG_A]: [COMPANY_A, COMPANY_B], [MANAGED_CATALOG_B]: [COMPANY_B, COMPANY_C] },
      signer.env,
    );
    const overlapped = await resolveManagedPluginsScopes(
      db,
      [
        { pluginId: managedA.id, pluginKey: managedA.pluginKey },
        { pluginId: managedB.id, pluginKey: managedB.pluginKey },
      ],
      new Set(),
      overlapEnv,
    );
    expect(overlapped.managedScopes).toEqual([
      { pluginId: "plug-managed-a", scope: { mode: "only", companyIds: new Set([COMPANY_A, COMPANY_B]) } },
      { pluginId: "plug-managed-b", scope: { mode: "only", companyIds: new Set([COMPANY_C]) } },
    ]);

    const evtA = makeBotEvent("evt_managed_a", "reg_a", nowDate.toISOString());
    const strayBOnA = makeBotEvent("evt_stray_b_on_a", "reg_b", nowDate.toISOString());
    const evtB = makeBotEvent("evt_managed_b", "reg_b", nowDate.toISOString());
    const strayAOnB = makeBotEvent("evt_stray_a_on_b", "reg_a", nowDate.toISOString());

    const leasedByPlugin = new Map<string, string[]>();
    const ackedByPlugin = new Map<string, string[][]>();
    const workerManager = createWorkerManager(["plug-managed-a", "plug-managed-b"], async (id, method, params) => {
      if (method === "runChannelBrokerOperation") {
        return { instanceId: "inst_multi_managed", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        const companyId = (params as { companyId: string }).companyId;
        leasedByPlugin.set(id, [...(leasedByPlugin.get(id) ?? []), companyId]);
        if (id === "plug-managed-a") {
          return {
            leaseId: "lease-managed-a",
            eventWakeVersion: 1,
            events: [
              { ...evtA, brokerEventJws: signer.signEvent(evtA, "lease-managed-a") },
              { ...strayBOnA, brokerEventJws: signer.signEvent(strayBOnA, "lease-managed-a") },
            ],
          };
        }
        return {
          leaseId: "lease-managed-b",
          eventWakeVersion: 1,
          events: [
            { ...evtB, brokerEventJws: signer.signEvent(evtB, "lease-managed-b") },
            { ...strayAOnB, brokerEventJws: signer.signEvent(strayAOnB, "lease-managed-b") },
          ],
        };
      }
      if (method === "acknowledgeBrokerEvents") {
        const ids = (params as { deliveryIds: string[] }).deliveryIds;
        ackedByPlugin.set(id, [...(ackedByPlugin.get(id) ?? []), ids]);
        return { acknowledged: ids.length };
      }
      throw new Error(`unexpected ${method}`);
    });

    const delivered: string[] = [];
    const unregister = registerGitHubBotCloudIngress(db, async (ep) => {
      delivered.push(`${ep.companyId}:${ep.id}`);
    });
    try {
      const service = githubConnectionEventService(db, {
        pluginWorkerManager: workerManager,
        env,
        now: () => nowDate,
      });
      const result = await service.pollOnce();
      expect(leasedByPlugin.get("plug-managed-a")).toEqual([COMPANY_A]);
      expect(leasedByPlugin.get("plug-managed-b")).toEqual([COMPANY_B]);
      expect(result).toEqual({ leased: 4, processed: 2, duplicate: 0, ignored: 0, failed: 2 });
      expect([...delivered].sort()).toEqual([`${COMPANY_A}:${ENDPOINT_A}`, `${COMPANY_B}:${ENDPOINT_B}`]);
      expect(ackedByPlugin.get("plug-managed-a")).toEqual([["evt_managed_a"]]);
      expect(ackedByPlugin.get("plug-managed-b")).toEqual([["evt_managed_b"]]);
    } finally {
      unregister();
    }
  });

  it("schedules a bounded retry deadline (not Infinity) when Photon-only broker identity lookup fails transiently, then recovers without worker restart", async () => {
    let time = Date.parse("2099-08-02T00:00:00.000Z");
    const signer = makeSigner("inst_photon_retry", Math.floor(time / 1000));
    const managedA = {
      id: "plug-photon-managed",
      pluginKey: MANAGED_PLUGIN_A_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_A_KEY, ["photon-receiver"]),
    };

    const photon = makePhotonFixture("inst_photon_retry", COMPANY_A, ENDPOINT_A, new Date(time).toISOString());
    const db = makeFakeDb({
      pluginRows: [managedA],
      endpoints: [], // Plugin-only deployment with ONLY Photon consumers
      photonSdkRows: [photon.sdkRow],
    });

    let identityAttempts = 0;
    const acked: string[][] = [];
    const workerManager = createWorkerManager(["plug-photon-managed"], async (_id, method, params) => {
      if (method === "runChannelBrokerOperation") {
        identityAttempts += 1;
        if (identityAttempts === 1) {
          throw new JsonRpcCallError({
            code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
            message: "temporary identity lookup timeout",
          });
        }
        return { instanceId: "inst_photon_retry", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        return {
          leaseId: "lease-photon-recovered",
          eventWakeVersion: 1,
          events: [{ ...photon.event, brokerEventJws: signer.signEvent(photon.event, "lease-photon-recovered") }],
        };
      }
      if (method === "acknowledgeBrokerEvents") {
        const ids = (params as { deliveryIds: string[] }).deliveryIds;
        acked.push(ids);
        return { acknowledged: ids.length };
      }
      throw new Error(`unexpected ${method}`);
    });

    const env = managedEnv({ [MANAGED_CATALOG_A]: [COMPANY_A] }, signer.env);
    const service = githubConnectionEventService(db, {
      pluginWorkerManager: workerManager,
      env,
      now: () => new Date(time),
      random: () => 0.5,
    });

    // Pass 1: temporary identity lookup failure MUST schedule a bounded retry deadline instead of null (Infinity)
    const firstResult = await service.pollOnce();
    expect(firstResult).toEqual({ leased: 0, processed: 0, duplicate: 0, ignored: 0, failed: 0 });
    expect(identityAttempts).toBe(1);
    const retryDeadline = service.nextPollAt();
    expect(retryDeadline).not.toBeNull();
    expect(retryDeadline).toBeGreaterThan(time);
    expect(retryDeadline).toBeLessThanOrEqual(time + 60_000);

    // Advance to the scheduled retry deadline (worker never restarted, same processToken):
    // identity lookup recovers, Photon consumer is discovered, and the queued event is delivered!
    time = retryDeadline!;
    const secondResult = await service.pollOnce();
    expect(identityAttempts).toBe(2);
    expect(secondResult).toEqual({ leased: 1, processed: 1, duplicate: 0, ignored: 0, failed: 0 });
    expect(mockDispatchedPhotonEvents.map((e) => e.id)).toEqual([photon.event.id]);
    expect(acked).toEqual([[photon.event.id]]);
    expect(service.nextPollAt()).toBeNull();
  });

  it("wakes an unconfigured Photon broker via onConfigApplied once credentials are saved without forcing an unrelated timed drain", async () => {
    vi.useFakeTimers({ now: new Date("2099-08-03T00:00:00.000Z") });
    const startMs = Date.now();
    const signer = makeSigner("inst_photon_cfg", Math.floor(startMs / 1000));
    const photon = makePhotonFixture("inst_photon_cfg", COMPANY_A, ENDPOINT_A, new Date(startMs).toISOString());

    const managedPhoton = {
      id: "plug-photon-cfg",
      pluginKey: MANAGED_PLUGIN_A_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_A_KEY, ["photon-receiver"]),
    };
    const managedTimed = {
      id: "plug-timed-b",
      pluginKey: MANAGED_PLUGIN_B_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_B_KEY, ["github-app"]),
    };
    const db = makeFakeDb({
      pluginRows: [managedPhoton, managedTimed],
      endpoints: [
        { id: ENDPOINT_B, companyId: COMPANY_B, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_b" } } },
      ],
      photonSdkRows: [photon.sdkRow],
    });

    let credentialsConfigured = false;
    let photonIdentityChecks = 0;
    const leaseCalls = { photon: 0, timed: 0 };
    const acked: string[][] = [];
    const wm = createWorkerManager(["plug-photon-cfg", "plug-timed-b"], async (id, method, params) => {
      if (method === "runChannelBrokerOperation") {
        if (id === "plug-photon-cfg") {
          photonIdentityChecks += 1;
          return credentialsConfigured
            ? { instanceId: "inst_photon_cfg", environment: "production" }
            : {};
        }
        return { instanceId: "inst_timed_b", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        if (id === "plug-photon-cfg") {
          leaseCalls.photon += 1;
          return {
            leaseId: "lease-photon-cfg",
            eventWakeVersion: 1,
            events: [{ ...photon.event, brokerEventJws: signer.signEvent(photon.event, "lease-photon-cfg") }],
          };
        }
        leaseCalls.timed += 1;
        return { leaseId: `lease-timed-${leaseCalls.timed}`, eventWakeVersion: null, events: [] };
      }
      if (method === "acknowledgeBrokerEvents") {
        const ids = (params as { deliveryIds: string[] }).deliveryIds;
        acked.push(ids);
        return { acknowledged: ids.length };
      }
      throw new Error(`unexpected ${method}`);
    });

    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: () => {},
    });
    const env = managedEnv({ [MANAGED_CATALOG_A]: [COMPANY_A], [MANAGED_CATALOG_B]: [COMPANY_B] }, signer.env);
    const service = githubConnectionEventService(db, {
      pluginWorkerManager: wm,
      env,
      now: () => new Date(),
    });
    const worker = registerGitHubConnectionEventWork(db, coordinator, service, () => true);
    try {
      // Startup pass: unconfigured Photon broker settles at Infinity; polling Broker B schedules +10s
      await worker.ready;
      expect(photonIdentityChecks).toBe(1);
      expect(leaseCalls).toEqual({ photon: 0, timed: 1 });
      const timedDeadline = startMs + 10_000;
      expect(service.nextPollAt()).toBe(timedDeadline);

      // Save credentials at +5s (BEFORE negative identity TTL and BEFORE Broker B's +10s deadline)
      await vi.advanceTimersByTimeAsync(5_000);
      credentialsConfigured = true;
      wm.emitConfigApplied();

      await vi.waitFor(() => {
        expect(mockDispatchedPhotonEvents.map((e) => e.id)).toEqual([photon.event.id]);
      });
      expect(photonIdentityChecks).toBe(2);
      expect(acked).toEqual([[photon.event.id]]);
      // Unrelated timed drain MUST NOT be forced early by onConfigApplied
      expect(leaseCalls).toEqual({ photon: 1, timed: 1 });
      expect(service.nextPollAt()).toBe(timedDeadline);
    } finally {
      await worker.stop();
      await coordinator.stop();
    }
  });

  it("does not probe broker identity or schedule retries on an empty DB (or out-of-scope / retired Photon rows) even when identity RPC would time out", async () => {
    const time = Date.parse("2099-08-04T00:00:00.000Z");
    const signer = makeSigner("inst_empty_db", Math.floor(time / 1000));
    const managedA = {
      id: "plug-empty-managed",
      pluginKey: MANAGED_PLUGIN_A_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_A_KEY, ["photon-receiver"]),
    };
    const retiredRow = makePhotonFixture("inst_empty_db", COMPANY_A, ENDPOINT_A, new Date(time).toISOString(), "retired").sdkRow;
    const outOfScopeRow = makePhotonFixture("inst_empty_db", COMPANY_B, ENDPOINT_B, new Date(time).toISOString(), "external").sdkRow;

    for (const photonSdkRows of [[], [retiredRow], [outOfScopeRow]]) {
      const db = makeFakeDb({
        pluginRows: [managedA],
        endpoints: [],
        photonSdkRows,
      });
      let identityAttempts = 0;
      let leaseAttempts = 0;
      const wm = createWorkerManager(["plug-empty-managed"], async (_id, method) => {
        if (method === "runChannelBrokerOperation") {
          identityAttempts += 1;
          throw new JsonRpcCallError({
            code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
            message: "identity probe timed out",
          });
        }
        if (method === "leaseBrokerEvents") {
          leaseAttempts += 1;
          return { leaseId: "unexpected", eventWakeVersion: 1, events: [] };
        }
        throw new Error(`unexpected ${method}`);
      });

      const service = githubConnectionEventService(db, {
        pluginWorkerManager: wm,
        env: managedEnv({ [MANAGED_CATALOG_A]: [COMPANY_A] }, signer.env),
        now: () => new Date(time),
        random: () => 0.5,
      });

      const result = await service.pollOnce();
      expect(result).toEqual({ leased: 0, processed: 0, duplicate: 0, ignored: 0, failed: 0 });
      expect(identityAttempts).toBe(0);
      expect(leaseAttempts).toBe(0);
      expect(service.nextPollAt()).toBeNull();
    }
  });

  it("preserves backoffUntil when a rate-limited secondary managed broker is promoted to primary", async () => {
    let time = Date.parse("2099-08-05T00:00:00.000Z");
    const retryAt = time + 30_000;
    const signer = makeSigner("inst_promote", Math.floor(time / 1000));
    const managedA = {
      id: "plug-managed-a",
      pluginKey: MANAGED_PLUGIN_A_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_A_KEY, ["github-app"]),
    };
    const managedB = {
      id: "plug-managed-b",
      pluginKey: MANAGED_PLUGIN_B_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_B_KEY, ["github-app"]),
    };
    const db = makeFakeDb({
      pluginRows: [managedA, managedB],
      endpoints: [
        { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_a" } } },
        { id: ENDPOINT_B, companyId: COMPANY_B, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_b" } } },
      ],
    });

    const leaseCalls = { a: 0, b: 0 };
    const wm = createWorkerManager(["plug-managed-a", "plug-managed-b"], async (id, method) => {
      if (method === "runChannelBrokerOperation") {
        return { instanceId: "inst_promote", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        if (id === "plug-managed-a") {
          leaseCalls.a += 1;
          return { leaseId: "lease-a", eventWakeVersion: 1, events: [] };
        }
        leaseCalls.b += 1;
        if (leaseCalls.b === 1) {
          throw new JsonRpcCallError({
            code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
            message: "rate limited",
            data: { status: 429, brokerReason: "RATE_LIMITED", retryAt },
          });
        }
        return { leaseId: "lease-b-ok", eventWakeVersion: 1, events: [] };
      }
      throw new Error(`unexpected ${method}`);
    });

    const service = githubConnectionEventService(db, {
      pluginWorkerManager: wm,
      env: managedEnv({ [MANAGED_CATALOG_A]: [COMPANY_A], [MANAGED_CATALOG_B]: [COMPANY_B] }, signer.env),
      now: () => new Date(time),
      random: () => 0.5,
    });

    // Pass 1: primary A settles at Infinity, secondary B backs off until retryAt (+30s)
    await service.pollOnce();
    expect(leaseCalls).toEqual({ a: 1, b: 1 });
    expect(service.nextPollAt()).toBe(retryAt);

    // Primary A stops, promoting B from secondary to primary before backoff ends
    wm.setStopped("plug-managed-a");
    time += 5_000;
    await service.pollOnce({ forPlanRefresh: true });
    expect(leaseCalls).toEqual({ a: 1, b: 1 });
    expect(service.nextPollAt()).toBe(retryAt);

    // Once backoff expires, promoted primary B polls cleanly
    time = retryAt;
    await service.pollOnce();
    expect(leaseCalls).toEqual({ a: 1, b: 2 });
    expect(service.nextPollAt()).toBeNull();
  });

  it("keeps nextPollAt >= backoffUntil when a backed-off broker's company scope changes", async () => {
    let time = Date.parse("2099-08-06T00:00:00.000Z");
    const retryAt = time + 30_000;
    const signer = makeSigner("inst_scope_backoff", Math.floor(time / 1000));
    const managedA = {
      id: "plug-managed-a",
      pluginKey: MANAGED_PLUGIN_A_KEY,
      status: "ready",
      manifestJson: makeManifest(MANAGED_PLUGIN_A_KEY, ["github-app"]),
    };
    const pluginConfigs: Array<{ pluginId: string; companyId: string }> = [];
    const db = makeFakeDb({
      pluginRows: [managedA],
      pluginConfigs,
      endpoints: [
        { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_a" } } },
        { id: ENDPOINT_B, companyId: COMPANY_B, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_b" } } },
      ],
    });

    let leaseCalls = 0;
    const wm = createWorkerManager(["plug-managed-a"], async (_id, method) => {
      if (method === "runChannelBrokerOperation") {
        return { instanceId: "inst_scope_backoff", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        leaseCalls += 1;
        if (leaseCalls === 1) {
          throw new JsonRpcCallError({
            code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
            message: "rate limited",
            data: { status: 429, brokerReason: "RATE_LIMITED", retryAt },
          });
        }
        return { leaseId: "lease-a-ok", eventWakeVersion: 1, events: [] };
      }
      throw new Error(`unexpected ${method}`);
    });

    const service = githubConnectionEventService(db, {
      pluginWorkerManager: wm,
      env: managedEnv({ [MANAGED_CATALOG_A]: [COMPANY_A] }, signer.env),
      now: () => new Date(time),
      random: () => 0.5,
    });

    // Pass 1 fails with retryAt (+30s)
    await expect(service.pollOnce()).rejects.toThrow(/RATE_LIMITED/);
    expect(leaseCalls).toBe(1);
    expect(service.nextPollAt()).toBe(retryAt);

    // Company scope widens while in backoff: nextPollAt MUST remain retryAt (never 0 / now)
    pluginConfigs.push({ pluginId: "plug-managed-a", companyId: COMPANY_B });
    time += 5_000;
    await service.pollOnce({ forPlanRefresh: true });
    expect(leaseCalls).toBe(1);
    expect(service.nextPollAt()).toBe(retryAt);

    // Timed poll before backoff expires does nothing and still reports retryAt
    time += 5_000;
    await service.pollOnce();
    expect(leaseCalls).toBe(1);
    expect(service.nextPollAt()).toBe(retryAt);

    // At retryAt, broker drains normally
    time = retryAt;
    await service.pollOnce();
    expect(leaseCalls).toBe(2);
    expect(service.nextPollAt()).toBeNull();
  });
});
