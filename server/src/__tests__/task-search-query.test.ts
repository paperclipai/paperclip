import { describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { COMPANY_SEARCH_MAX_TOKENS } from "@paperclipai/shared";
import { parseTaskSearch, taskSearchCtes, taskSearchDirectScoreExpr } from "../services/task-search.js";

const dialect = new PgDialect();

describe("task search query intent", () => {
  it("keeps negation, short domain terms and quoted filler", () => {
    expect(parseTaskSearch('the API is not "in the UI"').tokens).toEqual(["api", "is", "not", "in the ui"]);
    expect(parseTaskSearch("the and").tokens).toEqual(["the", "and"]);
  });

  it("retains the strictest intent for repeated terms", () => {
    expect(parseTaskSearch('callback "callback"').terms).toEqual([{ text: "callback", quoted: true }]);
  });

  it("keeps the typed casing of non-ASCII terms for C-locale ILIKE", () => {
    const search = parseTaskSearch("Баг:");
    expect(search.tokens).toEqual(["баг:"]);
    expect(search.caseVariantPatterns[0]).toContain("%Баг:%");
    expect(search.caseVariantPatterns[0]).toContain("%баг:%");
    const repeated = parseTaskSearch("Баг: баг:");
    expect(repeated.tokens).toEqual(["баг:"]);
    expect(repeated.caseVariantPatterns[0]).toContain("%Баг:%");
    expect(repeated.caseVariantPatterns[0]).toContain("%баг:%");
    const short = parseTaskSearch("баг");
    expect(short.tokens).toEqual(["баг"]);
    expect(short.caseVariants[0]).toEqual(expect.arrayContaining(["баг", "Баг"]));
  });

  it("normalizes task identifiers without guessing their numbers", () => {
    for (const q of ["PAP-42", "pap42", "PAP 42"]) expect(parseTaskSearch(q).identifierQuery).toBe("pap-42");
    expect(parseTaskSearch("T123-42").identifierQuery).toBe("t123-42");
    expect(parseTaskSearch("PAP-420").identifierQuery).toBe("pap-420");
  });

  it("keeps maximum search score bonuses strictly below the 1000-point disjoint band width", () => {
    // Tiered short-circuiting in `selectSearchCandidatePage` relies on
    // `wordCoverage * 10 + titleStarts(30) + activeStatus(10) < 1000`.
    const maxBonus = COMPANY_SEARCH_MAX_TOKENS * 10 + 30 + 10;
    expect(maxBonus).toBeLessThan(1000);
  });

  it("omits display_status subplans and description field-flag scans by default in taskSearchCtes", () => {
    const search = parseTaskSearch("slack");
    const defaultSql = dialect.sqlToQuery(taskSearchCtes("company-1", search)).sql;
    expect(defaultSql).not.toContain("heartbeat_runs");
    expect(defaultSql).not.toContain("issue_recovery_actions");
    const literalStart = defaultSql.indexOf("literal_matches AS MATERIALIZED");
    const fuzzyStart = defaultSql.indexOf("fuzzy_candidates AS MATERIALIZED");
    const literalSection = defaultSql.slice(literalStart, fuzzyStart);
    expect(literalSection).not.toContain("issues.description ILIKE");
    expect(literalSection).toMatch(/issues\.title ILIKE \$\d+ AND issues\.title ~\* \$\d+/);
    const fuzzySection = defaultSql.slice(fuzzyStart);
    expect(fuzzySection).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM literal_matches literal\s*\)/);

    const withDisplayStatus = dialect.sqlToQuery(
      taskSearchCtes("company-1", search, true, undefined, undefined, { includeDisplayStatus: true }),
    ).sql;
    expect(withDisplayStatus).toContain("heartbeat_runs");
  });

  it("skips fuzzy_candidates CTE when fuzzy matching is disallowed and guards direct score word regex", () => {
    const quotedSql = dialect.sqlToQuery(taskSearchCtes("company-1", parseTaskSearch('"slack"'))).sql;
    expect(quotedSql).not.toContain("fuzzy_candidates");
    expect(quotedSql).not.toContain("literal_matches");
    expect(quotedSql).toContain("matched AS MATERIALIZED");

    const identSql = dialect.sqlToQuery(taskSearchCtes("company-1", parseTaskSearch("ACME-42"))).sql;
    expect(identSql).not.toContain("fuzzy_candidates");

    const directScoreSql = dialect.sqlToQuery(
      sql`SELECT ${taskSearchDirectScoreExpr(parseTaskSearch("deadlock"), "issue")}`,
    ).sql;
    expect(directScoreSql).toMatch(/issues\.title ILIKE \$\d+ AND issues\.title ~\* \$\d+/);
  });
});
