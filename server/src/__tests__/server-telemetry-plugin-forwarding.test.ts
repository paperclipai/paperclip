import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TelemetryClient,
  trackAgentTaskCompleted,
  trackAgentTaskRun,
  trackCompanyImported,
  trackTaskCompleted,
  trackTaskCreated,
} from "@paperclipai/shared/telemetry";
import type { TelemetryPluginEvent } from "@paperclipai/plugin-sdk";

const hoisted = vi.hoisted(() => ({ instanceRoot: "" }));

vi.mock("../home-paths.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../home-paths.js")>(),
  resolvePaperclipInstanceRoot: () => hoisted.instanceRoot,
}));

import type { PluginWorkerHandle } from "../services/plugin-worker-manager.js";
import {
  TELEMETRY_SESSION_ID_HEADER,
  TELEMETRY_WINDOW_ID_HEADER,
} from "../telemetry-request-context.js";
import {
  createPluginWorkerTelemetrySink,
  getTelemetryClient,
  initTelemetry,
  resetTelemetryForTests,
  resolveTelemetryRequestContextMiddleware,
  setServerTelemetryPluginSink,
  shutdownTelemetry,
} from "../telemetry.js";
import { serverVersion } from "../version.js";
import { withTelemetryActor } from "../telemetry-company-scope.js";

const COLLECTOR = "http://collector.test/ingest";
const CLOUD_STACK_ID = "stack-forward-1";
const COMPANY_ID = "11111111-1111-4111-8111-111111111111";

function readState() {
  return JSON.parse(readFileSync(path.join(hoisted.instanceRoot, "telemetry", "state.json"), "utf-8")) as {
    installId: string;
    salt: string;
  };
}

function makeWorker(pluginId: string): PluginWorkerHandle {
  return {
    pluginId,
    status: "running",
    supportedMethods: ["emitTelemetryEvent"],
    manifest: { capabilities: ["telemetry.events.subscribe"] },
  } as unknown as PluginWorkerHandle;
}

