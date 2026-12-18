import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { buildMatchedRunsForIssuesSubquery } from "../services/activity-issue-queries.js";

const dialect = new PgDialect();

const COMPANY_ID = "10000000-0000-4000-8000-000000000001";
const ISSUE_ID_A = "20000000-0000-4000-8000-000000000001";
const ISSUE_ID_B = "20000000-0000-4000-8000-000000000002";
const RUN_ID_1 = "30000000-0000-4000-8000-000000000001";
const RUN_ID_2 = "30000000-0000-4000-8000-000000000002";

describe("buildMatchedRunsForIssuesSubquery selectedRunIds pushdown", () => {
  it("anchors directly on heartbeat_runs PK with EXISTS activity_log fallback for single-issue selectedRunIds reads", () => {
    const query = dialect.sqlToQuery(
      buildMatchedRunsForIssuesSubquery({
        companyId: COMPANY_ID,
        validIssueIds: [ISSUE_ID_A],
        selectedRunIds: [RUN_ID_1, RUN_ID_2, RUN_ID_1],
      }),
    );

    expect(query.sql).not.toMatch(/\bunion\b/i);
    expect(query.sql).not.toMatch(/select distinct al\.run_id/i);
    expect(query.sql).toMatch(/hr2\.id\s*=\s*any\(\$\d+::uuid\[\]\)/i);
    expect(query.sql).toMatch(/exists\s*\(\s*select 1\s+from "activity_log" al[\s\S]*?al\.run_id\s*=\s*hr2\.id/i);
    expect(query.params).toContainEqual([RUN_ID_1, RUN_ID_2]);
  });

  it("anchors directly on heartbeat_runs PK with EXISTS activity_log fallback for multi-issue selectedRunIds reads", () => {
    const query = dialect.sqlToQuery(
      buildMatchedRunsForIssuesSubquery({
        companyId: COMPANY_ID,
        validIssueIds: [ISSUE_ID_A, ISSUE_ID_B],
        selectedRunIds: [RUN_ID_1],
      }),
    );

    expect(query.sql).not.toMatch(/\bunion\b/i);
    expect(query.sql).toMatch(/hr2\.id\s*=\s*any\(\$\d+::uuid\[\]\)/i);
    expect(query.sql).toMatch(/exists\s*\(\s*select 1\s+from "activity_log" al[\s\S]*?al\.run_id\s*=\s*hr2\.id/i);
    expect(query.params).toContainEqual([RUN_ID_1]);
  });

  it("omits selectedRunIds filters when no runIds are provided", () => {
    const query = dialect.sqlToQuery(
      buildMatchedRunsForIssuesSubquery({
        companyId: COMPANY_ID,
        validIssueIds: [ISSUE_ID_A],
      }),
    );

    expect(query.sql).not.toMatch(/al\.run_id\s*=\s*any/i);
    expect(query.sql).not.toMatch(/hr2\.id\s*=\s*any/i);
  });

  it("bounds the activity_log arm with index-ordered LIMIT and direct-run created_at cutoff when limitPerIssue is set", () => {
    for (const validIssueIds of [[ISSUE_ID_A], [ISSUE_ID_A, ISSUE_ID_B]]) {
      const query = dialect.sqlToQuery(
        buildMatchedRunsForIssuesSubquery({
          companyId: COMPANY_ID,
          validIssueIds,
          limitPerIssue: 2,
        }),
      );

      expect(query.sql).toMatch(/with\s+direct_runs\s+as\s*\(/i);
      expect(query.sql).toMatch(/direct_bounds\s+as\s*\(/i);
      expect(query.sql).toMatch(/recent_activity_rows\s+as\s*\(/i);
      expect(query.sql).toMatch(/order\s+by\s+al\.created_at\s+desc\s+limit\s+100/i);
      expect(query.sql).toMatch(/al\.created_at\s*>=\s*db\.min_created_at/i);
    }
  });
});
