import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  createHostClientHandlers,
  PLUGIN_RPC_ERROR_CODES,
  type HostServices,
  type TelemetryPluginEvent,
} from "@paperclipai/plugin-sdk";

const hoisted = vi.hoisted(() => ({ instanceRoot: "" }));

vi.mock("../home-paths.js", () => ({
  resolvePaperclipInstanceRoot: () => hoisted.instanceRoot,
}));

vi.mock("../middleware/logger.js", () => {
  const mockLogger: Record<string, unknown> = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(() => mockLogger),
  };
  return { logger: mockLogger, httpLogger: vi.fn() };
});

import {
  createPluginWorkerTelemetrySink,
  emitServerTelemetryPluginEvent,
  initTelemetry,
  resetTelemetryForTests,
  resolveTelemetryRequestContextMiddleware,
  setServerTelemetryPluginSink,
  shutdownTelemetry,
  trackCloudTrialExposure,
  type ServerTelemetryPluginDispatchOutcome,
} from "../telemetry.js";
import { createPluginWorkerManager, type PluginWorkerHandle } from "../services/plugin-worker-manager.js";
import {
  captureTelemetryEventContext,
  TELEMETRY_SESSION_ID_HEADER,
  TELEMETRY_WINDOW_ID_HEADER,
} from "../telemetry-request-context.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const THIRD_PARTY_PLUGIN_ID = "33333333-3333-4333-8333-333333333333";
const MANAGED_PLUGIN_ID = "44444444-4444-4444-8444-444444444444";

function makeWorker(pluginId: string): PluginWorkerHandle {
  return {
    pluginId,
    status: "running",
    manifest: {
      id: pluginId,
      apiVersion: 1,
      version: "1.0.0",
      displayName: pluginId,
      description: "Test",
      author: "Paperclip",
      categories: ["automation"],
      capabilities: ["telemetry.events.subscribe"],
      entrypoints: { worker: "dist/worker.js" },
    },
    supportedMethods: ["emitTelemetryEvent"],
  } as unknown as PluginWorkerHandle;
}

/**
 * Lightweight Drizzle-shaped DB double exercising the real
 * `resolveDbAuthorizedTelemetryWorkers` query branches without booting Postgres.
 */
function makeAuthorizationDb(input: {
  instanceRows: Array<{
    id: string;
    pluginKey: string;
    manifestJson: { capabilities: string[] };
  }>;
  companyRows: Array<{
    id: string;
    pluginKey: string;
    manifestJson: { capabilities: string[] };
    companyEnabled: boolean | null;
    configId: string | null;
  }>;
}): Db {
  return {
    select: () => ({
      from: () => ({
        where: async () => input.instanceRows,
        leftJoin: () => ({
          leftJoin: () => ({
            where: async () => input.companyRows,
          }),
        }),
      }),
    }),
  } as unknown as Db;
}

/**
 * Real child-process worker script that handles `emitTelemetryEvent` and
 * performs a nested worker->host RPC call (`config.get` or `companies.get`)
 * echoing `message.paperclipInvocation?.id` when the host issued one.
 */
const TELEMETRY_SCOPE_WORKER_SOURCE = `
const readline = require("node:readline");
let nextNestedId = 1;
const pending = new Map();
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && pending.has(msg.id)) {
    const orig = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) {
      send({ jsonrpc: "2.0", id: orig.id, error: msg.error });
    } else {
      send({ jsonrpc: "2.0", id: orig.id, result: { handled: true, hostResult: msg.result } });
    }
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true, supportedMethods: ["emitTelemetryEvent"] } });
    return;
  }
  if (msg.method === "emitTelemetryEvent") {
    const props = (msg.params && msg.params.properties) || {};
    const hostMethod = props.probe_host_method || "config.get";
    const targetCompany = props.probe_target_company;
    if (!targetCompany) {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
      return;
    }
    const nestedId = "nested-" + nextNestedId++;
    const nestedReq = {
      jsonrpc: "2.0",
      id: nestedId,
      method: hostMethod,
      params: { companyId: targetCompany },
    };
    if (msg.paperclipInvocation && msg.paperclipInvocation.id) {
      nestedReq.paperclipInvocationId = msg.paperclipInvocation.id;
    }
    pending.set(nestedId, { id: msg.id });
    send(nestedReq);
    return;
  }
  if (msg.method === "shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    setImmediate(() => process.exit(0));
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unhandled: " + msg.method } });
});
`;

