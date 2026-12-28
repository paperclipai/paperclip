import { randomUUID } from "node:crypto";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";

const mockCaptureRunFailure = vi.hoisted(() => vi.fn());

vi.mock("../../error-reporter.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../error-reporter.js")>(),
  reportServerRunFailure: mockCaptureRunFailure,
}));

import { reportRunFailure, waitForPendingRunFailureReports } from "../run-failure-report.js";

const testDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const embeddedPostgresSupport = testDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const RECEIPT_LIMIT = "semantic_tool_turn_receipt_limit";

describeEmbeddedPostgres("reportRunFailure native tool-receipt-limit continuation", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let agentId!: string;
  let issueId!: string;
  let inheritedEnv: NodeJS.ProcessEnv;

  beforeAll(async () => {
    if (testDatabaseUrl) {
      await applyPendingMigrations(testDatabaseUrl);
      db = createDb(testDatabaseUrl);
    } else {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-failure-native-receipt-limit-");
      db = createDb(tempDb.connectionString);
    }
  }, 20_000);

  beforeEach(async () => {
    inheritedEnv = process.env;
    process.env = Object.fromEntries(
      ["PATH", "HOME", "USER", "USERNAME", "LOGNAME", "USERPROFILE", "TMPDIR", "TEMP", "TMP"]
        .flatMap((key) => inheritedEnv[key] === undefined ? [] : [[key, inheritedEnv[key]]]),
    );
    process.env.PAPERCLIP_SENTRY_RUN_FAILURES = "unexpected";
    companyId = randomUUID();
    agentId = randomUUID();
    issueId = randomUUID();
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
      name: "Runner",
      role: "engineer",
      status: "active",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
  });

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    process.env = inheritedEnv;
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (testDatabaseUrl) await closeRegisteredClients(testDatabaseUrl);
    await tempDb?.cleanup();
  });

  /**
   * The persisted shape of staging PAPERCLIP-BACKEND-90 on 2026-12-22/23: a
   * native Codex run that a recovery action restored, which the runner stopped
   * at its semantic-tool receipt limit. The finalizer kept the task
   * `in_progress` and scheduled the fresh-session continuation; the later
   * adapter-completion write ended the run `cancelled` with unknown provenance.
   */
  async function insertStoppedRun(overrides: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const predecessorId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: predecessorId, companyId, agentId, status: "failed", errorCode: "native_session_interrupted",
      runtimeMode: "native", nativeIssueId: issueId, contextSnapshot: { issueId },
      startedAt: new Date(Date.now() - 120_000), finishedAt: new Date(Date.now() - 90_000),
      createdAt: new Date(Date.now() - 120_000),
    });
    const [run] = await db.insert(heartbeatRuns).values({
      id: randomUUID(), companyId, agentId, issueId, status: "cancelled",
      error: "Native session cancelled", errorCode: "cancelled", exitCode: 1, signal: null,
      runtimeMode: "native", nativeIssueId: issueId, nativePhase: "committed", driverKind: "codex_app_server",
      retryOfRunId: predecessorId,
      contextSnapshot: { issueId, wakeReason: "issue_recovery_action_restored", retryOfRunId: predecessorId },
      startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(), createdAt: new Date(Date.now() - 60_000),
      resultJson: {
        truncated: true, truncationReason: "oversized_result_json",
        cancellation: {
          reason: "Execution stopped without a recorded cancellation request: Native session cancelled",
          source: "unknown", expected: false, initiator: { type: "system" }, recordedAt: new Date().toISOString(),
        },
      },
      ...overrides,
    }).returning();
    return run!;
  }

  async function insertContinuation(run: typeof heartbeatRuns.$inferSelect, reason = RECEIPT_LIMIT) {
    await db.insert(heartbeatRuns).values({
      id: randomUUID(), companyId, agentId, status: "scheduled_retry", runtimeMode: "native",
      retryOfRunId: run.id, scheduledRetryReason: reason, scheduledRetryAttempt: 1,
      scheduledRetryAt: new Date(Date.now() + 5_000),
      contextSnapshot: { issueId: run.nativeIssueId, wakeReason: reason, retryOfRunId: run.id },
      createdAt: new Date(run.createdAt.getTime() + 50_000),
    });
  }

  it("keeps a restored run's receipt-limit stop out of Sentry once its continuation exists", async () => {
    const run = await insertStoppedRun();
    await insertContinuation(run);
    await reportRunFailure(db, run);
    await waitForPendingRunFailureReports();
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it("reports a stopped run that has no receipt-limit continuation", async () => {
    const run = await insertStoppedRun();
    await insertContinuation(run, "native_provider_overloaded");
    await reportRunFailure(db, run);
    await waitForPendingRunFailureReports();
    expect(mockCaptureRunFailure).toHaveBeenCalledTimes(1);
    expect(mockCaptureRunFailure.mock.calls[0]![0].diagnostics.execution).toMatchObject({
      scheduledRetryCheck: "no_successor", scheduledRetryReason: RECEIPT_LIMIT,
    });
  });

  it("names a failed continuation lookup in the report it could not suppress", async () => {
    const run = await insertStoppedRun();
    await insertContinuation(run);
    // Only the continuation lookup selects `{ id }` alone; it fails with a
    // statement timeout, wrapped by Drizzle as the driver error's cause.
    const failingLookupDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== "select") return Reflect.get(target, property, receiver);
        return (fields?: Record<string, unknown>) => {
          if (fields && Object.keys(fields).length === 1 && fields.id === heartbeatRuns.id) {
            const timeout = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
            throw new DrizzleQueryError("select \"id\" from \"heartbeat_runs\"", [], timeout);
          }
          return target.select(fields as never);
        };
      },
    });
    await reportRunFailure(failingLookupDb, run);
    await waitForPendingRunFailureReports();
    expect(mockCaptureRunFailure).toHaveBeenCalledTimes(1);
    const execution = mockCaptureRunFailure.mock.calls[0]![0].diagnostics.execution;
    expect(execution).toMatchObject({
      scheduledRetryCheck: "lookup_failed", scheduledRetryReason: RECEIPT_LIMIT, scheduledRetryLookupError: "57014",
    });
    expect(JSON.stringify(execution)).not.toContain("canceling statement");
  });
});
