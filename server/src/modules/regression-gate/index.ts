/**
 * Regression gate: replay a fixed set of cases before a change to agent
 * instructions, a skill or a model setting ships, and block it when a case that
 * passed before now fails. After it ships, settled outcome bets give the
 * after-check (hit rate of the next settled bets against the ones before).
 */
export {
  DEFAULT_GATE_POLICY,
  afterCheck,
  decideGate,
  gradeOutput,
  validateExpectation,
} from "./domain/gate.js";
export type {
  CaseGrade,
  CaseRun,
  AfterCheck,
  BetStatus,
  ChangeSubject,
  Expectation,
  GateDecision,
  GatePolicy,
  GateVerdict,
  RegressionCase,
  SettledBet,
} from "./domain/gate.js";
