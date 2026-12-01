// Regression gate: decides whether a change to an agent's instructions, a
// skill, or a model setting may go live, by replaying saved cases against the
// current version (baseline) and the proposed one (candidate).
//
// Pure: no I/O. Each case's output is graded with deterministic checks the
// server can repeat; nothing here asks a model whether an answer is good.

export type Expectation =
  | { kind: "contains"; text: string; caseSensitive?: boolean }
  | { kind: "not_contains"; text: string; caseSensitive?: boolean }
  | { kind: "matches"; pattern: string; flags?: string }
  | { kind: "max_chars"; chars: number }
  | { kind: "min_chars"; chars: number };

export type ChangeSubject =
  | { kind: "agent_instructions"; agentId: string }
  | { kind: "skill"; skillId: string }
  | { kind: "model_setting"; agentId: string };

export interface RegressionCase {
  id: string;
  name: string;
  /** A case that has flipped before without any change is reported, never blocking. */
  flaky?: boolean;
  expectations: Expectation[];
}

export interface CaseRun {
  caseId: string;
  /** null when the run itself failed (timed out, errored) and produced nothing. */
  output: string | null;
}

export interface CaseGrade {
  caseId: string;
  passed: boolean;
  failures: string[];
}

export interface GatePolicy {
  /** Fewer cases than this and the gate cannot vouch for the change. */
  minCases: number;
  /** Largest pass-rate drop (0..1) tolerated across non-flaky cases. */
  maxPassRateDrop: number;
}

export const DEFAULT_GATE_POLICY: GatePolicy = { minCases: 3, maxPassRateDrop: 0 };

export type GateDecision = "pass" | "block" | "insufficient";

export interface GateVerdict {
  decision: GateDecision;
  reason: string;
  baselinePassRate: number;
  candidatePassRate: number;
  regressions: string[];
  improvements: string[];
  flakyFlips: string[];
  candidateGrades: CaseGrade[];
}

const MAX_PATTERN_LENGTH = 500;

export function validateExpectation(expectation: Expectation): string | null {
  switch (expectation.kind) {
    case "contains":
    case "not_contains":
      return expectation.text.length === 0 ? "text must not be empty" : null;
    case "matches":
      if (expectation.pattern.length === 0 || expectation.pattern.length > MAX_PATTERN_LENGTH) return "pattern must be 1-500 characters";
      if (expectation.flags && !/^[imsu]*$/.test(expectation.flags)) return "flags may only use i, m, s and u";
      try { new RegExp(expectation.pattern, expectation.flags); } catch { return "pattern is not a valid regular expression"; }
      return null;
    case "max_chars":
    case "min_chars":
      return Number.isInteger(expectation.chars) && expectation.chars >= 0 ? null : "chars must be a whole number";
  }
}

function includes(haystack: string, needle: string, caseSensitive: boolean | undefined): boolean {
  return caseSensitive ? haystack.includes(needle) : haystack.toLowerCase().includes(needle.toLowerCase());
}

export function gradeOutput(caseId: string, output: string | null, expectations: Expectation[]): CaseGrade {
  if (output === null) return { caseId, passed: false, failures: ["the run produced no output"] };
  const failures: string[] = [];
  for (const expectation of expectations) {
    switch (expectation.kind) {
      case "contains":
        if (!includes(output, expectation.text, expectation.caseSensitive)) failures.push(`missing "${expectation.text}"`);
        break;
      case "not_contains":
        if (includes(output, expectation.text, expectation.caseSensitive)) failures.push(`contains "${expectation.text}"`);
        break;
      case "matches": {
        const invalid = validateExpectation(expectation);
        if (invalid) { failures.push(`bad check: ${invalid}`); break; }
        if (!new RegExp(expectation.pattern, expectation.flags).test(output)) failures.push(`does not match /${expectation.pattern}/`);
        break;
      }
      case "max_chars":
        if (output.length > expectation.chars) failures.push(`longer than ${expectation.chars} characters`);
        break;
      case "min_chars":
        if (output.length < expectation.chars) failures.push(`shorter than ${expectation.chars} characters`);
        break;
    }
  }
  return { caseId, passed: failures.length === 0, failures };
}

