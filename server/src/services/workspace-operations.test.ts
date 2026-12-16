import { drizzle } from "drizzle-orm/postgres-js";
import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { workspaceOperationService } from "./workspace-operations.js";

function createSqlCaptureDb() {
  const capturedSql: string[] = [];
  const fakeClient = {
    unsafe: (query: string) => {
      capturedSql.push(query);
      const result = Promise.resolve([]);
      return Object.assign(result, {
        values: () => Promise.resolve([]),
      });
    },
    options: { parsers: {}, serializers: {} },
  };

  const db = drizzle(fakeClient as never) as unknown as Db;
  return { db, capturedSql };
}

describe("workspaceOperationService company-scoped index predicates", () => {
  it("scopes listForRun by company_id and emits UNION ALL without OR when executionWorkspaceId is provided", async () => {
    const { db, capturedSql } = createSqlCaptureDb();
    const svc = workspaceOperationService(db);

    await svc.listForRun("run-1", null, "company-1");
    expect(capturedSql).toHaveLength(1);
    expect(capturedSql[0]).toContain('"workspace_operations"."company_id"');
    expect(capturedSql[0]).toContain('"workspace_operations"."heartbeat_run_id"');
    expect(capturedSql[0]).not.toMatch(/\bor\b/i);
    expect(capturedSql[0]).not.toMatch(/\bunion all\b/i);

    await svc.listForRun("run-1", "workspace-1", "company-1");
    expect(capturedSql).toHaveLength(2);
    const unionSql = capturedSql[1]!;
    expect(unionSql).toMatch(/\bunion all\b/i);
    expect(unionSql).not.toMatch(/\bor\b/i);
    const [runBranch, workspaceBranch] = unionSql.split(/union all/i);
    expect(runBranch).toContain('"workspace_operations"."company_id"');
    expect(runBranch).toContain('"workspace_operations"."heartbeat_run_id"');
    expect(runBranch).not.toContain('"workspace_operations"."execution_workspace_id"');
    expect(workspaceBranch).toContain('"workspace_operations"."company_id"');
    expect(workspaceBranch).toContain('"workspace_operations"."execution_workspace_id"');
    expect(workspaceBranch).toContain('"workspace_operations"."heartbeat_run_id" is null');
    expect(unionSql).toMatch(/order by "started_at" asc, "created_at" asc, "id" asc/i);
  });

  it("scopes listForExecutionWorkspace by company_id when provided", async () => {
    const { db, capturedSql } = createSqlCaptureDb();
    const svc = workspaceOperationService(db);

    await svc.listForExecutionWorkspace("workspace-1", "company-1");
    expect(capturedSql).toHaveLength(1);
    expect(capturedSql[0]).toContain('"workspace_operations"."company_id"');
    expect(capturedSql[0]).toContain('"workspace_operations"."execution_workspace_id"');
  });
});
