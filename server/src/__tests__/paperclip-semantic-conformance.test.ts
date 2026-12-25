import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import {
  CAPABILITY_HIGH_RISK_SEMANTIC_VECTORS,
  CAPABILITY_SEMANTIC_CONFORMANCE_IDS,
  CapabilityMockSemanticConformanceAdapter,
  runSemanticConformanceKit,
} from "../vendor/paperclip-runner/testing.js";

import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  PaperclipProductionSemanticConformanceAdapter,
  seedPaperclipSemanticConformance,
  type PaperclipSemanticConformanceIds,
} from "./helpers/paperclip-semantic-conformance.js";

vi.hoisted(() => {
  process.env.PAPERCLIP_HOME = "/tmp/paperclip-semantic-conformance-home";
  process.env.PAPERCLIP_INSTANCE_ID = "semantic-conformance";
  process.env.PAPERCLIP_LOG_DIR = "/tmp/paperclip-semantic-conformance-home/logs";
  process.env.PAPERCLIP_IN_WORKTREE = "false";
});

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

if (!embeddedSupport.supported) {
  console.warn(`Skipping semantic production conformance: ${embeddedSupport.reason ?? "unsupported host"}`);
}

describeEmbedded("Paperclip semantic mock/production conformance", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let mock: Awaited<ReturnType<typeof CapabilityMockSemanticConformanceAdapter.create>> | null = null;

  const base = CAPABILITY_SEMANTIC_CONFORMANCE_IDS;
  const ids: PaperclipSemanticConformanceIds = {
    companyId: base.companyId,
    actorId: base.actorId,
    foreignCompanyId: "20000000-0000-4000-8000-000000000002",
    foreignTaskId: base.foreignTaskId,
    blockerTaskId: base.blockerTaskId,
    worlds: {
      default: { taskId: base.defaultTaskId, runId: base.defaultRunId, capabilities: [] },
      "cross-company": {
        taskId: base.crossCompanyTaskId,
        runId: base.crossCompanyRunId,
        capabilities: ["dependencies:write"],
      },
      interaction: { taskId: base.interactionTaskId, runId: base.interactionRunId, capabilities: [] },
      "terminal-blocked": {
        taskId: base.blockedTerminalTaskId,
        runId: base.blockedTerminalRunId,
        capabilities: [],
      },
      terminal: { taskId: base.terminalTaskId, runId: base.terminalRunId, capabilities: [] },
    },
  };

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-semantic-conformance-");
    const db = createDb(temporary.connectionString);
    await seedPaperclipSemanticConformance(db, ids);
    mock = await CapabilityMockSemanticConformanceAdapter.create();
  }, 30_000);

  afterAll(async () => {
    await mock?.stop();
    await temporary?.cleanup();
  });

  it("matches authorization, state, audit, retry, document, continuation, and terminal semantics", async () => {
    if (!temporary || !mock) throw new Error("semantic_conformance_fixture_not_started");
    const production = await PaperclipProductionSemanticConformanceAdapter.create(
      createDb(temporary.connectionString),
      ids,
    );

    const report = await runSemanticConformanceKit({
      vectors: CAPABILITY_HIGH_RISK_SEMANTIC_VECTORS,
      adapters: [mock, production],
    });

    expect(report.rows).toHaveLength(CAPABILITY_HIGH_RISK_SEMANTIC_VECTORS.length);
    expect(report.rows.every((row) => row.adapterIds.join(",") === "capability-mock,paperclip-production-services"))
      .toBe(true);
    expect(report.rows.find((row) => row.vectorId === "progress-duplicate-retry")?.observation.audit)
      .toEqual([]);
    expect(report.rows.find((row) => row.vectorId === "document-stale-revision")?.observation.authorization)
      .toEqual({ outcome: "denied", code: "document_revision_conflict" });
    expect(report.rows.find((row) => row.vectorId === "continuation-request")?.observation.state)
      .toMatchObject({ interactions: [{ continuationPolicy: "wake_assignee" }] });
    expect(report.rows.find((row) => row.vectorId === "terminal-finish")?.observation.state)
      .toMatchObject({ task: { status: "done" } });
    expect(report.rows.every((row) => row.observation.receipt?.operationReceiptPresent === true))
      .toBe(true);
  }, 30_000);

  it("matches structured finish_task output and schemaBlocks parity across mock and production adapters", async () => {
    if (!temporary) throw new Error("semantic_conformance_fixture_not_started");
    const db = createDb(temporary.connectionString);
    const taskId = randomUUID();
    const runId = randomUUID();
    await db.insert(issues).values({
      id: taskId,
      companyId: ids.companyId,
      identifier: "SCF-200",
      title: "Structured finish conformance",
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: ids.actorId,
      resultSchemaRef: "finding@1",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: ids.companyId,
      agentId: ids.actorId,
      status: "running",
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: { issueId: taskId, capabilities: [] },
    });
    await db.update(issues).set({
      checkoutRunId: runId,
      executionRunId: runId,
    }).where(eq(issues.id, taskId));

    const production = await PaperclipProductionSemanticConformanceAdapter.create(db, {
      ...ids,
      worlds: {
        structured: { taskId, runId, capabilities: [] },
      },
    });
    const mockAdapter = await CapabilityMockSemanticConformanceAdapter.create([
      {
        id: "structured",
        seed: {
          company: { id: ids.companyId, name: "Semantic Conformance", issuePrefix: "SCF" },
          actors: [{
            id: ids.actorId,
            companyId: ids.companyId,
            name: "Conformance Approver",
            role: "approver",
            status: "active",
            budgetId: "budget-actor-1",
            capabilityGrants: [],
          }],
          tasks: [{
            id: taskId,
            companyId: ids.companyId,
            identifier: "SCF-200",
            title: "Structured finish conformance",
            description: null,
            status: "todo",
            priority: "medium",
            workMode: "standard",
            resultSchemaRef: "finding@1",
            resultSchema: {
              type: "object",
              required: ["severity", "title"],
              additionalProperties: false,
              properties: {
                severity: { enum: ["low", "medium", "high"] },
                title: { type: "string", minLength: 1 },
              },
            },
            parentId: null,
            assigneeActorId: ids.actorId,
            checkoutRunId: null,
            executionRunId: null,
            startedAt: null,
            completedAt: null,
          }],
        },
        run: {
          identity: {
            runId,
            sessionId: "structured-session",
            companyId: ids.companyId,
            issueId: taskId,
            agentId: ids.actorId,
          },
          backendKind: "mock",
          sourceInstanceId: "mock-structured",
          capabilities: [],
        },
      },
    ]);

    try {
      const report = await runSemanticConformanceKit({
        vectors: [
          {
            id: "structured-invalid-output",
            worldId: "structured",
            operationId: "finish_task",
            input: {
              idempotencyKey: "structured-invalid-1",
              summary: "Bad schema output",
              output: { severity: "critical", title: "" },
            },
          },
          {
            id: "structured-valid-output",
            worldId: "structured",
            operationId: "finish_task",
            input: {
              idempotencyKey: "structured-valid-1",
              summary: "Verified structured conformance output",
              output: { severity: "high", title: "Parity finding" },
              schemaBlocks: [
                {
                  schema: "test-report",
                  version: 1,
                  dataJson: JSON.stringify({ passed: true, total: 5, failed: 0 }),
                },
              ],
            },
          },
        ],
        adapters: [mockAdapter, production],
      });

      expect(report.rows).toHaveLength(2);
      expect(report.rows[0]?.observation.authorization).toEqual({
        outcome: "denied",
        code: "semantic_rule_violation",
      });
      expect(report.rows[1]?.observation.authorization).toEqual({
        outcome: "allowed",
      });
      expect(report.rows[1]?.observation.state).toMatchObject({
        task: { status: "done" },
      });

      const [savedIssue] = await db.select().from(issues).where(eq(issues.id, taskId));
      expect(savedIssue?.schemaBlocks).toEqual([
        { schema: "test-report", version: 1, data: { passed: true, total: 5, failed: 0 } },
        { schema: "finding", version: 1, data: { severity: "high", title: "Parity finding" } },
      ]);
      const savedComments = await db
        .select()
        .from(issueComments)
        .where(eq(issueComments.issueId, taskId));
      expect(savedComments.at(-1)?.schemaBlocks).toEqual([
        { schema: "test-report", version: 1, data: { passed: true, total: 5, failed: 0 } },
        { schema: "finding", version: 1, data: { severity: "high", title: "Parity finding" } },
      ]);
    } finally {
      await mockAdapter.stop();
    }
  }, 30_000);
});
