import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  chatEndpoints,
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
import { registerGitHubBotCloudIngress } from "./chat-github-cloud-ingress.js";
import { wakeConnectionEvents } from "./connection-event-wake.js";
import { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { githubConnectionEventService } from "./github-connection-events.js";
import { registerGitHubConnectionEventWork } from "./github-connection-work.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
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
const GRANT_A = "77777777-7777-4777-8777-777777777777";
const GRANT_B = "88888888-8888-4888-8888-888888888888";
const COMPANY_PLUGIN_A_KEY = "acme.company-broker-a";
const COMPANY_PLUGIN_B_KEY = "acme.company-broker-b";

function makeManifest(id: string, channels: WebhookBrokerChannel[]): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version: "1.0.0",
    displayName: id,
    description: "Recovery & shared-event test plugin",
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

function makeBotEvent(id: string, regId: string, nowIso: string) {
  const rawBody = JSON.stringify({ action: "opened", issue: { number: 7 } });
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

function createFakeDb(state: {
  pluginRows: Array<{ id: string; pluginKey: string; status: string; manifestJson: PaperclipPluginManifestV1 }>;
  companySettings?: Array<{ pluginId: string; companyId: string; enabled: boolean }>;
  pluginConfigs?: Array<{ pluginId: string; companyId: string }>;
  endpoints?: Array<{ id: string; companyId: string; provider: string; status: string; setup: Record<string, unknown> }>;
  grantRows?: Array<{
    grant: {
      id: string;
      companyId: string;
      connectionId: string;
      kind: "user" | "agent";
      subjectUserId: string;
      subjectAgentId: string | null;
      status: string;
      providerTenant: { github: { installationIds: string[]; repositoryCount: number; installationCount: number; repositorySelection: "all" | "selected" | "none" } };
    };
    connection: { id: string; companyId: string; config: Record<string, unknown> };
  }>;
}) {
  const deliveries = new Map<string, { id: string; companyId: string; providerDeliveryId: string; status: string; lastError: string | null }>();
  const insertedDeliveryCompanies: string[] = [];
  const updatedGrantConditions: string[][] = [];
  const updatedExternalObjectConditions: string[][] = [];
  const activityCompanies: string[] = [];

  const createSurface = () => {
    const surface = {
      execute: vi.fn(async () => [{ xid: "1" }]),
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
                  vals.includes(row.pluginId) && (!vals.some((v) => v === COMPANY_A || v === COMPANY_B) || vals.includes(row.companyId)),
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
            const rows = state.grantRows ?? [];
            return {
              innerJoin: () => ({
                where: () => Object.assign(Promise.resolve(rows), { limit: async () => rows.slice(0, 1) }),
              }),
            };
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
                  for: () => ({
                    limit: async () => matched.slice(0, 1),
                  }),
                };
              },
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
                  const row = { id: `del_${deliveries.size + 1}`, companyId, providerDeliveryId, status: "received", lastError: null as string | null };
                  deliveries.set(key, row);
                  return [row];
                },
              }),
            };
          }
          if (table === activityLog) {
            activityCompanies.push(String(values.companyId));
            return {
              returning: async () => [{ id: `act_${activityCompanies.length}` }],
            };
          }
          return { returning: async () => [] };
        },
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: async (cond: unknown) => {
            const vals = extractStrings(cond);
            if (table === connectionGrants) {
              updatedGrantConditions.push(vals);
            } else if (table === externalObjects) {
              updatedExternalObjectConditions.push(vals);
            } else if (table === connectionEventDeliveries && typeof values.status === "string") {
              for (const row of deliveries.values()) {
                if (vals.includes(row.companyId) && vals.includes(row.providerDeliveryId)) {
                  row.status = values.status;
                  if (typeof values.lastError === "string" || values.lastError === null) {
                    row.lastError = values.lastError;
                  }
                }
              }
            }
            return [];
          },
        }),
      }),
      transaction: async <T>(fn: (tx: Db) => Promise<T>): Promise<T> => fn(createSurface() as unknown as Db),
    };
    return surface;
  };
  const db = installDatabaseWorkSignals(createSurface());

  return {
    db: db as unknown as Db,
    deliveries,
    insertedDeliveryCompanies,
    updatedGrantConditions,
    updatedExternalObjectConditions,
    activityCompanies,
  };
}

