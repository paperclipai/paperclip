import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { costEvents, agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { boundHeartbeatRunEventPayloadForStorage, heartbeatService } from "../services/heartbeat.ts";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat list tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat list", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-list-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("returns runs even when the linked db schema lacks processGroupId", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      livenessState: "advanced",
      livenessReason: "run produced action evidence",
      continuationAttempt: 1,
      lastUsefulActionAt: new Date("2026-04-18T12:00:00Z"),
      nextAction: "continue implementation",
      contextSnapshot: { issueId: randomUUID() },
    });

    const originalDescriptor = Object.getOwnPropertyDescriptor(heartbeatRuns, "processGroupId");
    Object.defineProperty(heartbeatRuns, "processGroupId", {
      value: undefined,
      configurable: true,
      writable: true,
    });

    try {
      const runs = await heartbeatService(db).list(companyId, agentId, 5);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.id).toBe(runId);
      expect(runs[0]?.processGroupId ?? null).toBeNull();
      expect(runs[0]).toMatchObject({
        livenessState: "advanced",
        livenessReason: "run produced action evidence",
        continuationAttempt: 1,
        nextAction: "continue implementation",
      });
      expect(runs[0]?.lastUsefulActionAt).toEqual(new Date("2026-04-18T12:00:00Z"));
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(heartbeatRuns, "processGroupId", originalDescriptor);
      } else {
        delete (heartbeatRuns as unknown as Record<string, unknown>).processGroupId;
      }
    }
  });

  it("returns small result json payloads unchanged from getRun", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "succeeded",
      resultJson: {
        summary: "done",
        structured: { ok: true },
      },
    });

    const run = await heartbeatService(db).getRun(runId);

    expect(run?.resultJson).toEqual({
      summary: "done",
      structured: { ok: true },
    });
  });

  it.each([false, true])("preserves run ownership in list rows (summary=%s)", async (summary) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "failed",
      responsibleUserId: "run-owner",
      error: "Failed after doing useful work",
      usageJson: {
        provider: "openai",
        model: "gpt-5",
        inputTokens: 123,
      },
      resultJson: {
        summary: "large run summary",
        stdout: "x".repeat(20_000),
      },
      sessionIdBefore: "session-before",
      sessionIdAfter: "session-after",
      logStore: "local",
      logRef: "logs/run.log",
      logSha256: "abc123",
      externalRunId: "external-run",
      processPid: 12345,
      contextSnapshot: {
        issueId,
        wakeReason: "issue_assigned",
      },
    });

    const runs = await heartbeatService(db).list(companyId, undefined, 5, { summary });

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      id: runId,
      companyId,
      agentId,
      status: "failed",
      responsibleUserId: "run-owner",
      error: "Failed after doing useful work",
      ...(summary ? {
        usageJson: {
          provider: "openai",
          model: "gpt-5",
          inputTokens: 123,
        },
        resultJson: {
          summary: "large run summary",
        },
        sessionIdBefore: null,
        sessionIdAfter: null,
        logStore: null,
        logRef: null,
        logSha256: null,
        externalRunId: null,
        processPid: null,
      } : {}),
      contextSnapshot: {
        issueId,
        wakeReason: "issue_assigned",
      },
    });
    if (summary) {
      expect(runs[0]?.resultJson).not.toHaveProperty("stdout");
    }
  });

  it("projects compact accounting, bounded result excerpt, and fold metadata on summary=true while omitting large blobs", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const longSummary = "S".repeat(300);

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "SummaryAgent",
      role: "engineer",
      status: "idle",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const [pricedRun, subRun, unavailableRun, fallbackResultRun] = await db.insert(heartbeatRuns).values([
      {
        companyId,
        agentId,
        status: "succeeded",
        usageJson: {
          inputTokens: 1200,
          outputTokens: 350,
          cachedInputTokens: 400,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          accountingReceiptId: "rcpt-123",
          cacheAdjustedCostUsd: 0.0412,
          costUsdExact: "0.04125",
          costUsd: 0.05,
          rawProviderBlob: randomBytes(16 * 1024).toString("hex"),
        },
        resultJson: {
          summary: longSummary,
          stdout: randomBytes(16 * 1024).toString("hex"),
          costUsd: 0.09,
          sourceResolvedWatchdogFold: {
            sourceIssueId: issueId,
            sourceIssueIdentifier: "ISS-1",
            sourceIssueStatus: "done",
            sameRunEvidenceKind: "issue_comment",
            sameRunEvidenceId: "comment-1",
            sameRunEvidenceAt: "2026-01-01T00:05:00Z",
            silenceStartedAt: "2026-01-01T00:00:00Z",
            silenceAgeMs: 300_000,
            evaluationIssueId: "eval-issue-1",
            evaluationIssueIdentifier: "ISS-2",
            cleanup: {
              attempted: true,
              outcome: "terminated",
              adapterType: "claude_local",
              pid: 4242,
              processGroupId: 4240,
              error: null,
            },
          },
        },
      },
      {
        companyId,
        agentId,
        status: "succeeded",
        usageJson: {
          inputTokens: 800,
          outputTokens: 200,
          billingType: "subscription_included",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
        },
        resultJson: { costUsd: 0.09 },
      },
      {
        companyId,
        agentId,
        status: "succeeded",
        usageJson: null,
        resultJson: {
          providerAccounting: {
            externallyBilled: true,
            usage: null,
            cost: null,
          },
        },
      },
      {
        companyId,
        agentId,
        status: "succeeded",
        usageJson: null,
        resultJson: {
          result: "Completed without summary field",
        },
      },
    ]).returning();

    const rows = await heartbeatService(db).list(companyId, agentId, 100, { summary: true });

    const priced = rows.find((row) => row.id === pricedRun.id)!;
    expect(priced.usageJson).toEqual({
      inputTokens: 1200,
      outputTokens: 350,
      cachedInputTokens: 400,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      accountingReceiptId: "rcpt-123",
      cacheAdjustedCostUsd: 0.0412,
      costUsdExact: "0.04125",
      costUsd: 0.05,
    });
    expect(priced.usageJson).not.toHaveProperty("rawProviderBlob");
    expect(priced.resultJson).toEqual({
      summary: "S".repeat(120),
      costUsd: 0.09,
      sourceResolvedWatchdogFold: {
        sourceIssueId: issueId,
        sourceIssueIdentifier: "ISS-1",
        sourceIssueStatus: "done",
        sameRunEvidenceKind: "issue_comment",
        sameRunEvidenceId: "comment-1",
        sameRunEvidenceAt: "2026-01-01T00:05:00Z",
        silenceStartedAt: "2026-01-01T00:00:00Z",
        silenceAgeMs: 300_000,
        evaluationIssueId: "eval-issue-1",
        evaluationIssueIdentifier: "ISS-2",
        cleanup: {
          attempted: true,
          outcome: "terminated",
          adapterType: "claude_local",
          pid: 4242,
          processGroupId: 4240,
        },
      },
    });
    expect(priced.resultJson).not.toHaveProperty("stdout");

    const sub = rows.find((row) => row.id === subRun.id)!;
    expect(sub.usageJson).toMatchObject({ billingType: "subscription_included", inputTokens: 800, outputTokens: 200 });
    expect(sub.resultJson).toEqual({ costUsd: 0.09 });

    const unavailable = rows.find((row) => row.id === unavailableRun.id)!;
    expect(unavailable.resultJson).toEqual({
      providerAccounting: { externallyBilled: true, usage: null, cost: null },
    });

    const fallbackResult = rows.find((row) => row.id === fallbackResultRun.id)!;
    expect(fallbackResult.resultJson).toEqual({ result: "Completed without summary field" });
  });

  it("redacts registered secrets of any length crossing the summary=true 120-character excerpt boundary before truncating", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const longSecret = `sk-boundary-secret-${"Z".repeat(5000)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "SecretAgent",
      role: "engineer",
      status: "idle",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const [run, oversizedSecretRun] = await db.insert(heartbeatRuns).values([
      {
        companyId,
        agentId,
        status: "succeeded",
        resultJson: {
          summary: `${"A".repeat(100)} ${longSecret} trailing text`,
        },
      },
      {
        companyId,
        agentId,
        status: "succeeded",
        resultJson: {
          summary: `${"B".repeat(9000)} ${longSecret}`,
        },
      },
    ]).returning();
    const redactions = createRunSecretRedactionRegistry(db);
    await redactions.register(companyId, run.id, longSecret);
    await redactions.register(companyId, oversizedSecretRun.id, longSecret);

    const rows = await heartbeatService(db).list(companyId, agentId, 100, { summary: true });
    const summaryRow = rows.find((row) => row.id === run.id)!;
    const summaryText = String((summaryRow.resultJson as Record<string, unknown> | null)?.summary ?? "");
    expect(summaryText.length).toBeLessThanOrEqual(120);
    expect(summaryText).toContain("***REDACTED***");
    expect(summaryText).not.toContain("sk-boundary-secret");
    expect(JSON.stringify(summaryRow)).not.toContain("sk-boundary-secret");

    // Oversized (>8192 char) secret-bearing previews are omitted in SQL instead of transferred or cut mid-secret
    const oversizedRow = rows.find((row) => row.id === oversizedSecretRun.id)!;
    expect(oversizedRow.resultJson).toBeNull();
    expect(JSON.stringify(oversizedRow)).not.toContain("sk-boundary-secret");
  });

  it("bounds oversized legacy result json payloads on getRun", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const oversizedStdout = Array.from({ length: 8_000 }, (_, index) =>
      `${index.toString(16).padStart(4, "0")}-${randomUUID()}`,
    ).join("|");
    const oversizedNestedPayload = Array.from({ length: 6_000 }, (_, index) =>
      `${index.toString(16).padStart(4, "0")}:${randomUUID()}`,
    ).join("|");
    // Multibyte diagnostics can exceed the result byte budget while remaining
    // within the adapter's character bounds. Other result fields can do so too.
    const terminalSessionFailure = {
      category: "service",
      title: "HTTP 529: overloaded_error",
      details: `request_id=req_retained\n${"診断".repeat(12_000)}`,
      truncatedFields: ["title"],
    };

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "succeeded",
      error: terminalSessionFailure.details,
      resultJson: {
        summary: "completed",
        stdout: oversizedStdout,
        nestedHuge: { payload: oversizedNestedPayload },
        terminalSessionFailure: {
          ...terminalSessionFailure,
          privateMetadata: oversizedNestedPayload,
        },
        instructionSave: {
          state: "unavailable", contract: "agent_files", entryFile: "AGENTS.md",
          errorCode: "AGENT_FILES_LIMIT_EXCEEDED",
          storageWarning: "Agent storage is full. Runs can continue.".repeat(50),
          privateSyncMetadata: oversizedNestedPayload,
        },
        workspaceRestoreFailure: "restore_unsafe_archive",
        cancellation: { source: "provider", expected: false, initiator: { type: "provider" },
          reason: "Provider cancelled execution ".repeat(50), recordedAt: "2026-10-02T15:00:00.000Z",
          privateMetadata: oversizedNestedPayload },
        acpToolInventoryComplete: true,
        acpPendingToolCount: 0,
        errorFamily: "configuration",
        finalResponseRecorded: true,
        executionBeforeRestore: { errorCode: "model_error", exitCode: 2, timedOut: false },
      },
    });

    const run = await heartbeatService(db).getRun(runId);
    const result = run?.resultJson as Record<string, unknown> | null;

    expect(result).toMatchObject({
      summary: "completed",
      truncated: true,
      truncationReason: "oversized_result_json",
      stdoutTruncated: true,
      terminalSessionFailure: {
        ...terminalSessionFailure,
        details: expect.stringContaining("request_id=req_retained"),
        retrievalTruncated: true,
      },
      instructionSave: {
        state: "unavailable", contract: "agent_files", entryFile: "AGENTS.md",
        errorCode: "AGENT_FILES_LIMIT_EXCEEDED",
        storageWarning: "Agent storage is full. Runs can continue.".repeat(50).slice(0, 1024),
      },
      workspaceRestoreFailure: "restore_unsafe_archive",
      cancellation: { source: "provider", expected: false, initiator: { type: "provider" },
        reason: "Provider cancelled execution ".repeat(50).slice(0, 512), recordedAt: "2026-10-02T15:00:00.000Z" },
      acpToolInventoryComplete: true,
      acpPendingToolCount: 0,
      errorFamily: "configuration",
      finalResponseRecorded: true,
      executionBeforeRestore: { errorCode: "model_error", exitCode: 2, timedOut: false },
    });
    expect(typeof result?.stdout).toBe("string");
    expect((result?.stdout as string).length).toBeLessThan(oversizedStdout.length);
    expect(result).not.toHaveProperty("nestedHuge");
    expect(result?.instructionSave).not.toHaveProperty("privateSyncMetadata");
    expect(result?.cancellation).not.toHaveProperty("privateMetadata");
    expect(result?.terminalSessionFailure).not.toHaveProperty("privateMetadata");
    const diagnostic = result?.terminalSessionFailure as { details: string };
    expect(diagnostic.details).toContain("[truncated for run retrieval; full text in run error/transcript]");
    expect(Buffer.byteLength(diagnostic.details)).toBeLessThanOrEqual(8192);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(64 * 1024);
    expect(run?.error).toBe(terminalSessionFailure.details);
  });
});

describe("heartbeat run event payload bounding", () => {
  it("truncates oversized adapter metadata before storage", () => {
    const payload = boundHeartbeatRunEventPayloadForStorage({
      adapterType: "codex_local",
      prompt: "x".repeat(40_000),
      context: {
        issueId: "issue-1",
        memory: "y".repeat(40_000),
      },
    });

    expect(payload.adapterType).toBe("codex_local");
    expect(typeof payload.prompt).toBe("string");
    expect((payload.prompt as string).length).toBeLessThan(20_000);
    expect(payload.prompt).toContain("[truncated");
    expect(payload.context).toMatchObject({
      issueId: "issue-1",
    });
    expect(JSON.stringify(payload).length).toBeLessThan(45_000);
  });
});