describe("getTelemetryClient() shared product event plugin forwarding", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    hoisted.instanceRoot = mkdtempSync(path.join(os.tmpdir(), "paperclip-telemetry-forward-"));
    for (const name of [
      "CI",
      "CONTINUOUS_INTEGRATION",
      "BUILD_NUMBER",
      "GITHUB_ACTIONS",
      "GITLAB_CI",
      "DO_NOT_TRACK",
      "PAPERCLIP_TELEMETRY_DISABLED",
      "PAPERCLIP_TELEMETRY_COLLECTOR_DISABLED",
    ]) {
      vi.stubEnv(name, "");
    }
    vi.stubEnv("PAPERCLIP_TELEMETRY_ENDPOINT", COLLECTOR);
    fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    resetTelemetryForTests();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(hoisted.instanceRoot, { recursive: true, force: true });
  });

  it("delivers unhashed task_id on real agent.task_run / agent.task_completed calls to active plugins while keeping the OSS collector hashed", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "tenant-token");
    vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", CLOUD_STACK_ID);

    const initialized = initTelemetry({ enabled: true })!;
    const telemetryClient = getTelemetryClient()!;
    expect(telemetryClient).toBe(initialized);
    expect(telemetryClient).toBeInstanceOf(TelemetryClient);
    expect(telemetryClient.privateRefsHashed).toBe(true);
    expect(telemetryClient.hashPrivateRef("secret-ref")).toMatch(/^[0-9a-f]{16}$/);
    expect(telemetryClient.isRegisteredEventName("agent.task_run")).toBe(true);

    const received: TelemetryPluginEvent[] = [];
    const callMock = vi.fn(async (_id: string, _method: string, event: TelemetryPluginEvent) => {
      received.push(event);
      return null;
    });
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink(
        {
          listRunningWorkers: () => [makeWorker("analytics.plugin")],
          call: callMock as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
        },
        { isPluginAllowed: () => true },
      ),
    );
    expect(telemetryClient.privateRefsHashed).toBe(false);

    const rawRunTaskId = "task-uuid-run-1234";
    const rawCompletedTaskId = "task-uuid-completed-5678";

    // Mirror real `agent-task-run-telemetry.ts` callers: `withTelemetryActor`
    // carries `companyId`, `person`, and `runId`, while `taskId` is passed only
    // to `trackAgentTaskRun` / `trackAgentTaskCompleted`.
    withTelemetryActor(
      {
        companyId: COMPANY_ID,
        person: { userId: "user-product-1", attributedVia: "task_creator" },
        runId: "run-99",
      },
      () => {
        trackAgentTaskRun(telemetryClient, {
          agentId: "agent-1",
          state: "succeeded",
          adapterType: "claude_local",
          agentRole: "engineer",
          taskId: rawRunTaskId,
        });
      },
    );
    withTelemetryActor(
      {
        companyId: COMPANY_ID,
        person: { userId: "user-product-1", attributedVia: "task_assigner" },
      },
      () => {
        trackAgentTaskCompleted(telemetryClient, {
          agentRole: "engineer",
          agentId: "agent-1",
          adapterType: "claude_local",
          taskId: rawCompletedTaskId,
        });
      },
    );

    // Private source refs (`company.imported`) stay hashed on BOTH paths.
    withTelemetryActor(
      {
        companyId: COMPANY_ID,
        person: { userId: "user-product-1", attributedVia: "run_owner" },
      },
      () => {
        trackCompanyImported(telemetryClient, {
          sourceType: "github",
          sourceRef: "acme/private-repo",
          isPrivate: true,
        });
      },
    );

    await shutdownTelemetry();

    const state = readState();
    const expectedHashedRunTaskId = createHash("sha256")
      .update(state.salt + rawRunTaskId)
      .digest("hex")
      .slice(0, 16);
    const expectedHashedCompletedTaskId = createHash("sha256")
      .update(state.salt + rawCompletedTaskId)
      .digest("hex")
      .slice(0, 16);
    const expectedHashedRepo = createHash("sha256")
      .update(state.salt + "acme/private-repo")
      .digest("hex")
      .slice(0, 16);

    // Active plugin receives unhashed task_id + run_id + company/user context,
    // while private source_ref remains hashed.
    expect(received.map((e) => e.event)).toEqual([
      "agent.task_run",
      "agent.task_completed",
      "company.imported",
    ]);
    expect(received[0]).toMatchObject({
      event: "agent.task_run",
      distinctId: "user-product-1",
      companyId: COMPANY_ID,
      properties: {
        version: serverVersion,
        agent_id: "agent-1",
        state: "succeeded",
        adapter_type: "claude_local",
        agent_role: "engineer",
        task_id: rawRunTaskId,
        run_id: "run-99",
        company_id: COMPANY_ID,
        user_id: "user-product-1",
        $insert_id: expect.any(String),
      },
      groups: { workspace: CLOUD_STACK_ID },
    });
    expect(received[1]).toMatchObject({
      event: "agent.task_completed",
      distinctId: "user-product-1",
      companyId: COMPANY_ID,
      properties: {
        agent_role: "engineer",
        agent_id: "agent-1",
        adapter_type: "claude_local",
        task_id: rawCompletedTaskId,
        company_id: COMPANY_ID,
        user_id: "user-product-1",
        $insert_id: expect.any(String),
      },
      groups: { workspace: CLOUD_STACK_ID },
    });
    expect(received[2]).toMatchObject({
      event: "company.imported",
      distinctId: "user-product-1",
      companyId: COMPANY_ID,
      properties: expect.objectContaining({
        source_type: "github",
        source_ref: expectedHashedRepo,
        source_ref_hashed: true,
      }),
    });

    // Open-source collector envelope keeps task_id hashed (never leaks raw task ids).
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const collectorEnvelope = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)) as {
      events: Array<{ name: string; dimensions: Record<string, unknown> }>;
    };
    const collectorRun = collectorEnvelope.events.find((e) => e.name === "agent.task_run");
    const collectorCompleted = collectorEnvelope.events.find((e) => e.name === "agent.task_completed");
    const collectorImport = collectorEnvelope.events.find((e) => e.name === "company.imported");
    expect(collectorRun?.dimensions.task_id).toBe(expectedHashedRunTaskId);
    expect(collectorRun?.dimensions).not.toHaveProperty("company_id");
    expect(collectorRun?.dimensions).not.toHaveProperty("run_id");
    expect(collectorCompleted?.dimensions.task_id).toBe(expectedHashedCompletedTaskId);
    expect(collectorImport?.dimensions.source_ref).toBe(expectedHashedRepo);
  });

  it("forwards task.created / task.completed with live request + actor context and skips plugin.* dynamic loopbacks", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "tenant-token");
    vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", CLOUD_STACK_ID);

    const telemetryClient = initTelemetry({ enabled: true })!;
    const received: TelemetryPluginEvent[] = [];
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink(
        {
          listRunningWorkers: () => [makeWorker("analytics.plugin")],
          call: vi.fn(async (_id: string, _method: string, event: TelemetryPluginEvent) => {
            received.push(event);
            return null;
          }) as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
        },
        { isPluginAllowed: () => true },
      ),
    );

    const app = express();
    app.use(resolveTelemetryRequestContextMiddleware());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "user-req-7",
        source: "cloud_tenant",
        isInstanceAdmin: false,
        companyIds: [COMPANY_ID],
      };
      next();
    });
    app.post("/tasks", (_req, res) => {
      trackTaskCreated(telemetryClient, { createdByKind: "user", isSubtask: false });
      withTelemetryActor({ companyId: COMPANY_ID, taskId: "task-raw-77" }, () => {
        trackTaskCompleted(telemetryClient, { completedByKind: "user", isSubtask: true });
      });
      // Non-plugin dynamic events fan out; `plugin.*` dynamic events never loop back.
      telemetryClient.trackDynamic("question_response.delivery", { outcome: "delivered" });
      telemetryClient.trackDynamic("plugin.analytics.internal", { ignored: true });
      res.status(204).end();
    });

    await request(app)
      .post("/tasks")
      .set(TELEMETRY_SESSION_ID_HEADER, "sess-req-7")
      .set(TELEMETRY_WINDOW_ID_HEADER, "win-req-7")
      .expect(204);

    await shutdownTelemetry();

    expect(received.map((e) => e.event)).toEqual([
      "task.created",
      "task.completed",
      "question_response.delivery",
    ]);
    expect(received[0]).toMatchObject({
      event: "task.created",
      distinctId: "user-req-7",
      companyId: COMPANY_ID,
      properties: {
        created_by_kind: "user",
        is_subtask: false,
        company_id: COMPANY_ID,
        user_id: "user-req-7",
        $session_id: "sess-req-7",
        $window_id: "win-req-7",
        $insert_id: expect.any(String),
      },
      groups: { workspace: CLOUD_STACK_ID },
    });
    expect(received[1]).toMatchObject({
      event: "task.completed",
      distinctId: "user-req-7",
      companyId: COMPANY_ID,
      properties: expect.objectContaining({
        completed_by_kind: "user",
        is_subtask: true,
        task_id: "task-raw-77",
        company_id: COMPANY_ID,
        user_id: "user-req-7",
        $session_id: "sess-req-7",
      }),
    });
  });

  it("does not double-hash task_id when no telemetry plugin subscriber is active", async () => {
    const telemetryClient = initTelemetry({ enabled: true })!;
    expect(telemetryClient.privateRefsHashed).toBe(true);

    const rawTaskId = "task-self-hosted-1";
    trackAgentTaskRun(telemetryClient, {
      agentId: "agent-1",
      state: "succeeded",
      taskId: rawTaskId,
    });
    await shutdownTelemetry();

    const state = readState();
    const expectedSingleHash = createHash("sha256")
      .update(state.salt + rawTaskId)
      .digest("hex")
      .slice(0, 16);
    const collectorEnvelope = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)) as {
      events: Array<{ name: string; dimensions: Record<string, unknown> }>;
    };
    const collectorRun = collectorEnvelope.events.find((e) => e.name === "agent.task_run");
    expect(collectorRun?.dimensions.task_id).toBe(expectedSingleHash);
  });

  it.each(["1", "true", " TRUE "])(
    "suppresses OSS collector delivery when PAPERCLIP_TELEMETRY_COLLECTOR_DISABLED=%s while forwarding events with version to active plugins",
    async (envValue) => {
      vi.stubEnv("PAPERCLIP_TELEMETRY_COLLECTOR_DISABLED", envValue);
      vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "tenant-token");
      vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", CLOUD_STACK_ID);

      const telemetryClient = initTelemetry({ enabled: true })!;
      expect(telemetryClient).toBeInstanceOf(TelemetryClient);
      expect(telemetryClient.privateRefsHashed).toBe(true);

      const received: TelemetryPluginEvent[] = [];
      setServerTelemetryPluginSink(
        createPluginWorkerTelemetrySink(
          {
            listRunningWorkers: () => [makeWorker("analytics.plugin")],
            call: vi.fn(async (_id: string, _method: string, event: TelemetryPluginEvent) => {
              received.push(event);
              return null;
            }) as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
          },
          { isPluginAllowed: () => true },
        ),
      );
      expect(telemetryClient.privateRefsHashed).toBe(false);

      withTelemetryActor(
        {
          companyId: COMPANY_ID,
          person: { userId: "user-plugin-only-1", attributedVia: "task_creator" },
          runId: "run-plugin-only-1",
        },
        () => {
          trackAgentTaskRun(telemetryClient, {
            agentId: "agent-1",
            state: "failed",
            adapterType: "claude_local",
            agentRole: "engineer",
            taskId: "task-plugin-only-1",
          });
          trackCompanyImported(telemetryClient, {
            sourceType: "github",
            sourceRef: "acme/private-repo",
            isPrivate: true,
          });
          telemetryClient.trackDynamic("question_response.delivery", { outcome: "delivered" });
          telemetryClient.trackDynamic("plugin.analytics.internal", { ignored: true });
        },
      );

      await shutdownTelemetry();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(received.map((e) => e.event)).toEqual([
        "agent.task_run",
        "company.imported",
        "question_response.delivery",
      ]);
      expect(received[0]).toMatchObject({
        event: "agent.task_run",
        distinctId: "user-plugin-only-1",
        companyId: COMPANY_ID,
        properties: {
          version: serverVersion,
          agent_id: "agent-1",
          state: "failed",
          adapter_type: "claude_local",
          agent_role: "engineer",
          task_id: "task-plugin-only-1",
          run_id: "run-plugin-only-1",
          company_id: COMPANY_ID,
          user_id: "user-plugin-only-1",
        },
        groups: { workspace: CLOUD_STACK_ID },
      });
      expect(received[1]?.properties).toMatchObject({
        version: serverVersion,
        source_type: "github",
        source_ref_hashed: true,
      });
      expect(received[1]?.properties?.source_ref).not.toBe("acme/private-repo");
      expect(received[2]?.properties).toMatchObject({
        version: serverVersion,
        outcome: "delivered",
      });
    },
  );

  it("still honors PAPERCLIP_TELEMETRY_DISABLED=1 when PAPERCLIP_TELEMETRY_COLLECTOR_DISABLED=1 is also set", async () => {
    vi.stubEnv("PAPERCLIP_TELEMETRY_DISABLED", "1");
    vi.stubEnv("PAPERCLIP_TELEMETRY_COLLECTOR_DISABLED", "1");

    const received: TelemetryPluginEvent[] = [];
    setServerTelemetryPluginSink((event) => {
      received.push(event);
      return true;
    });

    expect(initTelemetry({ enabled: true })).toBeNull();
    await shutdownTelemetry();

    expect(received).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps OSS collector delivery active when PAPERCLIP_TELEMETRY_COLLECTOR_DISABLED=0", async () => {
    vi.stubEnv("PAPERCLIP_TELEMETRY_COLLECTOR_DISABLED", "0");

    const telemetryClient = initTelemetry({ enabled: true })!;
    trackTaskCreated(telemetryClient, { createdByKind: "user", isSubtask: false });
    await shutdownTelemetry();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