function createMutableWorkerManager(
  callImpl: (pluginId: string, method: string, params: unknown) => Promise<unknown>,
) {
  const running = new Set<string>();
  const tokens = new Map<string, symbol>();
  const supportedMethods = new Map<string, readonly string[]>();
  const readyListeners = new Set<(pluginId: string) => void>();
  const configAppliedListeners = new Set<() => void>();

  const setRunning = (pluginId: string, methods: readonly string[] = ["leaseBrokerEvents", "acknowledgeBrokerEvents", "runChannelBrokerOperation"]) => {
    running.add(pluginId);
    tokens.set(pluginId, Symbol(pluginId));
    supportedMethods.set(pluginId, methods);
  };
  const setStopped = (pluginId: string) => {
    running.delete(pluginId);
  };

  const manager = {
    isRunning: (id: string) => running.has(id),
    getWorker: (id: string) =>
      running.has(id)
        ? ({
            pluginId: id,
            status: "running",
            processToken: tokens.get(id),
            supportedMethods: supportedMethods.get(id) ?? [],
          } as ReturnType<PluginWorkerManager["getWorker"]>)
        : undefined,
    call: vi.fn((id: string, method: string, params: unknown) => callImpl(id, method, params)) as PluginWorkerManager["call"],
    onWorkerReady: (listener: (pluginId: string) => void) => {
      readyListeners.add(listener);
      return () => { readyListeners.delete(listener); };
    },
    onConfigApplied: (listener: () => void) => {
      configAppliedListeners.add(listener);
      return () => { configAppliedListeners.delete(listener); };
    },
  } as unknown as PluginWorkerManager;

  return {
    manager,
    setRunning,
    setStopped,
    readyListeners,
    configAppliedListeners,
    emitWorkerReady: (pluginId: string) => {
      for (const listener of [...readyListeners]) listener(pluginId);
    },
    emitConfigApplied: () => {
      for (const listener of [...configAppliedListeners]) listener();
    },
  };
}

