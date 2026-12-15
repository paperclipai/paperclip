import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { settledAgentWorkCondition } from "./agent-status.js";

const dialect = new PgDialect();
const now = new Date("2026-01-01T00:00:00Z");
const runId = "3f6c1d0e-8a2b-4c5d-9e7f-0a1b2c3d4e5f";

function render(ids: string[]) {
  return dialect.sqlToQuery(settledAgentWorkCondition(new Set(ids), now));
}

describe("settledAgentWorkCondition", () => {
  it("leaves non-UUID probe ids out of the uuid cast", () => {
    const { sql, params } = render(["ai-auth-check-1700000000000", runId, "grok-envtest-1"]);
    expect(params).toContain(runId);
    expect(params).not.toContain("ai-auth-check-1700000000000");
    expect(params).not.toContain("grok-envtest-1");
    expect(sql.match(/::uuid/g)).toHaveLength(1);
  });

  it("adds no live-run clause when only probe ids are live", () => {
    const { sql, params } = render(["ai-auth-check-1700000000000"]);
    expect(sql).not.toContain("::uuid");
    expect(params).not.toContain("ai-auth-check-1700000000000");
  });
});
