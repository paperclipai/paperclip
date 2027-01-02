import { captureRunSpans } from "./helpers/capture-run-spans.js";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { scopedTelemetryCompanyId, scopedTelemetryPerson, scopedTelemetryRunId } from "../telemetry-company-scope.js";
import {
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE,
  EXECUTION_RECONCILIATION_CAUSES,
  RESPONSIBLE_USER_DENIAL_CODES,
} from "@paperclipai/shared";
import { PAPERCLIP_ENUM_DESCRIPTIONS } from "@paperclipai/shared/telemetry";
import { PAPERCLIP_RUNNER_ACPX_PROFILES, PAPERCLIP_RUNNER_PERMISSION_CAPABILITIES } from "@paperclipai/adapter-utils";
import {
  DEDICATED_WAIT_RETRY_FAILURE_CODES,
  PERMANENT_FAILURE_CODES,
  PERSON_OWNED_FAILURE_CODES,
  RESTART_CLASS_FAILURE_CODES,
  SETUP_FAILURE_CODES,
} from "../services/continuation-cause.ts";
import { NON_RETRYABLE_PREFLIGHT_FAILURE_CODES } from "../services/heartbeat/run-lifecycle.ts";
import { WORKSPACE_GIT_SCAN_ERROR_CODES } from "../services/workspace-git-operation-scheduler.ts";
import { NATIVE_RUN_PAYLOAD_TOO_LARGE } from "../services/native-runtime/native-run-payload-too-large.ts";
import { NATIVE_SANDBOX_DISK_FULL } from "../services/native-runtime/native-sandbox-disk-full.ts";
import { NATIVE_WORKSPACE_FINALIZATION_DEFERRAL_FAILURE_CODES } from "../services/native-runtime/native-workspace-finalization-state.ts";
import { NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSES } from "../services/native-runtime/native-workspace-reconstruction.ts";

const mockTelemetryClient = vi.hoisted(() => ({ track: vi.fn() }));
const mockTrackAgentTaskCompleted = vi.hoisted(() => vi.fn());
const mockTrackAgentTaskRun = vi.hoisted(() => vi.fn());

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: () => mockTelemetryClient,
}));

vi.mock("@paperclipai/shared/telemetry", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared/telemetry")>(
    "@paperclipai/shared/telemetry",
  );
  return {
    ...actual,
    trackAgentTaskCompleted: mockTrackAgentTaskCompleted,
    trackAgentTaskRun: mockTrackAgentTaskRun,
  };
});

