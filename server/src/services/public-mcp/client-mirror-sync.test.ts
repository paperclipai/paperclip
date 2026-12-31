import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpOauthClientMirrorState as state, mcpOauthClients as clients, mcpOauthClientChanges as changes, mcpOauthDeviceRequests as devices, type Db } from "@paperclipai/db";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { PaperclipCloudConnectorError } from "../oauth-broker-types.js";
import { mcpClientMirrorGeneration, type McpClientMirrorReceipt, type McpClientMirrorRequest } from "./client-mirror-contract.js";
import { prepareMcpClientMutation } from "./client-mirror-mutations.js";
import { startMcpClientMirrorSync } from "./client-mirror-sync.js";
import { readIdleMcpClientMirror } from "./idle-client-mirror.js";

const dot = vi.hoisted(() => ({ enabled: false, grokEnabled: false, duetEnabled: false, connectorInstanceId: undefined as string | undefined }));
vi.mock("../instance-settings.js", () => ({
  instanceSettingsService: () => ({ getExperimentalReadOnly: async () => ({
    enableOpenAiDot: dot.enabled, enableGrokBot: dot.grokEnabled, enableClaudeDuet: dot.duetEnabled,
  }) }),
}));

const managed = vi.hoisted(() => {
  const listeners = new Set<(identity: { stackId: string; canonicalOrigin: string }) => void>();
  return {
    value: null as { stackId: string; canonicalOrigin: string } | null,
    listeners,
    emit(identity: { stackId: string; canonicalOrigin: string }) {
      managed.value = identity;
      for (const listener of listeners) listener({ ...identity });
    },
  };
});
vi.mock("../cloud-runtime-identity.js", () => ({
  getCloudRuntimeIdentity: () => managed.value,
  onCloudRuntimeIdentityChange: (listener: (identity: { stackId: string; canonicalOrigin: string }) => void) => {
    managed.listeners.add(listener);
    return () => { managed.listeners.delete(listener); };
  },
}));
vi.mock("../mcp-broker-plugin.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../mcp-broker-plugin.js")>();
  return {
    ...actual,
    resolveMcpBrokerInstanceId: async () => dot.connectorInstanceId ?? null,
  };
});

type MirrorRow = {
  id: string;
  revision: number;
  enabled: boolean;
  remoteResponsibility: boolean;
  receipt: McpClientMirrorReceipt | null;
  deviceCutoverStackId: string | null;
  deviceCutoverAt: Date | null;
  dotDeviceCutover?: { version: 1; profile: "hosted-dot-v1"; stackId: string; instanceId: string; origin: string };
};

const origin = "https://managed.example.test";
const instanceId = "mirror-instance";
const stackId = "managed-stack";

