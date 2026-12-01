import { describe, expect, it } from "vitest";
import { afterCheck, decideGate, gradeOutput, validateExpectation, type RegressionCase } from "./gate.js";

const cases: RegressionCase[] = [
  { id: "a", name: "names the owner", expectations: [{ kind: "contains", text: "owner:" }] },
  { id: "b", name: "no secrets", expectations: [{ kind: "not_contains", text: "sk-" }] },
  { id: "c", name: "short reply", expectations: [{ kind: "max_chars", chars: 40 }] },
  { id: "d", name: "flaky date", flaky: true, expectations: [{ kind: "matches", pattern: "\\d{4}-\\d{2}-\\d{2}" }] },
];

describe("gradeOutput", () => {
  it("fails a run that produced nothing", () => {
    expect(gradeOutput("a", null, cases[0]!.expectations)).toEqual({ caseId: "a", passed: false, failures: ["the run produced no output"] });
  });

  it("checks every expectation and names each failure", () => {
    const grade = gradeOutput("x", "Owner: Sam, key sk-123", [
      { kind: "contains", text: "owner:" },
      { kind: "contains", text: "Owner:", caseSensitive: true },
      { kind: "not_contains", text: "SK-" },
      { kind: "min_chars", chars: 100 },
    ]);
    expect(grade.passed).toBe(false);
    expect(grade.failures).toEqual(['contains "SK-"', "shorter than 100 characters"]);
  });

  it("treats an invalid pattern as a failed check, not a crash", () => {
    expect(gradeOutput("x", "abc", [{ kind: "matches", pattern: "(" }]).failures).toEqual(["bad check: pattern is not a valid regular expression"]);
  });
});

describe("validateExpectation", () => {
  it("rejects empty text, bad flags and huge patterns", () => {
    expect(validateExpectation({ kind: "contains", text: "" })).toBe("text must not be empty");
    expect(validateExpectation({ kind: "matches", pattern: "a", flags: "g" })).toBe("flags may only use i, m, s and u");
    expect(validateExpectation({ kind: "matches", pattern: "a".repeat(501) })).toBe("pattern must be 1-500 characters");
    expect(validateExpectation({ kind: "max_chars", chars: 1.5 })).toBe("chars must be a whole number");
    expect(validateExpectation({ kind: "matches", pattern: "^ok$", flags: "im" })).toBeNull();
  });
});

describe("decideGate", () => {
  const baseline = [
    { caseId: "a", output: "owner: Sam" },
    { caseId: "b", output: "fine" },
    { caseId: "c", output: "short" },
    { caseId: "d", output: "2026-12-01" },
  ];

  it("passes when nothing that passed before fails now", () => {
    const verdict = decideGate(cases, baseline, [...baseline.slice(0, 3), { caseId: "d", output: "tomorrow" }]);
    expect(verdict.decision).toBe("pass");
    expect(verdict.flakyFlips).toEqual(["d"]);
    expect(verdict.regressions).toEqual([]);
  });

  it("blocks a change that breaks a case that used to pass", () => {
    const verdict = decideGate(cases, baseline, [{ caseId: "a", output: "Sam" }, ...baseline.slice(1)]);
    expect(verdict.decision).toBe("block");
    expect(verdict.regressions).toEqual(["a"]);
    expect(verdict.candidateGrades.find(grade => grade.caseId === "a")?.failures).toEqual(['missing "owner:"']);
  });

  it("blocks when the candidate run fails outright", () => {
    expect(decideGate(cases, baseline, [{ caseId: "a", output: null }, ...baseline.slice(1)]).decision).toBe("block");
  });

  it("reports improvements", () => {
    const worse = [{ caseId: "a", output: "Sam" }, ...baseline.slice(1)];
    const verdict = decideGate(cases, worse, baseline);
    expect(verdict.decision).toBe("pass");
    expect(verdict.improvements).toEqual(["a"]);
    expect(verdict.reason).toBe("no regressions, 1 case(s) improved");
  });

  it("cannot vouch for a change with too few steady cases on both sides", () => {
    const verdict = decideGate(cases, baseline.slice(0, 2), baseline);
    expect(verdict.decision).toBe("insufficient");
  });
});

describe("afterCheck", () => {
  const changedAt = new Date("2026-12-10T00:00:00Z");
  const day = (n: number) => new Date(Date.UTC(2026, 11, n));
  const bets = (from: number, statuses: string[]) => statuses.map((status, i) => ({ settledOn: day(from + i), status: status as never }));

  it("waits for enough settled bets on both sides", () => {
    expect(afterCheck(bets(1, ["hit", "miss"]), changedAt, 2).verdict).toBe("too_early");
  });

  it("compares the hit rate after the change with the same number before it, ignoring unknown and void", () => {
    const history = [...bets(1, ["miss", "miss", "unknown", "hit"]), ...bets(11, ["hit", "void", "hit", "partial"])];
    const result = afterCheck(history, changedAt, 3);
    expect(result.before).toEqual({ count: 3, hitRate: 1 / 3 });
    expect(result.after).toEqual({ count: 3, hitRate: 2.5 / 3 });
    expect(result.verdict).toBe("better");
  });

  it("calls a small difference the same", () => {
    const history = [...bets(1, ["hit", "miss"]), ...bets(11, ["miss", "hit"])];
    expect(afterCheck(history, changedAt, 2).verdict).toBe("same");
  });
});
