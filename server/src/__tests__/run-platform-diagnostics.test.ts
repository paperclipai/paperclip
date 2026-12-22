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
  RUNTIME_DIAGNOSTICS_CAPABILITY_ENV,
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

  it("deduplicates persisted platform.diagnostic rows and posts PII-free reports to Cloud", async () => {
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

    const sent: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      sent.push({
        url: String(input),
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response(JSON.stringify({ recorded: 2 }), { status: 200 });
    });

    const env = {
      PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
      PAPERCLIP_PRIMARY_HOST: "tenant.example.test",
      [RUNTIME_DIAGNOSTICS_CAPABILITY_ENV]: "a".repeat(64),
    };

    const first = await recordRunPlatformDiagnostics(
      db,
      {
        companyId,
        runId: run.id,
        agentId,
        codes: ["git_storage_guard_unavailable", "github_capability_missing"],
        runStatus: "running",
        driverKind: "codex",
        runtimeMode: "native",
      },
      { env, fetcher },
    );
    expect(first).toEqual(["git_storage_guard_unavailable", "github_capability_missing"]);

    // Second recording for the same run/codes is idempotent (no duplicate DB rows, no extra Cloud POST).
    const second = await recordRunPlatformDiagnostics(
      db,
      {
        companyId,
        runId: run.id,
        agentId,
        codes: ["git_storage_guard_unavailable"],
        runStatus: "running",
        driverKind: "codex",
        runtimeMode: "native",
      },
      { env, fetcher },
    );
    expect(second).toEqual([]);
    expect(sent).toHaveLength(1);

    const listed = await listRunPlatformDiagnostics(db, [run.id], companyId);
    expect(listed.get(run.id)).toEqual([
      "git_storage_guard_unavailable",
      "github_capability_missing",
    ]);

    // Finalization sends the terminal status ("succeeded") with zero customer prose.
    const finalized = await reportFinalizedRunDiagnostics(
      db,
      {
        id: run.id,
        companyId,
        agentId,
        status: "succeeded",
        driverKind: "codex",
        runtimeMode: "native",
        finishedAt: new Date("2026-11-25T15:00:00.000Z"),
      },
      { env, fetcher },
    );
    expect(finalized).toEqual(["git_storage_guard_unavailable", "github_capability_missing"]);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.url).toBe("https://cloud.example.test/v1/customer-success/stack/diagnostics");
    expect(sent[1]!.headers["x-paperclip-cloud-tenant-host"]).toBe("tenant.example.test");
    expect(sent[1]!.body).toEqual({
      runId: run.id,
      diagnosticCodes: ["git_storage_guard_unavailable", "github_capability_missing"],
      runStatus: "succeeded",
      driverKind: "codex",
      runtimeMode: "native",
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
      { reportToCloud: false },
    );
    const second = await recordRunPlatformDiagnostics(
      db,
      {
        companyId,
        runId: run.id,
        agentId,
        codes: ["git_storage_guard_unavailable"],
      },
      { reportToCloud: false },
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

    const sent: unknown[] = [];
    const fetcher: typeof fetch = vi.fn(async (_input, init) => {
      sent.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ recorded: 2 }), { status: 200 });
    });
    const env = {
      PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
      PAPERCLIP_PRIMARY_HOST: "tenant.example.test",
      [RUNTIME_DIAGNOSTICS_CAPABILITY_ENV]: "b".repeat(64),
    };

    // Pass only minimal fields — error/stderrExcerpt/driverKind/runtimeMode are omitted.
    const finalized = await reportFinalizedRunDiagnostics(
      db,
      {
        id: run.id,
        companyId,
        agentId,
        status: "failed",
        finishedAt: new Date("2026-11-25T16:00:00.000Z"),
      },
      { env, fetcher },
    );
    expect(finalized).toEqual(["git_storage_guard_unavailable", "github_capability_rejected"]);
    const listed = await listRunPlatformDiagnostics(db, [run.id], companyId);
    expect(listed.get(run.id)).toEqual([
      "git_storage_guard_unavailable",
      "github_capability_rejected",
    ]);
    expect(sent).toEqual([
      {
        runId: run.id,
        diagnosticCodes: ["git_storage_guard_unavailable", "github_capability_rejected"],
        runStatus: "failed",
        driverKind: "claude",
        runtimeMode: "legacy",
        occurredAt: "2026-11-25T16:00:00.000Z",
      },
    ]);
  });

  it("emits PII-free platform.diagnostic events to telemetry.events.subscribe workers and keeps direct-POST fallback intact during rollout", async () => {
    const receivedEvents: TelemetryPluginEvent[] = [];
    const callMock = vi.fn(async (_pluginId: string, _method: string, event: TelemetryPluginEvent) => {
      receivedEvents.push(event);
      return null;
    });
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink(
        {
          listRunningWorkers: () => [
            {
              pluginId: "plugin-analytics",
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

    const directPosts: unknown[] = [];
    const fetcher: typeof fetch = vi.fn(async (_input, init) => {
      directPosts.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ recorded: 1 }), { status: 200 });
    });

    const deliveredWithFallback = await deliverRunPlatformDiagnostics(
      {
        companyId,
        runId: "run-telemetry-1",
        agentId,
        diagnosticCodes: ["git_storage_limit", "sandbox_disk_full"],
        runStatus: "failed",
        driverKind: "codex",
        runtimeMode: "native",
        occurredAt: "2026-11-25T17:00:00.000Z",
      },
      {
        env: {
          PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
          PAPERCLIP_PRIMARY_HOST: "tenant.example.test",
          [RUNTIME_DIAGNOSTICS_CAPABILITY_ENV]: "c".repeat(64),
        },
        fetcher,
      },
    );

    expect(deliveredWithFallback).toBe(true);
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
    expect(directPosts).toHaveLength(1);

    const deliveredPluginOnly = await deliverRunPlatformDiagnostics(
      {
        companyId,
        runId: "run-telemetry-2",
        agentId,
        diagnosticCodes: ["github_capability_missing"],
        runStatus: "running",
        driverKind: "claude",
        runtimeMode: "native",
        occurredAt: "2026-11-25T17:05:00.000Z",
      },
      { env: {}, fetcher },
    );
    expect(deliveredPluginOnly).toBe(true);
    expect(receivedEvents).toHaveLength(2);
    expect(directPosts).toHaveLength(1);
  });

  it("lets a registered platform diagnostic host sink claim delivery and falls back safely when refused or throwing", async () => {
    const fetcher: typeof fetch = vi.fn(async () => new Response(JSON.stringify({ recorded: 1 }), { status: 200 }));
    const env = {
      PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
      PAPERCLIP_PRIMARY_HOST: "tenant.example.test",
      [RUNTIME_DIAGNOSTICS_CAPABILITY_ENV]: "d".repeat(64),
    };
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
    expect(await deliverRunPlatformDiagnostics(payload, { env, fetcher })).toBe(true);
    expect(claimingSink).toHaveBeenCalledWith(payload);
    expect(fetcher).not.toHaveBeenCalled();

    const refusingSink = vi.fn(async () => ({ handled: false }));
    setRunPlatformDiagnosticSink(refusingSink);
    expect(await deliverRunPlatformDiagnostics(payload, { env, fetcher })).toBe(true);
    expect(refusingSink).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);

    const failingSink = vi.fn(async () => {
      throw new Error("sink unavailable");
    });
    setRunPlatformDiagnosticSink(failingSink);
    expect(await deliverRunPlatformDiagnostics(payload, { env, fetcher })).toBe(true);
    expect(failingSink).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("times out a hanging platform diagnostic sink and falls through to telemetry and direct POST", async () => {
    const receivedEvents: TelemetryPluginEvent[] = [];
    const callMock = vi.fn(async (_pluginId: string, _method: string, event: TelemetryPluginEvent) => {
      receivedEvents.push(event);
      return null;
    });
    setServerTelemetryPluginSink(
      createPluginWorkerTelemetrySink(
        {
          listRunningWorkers: () => [
            {
              pluginId: "plugin-analytics",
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

    const directPosts: unknown[] = [];
    const fetcher: typeof fetch = vi.fn(async (_input, init) => {
      directPosts.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ recorded: 1 }), { status: 200 });
    });
    const env = {
      PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
      PAPERCLIP_PRIMARY_HOST: "tenant.example.test",
      [RUNTIME_DIAGNOSTICS_CAPABILITY_ENV]: "e".repeat(64),
    };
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
      env,
      fetcher,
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
    expect(directPosts).toHaveLength(1);
    expect(directPosts[0]).toMatchObject({
      runId: "run-hook-hanging",
      diagnosticCodes: ["sandbox_disk_full"],
      runStatus: "failed",
    });
  });
});
