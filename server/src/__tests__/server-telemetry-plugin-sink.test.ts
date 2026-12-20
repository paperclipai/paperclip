import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  type TelemetryPluginEvent,
} from "@paperclipai/plugin-sdk";

const hoisted = vi.hoisted(() => ({ instanceRoot: "" }));

vi.mock("../home-paths.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../home-paths.js")>(),
  resolvePaperclipInstanceRoot: () => hoisted.instanceRoot,
}));

vi.mock("posthog-node", () => ({ PostHog: class {} }));

import { errorHandler } from "../middleware/index.js";
import {
  onboardingTelemetryRoutes,
  TELEMETRY_DELIVERED_HEADER,
} from "../routes/onboarding-telemetry.js";
import { PluginWorkerUnavailableError } from "../services/plugin-worker-unavailable-error.js";
import type { PluginWorkerHandle } from "../services/plugin-worker-manager.js";
import type { PostHogNodeClient } from "../services/posthog-direct/index.js";
import {
  capturePostHogEventContext,
  POSTHOG_SESSION_ID_HEADER,
  POSTHOG_WINDOW_ID_HEADER,
  postHogRequestContextMiddleware,
} from "../services/posthog-direct/request-context.js";
import {
  createPluginWorkerTelemetrySink,
  initTelemetry,
  resetTelemetryForTests,
  setServerTelemetryPluginSink,
  shutdownTelemetry,
  trackCloudPostHogEvent,
  trackCloudTrialExposure,
} from "../telemetry.js";

const COLLECTOR = "http://collector.test/ingest";
const CLOUD_ENV = {
  PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
  PAPERCLIP_CLOUD_STACK_ID: "stack-123",
  PAPERCLIP_STACK_SLUG: "acme",
  PAPERCLIP_PRIMARY_HOST: "acme.paperclip.app",
  PAPERCLIP_POSTHOG_PROJECT_TOKEN: "phc_test",
  PAPERCLIP_POSTHOG_ENVIRONMENT: "staging",
};
const COMPANY_ID = "11111111-1111-4111-8111-111111111111";

function fakePostHog() {
  const captured: Array<Parameters<PostHogNodeClient["capture"]>[0]> = [];
  const groups: Array<Parameters<PostHogNodeClient["groupIdentify"]>[0]> = [];
  const client: PostHogNodeClient & { shutdownCalls: number } = {
    shutdownCalls: 0,
    capture: (message) => void captured.push(message),
    groupIdentify: (message) => void groups.push(message),
    flush: async () => {},
    shutdown: async () => {
      client.shutdownCalls += 1;
    },
  };
  const factory = vi.fn(async () => client);
  return { client, captured, groups, factory };
}

function makeWorker(
  pluginId: string,
  capabilities: string[],
  supportedMethods: string[],
  status: PluginWorkerHandle["status"] = "running",
): PluginWorkerHandle {
  return {
    pluginId,
    status,
    supportedMethods,
    manifest: { capabilities },
  } as unknown as PluginWorkerHandle;
}