function createMirrorHarness(initialRow?: MirrorRow) {
  let xid = 0;
  let row: MirrorRow | null = initialRow ? structuredClone(initialRow) : null;
  let revisionBumps = 0;
  let queryCount = 0;
  const db: Record<string, unknown> = {
    execute: async () => [{ xid: String(++xid) }],
    transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({ ...db }),
    insert: (table: unknown) => ({
      values: (value: { id?: string; revision?: number }) => ({
        onConflictDoNothing: async () => {
          queryCount++;
          if (table === state && !row) {
            row = {
              id: value.id ?? "public",
              revision: value.revision ?? 0,
              enabled: true,
              remoteResponsibility: false,
              receipt: null,
              deviceCutoverStackId: null,
              deviceCutoverAt: null,
            };
          }
          return [];
        },
      }),
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === clients) {
          return Object.assign(Promise.resolve([{ total: 0 }]), {
            where: () => ({ orderBy: () => ({ limit: async () => { queryCount++; return []; } }) }),
          });
        }
        return {
          where: () => {
            if (table === changes) {
              return Object.assign(Promise.resolve([{ total: 0 }]), {
                orderBy: () => ({ limit: async () => { queryCount++; return []; } }),
              });
            }
            if (table === devices) {
              return { orderBy: () => ({ limit: async () => { queryCount++; return []; } }) };
            }
            let resultPromise: Promise<unknown[]> | undefined;
            const runSelect = () => {
              if (!resultPromise) {
                resultPromise = Promise.resolve().then(() => {
                  queryCount++;
                  if (!row) return [];
                  if (fields && "revision" in fields) return [{ revision: row.revision }];
                  return [structuredClone(row)];
                });
              }
              return resultPromise;
            };
            return {
              then: (onFulfilled?: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
                runSelect().then(onFulfilled, onRejected),
              for: () => runSelect(),
            };
          },
          leftJoin: () => ({
            where: () => ({ orderBy: () => ({ limit: async () => { queryCount++; return []; } }) }),
          }),
        };
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          let updatePromise: Promise<Array<{ id: string; revision: number }>> | undefined;
          const runUpdate = () => {
            if (!updatePromise) {
              updatePromise = Promise.resolve().then(() => {
                queryCount++;
                if (table === state && row) {
                  if ("revision" in values) {
                    row.revision += 1;
                    revisionBumps += 1;
                  }
                  if ("enabled" in values && typeof values.enabled === "boolean") row.enabled = values.enabled;
                  if ("remoteResponsibility" in values && typeof values.remoteResponsibility === "boolean") {
                    row.remoteResponsibility = values.remoteResponsibility;
                  }
                  if ("receipt" in values) row.receipt = (values.receipt ?? null) as McpClientMirrorReceipt | null;
                  if ("deviceCutoverStackId" in values) row.deviceCutoverStackId = (values.deviceCutoverStackId ?? null) as string | null;
                  if ("dotDeviceCutover" in values) row.dotDeviceCutover = values.dotDeviceCutover as MirrorRow["dotDeviceCutover"];
                  if ("deviceCutoverAt" in values) row.deviceCutoverAt = values.deviceCutoverAt instanceof Date ? values.deviceCutoverAt : new Date();
                }
                return row ? [{ id: row.id, revision: row.revision }] : [];
              });
            }
            return updatePromise;
          };
          return {
            then: (
              onFulfilled?: (value: Array<{ id: string; revision: number }>) => unknown,
              onRejected?: (reason: unknown) => unknown,
            ) => runUpdate().then(onFulfilled, onRejected),
            returning: () => runUpdate(),
          };
        },
      }),
    }),
    delete: () => ({
      where: async () => {
        queryCount++;
        return [];
      },
    }),
  };
  installDatabaseWorkSignals(db as unknown as { transaction: (...args: unknown[]) => Promise<unknown>; execute: (...args: unknown[]) => Promise<unknown> });
  return {
    db: db as unknown as Db,
    getRow: () => (row ? structuredClone(row) : null),
    getRevisionBumps: () => revisionBumps,
    getQueryCount: () => queryCount,
  };
}

function buildMirrorReceipt(request: McpClientMirrorRequest): McpClientMirrorReceipt {
  const enabled = request.operation !== "disable";
  const frontDoor = enabled ? ("tenant-personal-v1" as const) : undefined;
  return {
    version: 1,
    instanceId: request.instanceId,
    origin: request.origin,
    revision: request.revision,
    enabled,
    ...(enabled && request.deviceStatus ? { deviceStatus: request.deviceStatus } : {}),
    ...(frontDoor ? { frontDoor } : {}),
    ...(enabled && request.dotProfile ? { dotProfile: request.dotProfile } : {}),
    generation: mcpClientMirrorGeneration({ ...request, enabled, frontDoor }),
  };
}

function completeMirrorPublish(request: McpClientMirrorRequest) {
  if (request.operation === "complete" || request.operation === "disable") {
    return { complete: true, receipt: buildMirrorReceipt(request) };
  }
  return { complete: false, nextSequence: 0, receivedRecords: 0, nextDeviceSequence: 0 };
}

