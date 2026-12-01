import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

beforeEach(() => {
  vi.stubEnv("SENTRY_DSN", undefined);
  vi.stubEnv("SENTRY_DSN_FRONTEND", undefined);
  vi.stubEnv("SENTRY_DSN_BACKEND", undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock("@sentry/node");
  vi.doUnmock("../peer-version-check.js");
});

async function importFreshSentry() {
  vi.resetModules();
  return import("../sentry.js");
}

function mockSentryPackage() {
  const captureMessage = vi.fn();
  vi.doMock("@sentry/node", () => ({
    init: vi.fn(),
    getClient: () => ({ on: vi.fn() }),
    captureMessage,
  }));
  vi.doMock("../peer-version-check.js", () => ({
    checkExactPeerVersions: () => ({ ok: true }),
  }));
  return { captureMessage };
}

describe("slow warnings", () => {
  const reference = {
    runId: "00000000-0000-4000-8000-000000000001",
    companyId: "00000000-0000-4000-8000-000000000002",
    agentId: "00000000-0000-4000-8000-000000000003",
    taskId: "00000000-0000-4000-8000-000000000004",
  };
  const startup = {
    totalMs: 60_001,
    phases: [
      { name: "heartbeat.prepare.config", startedAtMs: 100, endedAtMs: 400 },
      { name: "heartbeat.prepare.workspace", startedAtMs: 400, endedAtMs: 60_101 },
    ],
  };

  async function enableSentry() {
    vi.stubEnv("SENTRY_DSN_BACKEND", "https://fixture@example.com/1");
    const sdk = mockSentryPackage();
    const sentry = await importFreshSentry();
    await sentry.sentryReady;
    return { sentry, sdk };
  }

  it("groups measured starts by their longest phase and enriches run links", async () => {
    vi.stubEnv("PAPERCLIP_SENTRY_SLOW_START_MS", "");
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "https://paperclip.example");
    const { sentry, sdk } = await enableSentry();
    sentry.captureSlowAgentStart(reference, { ...startup, totalMs: 60_000 });
    expect(sdk.captureMessage).not.toHaveBeenCalled();
    sentry.captureSlowAgentStart(reference, startup);
    expect(sdk.captureMessage).toHaveBeenCalledExactlyOnceWith("Slow agent start: heartbeat.prepare.workspace", {
      level: "warning",
      fingerprint: ["slow-agent-start", "heartbeat.prepare.workspace"],
      tags: {
        event_kind: "slow_agent_start", slowest_phase: "heartbeat.prepare.workspace",
        run_id: reference.runId, company_id: reference.companyId, agent_id: reference.agentId, task_id: reference.taskId,
      },
      contexts: {
        slow_agent_start: { total_ms: 60_001, slowest_ms: 59_701 },
        preparation_phases: {
          names: ["heartbeat.prepare.config", "heartbeat.prepare.workspace"],
          durations_ms: [300, 59_701],
        },
      },
    });

    const { setSentryRunLinkResolver } = await import("../sentry-links.js");
    setSentryRunLinkResolver(async () => ({
      companyId: reference.companyId, companyPrefix: "PAP", agentId: reference.agentId,
      taskId: reference.taskId, taskIdentifier: "PAP-123",
    }));
    const event = await sentry.enrichServerEvent({
      tags: { event_kind: "slow_agent_start", run_id: reference.runId, company_id: reference.companyId, agent_id: reference.agentId },
    });
    expect(event.tags).toMatchObject({
      run_url: `https://paperclip.example/PAP/agents/${reference.agentId}/runs/${reference.runId}`,
      task_url: "https://paperclip.example/PAP/issues/PAP-123",
    });
    setSentryRunLinkResolver(null);
  });

  it("reports an agent still starting after the threshold without waiting for a run result", async () => {
    const { sentry, sdk } = await enableSentry();
    vi.useFakeTimers();
    const startedAt = Date.now();
    const startupWarning = sentry.watchSlowAgentStart(reference, startedAt, () => "getting_ready", () => ({
      name: "heartbeat.prepare.workspace_source_materialize", startedAtMs: startedAt + 1_000,
    }))!;

    await vi.advanceTimersByTimeAsync(60_000);
    expect(sdk.captureMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sdk.captureMessage).toHaveBeenCalledExactlyOnceWith("Slow agent start: getting_ready", {
      level: "warning",
      fingerprint: ["slow-agent-start", "getting_ready"],
      tags: {
        run_id: reference.runId, company_id: reference.companyId, agent_id: reference.agentId, task_id: reference.taskId,
        event_kind: "slow_agent_start", startup_stage: "getting_ready",
        startup_step: "heartbeat.prepare.workspace_source_materialize",
      },
      contexts: { slow_agent_start: { total_ms: 60_001, startup_step_ms: 59_001 } },
    });

    startupWarning.agentWorking(Date.now(), startup.phases);
    startupWarning.stop();
    expect(sdk.captureMessage).toHaveBeenCalledTimes(1);
  });

  it("clears the warning when activity begins or the attempt ends within the threshold", async () => {
    const { sentry, sdk } = await enableSentry();
    vi.useFakeTimers();
    const startedAt = Date.now();
    const started = sentry.watchSlowAgentStart(reference, startedAt, () => "starting_agent")!;
    const stopped = sentry.watchSlowAgentStart({ ...reference, runId: "other-run" }, startedAt, () => "getting_ready")!;

    await vi.advanceTimersByTimeAsync(30_000);
    started.agentWorking(Date.now(), startup.phases);
    stopped.stop();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(sdk.captureMessage).not.toHaveBeenCalled();
  });

  it("uses recorded phases when first activity is handled before a delayed timer", async () => {
    const { sentry, sdk } = await enableSentry();
    vi.useFakeTimers();
    const startedAt = Date.now();
    const warning = sentry.watchSlowAgentStart(reference, startedAt, () => "getting_ready")!;

    vi.setSystemTime(startedAt + 60_001);
    warning.agentWorking(Date.now(), startup.phases);
    await vi.runAllTimersAsync();

    expect(sdk.captureMessage).toHaveBeenCalledExactlyOnceWith(
      "Slow agent start: heartbeat.prepare.workspace",
      expect.objectContaining({ tags: expect.objectContaining({ slowest_phase: "heartbeat.prepare.workspace" }) }),
    );
  });

  it("uses configurable thresholds and limits each fingerprint for ten minutes", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    vi.stubEnv("PAPERCLIP_SENTRY_SLOW_START_MS", "10");
    vi.stubEnv("PAPERCLIP_SENTRY_SLOW_REQUEST_MS", "20");
    const { sentry, sdk } = await enableSentry();
    sentry.captureSlowAgentStart(reference, { ...startup, totalMs: 10 });
    sentry.captureSlowApiRequest("GET", "/api/issues/:id", 20);
    expect(sdk.captureMessage).not.toHaveBeenCalled();
    sentry.captureSlowAgentStart(reference, { ...startup, totalMs: 11 });
    sentry.captureSlowAgentStart({ ...reference, runId: "another-run" }, startup);
    sentry.captureSlowApiRequest("GET", "/api/issues/:id", 21);
    sentry.captureSlowApiRequest("POST", "/api/issues/:id", 21);
    now.mockReturnValue(599_999);
    sentry.captureSlowApiRequest("GET", "/api/issues/:id", 21);
    expect(sdk.captureMessage).toHaveBeenCalledTimes(3);
    now.mockReturnValue(600_000);
    sentry.captureSlowApiRequest("GET", "/api/issues/:id", 21);
    expect(sdk.captureMessage).toHaveBeenCalledTimes(4);
  });

  it("reports matched Express templates and skips streams and log tails", async () => {
    vi.stubEnv("PAPERCLIP_SENTRY_SLOW_REQUEST_MS", "");
    const now = vi.spyOn(performance, "now");
    const { sdk } = await enableSentry();
    const { slowApiRequest } = await import("../middleware/slow-api-request.js");
    const app = express();
    const api = express.Router();
    const companies = express.Router();
    app.use("/api", slowApiRequest);
    app.use((_req, _res, next) => {
      now.mockReturnValue(5_001);
      next();
    });
    app.use("/api", api);
    api.use("/companies", companies);
    companies.get("/:id", (_req, res) => res.json({}));
    api.get("/heartbeat-runs/:runId/log", (_req, res) => res.json({}));
    api.get("/custom-stream", (_req, res) => res.type("text/event-stream").end());
    for (const path of ["/companies/first?token=private", "/companies/second", "/heartbeat-runs/one/log", "/custom-stream", "/missing"]) {
      now.mockReturnValue(0);
      await request(app).get(`/api${path}`);
    }
    expect(sdk.captureMessage).toHaveBeenCalledExactlyOnceWith("Slow API request: GET /api/companies/:id", {
      level: "warning",
      fingerprint: ["slow-api-request", "GET", "/api/companies/:id"],
      tags: { event_kind: "slow_api_request", http_method: "GET", route_pattern: "/api/companies/:id" },
      contexts: { slow_api_request: { total_ms: 5_001 } },
    });
  });

  it("does not capture slow warnings without a DSN", async () => {
    const sdk = mockSentryPackage();
    const sentry = await importFreshSentry();
    await sentry.sentryReady;
    sentry.captureSlowAgentStart(reference, startup);
    sentry.captureSlowApiRequest("GET", "/api/issues/:id", 6_000);
    expect(sentry.sentrySlowWarningsEnabled()).toBe(false);
    expect(sdk.captureMessage).not.toHaveBeenCalled();
  });
});
