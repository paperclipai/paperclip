import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { workspaceOperationService } from "./workspace-operations.js";

function createQueryCaptureDb(resultBatches: Array<Array<Record<string, unknown>>> = []) {
  const capturedWhereSql: string[] = [];
  const dialect = new PgDialect();

  const db = {
    select: () => ({
      from: () => ({
        where: (condition: unknown) => {
          const compiled = dialect.sqlToQuery(condition as Parameters<PgDialect["sqlToQuery"]>[0]);
          const callIndex = capturedWhereSql.length;
          capturedWhereSql.push(compiled.sql);
          return {
            orderBy: async () => resultBatches[callIndex] ?? [],
          };
        },
      }),
    }),
  } as unknown as Db;

  return { db, capturedWhereSql };
}

function makeOperationRow(overrides: Partial<{
  id: string;
  companyId: string;
  executionWorkspaceId: string | null;
  heartbeatRunId: string | null;
  issueId: string | null;
  phase: string;
  startedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}> = {}) {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: overrides.id ?? "op-1",
    companyId: overrides.companyId ?? "company-1",
    executionWorkspaceId: overrides.executionWorkspaceId ?? null,
    heartbeatRunId: overrides.heartbeatRunId ?? null,
    issueId: overrides.issueId ?? null,
    phase: overrides.phase ?? "prepare",
    command: null,
    cwd: null,
    status: "succeeded",
    exitCode: 0,
    logStore: null,
    logRef: null,
    logBytes: null,
    logSha256: null,
    logCompressed: false,
    stdoutExcerpt: null,
    stderrExcerpt: null,
    metadata: null,
    startedAt: overrides.startedAt ?? now,
    finishedAt: null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  };
}

describe("workspaceOperationService company-scoped index predicates", () => {
  it("scopes listForRun by company_id and splits executionWorkspaceId into two direct indexed queries without OR", async () => {
    const { db, capturedWhereSql } = createQueryCaptureDb();
    const svc = workspaceOperationService(db);

    await svc.listForRun("run-1", null, "company-1");
    expect(capturedWhereSql).toHaveLength(1);
    expect(capturedWhereSql[0]).toContain('"workspace_operations"."company_id"');
    expect(capturedWhereSql[0]).toContain('"workspace_operations"."heartbeat_run_id"');
    expect(capturedWhereSql[0]).not.toMatch(/\bor\b/i);

    await svc.listForRun("run-1", "workspace-1", "company-1");
    expect(capturedWhereSql).toHaveLength(3);
    // Query 1: direct index scan on (company_id, heartbeat_run_id, started_at)
    expect(capturedWhereSql[1]).toContain('"workspace_operations"."company_id"');
    expect(capturedWhereSql[1]).toContain('"workspace_operations"."heartbeat_run_id"');
    expect(capturedWhereSql[1]).not.toContain('"workspace_operations"."execution_workspace_id"');
    expect(capturedWhereSql[1]).not.toMatch(/\bor\b/i);
    // Query 2: direct index scan on (company_id, execution_workspace_id, started_at) with heartbeat_run_id IS NULL
    expect(capturedWhereSql[2]).toContain('"workspace_operations"."company_id"');
    expect(capturedWhereSql[2]).toContain('"workspace_operations"."execution_workspace_id"');
    expect(capturedWhereSql[2]).toContain("is null");
    expect(capturedWhereSql[2]).not.toMatch(/\bor\b/i);
  });

  it("merges and deterministically sorts run and workspace-null-run operations by startedAt, createdAt, id", async () => {
    const t1 = new Date("2026-01-01T00:00:01.000Z");
    const t2 = new Date("2026-01-01T00:00:02.000Z");
    const t3 = new Date("2026-01-01T00:00:03.000Z");
    const runRows = [
      makeOperationRow({ id: "op-b", heartbeatRunId: "run-1", startedAt: t2, createdAt: t2 }),
      makeOperationRow({ id: "op-d", heartbeatRunId: "run-1", startedAt: t3, createdAt: t3 }),
    ];
    const workspaceRows = [
      makeOperationRow({ id: "op-a", executionWorkspaceId: "workspace-1", startedAt: t1, createdAt: t1 }),
      makeOperationRow({ id: "op-c", executionWorkspaceId: "workspace-1", startedAt: t2, createdAt: t1 }),
      makeOperationRow({ id: "op-aa", executionWorkspaceId: "workspace-1", startedAt: t2, createdAt: t2 }),
    ];
    const { db } = createQueryCaptureDb([runRows, workspaceRows]);
    const svc = workspaceOperationService(db);

    const results = await svc.listForRun("run-1", "workspace-1", "company-1");
    expect(results.map((op) => op.id)).toEqual(["op-a", "op-c", "op-aa", "op-b", "op-d"]);
  });

  it("scopes listForExecutionWorkspace by company_id when provided", async () => {
    const { db, capturedWhereSql } = createQueryCaptureDb();
    const svc = workspaceOperationService(db);

    await svc.listForExecutionWorkspace("workspace-1", "company-1");
    expect(capturedWhereSql).toHaveLength(1);
    expect(capturedWhereSql[0]).toContain('"workspace_operations"."company_id"');
    expect(capturedWhereSql[0]).toContain('"workspace_operations"."execution_workspace_id"');
  });
});