describe("MCP client mirror sync backoff and recovery", () => {
  beforeEach(() => {
    managed.value = { stackId, canonicalOrigin: origin };
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
  });
  afterEach(() => {
    managed.value = null;
    dot.enabled = false;
    dot.grokEnabled = false;
    dot.duetEnabled = false;
    dot.connectorInstanceId = undefined;
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("allows Dot sleep only after Cloud acknowledges the current hosted Dot cutover", async () => {
    const receipt = {
      version: 1 as const,
      instanceId,
      origin,
      revision: 3,
      enabled: true,
      frontDoor: "tenant-personal-v1" as const,
      deviceStatus: { keyId: "a".repeat(64), generation: "b".repeat(64), count: 0 },
      dotProfile: "hosted-dot-v1" as const,
      generation: "",
    };
    receipt.generation = mcpClientMirrorGeneration(receipt);
    const row = {
      id: "public",
      revision: 3,
      enabled: true,
      remoteResponsibility: true,
      deviceCutoverStackId: stackId,
      deviceCutoverAt: new Date(1),
      receipt,
    };
    const context = { budget: { beforeRead: async () => {}, check: () => {} }, enabled: true, origin, instanceId, managedStackId: stackId, dotEnabled: true };
    const dotDeviceCutover = { version: 1 as const, profile: "hosted-dot-v1" as const, stackId, instanceId, origin };
    const current = { ...row, dotDeviceCutover };
    expect((await readIdleMcpClientMirror(createMirrorHarness(current).db, context)).blocked).toBe(false);
    expect((await readIdleMcpClientMirror(createMirrorHarness(row).db, context)).blocked).toBe(true);
    expect((await readIdleMcpClientMirror(createMirrorHarness({ ...current, revision: 4 }).db, context)).blocked).toBe(true);
    const foreign = { ...row, dotDeviceCutover: { ...dotDeviceCutover, stackId: "foreign" } };
    expect((await readIdleMcpClientMirror(createMirrorHarness(foreign).db, context)).blocked).toBe(true);
    expect((await readIdleMcpClientMirror(createMirrorHarness(current).db, { ...context, unsupportedProfiles: true })).blocked).toBe(true);
    const personalOnly = { ...receipt, dotProfile: undefined };
    personalOnly.generation = mcpClientMirrorGeneration(personalOnly);
    expect((await readIdleMcpClientMirror(createMirrorHarness({ ...current, receipt: personalOnly }).db, context)).blocked).toBe(true);
  });

  it("keeps the direct Claude metadata flow without a hosted device cutover when only Duet is enabled", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    dot.duetEnabled = true;
    dot.connectorInstanceId = instanceId;
    const harness = createMirrorHarness();
    const coordinator = createDeliveryWorkCoordinator({ owner: harness.db, canRun: () => true, onError: error => { throw error; } });
    try {
      const { worker } = startMcpClientMirrorSync(harness.db, coordinator, origin, {
        instanceId, publish: async request => completeMirrorPublish(request),
      });
      await worker.ready;
      const row = harness.getRow();
      expect(row?.receipt?.frontDoor).toBe("tenant-personal-v1");
      expect(row?.receipt?.dotProfile).toBeUndefined();
      expect(row?.dotDeviceCutover ?? null).toBeNull();
    } finally {
      await coordinator.stop();
    }
  });

  it.each(["Dot", "Grok"] as const)("keeps the hosted Runner profile until the last provider turns off, starting with %s", async first => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    dot.enabled = first === "Dot";
    dot.grokEnabled = first === "Grok";
    dot.connectorInstanceId = instanceId;
    const harness = createMirrorHarness();
    const sent: McpClientMirrorRequest[] = [];
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: harness.db, canRun: () => true, onError: error => errors.push(error) });
    try {
      const { worker } = startMcpClientMirrorSync(harness.db, coordinator, origin, {
        instanceId,
        publish: async request => {
          sent.push(request);
          return completeMirrorPublish(request);
        },
      });
      await worker.ready;
      const connected = harness.getRow();
      expect(sent.map(request => [request.operation, request.dotProfile])).toEqual([
        ["begin", "hosted-dot-v1"], ["complete", "hosted-dot-v1"],
      ]);
      expect(connected?.receipt?.dotProfile).toBe("hosted-dot-v1");
      expect(connected?.dotDeviceCutover).toEqual({ version: 1, profile: "hosted-dot-v1", stackId, instanceId, origin });
      expect(coordinator.nextWakeAt()).toBeNull();

      dot.enabled = true;
      dot.grokEnabled = true;
      worker.wake();
      await vi.advanceTimersByTimeAsync(5_001);
      dot.enabled = first === "Grok";
      dot.grokEnabled = first === "Dot";
      worker.wake();
      await vi.advanceTimersByTimeAsync(5_001);
      expect(harness.getRow()?.receipt?.dotProfile).toBe("hosted-dot-v1");
      expect(sent.every(request => request.dotProfile === "hosted-dot-v1")).toBe(true);

      dot.enabled = false;
      dot.grokEnabled = false;
      worker.wake();
      await vi.advanceTimersByTimeAsync(5_001);
      const retired = harness.getRow();
      expect(retired?.receipt?.revision).toBeGreaterThan(connected!.receipt!.revision);
      expect(retired?.receipt?.dotProfile).toBeUndefined();
      expect(retired?.receipt?.frontDoor).toBe("tenant-personal-v1");
      expect(retired?.dotDeviceCutover).toEqual(connected?.dotDeviceCutover);
      expect(coordinator.nextWakeAt()).toBeNull();
      const quiet = { queries: harness.getQueryCount(), packets: sent.length };
      await vi.advanceTimersByTimeAsync(60_000);
      expect({ queries: harness.getQueryCount(), packets: sent.length }).toEqual(quiet);
      expect(errors).toEqual([]);
    } finally {
      await coordinator.stop();
    }
  });

  it("backs off exponentially on HTTP 404 without bumping revision or self-waking, then recovers and becomes quiet", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const priorReceipt = buildMirrorReceipt({
      version: 1,
      instanceId,
      origin,
      revision: 3,
      baseRevision: null,
      expectedRecords: 0,
      operation: "complete",
    });
    const harness = createMirrorHarness({
      id: "public",
      revision: 3,
      enabled: true,
      remoteResponsibility: true,
      receipt: priorReceipt,
      deviceCutoverStackId: null,
      deviceCutoverAt: null,
    });
    const errors: unknown[] = [];
    const beginCalls: Array<{ at: number; revision: number; baseRevision: number | null }> = [];
    let fail404 = true;
    const coordinator = createDeliveryWorkCoordinator({
      owner: harness.db,
      canRun: () => true,
      onError: error => errors.push(error),
    });
    const { worker } = startMcpClientMirrorSync(harness.db, coordinator, origin, {
      instanceId,
      publish: async request => {
        if (request.operation === "begin") {
          beginCalls.push({ at: Date.now(), revision: request.revision, baseRevision: request.baseRevision });
        }
        if (fail404) {
          throw new PaperclipCloudConnectorError("rejected", "CONNECTOR_REQUEST_FAILED", 404, undefined, "UNKNOWN_BROKER_ERROR");
        }
        return completeMirrorPublish(request);
      },
    });
    await worker.ready;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(beginCalls.map(call => call.at)).toEqual([0, 5_000, 25_000, 105_000, 425_000]);
    expect(errors).toHaveLength(5);
    expect(harness.getRevisionBumps()).toBe(1);
    expect(harness.getRow()?.revision).toBe(4);
    expect(coordinator.nextWakeAt()).toBe(1_325_000);

    const idleDuringOutage = await readIdleMcpClientMirror(harness.db, {
      budget: { beforeRead: async () => {}, check: () => {} },
      enabled: true,
      origin,
      instanceId,
      managedStackId: stackId,
    });
    expect(idleDuringOutage.blocked).toBe(true);

    fail404 = false;
    await vi.advanceTimersByTimeAsync(725_000);
    const settledRow = harness.getRow()!;
    expect(settledRow.receipt?.revision).toBe(settledRow.revision);
    expect(settledRow.deviceCutoverAt).toBeInstanceOf(Date);
    expect(coordinator.nextWakeAt()).toBeNull();

    const idleAfterRecovery = await readIdleMcpClientMirror(harness.db, {
      budget: { beforeRead: async () => {}, check: () => {} },
      enabled: true,
      origin,
      instanceId,
      managedStackId: stackId,
    });
    expect(idleAfterRecovery.blocked).toBe(false);

    const queriesAfterRecovery = harness.getQueryCount();
    const callsAfterRecovery = beginCalls.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(harness.getQueryCount()).toBe(queriesAfterRecovery);
    expect(beginCalls).toHaveLength(callsAfterRecovery);
    await coordinator.stop();
  });

  it("caps transient failures at 5 minutes, reserves full recovery revision at most once per episode, and honors explicit wake", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createMirrorHarness();
    const beginCalls: Array<{ at: number; revision: number; baseRevision: number | null }> = [];
    let fail503 = true;
    const coordinator = createDeliveryWorkCoordinator({
      owner: harness.db,
      canRun: () => true,
      onError: () => {},
    });
    const { worker } = startMcpClientMirrorSync(harness.db, coordinator, origin, {
      instanceId,
      publish: async request => {
        if (request.operation === "begin") {
          beginCalls.push({ at: Date.now(), revision: request.revision, baseRevision: request.baseRevision });
        }
        if (fail503) {
          throw new PaperclipCloudConnectorError("unavailable", "CONNECTOR_REQUEST_FAILED", 503);
        }
        return completeMirrorPublish(request);
      },
    });
    await worker.ready;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(beginCalls.map(call => call.at)).toEqual([0, 5_000, 15_000, 35_000, 75_000, 155_000, 315_000]);
    expect(harness.getRevisionBumps()).toBe(1);
    expect(beginCalls.map(call => call.revision)).toEqual([0, 1, 1, 1, 1, 1, 1]);
    expect(coordinator.nextWakeAt()).toBe(615_000);

    await harness.db.transaction(async tx => {
      await prepareMcpClientMutation(tx as unknown as Db);
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(beginCalls).toHaveLength(7);
    expect(coordinator.nextWakeAt()).toBe(615_000);

    fail503 = false;
    worker.wake();
    await vi.advanceTimersByTimeAsync(0);
    const recovered = harness.getRow()!;
    expect(recovered.revision).toBe(2);
    expect(recovered.receipt?.revision).toBe(2);
    expect(coordinator.nextWakeAt()).toBeNull();
    await coordinator.stop();
  });

  it("does not bump revision on fresh-stack HTTP 404 or 501 and respects broker Retry-After and drain pause", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createMirrorHarness();
    const beginCalls: number[] = [];
    let canRun = true;
    let mode: "501" | "429" | "ok" = "501";
    const coordinator = createDeliveryWorkCoordinator({
      owner: harness.db,
      canRun: () => canRun,
      onError: () => {},
    });
    const { worker } = startMcpClientMirrorSync(harness.db, coordinator, origin, {
      instanceId,
      publish: async request => {
        if (request.operation === "begin") beginCalls.push(Date.now());
        if (mode === "501") {
          throw new PaperclipCloudConnectorError("not implemented", "CONNECTOR_REQUEST_FAILED", 501, undefined, "UNKNOWN_BROKER_ERROR");
        }
        if (mode === "429") {
          throw new PaperclipCloudConnectorError("rate limited", "CONNECTOR_REQUEST_FAILED", 429, Date.now() + 60_000, "RATE_LIMITED");
        }
        return completeMirrorPublish(request);
      },
    });
    await worker.ready;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(beginCalls).toEqual([0, 5_000, 25_000, 105_000, 425_000]);
    expect(harness.getRevisionBumps()).toBe(0);
    expect(harness.getRow()?.revision).toBe(0);

    await harness.db.transaction(async tx => {
      await prepareMcpClientMutation(tx as unknown as Db);
    });
    const queriesAfterMutation = harness.getQueryCount();
    await vi.advanceTimersByTimeAsync(0);
    expect(beginCalls).toHaveLength(5);
    expect(harness.getQueryCount()).toBe(queriesAfterMutation);
    expect(coordinator.nextWakeAt()).toBe(1_325_000);

    mode = "ok";
    canRun = false;
    await vi.advanceTimersByTimeAsync(730_000);
    expect(beginCalls).toHaveLength(5);
    canRun = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.getRow()?.receipt?.revision).toBe(1);
    expect(coordinator.nextWakeAt()).toBeNull();

    mode = "429";
    await harness.db.transaction(async tx => {
      await prepareMcpClientMutation(tx as unknown as Db);
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.nextWakeAt()).toBe(Date.now() + 60_000);
    await coordinator.stop();
  });

  it("reserves one full recovery revision when failure occurs after begin is accepted", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createMirrorHarness();
    const beginCalls: Array<{ at: number; revision: number; baseRevision: number | null }> = [];
    let failComplete = true;
    const coordinator = createDeliveryWorkCoordinator({
      owner: harness.db,
      canRun: () => true,
      onError: () => {},
    });
    const { worker } = startMcpClientMirrorSync(harness.db, coordinator, origin, {
      instanceId,
      publish: async request => {
        if (request.operation === "begin") {
          beginCalls.push({ at: Date.now(), revision: request.revision, baseRevision: request.baseRevision });
        }
        if (request.operation === "complete" && failComplete) {
          throw new PaperclipCloudConnectorError("not found", "CONNECTOR_REQUEST_FAILED", 404, undefined, "UNKNOWN_BROKER_ERROR");
        }
        return completeMirrorPublish(request);
      },
    });
    await worker.ready;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(beginCalls.map(call => call.at)).toEqual([0, 5_000, 25_000, 105_000, 425_000]);
    expect(beginCalls.map(call => call.revision)).toEqual([0, 1, 1, 1, 1]);
    expect(harness.getRevisionBumps()).toBe(1);

    failComplete = false;
    worker.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.getRow()?.receipt?.revision).toBe(1);
    expect(coordinator.nextWakeAt()).toBeNull();
    await coordinator.stop();
  });

  it("wakes and publishes with the live origin after a warm-pool claim without manual wake when warm standby is off", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createMirrorHarness();
    let liveOrigin = "https://pool-0a1b2c.example.test";
    managed.value = null;
    const publishedOrigins: string[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: harness.db,
      canRun: () => true,
      onError: () => {},
    });
    const { worker } = startMcpClientMirrorSync(harness.db, coordinator, () => liveOrigin, {
      instanceId,
      publish: async request => {
        if (request.operation === "begin") publishedOrigins.push(request.origin);
        return completeMirrorPublish(request);
      },
    });
    await worker.ready;
    expect(publishedOrigins).toEqual([]);
    expect(coordinator.nextWakeAt()).toBeNull();
    expect(managed.listeners.size).toBe(1);

    liveOrigin = origin;
    managed.emit({ stackId, canonicalOrigin: origin });
    await vi.advanceTimersByTimeAsync(0);
    expect(publishedOrigins).toEqual([origin]);
    expect(harness.getRow()?.receipt?.origin).toBe(origin);
    expect(coordinator.nextWakeAt()).toBeNull();

    await coordinator.stop();
    expect(managed.listeners.size).toBe(0);
  });
});