function passRate(grades: CaseGrade[]): number {
  return grades.length === 0 ? 0 : grades.filter(grade => grade.passed).length / grades.length;
}

export function decideGate(
  cases: RegressionCase[],
  baselineRuns: CaseRun[],
  candidateRuns: CaseRun[],
  policy: GatePolicy = DEFAULT_GATE_POLICY,
): GateVerdict {
  const baselineById = new Map(baselineRuns.map(run => [run.caseId, run]));
  const candidateById = new Map(candidateRuns.map(run => [run.caseId, run]));
  const paired = cases.filter(item => baselineById.has(item.id) && candidateById.has(item.id));
  const baselineGrades = paired.map(item => gradeOutput(item.id, baselineById.get(item.id)!.output, item.expectations));
  const candidateGrades = paired.map(item => gradeOutput(item.id, candidateById.get(item.id)!.output, item.expectations));
  const flakyIds = new Set(paired.filter(item => item.flaky).map(item => item.id));
  const regressions: string[] = [];
  const improvements: string[] = [];
  const flakyFlips: string[] = [];
  paired.forEach((item, index) => {
    const before = baselineGrades[index]!.passed;
    const after = candidateGrades[index]!.passed;
    if (before === after) return;
    if (flakyIds.has(item.id)) flakyFlips.push(item.id);
    else if (before) regressions.push(item.id);
    else improvements.push(item.id);
  });
  const steadyBaseline = baselineGrades.filter(grade => !flakyIds.has(grade.caseId));
  const steadyCandidate = candidateGrades.filter(grade => !flakyIds.has(grade.caseId));
  const baselinePassRate = passRate(steadyBaseline);
  const candidatePassRate = passRate(steadyCandidate);
  const base = { baselinePassRate, candidatePassRate, regressions, improvements, flakyFlips, candidateGrades };
  if (steadyCandidate.length < policy.minCases) {
    return { ...base, decision: "insufficient", reason: `only ${steadyCandidate.length} of the ${policy.minCases} steady cases needed ran on both versions` };
  }
  if (regressions.length > 0) {
    return { ...base, decision: "block", reason: `${regressions.length} case(s) passed before and fail with the change` };
  }
  if (baselinePassRate - candidatePassRate > policy.maxPassRateDrop) {
    return { ...base, decision: "block", reason: "the pass rate dropped" };
  }
  return { ...base, decision: "pass", reason: improvements.length > 0 ? `no regressions, ${improvements.length} case(s) improved` : "no regressions" };
}

// After-check: the replay gate guards before a change ships; settled outcome
// bets (the outcome-bet skill) say whether it helped once it did. This
// compares the hit rate of the bets settled after the change with the same
// number settled before it, for one subject.

export type BetStatus = "hit" | "partial" | "miss" | "unknown" | "void" | "open";

export interface SettledBet {
  settledOn: Date;
  status: BetStatus;
}

export interface AfterCheck {
  verdict: "better" | "worse" | "same" | "too_early";
  before: { count: number; hitRate: number };
  after: { count: number; hitRate: number };
}

function hitScore(status: BetStatus): number | null {
  if (status === "hit") return 1;
  if (status === "partial") return 0.5;
  if (status === "miss") return 0;
  return null;
}

export function afterCheck(bets: SettledBet[], changedAt: Date, window = 10, margin = 0.1): AfterCheck {
  const scored = bets
    .map(bet => ({ at: bet.settledOn.getTime(), score: hitScore(bet.status) }))
    .filter((bet): bet is { at: number; score: number } => bet.score !== null)
    .sort((a, b) => a.at - b.at);
  const before = scored.filter(bet => bet.at < changedAt.getTime()).slice(-window);
  const after = scored.filter(bet => bet.at >= changedAt.getTime()).slice(0, window);
  const rate = (items: Array<{ score: number }>) => items.length === 0 ? 0 : items.reduce((sum, item) => sum + item.score, 0) / items.length;
  const result = { before: { count: before.length, hitRate: rate(before) }, after: { count: after.length, hitRate: rate(after) } };
  if (before.length < window || after.length < window) return { verdict: "too_early", ...result };
  const delta = result.after.hitRate - result.before.hitRate;
  return { verdict: delta > margin ? "better" : delta < -margin ? "worse" : "same", ...result };
}