describe("githubConnectionEventService shared GitHub event scoping and broker restart recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("processes allowed bindings on a shared GitHub event without mutating out-of-scope companies, and rejects purely cross-company events fail-closed", async () => {
    const nowDate = new Date("2099-07-04T00:00:00.000Z");
    const nowSec = Math.floor(nowDate.getTime() / 1000);
    const signer = makeSigner("inst_shared_a", nowSec);
    const bindingA = `${GRANT_A}_101`;
    const bindingB = `${GRANT_B}_101`;

    const fake = createFakeDb({
      pluginRows: [{
        id: "plug-company-a",
        pluginKey: COMPANY_PLUGIN_A_KEY,
        status: "ready",
        manifestJson: makeManifest(COMPANY_PLUGIN_A_KEY, ["github-app"]),
      }],
      pluginConfigs: [{ pluginId: "plug-company-a", companyId: COMPANY_A }],
      grantRows: [
        {
          grant: {
            id: GRANT_A,
            companyId: COMPANY_A,
            connectionId: CONNECTION_A,
            kind: "user",
            subjectUserId: "user-a",
            subjectAgentId: null,
            status: "active",
            providerTenant: { github: { installationIds: ["101"], repositoryCount: 2, installationCount: 1, repositorySelection: "selected" } },
          },
          connection: { id: CONNECTION_A, companyId: COMPANY_A, config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } } },
        },
        {
          grant: {
            id: GRANT_B,
            companyId: COMPANY_B,
            connectionId: CONNECTION_B,
            kind: "user",
            subjectUserId: "user-b",
            subjectAgentId: null,
            status: "active",
            providerTenant: { github: { installationIds: ["101"], repositoryCount: 2, installationCount: 1, repositorySelection: "selected" } },
          },
          connection: { id: CONNECTION_B, companyId: COMPANY_B, config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } } },
        },
      ],
    });

    const sharedPrEvent = {
      id: "gh_shared_pr_1",
      provider: "github" as const,
      event: "pull_request",
      action: "opened",
      installationId: "101",
      repositoryId: "999",
      createdAt: nowDate.toISOString(),
      bindingIds: [bindingA, bindingB],
      payload: {
        event: "pull_request",
        action: "opened",
        installationId: "101",
        repositoryId: "999",
        repository: "acme/shared-repo",
        number: 42,
        state: "open",
        merged: false,
        updatedAt: nowDate.toISOString(),
      },
    };
    const purelyCrossCompanyEvent = {
      ...sharedPrEvent,
      id: "gh_cross_company_only_2",
      bindingIds: [bindingB],
    };

    const acked: string[][] = [];
    const wm = createMutableWorkerManager(async (_id, method, params) => {
      if (method === "runChannelBrokerOperation") {
        return { instanceId: "inst_shared_a", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        return {
          leaseId: "lease-shared-1",
          eventWakeVersion: 1,
          events: [
            { ...sharedPrEvent, brokerEventJws: signer.signEvent(sharedPrEvent, "lease-shared-1") },
            { ...purelyCrossCompanyEvent, brokerEventJws: signer.signEvent(purelyCrossCompanyEvent, "lease-shared-1") },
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
    wm.setRunning("plug-company-a");

    const service = githubConnectionEventService(fake.db, {
      pluginWorkerManager: wm.manager,
      env: signer.env,
      now: () => nowDate,
    });

    const result = await service.pollOnce();
    expect(result).toEqual({ leased: 2, processed: 1, duplicate: 0, ignored: 0, failed: 1 });
    // Shared event is acknowledged after processing Company A; purely cross-company event is NOT acknowledged.
    expect(acked).toEqual([["gh_shared_pr_1"]]);
    // Only Company A received delivery receipt, grant touch, external object update, and activity log.
    expect(fake.insertedDeliveryCompanies).toEqual([COMPANY_A]);
    expect(fake.activityCompanies).toEqual([COMPANY_A]);
    expect(fake.updatedGrantConditions).toHaveLength(1);
    expect(fake.updatedGrantConditions[0]).toContain(GRANT_A);
    expect(fake.updatedGrantConditions[0]).toContain(COMPANY_A);
    expect(fake.updatedGrantConditions[0]).not.toContain(GRANT_B);
    expect(fake.updatedGrantConditions[0]).not.toContain(COMPANY_B);
    expect(fake.updatedExternalObjectConditions).toHaveLength(1);
    expect(fake.updatedExternalObjectConditions[0]).toContain(COMPANY_A);
    expect(fake.updatedExternalObjectConditions[0]).not.toContain(COMPANY_B);
  });

  it("wakes immediately on onWorkerReady after a polling-only broker worker restarts during a scheduled pass, delivers queued webhooks, resumes polling, and cleans up on stop", async () => {
    vi.useFakeTimers({ now: new Date("2099-07-05T00:00:00.000Z") });
    const nowSec = Math.floor(Date.now() / 1000);
    const signer = makeSigner("inst_restart_a", nowSec);

    const fake = createFakeDb({
      pluginRows: [{
        id: "plug-company-a",
        pluginKey: COMPANY_PLUGIN_A_KEY,
        status: "ready",
        manifestJson: makeManifest(COMPANY_PLUGIN_A_KEY, ["github-app"]),
      }],
      pluginConfigs: [{ pluginId: "plug-company-a", companyId: COMPANY_A }],
      endpoints: [
        { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_a" } } },
      ],
    });

    const queuedEvents: Array<ReturnType<typeof makeBotEvent>> = [];
    let leaseCount = 0;
    const acked: string[][] = [];
    const wm = createMutableWorkerManager(async (_id, method, params) => {
      if (method === "runChannelBrokerOperation") {
        return { instanceId: "inst_restart_a", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        leaseCount += 1;
        const leaseId = `lease-poll-${leaseCount}`;
        const batch = queuedEvents.splice(0);
        return {
          leaseId,
          // Polling-only broker: no push wake negotiation
          eventWakeVersion: null,
          events: batch.map((ev) => ({ ...ev, brokerEventJws: signer.signEvent(ev, leaseId) })),
        };
      }
      if (method === "acknowledgeBrokerEvents") {
        const ids = (params as { deliveryIds: string[] }).deliveryIds;
        acked.push(ids);
        return { acknowledged: ids.length };
      }
      throw new Error(`unexpected ${method}`);
    });
    wm.setRunning("plug-company-a", ["leaseBrokerEvents", "acknowledgeBrokerEvents", "runChannelBrokerOperation"]);

    const delivered: string[] = [];
    const unregisterIngress = registerGitHubBotCloudIngress(fake.db, async (ep) => {
      delivered.push(`${ep.companyId}:${ep.id}`);
    });
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: fake.db,
      canRun: () => true,
      onError: (err) => errors.push(err),
    });

    try {
      const service = githubConnectionEventService(fake.db, {
        pluginWorkerManager: wm.manager,
        env: signer.env,
        now: () => new Date(),
      });
      const worker = registerGitHubConnectionEventWork(fake.db, coordinator, service, () => true);

      // Initial startup pass: polling-only broker runs and schedules next poll (+10s)
      await worker.ready;
      expect(leaseCount).toBe(1);
      expect(service.nextPollAt()).toBe(Date.now() + 10_000);
      expect(wm.readyListeners.size).toBe(1);
      expect(wm.configAppliedListeners.size).toBe(1);

      // (a) Broker worker goes down to restart before the scheduled pass
      wm.setStopped("plug-company-a");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(leaseCount).toBe(1);
      // Selection returned no connector and cleared the poll deadline
      expect(service.nextPollAt()).toBeNull();
      expect(coordinator.nextWakeAt()).toBeNull();

      // Advance past minimumSpacingMs (5s) while broker is still down; remains quiet
      await vi.advanceTimersByTimeAsync(10_000);
      expect(leaseCount).toBe(1);

      // Unrelated non-broker plugin becoming ready does NOT wake the event worker
      wm.setRunning("plug-unrelated", ["listModels"]);
      wm.emitWorkerReady("plug-unrelated");
      await vi.advanceTimersByTimeAsync(0);
      expect(leaseCount).toBe(1);

      // (b) Broker worker recovers with a queued webhook and emits onWorkerReady
      const recoveredAt = Date.now();
      queuedEvents.push(makeBotEvent("evt_after_restart", "reg_a", new Date().toISOString()));
      wm.setRunning("plug-company-a", ["leaseBrokerEvents", "acknowledgeBrokerEvents"]);
      wm.emitWorkerReady("plug-company-a");

      // (c) Event worker wakes immediately, leases/delivers the queued webhook, and resumes polling
      await vi.waitFor(() => {
        expect(delivered).toEqual([`${COMPANY_A}:${ENDPOINT_A}`]);
      });
      expect(leaseCount).toBe(2);
      expect(acked).toEqual([["evt_after_restart"]]);
      expect(service.nextPollAt()).toBeGreaterThanOrEqual(recoveredAt + 5_000);
      expect(service.nextPollAt()).toBeLessThanOrEqual(Date.now() + 5_000);
      expect(errors).toEqual([]);

      // (d) stop() unsubscribes onWorkerReady and onConfigApplied cleanly
      await worker.stop();
      expect(wm.readyListeners.size).toBe(0);
      expect(wm.configAppliedListeners.size).toBe(0);

      // Subsequent worker ready / config applied events after stop do nothing
      queuedEvents.push(makeBotEvent("evt_after_stop", "reg_a", new Date().toISOString()));
      wm.emitWorkerReady("plug-company-a");
      wm.emitConfigApplied();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(leaseCount).toBe(2);
      expect(delivered).toEqual([`${COMPANY_A}:${ENDPOINT_A}`]);
    } finally {
      unregisterIngress();
      await coordinator.stop();
    }
  });

  it("wakes on onConfigApplied when a broker plugin is configured after startup and unsubscribes on coordinator stop", async () => {
    vi.useFakeTimers({ now: new Date("2099-07-06T00:00:00.000Z") });
    const nowSec = Math.floor(Date.now() / 1000);
    const signer = makeSigner("inst_cfg_a", nowSec);

    const pluginConfigs: Array<{ pluginId: string; companyId: string }> = [];
    const fake = createFakeDb({
      pluginRows: [{
        id: "plug-company-a",
        pluginKey: COMPANY_PLUGIN_A_KEY,
        status: "ready",
        manifestJson: makeManifest(COMPANY_PLUGIN_A_KEY, ["github-app"]),
      }],
      pluginConfigs,
      endpoints: [
        { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_a" } } },
      ],
    });

    const queuedEvents = [makeBotEvent("evt_after_cfg", "reg_a", new Date().toISOString())];
    const wm = createMutableWorkerManager(async (_id, method, params) => {
      if (method === "runChannelBrokerOperation") {
        return { instanceId: "inst_cfg_a", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        const batch = queuedEvents.splice(0);
        return {
          leaseId: "lease-cfg-1",
          eventWakeVersion: 1,
          events: batch.map((ev) => ({ ...ev, brokerEventJws: signer.signEvent(ev, "lease-cfg-1") })),
        };
      }
      if (method === "acknowledgeBrokerEvents") {
        return { acknowledged: (params as { deliveryIds: string[] }).deliveryIds.length };
      }
      throw new Error(`unexpected ${method}`);
    });
    wm.setRunning("plug-company-a", ["leaseBrokerEvents", "acknowledgeBrokerEvents"]);

    const delivered: string[] = [];
    const unregisterIngress = registerGitHubBotCloudIngress(fake.db, async (ep) => {
      delivered.push(`${ep.companyId}:${ep.id}`);
    });
    const coordinator = createDeliveryWorkCoordinator({
      owner: fake.db,
      canRun: () => true,
      onError: () => {},
    });

    try {
      const service = githubConnectionEventService(fake.db, {
        pluginWorkerManager: wm.manager,
        env: signer.env,
        now: () => new Date(),
      });
      const worker = registerGitHubConnectionEventWork(fake.db, coordinator, service, () => true);
      await worker.ready;
      expect(delivered).toEqual([]);
      expect(service.nextPollAt()).toBeNull();

      await vi.advanceTimersByTimeAsync(5_000);
      pluginConfigs.push({ pluginId: "plug-company-a", companyId: COMPANY_A });
      wm.emitConfigApplied();

      await vi.waitFor(() => {
        expect(delivered).toEqual([`${COMPANY_A}:${ENDPOINT_A}`]);
      });

      // Stopping the coordinator invokes onStop cleanup even if worker.stop() was not called directly
      await coordinator.stop();
      expect(wm.readyListeners.size).toBe(0);
      expect(wm.configAppliedListeners.size).toBe(0);
    } finally {
      unregisterIngress();
      await coordinator.stop();
    }
  });

  it("does not poll a settled push broker when a sibling broker's retry or polling deadline fires through registerGitHubConnectionEventWork", async () => {
    vi.useFakeTimers({ now: new Date("2099-07-07T00:00:00.000Z") });
    const nowSec = Math.floor(Date.now() / 1000);
    const retryAt = Date.now() + 20_000;
    const signer = makeSigner("inst_push_a", nowSec);

    const fake = createFakeDb({
      pluginRows: [
        {
          id: "plug-push-a",
          pluginKey: COMPANY_PLUGIN_A_KEY,
          status: "ready",
          manifestJson: makeManifest(COMPANY_PLUGIN_A_KEY, ["github-app"]),
        },
        {
          id: "plug-retry-b",
          pluginKey: COMPANY_PLUGIN_B_KEY,
          status: "ready",
          manifestJson: makeManifest(COMPANY_PLUGIN_B_KEY, ["github-app"]),
        },
      ],
      pluginConfigs: [
        { pluginId: "plug-push-a", companyId: COMPANY_A },
        { pluginId: "plug-retry-b", companyId: COMPANY_B },
      ],
      endpoints: [
        { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_a" } } },
        { id: ENDPOINT_B, companyId: COMPANY_B, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_b" } } },
      ],
    });

    const leaseCalls = { a: 0, b: 0 };
    const queuedA: Array<ReturnType<typeof makeBotEvent>> = [];
    const wm = createMutableWorkerManager(async (id, method, params) => {
      if (method === "runChannelBrokerOperation") {
        return { instanceId: id === "plug-push-a" ? "inst_push_a" : "inst_retry_b", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        if (id === "plug-push-a") {
          leaseCalls.a += 1;
          const leaseId = `lease-a-${leaseCalls.a}`;
          const batch = queuedA.splice(0);
          return {
            leaseId,
            eventWakeVersion: 1,
            events: batch.map((ev) => ({ ...ev, brokerEventJws: signer.signEvent(ev, leaseId) })),
          };
        }
        leaseCalls.b += 1;
        if (leaseCalls.b === 1) {
          throw new JsonRpcCallError({
            code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
            message: "sibling broker temporarily rate limited",
            data: { status: 429, brokerReason: "RATE_LIMITED", retryAt },
          });
        }
        // Polling-only sibling broker so a second timed deadline also fires
        return { leaseId: `lease-b-${leaseCalls.b}`, eventWakeVersion: null, events: [] };
      }
      if (method === "acknowledgeBrokerEvents") {
        return { acknowledged: (params as { deliveryIds: string[] }).deliveryIds.length };
      }
      throw new Error(`unexpected ${method}`);
    });
    wm.setRunning("plug-push-a", ["leaseBrokerEvents", "acknowledgeBrokerEvents", "runChannelBrokerOperation"]);
    wm.setRunning("plug-retry-b", ["leaseBrokerEvents", "acknowledgeBrokerEvents", "runChannelBrokerOperation"]);

    const delivered: string[] = [];
    const unregisterIngress = registerGitHubBotCloudIngress(fake.db, async (ep) => {
      delivered.push(`${ep.companyId}:${ep.id}`);
    });
    const coordinator = createDeliveryWorkCoordinator({
      owner: fake.db,
      canRun: () => true,
      onError: () => {},
    });

    try {
      const service = githubConnectionEventService(fake.db, {
        pluginWorkerManager: wm.manager,
        env: signer.env,
        now: () => new Date(),
        random: () => 0.5,
      });
      const worker = registerGitHubConnectionEventWork(fake.db, coordinator, service, () => true);

      // Startup pass: Broker A settles at nextPollAt = Infinity (push wake), Broker B fails with retryAt (+20s)
      await worker.ready;
      expect(leaseCalls).toEqual({ a: 1, b: 1 });
      expect(service.nextPollAt()).toBe(retryAt);

      // Sibling retry deadline fires at +20s: Broker B retries, settled push Broker A MUST NOT be polled!
      await vi.advanceTimersByTimeAsync(20_000);
      expect(leaseCalls).toEqual({ a: 1, b: 2 });
      expect(service.nextPollAt()).toBe(Date.now() + 10_000);

      // Sibling polling deadline fires at +10s: Broker B polls again, Broker A STILL MUST NOT be polled!
      await vi.advanceTimersByTimeAsync(10_000);
      expect(leaseCalls).toEqual({ a: 1, b: 3 });

      // Explicit push delivery wake wakes Broker A and delivers its queued event
      queuedA.push(makeBotEvent("evt_explicit_wake_a", "reg_a", new Date().toISOString()));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(wakeConnectionEvents(fake.db)).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => {
        expect(delivered).toEqual([`${COMPANY_A}:${ENDPOINT_A}`]);
      });
      expect(leaseCalls.a).toBe(2);
    } finally {
      unregisterIngress();
      await coordinator.stop();
    }
  });

  it("preserves pendingConfigRefresh across a failed pollOnce so the retry pass still re-arms settled brokers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
    const fake = createFakeDb({
      pluginRows: [],
      pluginConfigs: [],
      endpoints: [],
    });
    const wm = createMutableWorkerManager(async () => ({}));
    const pollOptionsSeen: Array<Record<string, unknown>> = [];
    let failNextConfigRefresh = true;
    const service = {
      pluginWorkerManager: wm.manager,
      pollOnce: vi.fn(async (opts?: Record<string, unknown>) => {
        pollOptionsSeen.push({ ...(opts ?? {}) });
        if (opts?.forConfigRefresh && failNextConfigRefresh) {
          failNextConfigRefresh = false;
          throw new Error("transient resolveDrainPlan failure");
        }
        return { leased: 0, processed: 0, duplicate: 0, ignored: 0, failed: 0 };
      }),
      nextPollAt: vi.fn(() => Number.POSITIVE_INFINITY),
      joinEventWakeEnrollment: vi.fn(async () => ({ ok: false as const, retryAfterMs: 60_000 })),
      declineEventWakeEnrollment: vi.fn(),
    };
    const coordinator = createDeliveryWorkCoordinator({
      owner: fake.db,
      canRun: () => true,
      onError: () => {},
    });
    try {
      const worker = registerGitHubConnectionEventWork(fake.db, coordinator, service as never, () => true);
      await worker.ready;
      pollOptionsSeen.length = 0;

      // Config update fires -> first pollOnce runs after minimumSpacingMs (5s) and throws -> retry at +5s MUST still pass forConfigRefresh: true
      wm.emitConfigApplied();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pollOptionsSeen).toHaveLength(1);
      expect(pollOptionsSeen[0]).toMatchObject({ forConfigRefresh: true });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pollOptionsSeen.length).toBeGreaterThanOrEqual(2);
      expect(pollOptionsSeen[1]).toMatchObject({ forConfigRefresh: true });
    } finally {
      await coordinator.stop();
    }
  });

  it("does not lose an onConfigApplied wake when joining an in-flight live setup pollOnce pass that settles at Infinity", async () => {
    vi.useFakeTimers({ now: new Date("2099-07-08T00:00:00.000Z") });
    const nowSec = Math.floor(Date.now() / 1000);
    const signer = makeSigner("inst_mid_cfg", nowSec);

    const pluginConfigs: Array<{ pluginId: string; companyId: string }> = [];
    const fake = createFakeDb({
      pluginRows: [{
        id: "plug-company-a",
        pluginKey: COMPANY_PLUGIN_A_KEY,
        status: "ready",
        manifestJson: makeManifest(COMPANY_PLUGIN_A_KEY, ["github-app"]),
      }],
      pluginConfigs,
      endpoints: [
        { id: ENDPOINT_A, companyId: COMPANY_A, provider: "github", status: "active", setup: { github: { cloudRegistrationId: "reg_a" } } },
      ],
    });

    const queuedEvents = [makeBotEvent("evt_mid_cfg_wake", "reg_a", new Date().toISOString())];
    let releaseSetupPass!: () => void;
    let setupPassBlocked = false;
    let gateFirstPlanCheck = false;
    const origSelect = fake.db.select.bind(fake.db);
    (fake.db as unknown as { select: typeof fake.db.select }).select = ((...args: unknown[]) => {
      const q = (origSelect as (...a: unknown[]) => { from: (t: unknown) => unknown })(...args);
      const origFrom = q.from.bind(q);
      q.from = (table: unknown) => {
        const res = origFrom(table) as { where: (...w: unknown[]) => unknown };
        if (table === plugins && gateFirstPlanCheck) {
          gateFirstPlanCheck = false;
          return {
            where: () => ({
              orderBy: async () => {
                setupPassBlocked = true;
                await new Promise<void>((resolve) => { releaseSetupPass = resolve; });
                return [{
                  id: "plug-company-a",
                  pluginKey: COMPANY_PLUGIN_A_KEY,
                  status: "ready",
                  manifestJson: makeManifest(COMPANY_PLUGIN_A_KEY, ["github-app"]),
                }];
              },
            }),
          };
        }
        return res;
      };
      return q;
    }) as typeof fake.db.select;

    const wm = createMutableWorkerManager(async (_id, method, params) => {
      if (method === "runChannelBrokerOperation") {
        return { instanceId: "inst_mid_cfg", environment: "production" };
      }
      if (method === "leaseBrokerEvents") {
        const batch = queuedEvents.splice(0);
        return {
          leaseId: "lease-mid-cfg",
          eventWakeVersion: 1,
          events: batch.map((ev) => ({ ...ev, brokerEventJws: signer.signEvent(ev, "lease-mid-cfg") })),
        };
      }
      if (method === "acknowledgeBrokerEvents") {
        return { acknowledged: (params as { deliveryIds: string[] }).deliveryIds.length };
      }
      throw new Error(`unexpected ${method}`);
    });
    wm.setRunning("plug-company-a", ["leaseBrokerEvents", "acknowledgeBrokerEvents"]);

    const delivered: string[] = [];
    const unregisterIngress = registerGitHubBotCloudIngress(fake.db, async (ep) => {
      delivered.push(`${ep.companyId}:${ep.id}`);
    });
    const coordinator = createDeliveryWorkCoordinator({
      owner: fake.db,
      canRun: () => true,
      onError: () => {},
    });

    try {
      const service = githubConnectionEventService(fake.db, {
        pluginWorkerManager: wm.manager,
        env: signer.env,
        now: () => new Date(),
      });
      const worker = registerGitHubConnectionEventWork(fake.db, coordinator, service, () => true);
      await worker.ready;
      expect(delivered).toEqual([]);
      expect(service.nextPollAt()).toBeNull();

      // Advance past minimumSpacingMs so onConfigApplied dispatches immediately into service.pollOnce
      await vi.advanceTimersByTimeAsync(5_000);

      // Start an external live setup poller pass that blocks mid-flight while broker is still unconfigured
      gateFirstPlanCheck = true;
      const setupPollPromise = service.pollOnce({ forSetup: true });
      await vi.waitFor(() => { expect(setupPassBlocked).toBe(true); });

      // While the setup pass is STILL in-flight, credentials/config are saved and onConfigApplied fires!
      pluginConfigs.push({ pluginId: "plug-company-a", companyId: COMPANY_A });
      wm.emitConfigApplied();
      await vi.advanceTimersByTimeAsync(0);

      // Release the older setup pass (which saw no configured broker and settles at Infinity);
      // the queued forConfigRefresh follow-up pass MUST run and deliver the event!
      releaseSetupPass();
      await setupPollPromise;
      await vi.waitFor(() => {
        expect(delivered).toEqual([`${COMPANY_A}:${ENDPOINT_A}`]);
      });
      expect(service.nextPollAt()).toBeNull();
    } finally {
      unregisterIngress();
      await coordinator.stop();
    }
  });
});
