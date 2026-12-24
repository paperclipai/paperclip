import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "@paperclipai/db";
import { detectRunPlatformDiagnostics } from "@paperclipai/shared";
import type { TelemetryPluginEvent } from "@paperclipai/plugin-sdk";
import {
  deliverRunPlatformDiagnostics,
  extractRunPlatformDiagnosticsFromEvent,
  listRunPlatformDiagnostics,
  recordRunPlatformDiagnostics,
  reportFinalizedRunDiagnostics,
  setRunPlatformDiagnosticSink,
} from "../services/run-platform-diagnostics.js";
import type { PluginWorkerHandle } from "../services/plugin-worker-manager.js";
import {
  createPluginWorkerTelemetrySink,
  resetTelemetryForTests,
  setServerTelemetryPluginSink,
} from "../telemetry.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const TELEMETRY_DISABLE_ENV_VARS = [
  "CI",
  "CONTINUOUS_INTEGRATION",
  "BUILD_NUMBER",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "DO_NOT_TRACK",
  "PAPERCLIP_TELEMETRY_DISABLED",
] as const;

describe("run platform diagnostics", () => {
  let db: schema.Db;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let companyId: string;
  let agentId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("run-platform-diagnostics-");
    db = schema.createDb(database.connectionString);
    const [company] = await db
      .insert(schema.companies)
      .values({ name: "DiagCo", issuePrefix: "DGC" })
      .returning();
    companyId = company.id;
    const [agent] = await db
      .insert(schema.agents)
      .values({ companyId, name: "Codex", adapterType: "codex_local" })
      .returning();
    agentId = agent.id;
  });

  beforeEach(() => {
    for (const name of TELEMETRY_DISABLE_ENV_VARS) {
      vi.stubEnv(name, "");
    }
  });

  afterEach(() => {
    setRunPlatformDiagnosticSink(null);
    resetTelemetryForTests();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await database?.cleanup();
  });

  function installTelemetryWorker(receivedEvents: TelemetryPluginEvent[]) {
    const callMock = vi.fn(async (_pluginId: string, _method: string, event: TelemetryPluginEvent) => {
      receivedEvents.push(event);
      return null;
    });
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink(
        {
          listRunningWorkers: () => [
            {
              pluginId: "plugin-observability",
              status: "running",
              manifest: { capabilities: ["telemetry.events.subscribe"] },
              supportedMethods: ["emitTelemetryEvent"],
            } as unknown as PluginWorkerHandle,
          ],
          call: callMock as unknown as Parameters<typeof createPluginWorkerTelemetrySink>[0]["call"],
        },
        { isPluginAllowed: () => true },
      ),
    );
    return callMock;
  }

  it("classifies git storage guard, github capability, and disk full markers cleanly", () => {
    expect(
      detectRunPlatformDiagnostics(
        "paperclip_git_storage_limit: Git's storage guard is unavailable or misconfigured; Git did not complete.",
      ),
    ).toEqual(["git_storage_guard_unavailable"]);

    expect(
      detectRunPlatformDiagnostics(
        "paperclip_git_storage_limit: The sandbox has too little free disk space or too few free inodes; Git did not start.",
      ),
    ).toEqual(["git_storage_limit", "sandbox_disk_full"]);

    // Storage budget refusal is NOT disk/inode exhaustion.
    expect(
      detectRunPlatformDiagnostics(
        "paperclip_git_storage_limit: Git stopped at its storage budget.",
      ),
    ).toEqual(["git_storage_limit"]);

    // Arbitrary customer command output unrelated to sandbox disk exhaustion is ignored.
    expect(
      detectRunPlatformDiagnostics("customer script stderr: No space left on device"),
    ).toEqual([]);

    expect(
      detectRunPlatformDiagnostics(
        "Paperclip: GitHub capability_missing; continuing without managed credentials.\n" +
          "paperclip_git_storage_limit: Git's storage guard is unavailable or misconfigured.",
      ),
    ).toEqual(["git_storage_guard_unavailable", "github_capability_missing"]);

    expect(detectRunPlatformDiagnostics("ordinary git clone succeeded")).toEqual([]);
  });

  it("extracts diagnostics from native PRP commandExecution payloads", () => {
    expect(
      extractRunPlatformDiagnosticsFromEvent("item.completed", null, {
        prpEvent: {
          payload: {
            kind: "commandExecution",
            aggregatedOutput:
              "Paperclip: GitHub capability_rejected; token denied\n" +
              "remote_workspace_archive_failed: reason=git_storage_guard_unavailable",
          },
        },
      }),
    ).toEqual(["git_storage_guard_unavailable", "github_capability_rejected"]);
  });

  it("deduplicates persisted platform.diagnostic rows and emits PII-free plugin telemetry events", async () => {
    const [run] = await db
      .insert(schema.heartbeatRuns)
      .values({
        companyId,
        agentId,
        status: "succeeded",
        exitCode: 0,
        runtimeMode: "native",
        driverKind: "codex",
      })
      .returning();

    const receivedEvents: TelemetryPluginEvent[] = [];
    installTelemetryWorker(receivedEvents);

    const first = await recordRunPlatformDiagnostics(db, {
      companyId,
      runId: run.id,
      agentId,
      codes: ["git_storage_guard_unavailable", "github_capability_missing"],
      runStatus: "running",
      driverKind: "codex",
      runtimeMode: "native",
    });
    expect(first).toEqual(["git_storage_guard_unavailable", "github_capability_missing"]);

    // Second recording for the same run/codes is idempotent (no duplicate DB rows, no extra plugin event).
    const second = await recordRunPlatformDiagnostics(db, {
      companyId,
      runId: run.id,
      agentId,
      codes: ["git_storage_guard_unavailable"],
      runStatus: "running",
      driverKind: "codex",
      runtimeMode: "native",
    });
    expect(second).toEqual([]);
    expect(receivedEvents).toHaveLength(1);

    const listed = await listRunPlatformDiagnostics(db, [run.id], companyId);
    expect(listed.get(run.id)).toEqual([
      "git_storage_guard_unavailable",
      "github_capability_missing",
    ]);

    // Finalization emits the terminal status ("succeeded") with zero customer prose.
    const finalized = await reportFinalizedRunDiagnostics(db, {
      id: run.id,
      companyId,
      agentId,
      status: "succeeded",
      driverKind: "codex",
      runtimeMode: "native",
      finishedAt: new Date("2026-11-25T15:00:00.000Z"),
    });
    expect(finalized).toEqual(["git_storage_guard_unavailable", "github_capability_missing"]);
    expect(receivedEvents).toHaveLength(2);
    expect(receivedEvents[1]).toMatchObject({
      event: "platform.diagnostic",
      companyId,
      properties: {
        company_id: companyId,
        run_id: run.id,
        diagnostic_codes: "git_storage_guard_unavailable,github_capability_missing",
        diagnostic_count: 2,
        run_status: "succeeded",
        driver_kind: "codex",
        runtime_mode: "native",
        $insert_id: expect.any(String),
      },
      occurredAt: "2026-11-25T15:00:00.000Z",
    });
  });

  it("persists distinct diagnostic codes recorded in separate calls without sequence collisions", async () => {
    const [run] = await db
      .insert(schema.heartbeatRuns)
      .values({
        companyId,
        agentId,
        status: "running",
        runtimeMode: "native",
        driverKind: "codex",
      })
      .returning();

    const first = await recordRunPlatformDiagnostics(
      db,
      {
        companyId,
        runId: run.id,
        agentId,
        codes: ["github_capability_missing"],
      },
      { deliver: false },
    );
    const second = await recordRunPlatformDiagnostics(
      db,
      {
        companyId,
        runId: run.id,
        agentId,
        codes: ["git_storage_guard_unavailable"],
      },
      { deliver: false },
    );
    expect(first).toEqual(["github_capability_missing"]);
    expect(second).toEqual(["git_storage_guard_unavailable"]);

    const listed = await listRunPlatformDiagnostics(db, [run.id], companyId);
    expect(listed.get(run.id)).toEqual([
      "git_storage_guard_unavailable",
      "github_capability_missing",
    ]);
  });

  it("reloads missing error and metadata fields from heartbeat_runs during finalization", async () => {
    const [run] = await db
      .insert(schema.heartbeatRuns)
      .values({
        companyId,
        agentId,
        status: "failed",
        exitCode: 1,
        runtimeMode: "legacy",
        driverKind: "claude",
        error: "remote_workspace_archive_failed: reason=git_storage_guard_unavailable",
        stderrExcerpt: "Paperclip: GitHub capability_rejected; token denied",
      })
      .returning();

    const receivedEvents: TelemetryPluginEvent[] = [];
    installTelemetryWorker(receivedEvents);

    // Pass only minimal fields — error/stderrExcerpt/driverKind/runtimeMode are omitted.
    const finalized = await reportFinalizedRunDiagnostics(db, {
      id: run.id,
      companyId,
      agentId,
      status: "failed",
      finishedAt: new Date("2026-11-25T16:00:00.000Z"),
    });
    expect(finalized).toEqual(["git_storage_guard_unavailable", "github_capability_rejected"]);
    const listed = await listRunPlatformDiagnostics(db, [run.id], companyId);
    expect(listed.get(run.id)).toEqual([
      "git_storage_guard_unavailable",
      "github_capability_rejected",
    ]);
    expect(receivedEvents).toHaveLength(1);
    expect(receivedEvents[0]).toMatchObject({
      event: "platform.diagnostic",
      companyId,
      properties: {
        company_id: companyId,
        run_id: run.id,
        diagnostic_codes: "git_storage_guard_unavailable,github_capability_rejected",
        diagnostic_count: 2,
        run_status: "failed",
        driver_kind: "claude",
        runtime_mode: "legacy",
      },
      occurredAt: "2026-11-25T16:00:00.000Z",
    });
  });

  it("emits PII-free platform.diagnostic events exclusively via telemetry.events.subscribe workers and makes zero direct HTTP calls even when legacy Cloud diagnostic env vars are set", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_API_ORIGIN", "https://cloud.example.test");
    vi.stubEnv("PAPERCLIP_PRIMARY_HOST", "tenant.example.test");
    vi.stubEnv("PAPERCLIP_RUNTIME_DIAGNOSTICS_CAPABILITY", "a".repeat(64));

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(JSON.stringify({ recorded: 1 }), { status: 200 }));
    try {
      // Positive control: prove the global fetch spy intercepts outbound calls before testing delivery.
      await globalThis.fetch("https://cloud.example.test/v1/customer-success/stack/diagnostics", {
        method: "POST",
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      fetchSpy.mockClear();

      const payload = {
        companyId,
        runId: "run-telemetry-none",
        agentId,
        diagnosticCodes: ["github_capability_missing" as const],
        runStatus: "running",
        driverKind: "claude",
        runtimeMode: "native",
        occurredAt: "2026-11-25T17:00:00.000Z",
      };

      // Without a host sink or telemetry subscriber, delivery is a clean non-throwing no-op with zero HTTP calls.
      expect(await deliverRunPlatformDiagnostics(payload)).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();

      const receivedEvents: TelemetryPluginEvent[] = [];
      installTelemetryWorker(receivedEvents);

      const delivered = await deliverRunPlatformDiagnostics({
        ...payload,
        runId: "run-telemetry-1",
        diagnosticCodes: ["git_storage_limit", "sandbox_disk_full"],
        runStatus: "failed",
        driverKind: "codex",
      });
      expect(delivered).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(receivedEvents).toHaveLength(1);
      expect(receivedEvents[0]).toMatchObject({
        event: "platform.diagnostic",
        companyId,
        properties: {
          company_id: companyId,
          run_id: "run-telemetry-1",
          diagnostic_codes: "git_storage_limit,sandbox_disk_full",
          diagnostic_count: 2,
          run_status: "failed",
          driver_kind: "codex",
          runtime_mode: "native",
          $insert_id: expect.any(String),
        },
        occurredAt: "2026-11-25T17:00:00.000Z",
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("lets a registered platform diagnostic host sink claim delivery and falls back to telemetry plugin events when refused or throwing", async () => {
    const receivedEvents: TelemetryPluginEvent[] = [];
    installTelemetryWorker(receivedEvents);
    const payload = {
      companyId,
      runId: "run-hook-1",
      agentId,
      diagnosticCodes: ["git_storage_guard_unavailable" as const],
      runStatus: "failed",
      driverKind: "codex",
      runtimeMode: "native",
      occurredAt: "2026-11-25T18:00:00.000Z",
    };

    const claimingSink = vi.fn(async () => ({ handled: true }));
    setRunPlatformDiagnosticSink(claimingSink);
    expect(await deliverRunPlatformDiagnostics(payload)).toBe(true);
    expect(claimingSink).toHaveBeenCalledWith(payload);
    expect(receivedEvents).toHaveLength(0);

    const refusingSink = vi.fn(async () => ({ handled: false }));
    setRunPlatformDiagnosticSink(refusingSink);
    expect(await deliverRunPlatformDiagnostics(payload)).toBe(true);
    expect(refusingSink).toHaveBeenCalledTimes(1);
    expect(receivedEvents).toHaveLength(1);

    const failingSink = vi.fn(async () => {
      throw new Error("sink unavailable");
    });
    setRunPlatformDiagnosticSink(failingSink);
    expect(await deliverRunPlatformDiagnostics(payload)).toBe(true);
    expect(failingSink).toHaveBeenCalledTimes(1);
    expect(receivedEvents).toHaveLength(2);
  });

  it("times out a hanging platform diagnostic sink and falls through to telemetry plugin event emission", async () => {
    const receivedEvents: TelemetryPluginEvent[] = [];
    installTelemetryWorker(receivedEvents);
    const payload = {
      companyId,
      runId: "run-hook-hanging",
      agentId,
      diagnosticCodes: ["sandbox_disk_full" as const],
      runStatus: "failed",
      driverKind: "codex",
      runtimeMode: "native",
      occurredAt: "2026-11-25T18:30:00.000Z",
    };

    const hangingSink = vi.fn(() => new Promise<boolean>(() => {}));
    setRunPlatformDiagnosticSink(hangingSink);

    const delivered = await deliverRunPlatformDiagnostics(payload, {
      diagnosticSinkTimeoutMs: 25,
    });

    expect(delivered).toBe(true);
    expect(hangingSink).toHaveBeenCalledTimes(1);
    expect(receivedEvents).toHaveLength(1);
    expect(receivedEvents[0]).toMatchObject({
      event: "platform.diagnostic",
      companyId,
      properties: {
        run_id: "run-hook-hanging",
        diagnostic_codes: "sandbox_disk_full",
        diagnostic_count: 1,
      },
    });
  });

  it("never throws if the telemetry emitter rejects and returns false", async () => {
    const delivered = await deliverRunPlatformDiagnostics(
      {
        companyId,
        runId: "run-emitter-throws",
        agentId,
        diagnosticCodes: ["sandbox_disk_full"],
        runStatus: "failed",
        driverKind: "codex",
        runtimeMode: "native",
        occurredAt: "2026-11-25T18:45:00.000Z",
      },
      {
        emitTelemetryEvent: vi.fn(async () => {
          throw new Error("telemetry bus failed");
        }),
      },
    );
    expect(delivered).toBe(false);
  });
});
