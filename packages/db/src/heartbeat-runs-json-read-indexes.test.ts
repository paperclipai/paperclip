import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { heartbeatRuns } from "./schema/heartbeat_runs.js";

const dialect = new PgDialect();
const indexes = getTableConfig(heartbeatRuns).indexes;

function indexNamed(name: string) {
  const index = indexes.find((candidate) => candidate.config.name === name);
  expect(index).toBeDefined();
  return index!;
}

function whereSql(name: string): string {
  const where = indexNamed(name).config.where;
  expect(where).toBeDefined();
  return dialect.sqlToQuery(where!).sql.replace(/\s+/g, " ");
}

describe("heartbeat run JSON read indexes", () => {
  it("keys the budget read of unfinished runs by company with the predicate of that read", () => {
    const index = indexNamed("heartbeat_runs_budget_unfinished_idx");
    expect(index.config.concurrently).toBe(true);
    expect(index.config.columns.map((column) => (column as { name: string }).name)).toEqual(["company_id"]);
    const where = whereSql("heartbeat_runs_budget_unfinished_idx");
    expect(where).toContain(`"heartbeat_runs"."cost_accounting_pending" or`);
    expect(where).toContain(`coalesce("heartbeat_runs"."usage_json"->>'accountingLateReceiptPending', 'false') = 'true'`);
  });

  it("keys the tree hold resume read by status and resume state, only for runs that have a state", () => {
    const index = indexNamed("heartbeat_runs_tree_hold_resume_state_idx");
    expect(index.config.concurrently).toBe(true);
    expect(index.config.columns).toHaveLength(2);
    expect(whereSql("heartbeat_runs_tree_hold_resume_state_idx")).toContain(`->'treeHoldResume'->>'state') is not null`);
  });
});