import {
  agentRunFailureCause,
  emitAgentTaskCompleted,
  emitAgentTaskRun,
  emitAgentTaskRunById,
  telemetryAdapterType,
} from "../services/agent-task-run-telemetry.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("emitAgentTaskRun", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let meter!: ReturnType<typeof meterDatabaseStatements>;
  let companyId!: string;
  let agentId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-task-run-telemetry-");
    db = createDb(tempDb.connectionString);
    meter = meterDatabaseStatements(db, tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    vi.clearAllMocks();
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    meter?.uninstall();
    await tempDb?.cleanup();
  });

  async function seedCompanyAndAgent(
    agentOverrides: Partial<typeof agents.$inferInsert> = {},
  ) {
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      ...agentOverrides,
    });
    return { companyId, agentId };
  }

  it("keeps one root through a terminal repair and closes a pending retry", async () => {
    await seedCompanyAndAgent();
    const spans = captureRunSpans();
    const [failed] = await db.insert(heartbeatRuns).values({
      companyId, agentId, status: "failed", runtimeMode: "native", nativePhase: "terminal_failure",
      createdAt: new Date(1000), finishedAt: new Date(2000),
    }).returning();
    await emitAgentTaskRun(db, failed);
    await emitAgentTaskRun(db, { ...failed, status: "succeeded" }, failed);
    await emitAgentTaskRun(db, { ...failed, id: randomUUID(), status: "succeeded" },
      { ...failed, nativePhase: "retryable_failure" });
    expect(spans().filter(span => span.name === "Process task run")
      .map(span => span.attributes["paperclip.task.run.outcome"])).toEqual(["failed", "succeeded"]);
    expect(mockTrackAgentTaskRun).toHaveBeenCalledTimes(3);
  });

  it("skips agent.task_run for pending or scheduled predecessor-retirement retries while preserving the run trace and still emits for unscheduled failures", async () => {
    await seedCompanyAndAgent({ adapterType: "paperclip_runner", adapterConfig: { provider: "codex" } });
    const spans = captureRunSpans();
    const [pendingRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "failed",
      runtimeMode: "native",
      nativePhase: "observed",
      errorCode: "native_predecessor_retirement_unproven",
      createdAt: new Date(1_000),
      finishedAt: new Date(2_000),
      resultJson: {
        predecessorRetirementRetry: "pending",
      },
    }).returning();
    const [scheduledRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "failed",
      runtimeMode: "native",
      nativePhase: "observed",
      errorCode: "native_predecessor_retirement_unproven",
      createdAt: new Date(3_000),
      finishedAt: new Date(4_000),
      resultJson: {
        predecessorRetirementRetry: "scheduled",
        predecessorRetirementFallback: {
          version: 1,
          providerWorkStarted: false,
          predecessorRunId: randomUUID(),
          replacedProviderLeaseIds: ["sandbox-lease-1"],
        },
      },
    }).returning();
    const [unscheduledRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "failed",
      runtimeMode: "native",
      nativePhase: "observed",
      errorCode: "native_predecessor_retirement_unproven",
      createdAt: new Date(5_000),
      finishedAt: new Date(6_000),
      resultJson: {
        predecessorRetirementRetry: "not_scheduled",
        continuationScheduling: "refused",
        predecessorRetirementFallback: {
          version: 1,
          providerWorkStarted: false,
          predecessorRunId: randomUUID(),
          replacedProviderLeaseIds: ["sandbox-lease-1"],
        },
      },
    }).returning();

    await emitAgentTaskRunById(db, { companyId, runId: pendingRun.id });
    await emitAgentTaskRun(db, scheduledRun);
    await emitAgentTaskRunById(db, { companyId, runId: scheduledRun.id });
    expect(mockTrackAgentTaskRun).not.toHaveBeenCalled();
    expect(
      spans()
        .filter((span) => span.name === "Process task run")
        .map((span) => span.attributes["paperclip.task.run.outcome"]),
    ).toEqual(["failed", "failed", "failed"]);

    await emitAgentTaskRun(db, unscheduledRun);
    await emitAgentTaskRunById(db, { companyId, runId: unscheduledRun.id });
    expect(mockTrackAgentTaskRun).toHaveBeenCalledTimes(2);
    expect(mockTrackAgentTaskRun.mock.calls.map((call) => call[1])).toEqual([
      expect.objectContaining({ state: "failed", failureCause: "platform_error" }),
      expect.objectContaining({ state: "failed", failureCause: "platform_error" }),
    ]);
  });

  it("emits one agent.task_run event for each of the five terminal states", async () => {
    await seedCompanyAndAgent();
    const states = ["succeeded", "interrupted", "failed", "cancelled", "timed_out"] as const;
    for (const state of states) {
      mockTrackAgentTaskRun.mockClear();
      const runId = randomUUID();
      const run = {
        id: runId,
        companyId,
        agentId,
        status: state,
        startedAt: null,
        finishedAt: null,
        usageJson: null,
        contextSnapshot: null,
      } as unknown as typeof heartbeatRuns.$inferSelect;

      await emitAgentTaskRun(db, run);

      expect(mockTrackAgentTaskRun).toHaveBeenCalledTimes(1);
      expect(mockTrackAgentTaskRun).toHaveBeenCalledWith(
        mockTelemetryClient,
        expect.objectContaining({ agentId, state }),
      );
    }
  });

  it("tracks agent.task_run in the run's company and runId scope", async () => {
    await seedCompanyAndAgent();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "failed" }).returning();
    const scoped: Array<{ companyId: string | undefined; runId: string | undefined }> = [];
    const recordScope = () => scoped.push({ companyId: scopedTelemetryCompanyId(), runId: scopedTelemetryRunId() });
    mockTrackAgentTaskRun.mockImplementationOnce(recordScope).mockImplementationOnce(recordScope);

    await emitAgentTaskRun(db, run);
    await emitAgentTaskRunById(db, { runId: run.id, companyId });

    expect(scoped).toEqual([
      { companyId, runId: run.id },
      { companyId, runId: run.id },
    ]);
    expect(scopedTelemetryCompanyId()).toBeUndefined();
    expect(scopedTelemetryRunId()).toBeUndefined();
  });

  it("follows canonical runBoundIssueReference precedence including paperclipIssue.id while excluding taskKey", async () => {
    await seedCompanyAndAgent();
    const issueId = randomUUID();
    const nativeIssueId = randomUUID();
    const contextTaskId = randomUUID();
    const nestedIssueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Failed issue", createdByUserId: "user-creator" });
    const [byNativeOverIssue] = await db
      .insert(heartbeatRuns)
      .values({ companyId, agentId, scopeKind: "issue", issueId, nativeIssueId, status: "failed", contextSnapshot: null })
      .returning();
    const [byIssueId] = await db
      .insert(heartbeatRuns)
      .values({ companyId, agentId, scopeKind: "issue", issueId, status: "failed", contextSnapshot: null })
      .returning();
    const [byContextTaskId] = await db
      .insert(heartbeatRuns)
      .values({ companyId, agentId, status: "failed", contextSnapshot: { taskId: contextTaskId } })
      .returning();
    const [byNestedPaperclipIssue] = await db
      .insert(heartbeatRuns)
      .values({ companyId, agentId, status: "failed", contextSnapshot: { paperclipIssue: { id: nestedIssueId } } })
      .returning();
    const [byTaskKeyOnly] = await db
      .insert(heartbeatRuns)
      .values({ companyId, agentId, status: "failed", contextSnapshot: { taskKey: "lifecycle:op-1" } })
      .returning();

    await emitAgentTaskRun(db, byNativeOverIssue);
    await emitAgentTaskRunById(db, { companyId, runId: byNativeOverIssue.id });
    await emitAgentTaskRun(db, byIssueId);
    await emitAgentTaskRunById(db, { companyId, runId: byIssueId.id });
    await emitAgentTaskRun(db, byContextTaskId);
    await emitAgentTaskRunById(db, { companyId, runId: byContextTaskId.id });
    await emitAgentTaskRun(db, byNestedPaperclipIssue);
    await emitAgentTaskRunById(db, { companyId, runId: byNestedPaperclipIssue.id });
    await emitAgentTaskRun(db, byTaskKeyOnly);
    await emitAgentTaskRunById(db, { companyId, runId: byTaskKeyOnly.id });

    expect(mockTrackAgentTaskRun.mock.calls.map((call) => call[1].taskId)).toEqual([
      nativeIssueId,
      nativeIssueId,
      issueId,
      issueId,
      contextTaskId,
      contextTaskId,
      nestedIssueId,
      nestedIssueId,
      undefined,
      undefined,
    ]);
  });

  it.each([
    { name: "task creator", issue: { createdByUserId: "user-creator", responsibleUserId: "user-assigner" }, runOwner: "user-owner", expected: { userId: "user-creator", attributedVia: "task_creator" } },
    { name: "task assigner", issue: { createdByUserId: null, responsibleUserId: "user-assigner" }, runOwner: "user-owner", expected: { userId: "user-assigner", attributedVia: "task_assigner" } },
    { name: "run owner", issue: { createdByUserId: null, responsibleUserId: null }, runOwner: "user-owner", expected: { userId: "user-owner", attributedVia: "run_owner" } },
    { name: "nobody", issue: { createdByUserId: null, responsibleUserId: null }, runOwner: null, expected: undefined },
  ])("tracks agent.task_run for the person responsible: $name", async ({ issue, runOwner, expected }) => {
    await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Write the report", assigneeAgentId: agentId, createdByAgentId: issue.createdByUserId ? null : agentId, ...issue });
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded",
      responsibleUserId: runOwner, contextSnapshot: { issueId } }).returning();
    const people: unknown[] = [];
    const recordPerson = () => people.push(scopedTelemetryPerson());
    mockTrackAgentTaskRun.mockImplementationOnce(recordPerson).mockImplementationOnce(recordPerson);

    await emitAgentTaskRun(db, run);
    await emitAgentTaskRunById(db, { runId: run.id, companyId });

    expect(people).toEqual([expected, expected]);
    expect(mockTrackAgentTaskRun).toHaveBeenCalledWith(mockTelemetryClient, expect.objectContaining({ taskId: issueId }));
  });

  it("does not read another company's task for attribution", async () => {
    await seedCompanyAndAgent();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values({ id: otherCompanyId, name: "Other", issuePrefix: `O${otherCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId: otherCompanyId, title: "Other task", createdByUserId: "user-other" });
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded", contextSnapshot: { issueId } }).returning();
    const people: unknown[] = [];
    mockTrackAgentTaskRun.mockImplementationOnce(() => people.push(scopedTelemetryPerson()));

    await emitAgentTaskRun(db, run);

    expect(people).toEqual([undefined]);
    await db.delete(issues);
    await db.delete(companies).where(eq(companies.id, otherCompanyId));
  });

  it("emits the same event from a small scoped run read without loading execution payloads", async () => {
    await seedCompanyAndAgent();
    const payload = randomBytes(128 * 1024).toString("base64");
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded",
      startedAt: new Date("2020-01-01T00:00:00Z"), finishedAt: new Date("2020-01-01T00:00:07Z"),
      contextSnapshot: { issueId: randomUUID(), prompt: payload }, runnerProfileJson: { instructions: payload },
      stdoutExcerpt: payload, resultJson: { stdout: payload }, usageJson: { model: "fixture", inputTokens: 12, outputTokens: 34, cachedInputTokens: 5 },
    }).returning();
    await emitAgentTaskRun(db, run);
    const expected = mockTrackAgentTaskRun.mock.calls[0];
    mockTrackAgentTaskRun.mockClear();
    const reads: unknown[][] = [];
    const recorded = new Proxy(db, { get(target, key) {
      if (key !== "select") return Reflect.get(target, key);
      return (...fields: Parameters<Db["select"]>) => {
        const builder = target.select(...fields), from = builder.from.bind(builder);
        builder.from = ((...args: Parameters<typeof from>) => {
          const query = from(...args);
          if (args[0] === heartbeatRuns) {
            const execute = query.execute.bind(query);
            query.execute = async (...executeArgs: Parameters<typeof execute>) => {
              const rows = await execute(...executeArgs); reads.push(rows); return rows;
            };
          }
          return query;
        }) as typeof builder.from;
        return builder;
      };
    }});
    await emitAgentTaskRunById(recorded, { companyId, runId: run.id });
    expect(mockTrackAgentTaskRun).toHaveBeenCalledExactlyOnceWith(...expected);
    expect(reads).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(reads))).toBeLessThan(1024);
    await emitAgentTaskRunById(recorded, { companyId: randomUUID(), runId: run.id });
    expect(mockTrackAgentTaskRun).toHaveBeenCalledTimes(1);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]).toEqual(run);
  });

  it.each([null, [], 42, { issueId: 42 }, { issueId: "  fixture-task  " }, { issueId: "" }].map(context => ({ context })))("preserves telemetry task identity for $context", async ({ context }) => {
    await seedCompanyAndAgent();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "failed",
      contextSnapshot: context as Record<string, unknown> | null }).returning();
    await emitAgentTaskRun(db, run);
    const expected = mockTrackAgentTaskRun.mock.calls[0];
    mockTrackAgentTaskRun.mockClear();
    await emitAgentTaskRunById(db, { companyId, runId: run.id });
    expect(mockTrackAgentTaskRun).toHaveBeenCalledExactlyOnceWith(...expected);
  });

  it("omits durationSeconds when the run has no startedAt", async () => {
    await seedCompanyAndAgent();
    const run = {
      id: randomUUID(),
      companyId,
      agentId,
      status: "succeeded",
      startedAt: null,
      finishedAt: null,
      usageJson: null,
      contextSnapshot: null,
    } as unknown as typeof heartbeatRuns.$inferSelect;

    await emitAgentTaskRun(db, run);

    const dims = mockTrackAgentTaskRun.mock.calls[0][1];
    expect(dims).not.toHaveProperty("durationSeconds");
  });

  it("sends whole seconds from startedAt to finishedAt", async () => {
    await seedCompanyAndAgent();
    const startedAt = new Date("2026-01-01T00:00:00.000Z");
    const finishedAt = new Date("2026-01-01T00:00:07.400Z");
    const run = {
      id: randomUUID(),
      companyId,
      agentId,
      status: "succeeded",
      startedAt,
      finishedAt,
      usageJson: null,
      contextSnapshot: null,
    } as unknown as typeof heartbeatRuns.$inferSelect;

    await emitAgentTaskRun(db, run);

    const dims = mockTrackAgentTaskRun.mock.calls[0][1];
    expect(dims.durationSeconds).toBe(7);
    expect(Number.isInteger(dims.durationSeconds)).toBe(true);
  });

  it("never returns a negative durationSeconds when finishedAt precedes startedAt", async () => {
    await seedCompanyAndAgent();
    const startedAt = new Date("2026-01-01T00:00:10.000Z");
    const finishedAt = new Date("2026-01-01T00:00:05.000Z");
    const run = {
      id: randomUUID(),
      companyId,
      agentId,
      status: "cancelled",
      startedAt,
      finishedAt,
      usageJson: null,
      contextSnapshot: null,
    } as unknown as typeof heartbeatRuns.$inferSelect;

    await emitAgentTaskRun(db, run);

    const dims = mockTrackAgentTaskRun.mock.calls[0][1];
    expect(dims.durationSeconds).toBe(0);
  });

  it("omits model, the three token dimensions, and taskId when each source is absent", async () => {
    await seedCompanyAndAgent({ adapterConfig: {} });
    const run = {
      id: randomUUID(),
      companyId,
      agentId,
      status: "failed",
      startedAt: null,
      finishedAt: null,
      usageJson: null,
      contextSnapshot: null,
    } as unknown as typeof heartbeatRuns.$inferSelect;

    await emitAgentTaskRun(db, run);

    const dims = mockTrackAgentTaskRun.mock.calls[0][1];
    expect(dims).not.toHaveProperty("model");
    expect(dims).not.toHaveProperty("inputTokens");
    expect(dims).not.toHaveProperty("outputTokens");
    expect(dims).not.toHaveProperty("cachedTokens");
    expect(dims).not.toHaveProperty("taskId");
  });

  it("sends cachedTokens: 0 when usage exists and carries no cached value", async () => {
    await seedCompanyAndAgent();
    const run = {
      id: randomUUID(),
      companyId,
      agentId,
      status: "succeeded",
      startedAt: null,
      finishedAt: null,
      usageJson: { inputTokens: 12, outputTokens: 34 },
      contextSnapshot: null,
    } as unknown as typeof heartbeatRuns.$inferSelect;

    await emitAgentTaskRun(db, run);

    const dims = mockTrackAgentTaskRun.mock.calls[0][1];
    expect(dims.inputTokens).toBe(12);
    expect(dims.outputTokens).toBe(34);
    expect(dims.cachedTokens).toBe(0);
  });

  it("emits with no taskId when contextSnapshot carries no issueId", async () => {
    await seedCompanyAndAgent();
    const run = {
      id: randomUUID(),
      companyId,
      agentId,
      status: "succeeded",
      startedAt: null,
      finishedAt: null,
      usageJson: null,
      contextSnapshot: { wakeReason: "issue_commented" },
    } as unknown as typeof heartbeatRuns.$inferSelect;

    await emitAgentTaskRun(db, run);

    const dims = mockTrackAgentTaskRun.mock.calls[0][1];
    expect(dims).not.toHaveProperty("taskId");
  });

  it("passes the raw task identifier to trackAgentTaskRun without hashing it", async () => {
    await seedCompanyAndAgent();
    const rawIssueId = randomUUID();
    const run = {
      id: randomUUID(),
      companyId,
      agentId,
      status: "succeeded",
      startedAt: null,
      finishedAt: null,
      usageJson: null,
      contextSnapshot: { issueId: rawIssueId },
    } as unknown as typeof heartbeatRuns.$inferSelect;

    await emitAgentTaskRun(db, run);

    const dims = mockTrackAgentTaskRun.mock.calls[0][1];
    expect(dims.taskId).toBe(rawIssueId);
    expect(dims.taskId).not.toMatch(/^[0-9a-f]{32}$/);
  });

  it("does not throw out of the status write when the emit fails", async () => {
    await seedCompanyAndAgent();
    mockTrackAgentTaskRun.mockImplementationOnce(() => {
      throw new Error("telemetry backend unreachable");
    });
    const run = {
      id: randomUUID(),
      companyId,
      agentId,
      status: "succeeded",
      startedAt: null,
      finishedAt: null,
      usageJson: null,
      contextSnapshot: null,
    } as unknown as typeof heartbeatRuns.$inferSelect;

    await expect(emitAgentTaskRun(db, run)).resolves.toBeUndefined();
  });

  it.each([
    { adapterConfig: {}, adapterType: "codex_local" },
    { adapterConfig: { provider: "acpx", acpxAgent: "claude" }, adapterType: "claude_local" },
    { adapterConfig: { provider: "opencode" }, adapterType: "opencode_local" },
    { adapterConfig: { provider: "acpx", acpxAgent: "copilot" }, adapterType: "copilot_runtime" },
    { adapterConfig: { provider: "acpx", acpxAgent: "antigravity" }, adapterType: "antigravity_runtime" },
  ])("reports a Paperclip runner agent's underlying harness $adapterType as adapterType", async ({ adapterConfig, adapterType }) => {
    await seedCompanyAndAgent({ adapterType: "paperclip_runner", adapterConfig });
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded" }).returning();

    await emitAgentTaskRun(db, run);

    expect(mockTrackAgentTaskRun.mock.calls[0][1].adapterType).toBe(adapterType);
  });

  it("omits adapterType and agentRole when the agent row is absent", async () => {
    await seedCompanyAndAgent();
    const run = {
      id: randomUUID(),
      companyId,
      agentId: randomUUID(),
      status: "succeeded",
      startedAt: null,
      finishedAt: null,
      usageJson: null,
      contextSnapshot: null,
    } as unknown as typeof heartbeatRuns.$inferSelect;

    await emitAgentTaskRun(db, run);

    const dims = mockTrackAgentTaskRun.mock.calls[0][1];
    expect(dims).not.toHaveProperty("adapterType");
    expect(dims).not.toHaveProperty("agentRole");
  });

  it("sends a fixed failure_cause from the stored error code and provider category for failed runs", async () => {
    await seedCompanyAndAgent();
    const [quota] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "failed", errorCode: "adapter_failed",
      error: "provider said: secret detail", resultJson: { providerFailure: { category: "rate_limit", message: "secret detail" } } }).returning();
    const [lost] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "interrupted", errorCode: "process_lost" }).returning();
    const [shutdown] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "interrupted", errorCode: "server_shutdown_interrupted" }).returning();
    const [diskFull] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "failed", errorCode: "sandbox_disk_full" }).returning();
    const [payloadTooLarge] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "failed", errorCode: "native_run_payload_too_large" }).returning();
    const [logUnproven] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "failed", errorCode: "native_log_source_coverage_unproven" }).returning();
    const [done] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded", errorCode: null }).returning();

    await emitAgentTaskRun(db, quota);
    await emitAgentTaskRunById(db, { companyId, runId: lost.id });
    await emitAgentTaskRunById(db, { companyId, runId: shutdown.id });
    await emitAgentTaskRunById(db, { companyId, runId: diskFull.id });
    await emitAgentTaskRunById(db, { companyId, runId: payloadTooLarge.id });
    await emitAgentTaskRunById(db, { companyId, runId: logUnproven.id });
    await emitAgentTaskRun(db, done);

    const sent = mockTrackAgentTaskRun.mock.calls.map((call) => call[1]);
    expect(sent[0].failureCause).toBe("provider_limit");
    expect(sent[1].failureCause).toBe("platform_error");
    expect(sent[2].failureCause).toBe("task_changed");
    expect(sent[3].failureCause).toBe("platform_error");
    expect(sent[4].failureCause).toBe("platform_error");
    expect(sent[5].failureCause).toBe("platform_error");
    expect(sent[6]).not.toHaveProperty("failureCause");
    expect(JSON.stringify(sent)).not.toContain("secret detail");
  });

  it("preserves git-auth connectionFailure in emitAgentTaskRunById narrow projection without loading large payloads", async () => {
    await seedCompanyAndAgent();
    const largeStdout = randomBytes(128 * 1024).toString("base64");
    const [gitAuthFailed] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "failed",
      errorCode: "workspace_validation_failed",
      resultJson: {
        stdout: largeStdout,
        connectionFailure: {
          schemaVersion: 1,
          provider: "git",
          operation: "clone",
          reason: "authentication_failed",
        },
      },
    }).returning();
    const [otherValidationFailed] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "failed",
      errorCode: "workspace_validation_failed",
      resultJson: {
        stdout: largeStdout,
        connectionFailure: {
          schemaVersion: 1,
          provider: "git",
          operation: "clone",
          reason: "remote_unavailable",
        },
      },
    }).returning();

    await emitAgentTaskRun(db, gitAuthFailed);
    const expectedGitAuthCall = mockTrackAgentTaskRun.mock.calls[0];
    expect(expectedGitAuthCall?.[1].failureCause).toBe("missing_access");
    mockTrackAgentTaskRun.mockClear();

    const before = meter.read();
    await emitAgentTaskRunById(db, { companyId, runId: gitAuthFailed.id });
    const after = meter.read();
    expect(mockTrackAgentTaskRun).toHaveBeenCalledExactlyOnceWith(...expectedGitAuthCall!);
    expect(after.statements - before.statements).toBeGreaterThan(0);
    expect(after.bytesReceived - before.bytesReceived).toBeGreaterThan(0);
    expect(after.bytesReceived - before.bytesReceived).toBeLessThan(8 * 1024);

    mockTrackAgentTaskRun.mockClear();
    await emitAgentTaskRun(db, otherValidationFailed);
    await emitAgentTaskRunById(db, { companyId, runId: otherValidationFailed.id });
    expect(mockTrackAgentTaskRun.mock.calls.map((call) => call[1].failureCause)).toEqual([
      "platform_error",
      "platform_error",
    ]);
  });

  it("emits agent.task_completed in company and person scope with underlying runner harness adapterType", async () => {
    await seedCompanyAndAgent({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", acpxAgent: "claude", model: "claude-opus-4-6" },
    });
    const issueId = randomUUID();
    const observed: Array<{ companyId: string | undefined; person: unknown }> = [];
    mockTrackAgentTaskCompleted.mockImplementationOnce(() => {
      observed.push({ companyId: scopedTelemetryCompanyId(), person: scopedTelemetryPerson() });
    });

    await emitAgentTaskCompleted(db, {
      companyId,
      agentId,
      issueId,
      taskCreatedByUserId: "user-creator",
      taskAssignedByUserId: "user-assigner",
      runOwnerUserId: "user-owner",
    });

    expect(mockTrackAgentTaskCompleted).toHaveBeenCalledExactlyOnceWith(mockTelemetryClient, {
      agentRole: "engineer",
      agentId,
      adapterType: "claude_local",
      model: "claude-opus-4-6",
      taskId: issueId,
    });
    expect(observed).toEqual([
      { companyId, person: { userId: "user-creator", attributedVia: "task_creator" } },
    ]);
    expect(scopedTelemetryCompanyId()).toBeUndefined();
    expect(scopedTelemetryPerson()).toBeUndefined();
  });

  it("does not emit agent.task_completed for an agent in another company and never throws on emit failure", async () => {
    await seedCompanyAndAgent({ adapterConfig: {} });
    const issueId = randomUUID();

    await emitAgentTaskCompleted(db, { companyId: randomUUID(), agentId, issueId });
    expect(mockTrackAgentTaskCompleted).not.toHaveBeenCalled();

    mockTrackAgentTaskCompleted.mockImplementationOnce(() => {
      throw new Error("telemetry backend unreachable");
    });
    await expect(
      emitAgentTaskCompleted(db, { companyId, agentId, issueId, runOwnerUserId: "user-owner" }),
    ).resolves.toBeUndefined();
    expect(mockTrackAgentTaskCompleted).toHaveBeenCalledExactlyOnceWith(mockTelemetryClient, {
      agentRole: "engineer",
      agentId,
      adapterType: "codex_local",
      taskId: issueId,
    });
  });
});

describe("agentRunFailureCause", () => {
  it.each([
    [{ errorCode: "provider_auth_failed", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "adapter_failed", providerFailureCategory: "authentication" }, "missing_access"],
    [{ errorCode: "provider_quota", providerFailureCategory: null }, "provider_limit"],
    [{ errorCode: "adapter_failed", providerFailureCategory: "overloaded" }, "provider_limit"],
    [{ errorCode: "native_provider_model_rejected", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "adapter_failed", providerFailureCategory: "model_unavailable" }, "provider_error"],
    [{ errorCode: "provider_transport_failed", providerFailureCategory: "rate_limit" }, "provider_error"],
    [{ errorCode: "environment_provider_unavailable", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "environment_provider_unavailable", providerFailureCategory: "timeout" }, "provider_error"],
    [{ errorCode: "environment_provider_unavailable", providerFailureCategory: "overloaded" }, "provider_error"],
    [{ errorCode: "remote_workspace_restore_failed", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "remote_workspace_restore_failed", providerFailureCategory: "overloaded" }, "provider_limit"],
    [{ errorCode: "remote_workspace_restore_failed", providerFailureCategory: "timeout" }, "provider_error"],
    [{ errorCode: "remote_workspace_restore_failed", providerFailureCategory: "rate_limit" }, "provider_limit"],
    [{ errorCode: "native_provider_usage_limit", providerFailureCategory: "authentication" }, "provider_limit"],
    [{ errorCode: "budget_hard_stop", providerFailureCategory: null }, "waiting_for_person"],
    [{ errorCode: "agent_not_invokable", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "execution_reconciliation_required", providerFailureCategory: null }, "waiting_for_person"],
    [{ errorCode: "native_session_cleanup_quarantined", providerFailureCategory: null }, "waiting_for_person"],
    [{ errorCode: "issue_reassigned", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "plugin_workspace_lifecycle_changed", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "remote_workspace_authority_changed", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "runner_remote_codex_artifact_unavailable", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "dot_remote_workspace_access_unavailable", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "runner_remote_artifact_verification_failed", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_provider_state_incompatible", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_portable_task_ownership_unverified", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "operator_interrupted", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "server_shutdown_interrupted", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "process_lost", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "sandbox_disk_full", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "remote_workspace_sandbox_disk_full", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_run_payload_too_large", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_provider_terminal_failed", providerFailureCategory: null }, "waiting_for_person"],
    [{ errorCode: "plugin_task_operation_failed", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "plugin_task_operation_unavailable", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "runner_harness_state_mismatch", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "cloud_trial_exhausted", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "cloud_trial_work_requires_model", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "RESPONSIBLE_USER_UNAUTHORIZED", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "RESPONSIBLE_USER_UNAVAILABLE", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "runner_ingress_access_rejected", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "chat_failed_run_retry_not_authorized", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "ai_connection_pool_exhausted", providerFailureCategory: null }, "provider_limit"],
    [{ errorCode: "model_not_found", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "provider_session_open_rejected", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "provider_session_open_rejected", providerFailureCategory: "authentication" }, "missing_access"],
    [{ errorCode: "provider_session_open_rejected", providerFailureCategory: "rate_limit" }, "provider_limit"],
    [{ errorCode: "native_provider_startup_rejected", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "native_provider_startup_rejected", providerFailureCategory: "authentication" }, "missing_access"],
    [{ errorCode: "native_provider_startup_rejected", providerFailureCategory: "permission" }, "missing_access"],
    [{ errorCode: "paperclip_runner_provider_failed", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "paperclip_runner_provider_failed", providerFailureCategory: "quota_exhausted" }, "provider_limit"],
    [{ errorCode: "antigravity_swarm_unavailable", providerFailureCategory: null }, "waiting_for_person"],
    [{ errorCode: "native_provider_approval_required", providerFailureCategory: null }, "waiting_for_person"],
    [{ errorCode: "native_permission_declined", providerFailureCategory: null }, "waiting_for_person"],
    [{ errorCode: "native_agent_blocker_needs_person", providerFailureCategory: null }, "waiting_for_person"],
    [{ errorCode: "native_environment_blocker_exhausted", providerFailureCategory: null }, "waiting_for_person"],
    [{ errorCode: "heartbeat.daily_run_limit", providerFailureCategory: null }, "waiting_for_person"],
    [{ errorCode: "heartbeat.daily_cost_limit", providerFailureCategory: null }, "waiting_for_person"],
    [{ errorCode: "native_current_wake_comments_unread", providerFailureCategory: null }, "agent_error"],
    [{ errorCode: "native_current_wake_comments_changed_after_read", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "native_retry_cancelled", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "native_retry_superseded", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "native_cancelled_continuations", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "native_blocker_superseded_by_queued_request", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "continuation_task_ownership_changed", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "chat_completion_superseded", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "chat_control_completed_source", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "chat_mention_required", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "issue_closed_before_start", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "issue_in_backlog", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "issue_disposition_repair_superseded", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "issue_terminalized", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "lock_released_on_reassignment", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "recovery_no_longer_needed", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "scheduled_retry_superseded", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "legacy_disposition_repair_suppressed", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "heartbeat_wake_on_demand_disabled", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "chat_completion_outbox_owns_retry", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "semantic_tool_turn_receipt_limit", providerFailureCategory: null }, "agent_error"],
    [{ errorCode: "native_agent_blocker_continuation", providerFailureCategory: null }, "agent_error"],
    [{ errorCode: "repository_catalog_unavailable", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "workspace_git_scan_timeout", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "workspace_git_scan_saturated", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "workspace_git_scan_cancelled", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "workspace_git_scan_failed", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "workspace_git_scan_output_limit", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_remote_recovery_lease_mismatch", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_plugin_recovery_lease_mismatch", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_plugin_recovery_termination_unconfirmed", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "runner_remote_provider_launch_unprepared", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "runner_remote_provider_artifact_incompatible", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "runner_remote_provider_verification_unavailable", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "runner_task_admission_rejected", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "runner_ingress_acquisition_failed", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "runner_ingress_startup_failed", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_controller_journal_behind_runner", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_provider_runtime_missing", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_provider_session_closed", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_adopted_runner_authentication_timeout", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_predecessor_retirement_unproven", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_failed_before_provider_turn", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_startup_cleanup_pending", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_pre_dispatch_failure", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_finalization_retry_exhausted", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_workspace_sync_out_failed", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_workspace_sync_out_unrecoverable", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_workspace_sync_out_unsafe_archive", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_plugin_workspace_branch_mismatch", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_plugin_workspace_owner_mismatch", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "workspace_finalization_failed", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_controller_host_unverified", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_workspace_finalization_owner_unverified", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_environment_blocker", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "planning_mode_unsupported", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "provider_process_exited", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "provider_stdout_closed", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "provider_process_output_closed", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "provider_process_status_failed", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "provider_initialize_timeout", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "provider_initialize_protocol_error", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "provider_request_timeout", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "provider_request_protocol_error", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "provider_frame_too_large", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "provider_input_limit_exceeded", providerFailureCategory: null }, "provider_error"],
    [{ errorCode: "provider_session_open_timeout", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "provider_session_open_timeout", providerFailureCategory: "timeout" }, "provider_error"],
    [{ errorCode: "provider_session_open_timeout", providerFailureCategory: "rate_limit" }, "provider_limit"],
    [{ errorCode: "provider_session_open_timeout", providerFailureCategory: "authentication" }, "missing_access"],
    [{ errorCode: "workspace_worktree_requires_project", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "workspace_verification_cleanup_pending", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "remote_workspace_writer_pending", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "agent_directory_busy", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "process_detached", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "execution_interrupted", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "queued_run_stalled", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "reviewed_chat_execution_binding_not_ready", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "chat_control_recovery_proof_unresolved", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "agent_interaction_denied", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "low_trust_boundary_mismatch", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "missing_low_trust_boundary_scope", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "low_trust_isolation_unavailable", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "low_trust_requires_isolated_workspace", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "low_trust_requires_sandbox_environment", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "low_trust_runtime_services_denied", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "binding_not_allowed", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "unsupported_trust_preset", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "invalid_authorization_policy", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "invalid_low_trust_boundary", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "cross_company_boundary", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "conflicting_low_trust_boundary", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "task_workspace_binding_unavailable", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "secret_inactive", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "version_inactive", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "secret_deleted", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "version_missing", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "secret_team_access_denied", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "secret_system_only", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "secret_connection_oauth", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "secret_scope_invalid", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "binding_missing", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "responsible_user_missing", providerFailureCategory: null }, "missing_access"],
    [{ errorCode: "setup_failed", providerFailureCategory: "rate_limit" }, "platform_error"],
    [{ errorCode: "paperclip_runner_attachment_staging_not_authorized", providerFailureCategory: null }, "task_changed"],
    [{ errorCode: "paperclip_runner_attachment_staging_count_denied", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_log_source_coverage_unproven", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "runner_remote_process_identity_unavailable", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "native_session_supervisor_busy", providerFailureCategory: null }, "platform_error"],
    [{ errorCode: "acpx_stalled_tool", providerFailureCategory: null }, "agent_error"],
    [{ errorCode: "adapter_failed", providerFailureCategory: null }, "agent_error"],
    [{ errorCode: "timeout", providerFailureCategory: null }, "agent_error"],
    [{ errorCode: "some_future_code", providerFailureCategory: null }, "unknown"],
    [{ errorCode: null, providerFailureCategory: null }, "unknown"],
  ] as const)("maps %o to %s", (input, expected) => {
    expect(agentRunFailureCause(input)).toBe(expected);
  });

  it("classifies every canonical run failure code", () => {
    const canonical = [
      ...PERSON_OWNED_FAILURE_CODES,
      ...PERMANENT_FAILURE_CODES,
      ...DEDICATED_WAIT_RETRY_FAILURE_CODES,
      ...RESTART_CLASS_FAILURE_CODES,
      ...SETUP_FAILURE_CODES,
      ...EXECUTION_RECONCILIATION_CAUSES,
      ...NON_RETRYABLE_PREFLIGHT_FAILURE_CODES,
      ...RESPONSIBLE_USER_DENIAL_CODES,
      ...Object.values(WORKSPACE_GIT_SCAN_ERROR_CODES),
      ...NATIVE_WORKSPACE_FINALIZATION_DEFERRAL_FAILURE_CODES,
      ...NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSES,
      CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
      CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE,
      NATIVE_RUN_PAYLOAD_TOO_LARGE,
      NATIVE_SANDBOX_DISK_FULL,
    ];
    const unclassified = canonical.filter((errorCode) =>
      agentRunFailureCause({ errorCode, providerFailureCategory: null }) === "unknown");
    expect(unclassified).toEqual([]);
  });
});

describe("Paperclip runner adapter_type coverage", () => {
  it.each(["agent.task_run", "agent.task_completed"] as const)("lists every runner harness in the %s adapter_type contract", (event) => {
    const contract = Object.keys(PAPERCLIP_ENUM_DESCRIPTIONS[event].adapter_type);
    const harnesses = [
      ...Object.keys(PAPERCLIP_RUNNER_PERMISSION_CAPABILITIES)
        .filter((provider) => provider !== "acpx")
        .map((provider) => telemetryAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider } })),
      ...PAPERCLIP_RUNNER_ACPX_PROFILES.map(({ value }) => telemetryAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: value } })),
    ];

    expect(harnesses.filter((harness) => !contract.includes(harness)).sort()).toEqual([]);
  });

  it("reports each runner harness as its expected adapter_type", () => {
    const reported = Object.fromEntries([
      ...Object.keys(PAPERCLIP_RUNNER_PERMISSION_CAPABILITIES)
        .filter((provider) => provider !== "acpx")
        .map((provider) => [provider, telemetryAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider } })]),
      ...PAPERCLIP_RUNNER_ACPX_PROFILES.map(({ value }) => [`acpx:${value}`, telemetryAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: value } })]),
    ]);

    expect(reported).toEqual({
      codex: "codex_local",
      opencode: "opencode_local",
      claude_managed: "claude_managed",
      aws_agentcore: "aws_agentcore",
      azure_foundry: "azure_foundry",
      claude_duet: "claude_duet",
      grok_bot: "grok_bot",
      muse: "muse",
      openai_dot: "openai_dot",
      cursor_cloud: "cursor_cloud",
      "acpx:grok": "grok_local",
      "acpx:claude": "claude_local",
      "acpx:cursor": "cursor",
      "acpx:copilot": "copilot_runtime",
      "acpx:pi": "pi_local",
      "acpx:kimi": "kimi_local",
      "acpx:antigravity": "antigravity_runtime",
    });
  });
});
