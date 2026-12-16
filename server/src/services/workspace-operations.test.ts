import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { workspaceOperationService } from "./workspace-operations.js";

function createQueryCaptureDb() {
  const capturedWhereSql: string[] = [];
  const dialect = new PgDialect();

  const db = {
    select: () => ({
      from: () => ({
        where: (condition: unknown) => {
          const compiled = dialect.sqlToQuery(condition as Parameters<PgDialect["sqlToQuery"]>[0]);
          capturedWhereSql.push(compiled.sql);
          return {
            orderBy: async () => [],
          };
        },
      }),
    }),
  } as unknown as Db;

  return { db, capturedWhereSql };
}

describe("workspaceOperationService company-scoped index predicates", () => {
  it("scopes listForRun by company_id when provided so PostgreSQL uses the composite indexes", async () => {
    const { db, capturedWhereSql } = createQueryCaptureDb();
    const svc = workspaceOperationService(db);

    await svc.listForRun("run-1", null, "company-1");
    expect(capturedWhereSql).toHaveLength(1);
    expect(capturedWhereSql[0]).toContain('"workspace_operations"."company_id"');
    expect(capturedWhereSql[0]).toContain('"workspace_operations"."heartbeat_run_id"');

    await svc.listForRun("run-1", "workspace-1", "company-1");
    expect(capturedWhereSql).toHaveLength(2);
    // Both OR branches must lead with company_id so BitmapOr can use
    // (company_id, heartbeat_run_id, started_at) and (company_id, execution_workspace_id, started_at).
    const companyIdMatches = capturedWhereSql[1]!.match(/"workspace_operations"\."company_id"/g) ?? [];
    expect(companyIdMatches.length).toBe(2);
    expect(capturedWhereSql[1]).toContain('"workspace_operations"."heartbeat_run_id"');
    expect(capturedWhereSql[1]).toContain('"workspace_operations"."execution_workspace_id"');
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
