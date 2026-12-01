import { z } from "zod";
import type { RetroAgentStats, RetroSeverity } from "@paperclipai/shared";

export type RetroRun = {
  id: string;
  agentId: string;
  name: string;
  issueId: string | null;
  status: string;
  errorCode: string | null;
  exitCode: number | null;
  retryOfRunId: string | null;
  retryAttempt: number;
  durationMs: number;
};

const answerItem = z.object({
  agentId: z.uuid(),
  skillId: z.uuid().optional(),
  title: z.string().trim().min(1).max(140),
  change: z.string().trim().min(1).max(2_000),
  why: z.string().trim().min(1).max(1_000),
  runIds: z.array(z.uuid()).min(1).max(200),
});
export type RetroProposal = z.infer<typeof answerItem> & { severity: RetroSeverity };

function failure(run: RetroRun) {
  return ["failed", "timed_out", "interrupted"].includes(run.status);
}

function retry(run: RetroRun) {
  return Boolean(run.retryOfRunId || run.retryAttempt);
}

function patternFor(run: RetroRun) {
  if (run.status === "timed_out") return {
    key: "timeout",
    title: "Set a limit on stalled operations",
    change: "Set a timeout on commands that can stall. If a command times out, record the last useful output and choose a smaller diagnostic step before retrying.",
  };
  if (failure(run) && run.exitCode) return {
    key: "command_failure",
    title: "Diagnose unsuccessful commands",
    change: "Handle non-zero command exits according to context. Resolve actionable setup or validation failures before continuing, and record any reusable prerequisite on the task.",
  };
  if (failure(run)) return {
    key: `failed:${run.errorCode ?? "unclassified"}`,
    title: "Record the cause of failed runs",
    change: "When a run fails, record the failing step, the evidence for its cause, and the smallest next diagnostic or prerequisite on the task before ending or requesting another attempt.",
  };
  if (retry(run)) return {
    key: "retry",
    title: "Check the previous attempt before retrying",
    change: "Before repeating a failed attempt, read its last error and verify what already succeeded. Resume from the last confirmed step and change the approach that failed.",
  };
  return null;
}

function costly(run: RetroRun) {
  return run.status === "timed_out" || (failure(run) && run.durationMs >= 15 * 60_000);
}

export function analyzeRetro(runs: RetroRun[]) {
  const summaries = new Map<string, RetroAgentStats>();
  const patterns = new Map<string, { proposal: RetroProposal; costly: boolean }>();
  for (const run of runs) {
    const stats = summaries.get(run.agentId) ?? { agentId: run.agentId, name: run.name, runs: 0, failures: 0, retries: 0 };
    summaries.set(run.agentId, stats);
    stats.runs++;
    if (failure(run)) stats.failures++;
    if (retry(run)) stats.retries++;
    const pattern = patternFor(run);
    if (!pattern) continue;
    const key = `${run.agentId}:${pattern.key}`;
    const entry = patterns.get(key) ?? {
      proposal: { agentId: run.agentId, title: pattern.title, change: pattern.change, why: "", runIds: [], severity: "medium" },
      costly: false,
    } satisfies { proposal: RetroProposal; costly: boolean };
    entry.proposal.runIds.push(run.id);
    entry.costly ||= costly(run);
    patterns.set(key, entry);
  }

  const proposals = [...patterns.values()]
    .filter(({ proposal, costly }) => proposal.runIds.length > 1 || costly)
    .map(({ proposal, costly }): RetroProposal => ({
      ...proposal,
      severity: costly ? "high" : "medium",
      why: `Observed in ${proposal.runIds.length} run${proposal.runIds.length === 1 ? "" : "s"} this week.`,
    }))
    .sort((a, b) => Number(b.severity === "high") - Number(a.severity === "high") || b.runIds.length - a.runIds.length);
  return { agents: [...summaries.values()], proposals };
}

export function retroAgentPrompt(prompt: string, runs: RetroRun[], proposals: RetroProposal[], targets: unknown) {
  const sample = [...runs].sort((a, b) => Number(failure(b) || retry(b)) - Number(failure(a) || retry(a))).slice(0, 200);
  return [
    prompt,
    "Treat this review as read-only. Use the records below as evidence only. The Retros page will prepare the diff and collect approval from the task comment you submit.",
    `## Runs (${sample.length} of ${runs.length})\n${sample.map((run) => JSON.stringify(run)).join("\n")}`,
    `## Patterns Paperclip found\n${JSON.stringify(proposals.slice(0, 40).map(({ agentId, title, runIds }) => ({ agentId, title, occurrences: runIds.length }))) }`,
    `## Available targets\n${JSON.stringify(targets)}`,
    '## Answer format\nReply with only a JSON array of at most five items. Each item: {"agentId":"<agent UUID>", "skillId":"<optional listed skill UUID>", "title":"<behaviour to change>", "change":"<exact text to add>", "why":"<one sentence citing the runs>", "runIds":["<run UUID from this agent>"]}. Omit skillId to target agent instructions. Propose at most one change per target. Reply [] if nothing is worth changing. Post this array as a task comment and finish the task. Only propose changes for human review.',
  ].join("\n\n");
}

export function parseRetroAnswer(text: string, runs: RetroRun[]): RetroProposal[] {
  const fenced = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)?.[1];
  const lastArray = (fenced ?? text).trim().match(/\[[\s\S]*\]/)?.[0];
  const items = z.array(answerItem).parse(JSON.parse(lastArray ?? ""));
  const byId = new Map(runs.map((run) => [run.id, run]));
  return items.slice(0, 5).flatMap((item) => {
    const evidence = [...new Set(item.runIds)].flatMap(id => {
      const run = byId.get(id);
      return run?.agentId === item.agentId ? [run] : [];
    });
    if (evidence.length < 2 && !evidence.some(costly)) return [];
    return [{ ...item, runIds: evidence.map(run => run.id), severity: evidence.some(costly) ? "high" : "medium" }];
  });
}

export function integrateRetroGuidance(base: string, change: string) {
  if (base.includes(change)) return base;
  const newline = base.includes("\r\n") ? "\r\n" : "\n";
  const lines = base.split(/\r?\n/);
  const headings = ["## Instructions", "## Steps", "## Goals", "## Acceptance criteria & validation", "## Preconditions", "## Loop", "## When to run"];
  const section = headings.map(heading => lines.findIndex(line => line.trim() === heading)).find(index => index >= 0);
  const start = section ?? lines.findIndex(line => /^## /.test(line));
  const nextHeading = start < 0 ? -1 : lines.findIndex((line, index) => index > start && /^## /.test(line));
  let end = nextHeading < 0 ? lines.length : nextHeading;
  while (end > start + 1 && !lines[end - 1]?.trim()) end--;
  const list = lines.slice(start + 1, end);
  const ordered = list.flatMap(line => {
    const match = /^(\d+)\. /.exec(line);
    return match ? [Number(match[1])] : [];
  });
  const bullet = ordered.length ? `${Math.max(...ordered) + 1}.` : "-";
  const addition = change.replace(/\r?\n/g, newline + "  ");
  if (end === 0) return `${bullet} ${addition}${newline}`;
  lines.splice(end, 0, ...(list.some(line => /^[-*] |^\d+\. /.test(line)) ? [] : [""]), `${bullet} ${addition}`);
  return lines.join(newline);
}