describe("server telemetry plugin sink", () => {
  beforeEach(() => {
    hoisted.instanceRoot = mkdtempSync(path.join(os.tmpdir(), "paperclip-plugin-telemetry-"));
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
    vi.stubEnv("PAPERCLIP_TELEMETRY_ENDPOINT", COLLECTOR);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
  });

  afterEach(() => {
    resetTelemetryForTests();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(hoisted.instanceRoot, { recursive: true, force: true });
  });

  it("Cloud: hands off trackCloudPostHogEvent and trackCloudTrialExposure to a subscribed plugin sink and skips directTransport", async () => {
    const posthog = fakePostHog();
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", CLOUD_ENV.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN);
    vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", CLOUD_ENV.PAPERCLIP_CLOUD_STACK_ID);
    initTelemetry({ enabled: true }, { env: CLOUD_ENV, postHogFactory: posthog.factory });

    const callMock = vi.fn().mockResolvedValue(null);
    const sink = createPluginWorkerTelemetrySink({
      listRunningWorkers: () => [
        makeWorker("other.plugin", ["ui.action.register"], ["emitTelemetryEvent"]),
        makeWorker("no-method.plugin", ["telemetry.events.subscribe"], []),
        makeWorker("stopped.plugin", ["telemetry.events.subscribe"], ["emitTelemetryEvent"], "stopped"),
        makeWorker("analytics.plugin", ["ui.action.register", "telemetry.events.subscribe"], ["emitTelemetryEvent"]),
      ],
      call: callMock as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
    });
    setServerTelemetryPluginSink(sink);

    const delivered = await trackCloudPostHogEvent(
      "cloud_trial.migrated",
      { provider: "anthropic", count: 2, ignoredObject: { secret: "nope" }, badNumber: Number.NaN },
      { userId: "user-42", companyId: "co-1" },
      { occurredAt: "2026-12-08T12:00:00.000Z" },
    );
    expect(delivered).toBe(true);

    trackCloudTrialExposure({
      surface: "onboarding_wizard",
      userId: "user-42",
      companyId: "co-1",
      onboardingVariantOverride: "free_inference_1",
    });
    // Second exposure for the same actor/company is deduplicated.
    trackCloudTrialExposure({
      surface: "onboarding_wizard",
      userId: "user-42",
      companyId: "co-1",
      onboardingVariantOverride: "free_inference_1",
    });

    await shutdownTelemetry();

    expect(callMock).toHaveBeenCalledTimes(2);
    expect(callMock).toHaveBeenNthCalledWith(
      1,
      "analytics.plugin",
      "emitTelemetryEvent",
      {
        event: "cloud_trial.migrated",
        distinctId: "user-42",
        properties: {
          company_id: "co-1",
          user_id: "user-42",
          provider: "anthropic",
          count: 2,
          $insert_id: expect.any(String),
        },
        groups: { workspace: CLOUD_ENV.PAPERCLIP_CLOUD_STACK_ID },
        occurredAt: "2026-12-08T12:00:00.000Z",
      },
      5_000,
    );
    expect(callMock).toHaveBeenNthCalledWith(
      2,
      "analytics.plugin",
      "emitTelemetryEvent",
      expect.objectContaining({
        event: "$feature_flag_called",
        distinctId: "user-42",
        properties: expect.objectContaining({
          $feature_flag: "onboarding-flow",
          $feature_flag_response: "free_inference_1",
          $insert_id: expect.any(String),
          surface: "onboarding_wizard",
          onboarding_variant: "free_inference_1",
          cloud_trial_inference_cohort: "treatment",
          company_id: "co-1",
          user_id: "user-42",
        }),
        groups: { workspace: CLOUD_ENV.PAPERCLIP_CLOUD_STACK_ID },
        occurredAt: expect.any(String),
      }),
      5_000,
    );

    // Direct transport must NOT receive duplicate copies of plugin-claimed events.
    expect(posthog.captured.find((m) => m.event === "cloud_trial.migrated")).toBeUndefined();
    expect(posthog.captured.find((m) => m.event === "$feature_flag_called")).toBeUndefined();
  });

  it("Cloud: falls back to directTransport on definite refusal and shares the same $insert_id across plugin and fallback", async () => {
    const posthog = fakePostHog();
    initTelemetry({ enabled: true }, { env: CLOUD_ENV, postHogFactory: posthog.factory });
    const receivedByPlugin: TelemetryPluginEvent[] = [];
    const callMock = vi.fn(async (_id: string, _method: string, event: TelemetryPluginEvent) => {
      receivedByPlugin.push(event);
      throw new PluginWorkerUnavailableError({
        pluginId: "analytics.plugin",
        workerStatus: "stopped",
        message: "worker sleeping",
      });
    });
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink({
        listRunningWorkers: () => [
          makeWorker("analytics.plugin", ["telemetry.events.subscribe"], ["emitTelemetryEvent"]),
        ],
        call: callMock as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
      }),
    );

    const delivered = await trackCloudPostHogEvent(
      "cloud_trial.migrated",
      { provider: "anthropic" },
      { userId: "user-42", companyId: "co-1" },
    );
    expect(delivered).toBe(true);

    trackCloudTrialExposure({
      surface: "onboarding_wizard",
      userId: "user-42",
      companyId: "co-1",
      onboardingVariantOverride: "free_inference_1",
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    await shutdownTelemetry();

    expect(callMock).toHaveBeenCalledTimes(2);
    const migratedPlugin = receivedByPlugin.find((e) => e.event === "cloud_trial.migrated")!;
    const migratedDirect = posthog.captured.find((m) => m.event === "cloud_trial.migrated")!;
    expect(migratedDirect).toBeDefined();
    expect(migratedPlugin.properties?.$insert_id).toEqual(expect.any(String));
    expect(migratedDirect.properties?.$insert_id).toBe(migratedPlugin.properties?.$insert_id);
    expect(migratedDirect.uuid).toBe(migratedPlugin.properties?.$insert_id);

    const exposurePlugin = receivedByPlugin.find((e) => e.event === "$feature_flag_called")!;
    const exposureDirect = posthog.captured.find((m) => m.event === "$feature_flag_called")!;
    expect(exposureDirect).toBeDefined();
    expect(exposurePlugin.properties?.$insert_id).toEqual(expect.any(String));
    expect(exposureDirect.properties?.$insert_id).toBe(exposurePlugin.properties?.$insert_id);
    expect(exposureDirect.uuid).toBe(exposurePlugin.properties?.$insert_id);
  });

  it("Cloud: does NOT fall back to directTransport on ambiguous post-dispatch RPC timeout so slow plugins never double-count", async () => {
    const posthog = fakePostHog();
    initTelemetry({ enabled: true }, { env: CLOUD_ENV, postHogFactory: posthog.factory });
    const callMock = vi.fn().mockRejectedValue(
      new JsonRpcCallError({
        code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
        message: 'RPC call "emitTelemetryEvent" timed out after 5000ms',
      }),
    );
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink({
        listRunningWorkers: () => [
          makeWorker("analytics.plugin", ["telemetry.events.subscribe"], ["emitTelemetryEvent"]),
        ],
        call: callMock as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
      }),
    );

    const delivered = await trackCloudPostHogEvent(
      "cloud_trial.migrated",
      { provider: "anthropic", $insert_id: "caller-dedupe-id" },
      { userId: "user-42", companyId: "co-1" },
    );
    expect(delivered).toBe(true);

    trackCloudTrialExposure({
      surface: "onboarding_wizard",
      userId: "user-42",
      companyId: "co-1",
      onboardingVariantOverride: "free_inference_1",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Second exposure for the same actor/company stays deduplicated after timeout
    // because the first call was already dispatched to the slow worker.
    trackCloudTrialExposure({
      surface: "onboarding_wizard",
      userId: "user-42",
      companyId: "co-1",
      onboardingVariantOverride: "free_inference_1",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await shutdownTelemetry();

    expect(callMock).toHaveBeenCalledTimes(2);
    expect(callMock.mock.calls[0]?.[2]).toMatchObject({
      event: "cloud_trial.migrated",
      properties: expect.objectContaining({ $insert_id: "caller-dedupe-id" }),
    });
    expect(posthog.captured.find((m) => m.event === "cloud_trial.migrated")).toBeUndefined();
    expect(posthog.captured.find((m) => m.event === "$feature_flag_called")).toBeUndefined();
  });

  it("Cloud: preserves captured request user, company, and browser session when delayed plugin refusal falls back after the HTTP response finishes", async () => {
    const posthog = fakePostHog();
    initTelemetry({ enabled: true }, { env: CLOUD_ENV, postHogFactory: posthog.factory });

    const deferredRejects: Array<(reason: unknown) => void> = [];
    const callMock = vi.fn(
      () =>
        new Promise<null>((_resolve, reject) => {
          deferredRejects.push(reject);
        }),
    );
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink({
        listRunningWorkers: () => [
          makeWorker("analytics.plugin", ["telemetry.events.subscribe"], ["emitTelemetryEvent"]),
        ],
        call: callMock as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
      }),
    );

    let eventPromise!: Promise<boolean>;
    let contextInsideRequest: ReturnType<typeof capturePostHogEventContext>;
    let contextAfterResponse: ReturnType<typeof capturePostHogEventContext>;

    const app = express();
    app.use(postHogRequestContextMiddleware());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "user-req-99",
        source: "cloud_tenant",
        isInstanceAdmin: false,
        companyIds: [COMPANY_ID],
      };
      next();
    });
    app.post("/test/key-issued", (_req, res) => {
      contextInsideRequest = capturePostHogEventContext();
      // Deliberately omit explicit contextOverride (like cloud_trial.key_issued).
      eventPromise = trackCloudPostHogEvent("cloud_trial.key_issued", { provider: "openrouter" });
      trackCloudTrialExposure({
        surface: "onboarding_wizard",
        onboardingVariantOverride: "free_inference_1",
      });
      res.once("finish", () => {
        contextAfterResponse = capturePostHogEventContext();
      });
      res.status(204).end();
    });

    const res = await request(app)
      .post("/test/key-issued")
      .set(POSTHOG_SESSION_ID_HEADER, "sess-abc-123")
      .set(POSTHOG_WINDOW_ID_HEADER, "win-xyz-456");

    expect(res.status).toBe(204);
    expect(contextInsideRequest).toMatchObject({
      userId: "user-req-99",
      companyId: COMPANY_ID,
      sessionId: "sess-abc-123",
      windowId: "win-xyz-456",
    });
    // Confirm the request context has already ended before the plugin refuses.
    expect(contextAfterResponse).toBeUndefined();
    expect(deferredRejects).toHaveLength(2);

    // Now refuse both plugin calls after the HTTP response is done.
    for (const reject of deferredRejects) {
      reject(
        new PluginWorkerUnavailableError({
          pluginId: "analytics.plugin",
          workerStatus: "stopped",
          message: "worker sleeping",
        }),
      );
    }

    expect(await eventPromise).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await shutdownTelemetry();

    const keyIssued = posthog.captured.find((m) => m.event === "cloud_trial.key_issued");
    expect(keyIssued).toBeDefined();
    expect(keyIssued?.distinctId).toBe("user-req-99");
    expect(keyIssued?.properties).toMatchObject({
      provider: "openrouter",
      user_id: "user-req-99",
      company_id: COMPANY_ID,
      $session_id: "sess-abc-123",
      $window_id: "win-xyz-456",
    });

    const exposure = posthog.captured.find((m) => m.event === "$feature_flag_called");
    expect(exposure).toBeDefined();
    expect(exposure?.distinctId).toBe("user-req-99");
    expect(exposure?.properties).toMatchObject({
      user_id: "user-req-99",
      company_id: COMPANY_ID,
      $session_id: "sess-abc-123",
      $window_id: "win-xyz-456",
    });
  });

  it("POST /api/onboarding/telemetry returns X-Paperclip-Telemetry-Delivered: 0 when plugin is the only server sender and refuses", async () => {
    // Direct PostHog delivery is OFF (no initTelemetry with PostHog config).
    let shouldRefuse = true;
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink({
        listRunningWorkers: () => [
          makeWorker("analytics.plugin", ["telemetry.events.subscribe"], ["emitTelemetryEvent"]),
        ],
        call: vi.fn(async () => {
          if (shouldRefuse) {
            throw new PluginWorkerUnavailableError({
              pluginId: "analytics.plugin",
              workerStatus: "stopped",
              message: "worker sleeping",
            });
          }
          return null;
        }) as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
      }),
    );

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "paperclip-id:user-1",
        source: "cloud_tenant",
        isInstanceAdmin: false,
        companyIds: [COMPANY_ID],
      };
      next();
    });
    app.use("/api", onboardingTelemetryRoutes());
    app.use(errorHandler);

    const refusedRes = await request(app)
      .post("/api/onboarding/telemetry")
      .send({ event: "onboarding_opened", step: "create_agent" });
    expect(refusedRes.status).toBe(204);
    expect(refusedRes.headers[TELEMETRY_DELIVERED_HEADER.toLowerCase()]).toBe("0");

    // Also verify `{ handled: false }` refusal preserves browser fallback.
    setServerTelemetryPluginSink(
      Object.assign(
        vi.fn(async () => ({ handled: false })),
        { hasSubscribers: () => true },
      ),
    );
    const handledFalseRes = await request(app)
      .post("/api/onboarding/telemetry")
      .send({ event: "onboarding_opened", step: "create_agent" });
    expect(handledFalseRes.status).toBe(204);
    expect(handledFalseRes.headers[TELEMETRY_DELIVERED_HEADER.toLowerCase()]).toBe("0");

    // Once the plugin accepts, the header flips to 1 so browser skips fallback.
    shouldRefuse = false;
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink({
        listRunningWorkers: () => [
          makeWorker("analytics.plugin", ["telemetry.events.subscribe"], ["emitTelemetryEvent"]),
        ],
        call: vi.fn(async () => null) as unknown as Parameters<
          typeof createPluginWorkerTelemetrySink
        >[0]["call"],
      }),
    );
    const acceptedRes = await request(app)
      .post("/api/onboarding/telemetry")
      .send({ event: "onboarding_opened", step: "create_agent" });
    expect(acceptedRes.status).toBe(204);
    expect(acceptedRes.headers[TELEMETRY_DELIVERED_HEADER.toLowerCase()]).toBe("1");
  });

  it("respects telemetry opt-out (enabled: false) and never forwards events to plugin sinks", async () => {
    initTelemetry({ enabled: false }, { env: CLOUD_ENV });
    const callMock = vi.fn().mockResolvedValue(null);
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink({
        listRunningWorkers: () => [
          makeWorker("analytics.plugin", ["telemetry.events.subscribe"], ["emitTelemetryEvent"]),
        ],
        call: callMock as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
      }),
    );

    const delivered = await trackCloudPostHogEvent(
      "cloud_trial.started",
      { source: "seed" },
      { userId: "user-1", companyId: "co-1" },
    );
    expect(delivered).toBe(false);

    trackCloudTrialExposure({
      surface: "onboarding_wizard",
      userId: "user-1",
      companyId: "co-1",
      onboardingVariantOverride: "free_inference_1",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(callMock).not.toHaveBeenCalled();
  });

  it("Cloud: falls back to directTransport when no plugin declares telemetry.events.subscribe", async () => {
    const posthog = fakePostHog();
    initTelemetry({ enabled: true }, { env: CLOUD_ENV, postHogFactory: posthog.factory });
    const callMock = vi.fn().mockResolvedValue(null);
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink({
        listRunningWorkers: () => [],
        call: callMock as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
      }),
    );

    const delivered = await trackCloudPostHogEvent(
      "cloud_trial.started",
      { source: "onboarding_wizard" },
      { userId: "user-9", companyId: "co-9" },
    );
    expect(delivered).toBe(true);
    await shutdownTelemetry();

    expect(callMock).not.toHaveBeenCalled();
    expect(posthog.captured.find((m) => m.event === "cloud_trial.started")).toBeDefined();
  });

  it("delivers server telemetry events to a plugin sink even when directTransport is inactive and swallows RPC failures", async () => {
    const received: TelemetryPluginEvent[] = [];
    const callMock = vi.fn(async (_id: string, _method: string, event: TelemetryPluginEvent) => {
      received.push(event);
      throw new Error("worker unavailable");
    });
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink({
        listRunningWorkers: () => [
          makeWorker("analytics.plugin", ["telemetry.events.subscribe"], ["emitTelemetryEvent"]),
        ],
        call: callMock as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
      }),
    );

    const delivered = await trackCloudPostHogEvent(
      "cloud_trial.started",
      { source: "seed" },
      { userId: "user-7" },
    );
    expect(delivered).toBe(false);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      event: "cloud_trial.started",
      distinctId: "user-7",
      properties: {
        user_id: "user-7",
        source: "seed",
        $insert_id: expect.any(String),
      },
    });
  });
});
