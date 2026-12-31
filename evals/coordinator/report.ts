import { CRITERIA, type Verdict, type compare } from "./judge.js";
import { percentile, type Metrics } from "./metrics.js";
import type { Check, Trace } from "./types.js";

export interface Result { trace: Trace; metrics: Metrics; checks: Check[]; verdict: Verdict | null; error?: string }
export interface Failure { scenario: string; error: string }
export interface ResultFile { label: string; agent: string; model: string | null; commit: string; createdAt: string; results: Result[]; failures: Failure[] }
export type Comparison = Awaited<ReturnType<typeof compare>> & { scenario: string };

const seconds = (value: number | null) => value === null ? "n/a" : `${(value / 1000).toFixed(1)} s`;
const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const median = (values: (number | null)[]) => percentile(values.filter((value): value is number => value !== null), 0.5);
const sum = (file: ResultFile, pick: (metrics: Metrics) => number) => file.results.reduce((total, result) => total + pick(result.metrics), 0);
const ratio = (part: number, whole: number) => `${part} of ${whole}`;

export function summaryRows(file: ResultFile): [string, string][] {
  const checks = file.results.flatMap(result => result.checks);
  const verdicts = file.results.flatMap(result => result.verdict ? [result.verdict] : []);
  return [
    ["Conversations finished / broken off", `${file.results.length} / ${file.failures.length}`],
    ["Conversations with every check passed", ratio(file.results.filter(result => result.checks.every(check => check.passed)).length, file.results.length + file.failures.length)],
    ["Checks passed", ratio(checks.filter(check => check.passed).length, checks.length)],
    ["Task outcomes nobody reported in time", ratio(sum(file, metrics => metrics.silentOutcomes), sum(file, metrics => metrics.outcomes))],
    ["Messages without a visible sign in time", String(sum(file, metrics => metrics.unansweredMessages))],
    ["First sign from the agent, median", seconds(median(file.results.map(result => result.metrics.firstSignMedianMs)))],
    ["Longest time the chat was busy, median", seconds(median(file.results.map(result => result.metrics.longestChatTurnMs)))],
    ["Report after a task finished, median", seconds(median(file.results.map(result => result.metrics.reportLagMedianMs)))],
    ["Needless approval cards", String(sum(file, metrics => metrics.needlessCards))],
    ["Repeated reports", String(sum(file, metrics => metrics.repeatedReports))],
    ["Words per chat message, median", String(median(file.results.map(result => result.metrics.wordsPerMessage)) ?? "n/a")],
    ...CRITERIA.map((name): [string, string] => [`Judge, ${name} (1 to 5)`, mean(verdicts.map(verdict => verdict.scores[name]))?.toFixed(2) ?? "n/a"]),
  ];
}

export function render(files: ResultFile[], comparisons: Comparison[] = []): string {
  const names = files.map(file => `${file.label} (${file.agent})`);
  const rows = files.map(summaryRows);
  const lines = ["# Coordinator chat evals", "", ...files.map(file => `- ${file.label}: ${file.agent}, model ${file.model ?? "default"}, commit ${file.commit}, ${file.createdAt}`), "",
    `| Measure | ${names.join(" | ")} |`, `| --- | ${names.map(() => "---").join(" | ")} |`,
    ...rows[0]!.map(([title], index) => `| ${title} | ${rows.map(row => row[index]![1]).join(" | ")} |`)];
  if (comparisons.length) {
    const count = (winner: Comparison["winner"]) => comparisons.filter(entry => entry.winner === winner).length;
    lines.push("", "## Blind comparison", "", `${files[1]!.label} better: ${count("after")}, ${files[0]!.label} better: ${count("before")}, tie: ${count("tie")}`, "",
      ...comparisons.map(entry => `- ${entry.scenario}: ${entry.winner === "tie" ? "tie" : files[entry.winner === "after" ? 1 : 0]!.label}${entry.agreed || entry.winner === "tie" ? "" : " (one of two orders)"}. ${entry.reasons[0]}`));
  }
  for (const file of files) {
    lines.push("", `## ${file.label} (${file.agent})`);
    for (const failure of file.failures) lines.push("", `### ${failure.scenario}: broken off`, "", failure.error);
    for (const { trace, checks, verdict, error } of file.results) {
      const failed = checks.filter(check => !check.passed);
      lines.push("", `### ${trace.scenario}: ${failed.length ? `${failed.length} of ${checks.length} checks failed` : "passed"}`, "",
        ...failed.map(check => `- ✗ ${check.id}: ${check.detail}`),
        ...(verdict ? [`- Judge: ${CRITERIA.map(name => `${name} ${verdict.scores[name]}`).join(", ")}. ${verdict.summary}`, `- Worst moment: ${verdict.worst_moment}`] : []),
        ...(error ? [`- Not judged: ${error}`] : []));
    }
  }
  return `${lines.join("\n")}\n`;
}