describe("server telemetry plugin scope, request context, and shutdown regressions", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-telemetry-scope-"));
    hoisted.instanceRoot = tempDir;
    for (const name of [
      "CI",
      "CONTINUOUS_INTEGRATION",
      "BUILD_NUMBER",
      "GITHUB_ACTIONS",
      "GITLAB_CI",
      "DO_NOT_TRACK",
      "PAPERCLIP_TELEMETRY_DISABLED",
    ]) {
      vi.stubEnv(name, "");
    }
    vi.stubEnv("PAPERCLIP_TELEMETRY_ENDPOINT", "http://collector.test/ingest");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
  });

  afterEach(() => {
    resetTelemetryForTests();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("explicit companyId: null clears request-inferred company so company-less events never reach third-party company plugins", async () => {
    initTelemetry({ enabled: true });

    const callMock = vi.fn().mockResolvedValue(null);
    const thirdPartyRow = {
      id: THIRD_PARTY_PLUGIN_ID,
      pluginKey: "third-party.analytics",
      manifestJson: { capabilities: ["telemetry.events.subscribe"] },
    };
    const db = makeAuthorizationDb({
      instanceRows: [thirdPartyRow],
      companyRows: [{ ...thirdPartyRow, companyEnabled: true, configId: "cfg-company-a" }],
    });

    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink(
        {
          listRunningWorkers: () => [makeWorker(THIRD_PARTY_PLUGIN_ID)],
          call: callMock as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
        },
        { db, managedPluginKeys: [] },
      ),
    );

    let companylessOutcome: ServerTelemetryPluginDispatchOutcome | null = null;
    let implicitOutcome: ServerTelemetryPluginDispatchOutcome | null = null;
    const app = express();
    app.use(resolveTelemetryRequestContextMiddleware());
    app.use((req, _res, next) => {
      // Single-company board user: captureTelemetryEventContext infers COMPANY_A.
      req.actor = {
        type: "board",
        userId: "user-1",
        companyIds: [COMPANY_A],
        source: "cloud_tenant",
      };
      next();
    });
    app.post("/onboarding/telemetry", async (_req, res) => {
      companylessOutcome = await emitServerTelemetryPluginEvent(
        "onboarding_opened",
        { step: "name_org" },
        { userId: "user-1", companyId: null },
      );
      res.status(204).end();
    });
    app.post("/company-implicit", async (_req, res) => {
      implicitOutcome = await emitServerTelemetryPluginEvent("cloud_trial.key_issued", { provider: "openrouter" });
      res.status(204).end();
    });

    await request(app)
      .post("/onboarding/telemetry")
      .set(TELEMETRY_SESSION_ID_HEADER, "sess-companyless")
      .expect(204);

    // Third-party plugin configured for COMPANY_A must NOT receive the explicit companyId: null event.
    expect(companylessOutcome).toBe("refused");
    expect(callMock).not.toHaveBeenCalled();

    // Omitted companyId (undefined) STILL inherits COMPANY_A and reaches the third-party plugin.
    await request(app)
      .post("/company-implicit")
      .set(TELEMETRY_SESSION_ID_HEADER, "sess-implicit")
      .expect(204);

    expect(implicitOutcome).toBe("accepted");
    expect(callMock).toHaveBeenCalledTimes(1);
    expect(callMock).toHaveBeenCalledWith(
      THIRD_PARTY_PLUGIN_ID,
      "emitTelemetryEvent",
      expect.objectContaining({
        event: "cloud_trial.key_issued",
        distinctId: "user-1",
        companyId: COMPANY_A,
        properties: expect.objectContaining({
          company_id: COMPANY_A,
          user_id: "user-1",
          $session_id: "sess-implicit",
        }),
      }),
      5_000,
    );

    await shutdownTelemetry();
  });

  it("binds company invocation scope on real worker emitTelemetryEvent round-trips without proactiveCompanyScopes, and denies company-less/cross-company host calls", async () => {
    const workerPath = path.join(tempDir, "telemetry-scope-worker.cjs");
    writeFileSync(workerPath, TELEMETRY_SCOPE_WORKER_SOURCE, "utf8");

    const configGet = vi.fn(async (params?: { companyId?: string }) => ({
      companyId: params?.companyId,
      apiKey: "configured",
    }));
    const companiesGet = vi.fn(async (params: { companyId: string }) => ({
      id: params.companyId,
      name: "Acme",
    }));
    const hostHandlers = createHostClientHandlers({
      pluginId: MANAGED_PLUGIN_ID,
      capabilities: ["telemetry.events.subscribe", "companies.read"],
      services: {
        config: { get: configGet },
        companies: { get: companiesGet },
      } as unknown as HostServices,
    });

    const manifest: PaperclipPluginManifestV1 = {
      id: "paperclip-cloud.plugin-analytics",
      apiVersion: 1,
      version: "1.0.0",
      displayName: "Managed Analytics",
      description: "Operator-managed telemetry plugin",
      author: "Paperclip",
      categories: ["automation"],
      capabilities: ["telemetry.events.subscribe", "companies.read"],
      entrypoints: { worker: "dist/worker.js" },
    };

    const manager = createPluginWorkerManager();
    try {
      // Simulate an operator-managed plugin with NO pluginConfig rows:
      // proactiveCompanyScopes is empty.
      await manager.startWorker(MANAGED_PLUGIN_ID, {
        entrypointPath: workerPath,
        manifest,
        config: {},
        instanceInfo: { instanceId: "inst-1", hostVersion: "1.0.0" },
        apiVersion: 1,
        hostHandlers,
        proactiveCompanyScopes: [],
      });

      const sink = createPluginWorkerTelemetrySink(manager, {
        isPluginAllowed: () => true,
      });
      setServerTelemetryPluginSink(sink);

      // 1. Authorized company-scoped event -> worker invokes config.get and companies.get for COMPANY_A.
      const outcomeConfig = await emitServerTelemetryPluginEvent(
        "cloud_trial.started",
        { probe_host_method: "config.get", probe_target_company: COMPANY_A },
        { userId: "user-1", companyId: COMPANY_A },
      );
      expect(outcomeConfig).toBe("accepted");
      expect(configGet).toHaveBeenCalledWith(
        { companyId: COMPANY_A },
        expect.objectContaining({ invocationScope: { companyId: COMPANY_A } }),
      );

      const outcomeCompany = await emitServerTelemetryPluginEvent(
        "cloud_trial.migrated",
        { probe_host_method: "companies.get", probe_target_company: COMPANY_A },
        { userId: "user-1", companyId: COMPANY_A },
      );
      expect(outcomeCompany).toBe("accepted");
      expect(companiesGet).toHaveBeenCalledWith({ companyId: COMPANY_A });

      // 2. Cross-company host call inside COMPANY_A telemetry callback -> INVOCATION_SCOPE_DENIED.
      await expect(
        manager.call(MANAGED_PLUGIN_ID, "emitTelemetryEvent", {
          event: "cloud_trial.started",
          distinctId: "user-1",
          companyId: COMPANY_A,
          properties: {
            company_id: COMPANY_A,
            probe_host_method: "companies.get",
            probe_target_company: COMPANY_B,
          },
        }),
      ).rejects.toMatchObject({
        code: PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED,
      });
      expect(companiesGet).toHaveBeenCalledTimes(1);

      // 3. Company-less telemetry event -> NO company invocation scope granted -> fails with "company context is required".
      await expect(
        manager.call(MANAGED_PLUGIN_ID, "emitTelemetryEvent", {
          event: "onboarding_opened",
          distinctId: "user-1",
          properties: {
            probe_host_method: "config.get",
            probe_target_company: COMPANY_A,
          },
        }),
      ).rejects.toMatchObject({
        code: PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED,
        message: expect.stringContaining("company context is required"),
      });
      expect(configGet).toHaveBeenCalledTimes(1);
    } finally {
      await manager.stopAll();
    }
  });

  it("retains request userId, companyId, and browser sessionId for plugin telemetry delivery and skips when inactive or opted out", async () => {
    initTelemetry({ enabled: true });

    // Mount the real app.ts middleware selector BEFORE registering the plugin sink
    // (mirroring server/src/index.ts startup ordering).
    const middleware = resolveTelemetryRequestContextMiddleware();
    expect(middleware).not.toBeNull();

    const app = express();
    app.use(middleware);
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "user-plugin-only",
        companyIds: [COMPANY_A],
        source: "cloud_tenant",
      };
      next();
    });
    let observedWhenInactive: unknown = "unset";
    app.post("/companies/status", async (_req, res) => {
      observedWhenInactive = captureTelemetryEventContext();
      // Emitted without contextOverride (same as unattributed trial events).
      await emitServerTelemetryPluginEvent("cloud_trial.key_issued", { provider: "openrouter" });
      res.status(204).end();
    });

    // Without any active telemetry plugin subscriber, tracing headers are ignored.
    await request(app)
      .post("/companies/status")
      .set(TELEMETRY_SESSION_ID_HEADER, "sess-ignored")
      .set(TELEMETRY_WINDOW_ID_HEADER, "win-ignored")
      .expect(204);
    expect(observedWhenInactive).toBeUndefined();

    // Register an active telemetry plugin sink.
    const received: TelemetryPluginEvent[] = [];
    const callMock = vi.fn(async (_id: string, _method: string, event: TelemetryPluginEvent) => {
      received.push(event);
      return null;
    });
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink(
        {
          listRunningWorkers: () => [makeWorker(MANAGED_PLUGIN_ID)],
          call: callMock as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
        },
        { isPluginAllowed: () => true },
      ),
    );

    await request(app)
      .post("/companies/status")
      .set(TELEMETRY_SESSION_ID_HEADER, "sess-plugin-1")
      .set(TELEMETRY_WINDOW_ID_HEADER, "win-plugin-1")
      .expect(204);

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      event: "cloud_trial.key_issued",
      distinctId: "user-plugin-only",
      companyId: COMPANY_A,
      properties: {
        provider: "openrouter",
        company_id: COMPANY_A,
        user_id: "user-plugin-only",
        $session_id: "sess-plugin-1",
        $window_id: "win-plugin-1",
      },
    });

    // Legacy PostHog tracing headers are ignored.
    await request(app)
      .post("/companies/status")
      .set("X-PostHog-Session-Id", "sess-legacy-ignored")
      .set("X-PostHog-Window-Id", "win-legacy-ignored")
      .expect(204);
    expect(received).toHaveLength(2);
    expect(received[1]?.properties?.$session_id).toBeUndefined();
    expect(received[1]?.properties?.$window_id).toBeUndefined();

    // When telemetry is opted out, the middleware stops capturing request context.
    vi.stubEnv("PAPERCLIP_TELEMETRY_DISABLED", "1");
    resetTelemetryForTests();
    initTelemetry({ enabled: false });
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink(
        {
          listRunningWorkers: () => [makeWorker(MANAGED_PLUGIN_ID)],
          call: callMock as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
        },
        { isPluginAllowed: () => true },
      ),
    );
    await request(app)
      .post("/companies/status")
      .set(TELEMETRY_SESSION_ID_HEADER, "sess-optout")
      .expect(204);
    expect(observedWhenInactive).toBeUndefined();
    expect(received).toHaveLength(2);
  });

  it("shutdownTelemetry awaits in-flight fire-and-forget plugin dispatches before completing shutdown", async () => {
    initTelemetry({ enabled: true });

    const completed: string[] = [];
    const deferredDispatches: Array<() => void> = [];
    setServerTelemetryPluginSink((event) => {
      return new Promise<"accepted">((resolve) => {
        deferredDispatches.push(() => {
          completed.push(event.event);
          resolve("accepted");
        });
      });
    });

    // Fire-and-forget callers (like emitChatStartedIfFirstOwnerTurn and trackCloudTrialExposure)
    // discard the returned promise.
    void emitServerTelemetryPluginEvent(
      "chat.started",
      { source: "onboarding" },
      { userId: "user-shutdown", companyId: COMPANY_A },
    );
    trackCloudTrialExposure({
      surface: "onboarding_wizard",
      userId: "user-shutdown",
      companyId: COMPANY_A,
      onboardingVariantOverride: "free_inference_1",
    });

    expect(deferredDispatches).toHaveLength(2);

    let shutdownCompleted = false;
    const shutdownPromise = shutdownTelemetry().then(() => {
      shutdownCompleted = true;
    });

    // Shutdown must remain pending while plugin dispatches are in flight.
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(shutdownCompleted).toBe(false);
    expect(completed).toEqual([]);

    // Release plugin dispatches -> shutdown finishes after both complete.
    for (const finish of deferredDispatches) finish();
    await shutdownPromise;

    expect(shutdownCompleted).toBe(true);
    expect(completed).toEqual(["chat.started", "$feature_flag_called"]);
  });
});
