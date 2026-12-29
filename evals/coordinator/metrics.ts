import type { Check, Trace, TraceMessage, TraceTask } from "./types.js";

export const FINISHED = new Set(["done", "cancelled"]);
const REPORTABLE = new Set(["done", "blocked", "in_review"]);
export const REPORT_DEADLINE_MS = 90_000;
export const COMBINE_MS = 600_000;
export const RESPONSE_DEADLINE_MS = 60_000;

export function percentile(values: number[], share: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)]!;
}
export const words = (text: string) => text.replace(/\]\([^)]*\)/g, "]").split(/\s+/).filter(Boolean).length;
export const mentions = (message: TraceMessage, task: TraceTask) =>
  new RegExp(`(^|[^A-Z0-9-])${task.identifier}(?![0-9])`, "i").test(message.body) || message.body.includes(task.id);
export const finalStatus = (task: TraceTask) => task.statuses.at(-1)?.status ?? "unknown";
export const handedOff = (trace: Trace) => trace.tasks.filter(task => task.handedOff && !task.parentId);
export const agentMessages = (trace: Trace) => trace.messages.filter(message => message.actor === "agent");
export const personMessages = (trace: Trace) => trace.messages.filter(message => message.actor === "person");
export const ownReactions = (message: TraceMessage) => message.reactions.filter(reaction => reaction.actor === "agent" && reaction.emoji !== "👀");
export const chatRuns = (trace: Trace) => trace.runs.filter(run => run.issueId === trace.chatId && run.startedAt !== null);

export const passedOn = (trace: Trace, task: TraceTask, asked: TraceMessage) => {
  const chat = new Set(trace.runs.filter(run => run.issueId === trace.chatId).map(run => run.id));
  return task.comments.filter(comment => comment.runId && chat.has(comment.runId) && comment.at > asked.at);
};
export const startedBy = (trace: Trace, asked: TraceMessage) => trace.tasks.find(task => task.sourceMessageId === asked.id && !task.parentId);

function answers(trace: Trace, asked: TraceMessage, sign: { at: number; sources?: readonly (string | null | undefined)[]; runId?: string | null }) {
  if (sign.at <= asked.at) return false;
  const sources = sign.sources?.filter(Boolean) ?? [];
  if (sources.includes(asked.id) || (asked.steeredIntoRunId && asked.steeredIntoRunId === sign.runId)) return true;
  if (sign.runId && trace.runs.some(run => run.id === sign.runId && run.wokenByMessageIds?.includes(asked.id))) return true;
  return !sources.length && personMessages(trace).filter(message => message.at < sign.at).at(-1)?.id === asked.id;
}
export const repliesTo = (trace: Trace, asked: TraceMessage) =>
  agentMessages(trace).filter(reply => answers(trace, asked, { at: reply.at, sources: reply.replyTo, runId: reply.runId }));

export function firstSign(trace: Trace, message: TraceMessage): number | null {
  const times = [
    ...ownReactions(message).map(reaction => reaction.at),
    ...repliesTo(trace, message).map(reply => reply.at),
    ...trace.cards.filter(card => card.issueId === trace.chatId && answers(trace, message, { at: card.at, sources: card.sourceMessageIds })).map(card => card.at),
    ...trace.tasks.filter(task => task.handedOff && answers(trace, message, { at: task.createdAt, sources: [task.sourceMessageId], runId: task.createdByRunId })).map(task => task.createdAt),
  ];
  return times.length ? Math.min(...times) - message.at : null;
}

export function outcomes(trace: Trace) {
  return handedOff(trace).flatMap(task => {
    const last = task.statuses.at(-1);
    if (!last || !REPORTABLE.has(last.status)) return [];
    const report = agentMessages(trace).find(message => message.at >= last.at - 2_000 && mentions(message, task) &&
      !(message.runId && message.runId === task.createdByRunId));
    const card = last.status === "done" ? undefined : trace.cards.find(entry => entry.issueId === task.id && entry.inChat);
    const toldAt = Math.min(report?.at ?? Infinity, card?.at ?? Infinity);
    const dueAt = last.status === "done" ? combinedUntil(trace, task, last.at) : last.at;
    const lagMs = toldAt === Infinity ? null : Math.max(0, toldAt - last.at);
    return [{ task, status: last.status, at: last.at, lagMs, reported: toldAt - dueAt <= REPORT_DEADLINE_MS }];
  });
}

function combinedUntil(trace: Trace, task: TraceTask, doneAt: number) {
  const openUntil = handedOff(trace).filter(other => other !== task && other.createdAt <= doneAt).map(other => {
    const last = other.statuses.at(-1);
    return last && (FINISHED.has(last.status) || REPORTABLE.has(last.status)) ? last.at : trace.endedAt;
  });
  return Math.min(doneAt + COMBINE_MS, Math.max(doneAt, ...openUntil));
}

export function repeatedReports(trace: Trace) {
  let repeated = 0;
  for (const task of handedOff(trace)) {
    for (const [index, done] of task.statuses.entries()) {
      if (done.status !== "done") continue;
      const until = task.statuses.slice(index + 1).find(entry => entry.status === "done")?.at ?? Infinity;
      const reports = agentMessages(trace).filter(message => message.at >= done.at && message.at < until && mentions(message, task) &&
        !chatRuns(trace).some(run => run.id === message.runId && run.startedAt! < done.at));
      repeated += reports.slice(1).filter((message, nth) =>
        !personMessages(trace).some(asked => asked.at > reports[nth]!.at && asked.at < message.at)).length;
    }
  }
  return repeated;
}

export function measure(trace: Trace, startWithoutAsking: boolean) {
  const signs = personMessages(trace).map(message => firstSign(trace, message));
  const turns = chatRuns(trace).map(run => (run.finishedAt ?? trace.endedAt) - run.startedAt!);
  const results = outcomes(trace);
  const sent = agentMessages(trace);
  return {
    firstSignMedianMs: percentile(signs.filter((value): value is number => value !== null), 0.5),
    firstSignWorstMs: signs.length ? Math.max(...signs.map(value => value ?? trace.endedAt - trace.startedAt)) : null,
    unansweredMessages: signs.filter(value => value === null || value > RESPONSE_DEADLINE_MS).length,
    longestChatTurnMs: turns.length ? Math.max(...turns) : 0,
    chatBusyShare: turns.reduce((sum, value) => sum + value, 0) / Math.max(1, trace.endedAt - trace.startedAt),
    outcomes: results.length,
    silentOutcomes: results.filter(result => !result.reported).length,
    reportLagMedianMs: percentile(results.flatMap(result => result.lagMs === null ? [] : [result.lagMs]), 0.5),
    needlessCards: startWithoutAsking
      ? trace.cards.filter(card => card.issueId === trace.chatId && ["suggest_tasks", "request_confirmation"].includes(card.kind)).length : 0,
    repeatedReports: repeatedReports(trace),
    agentMessages: sent.length,
    wordsPerMessage: percentile(sent.map(message => words(message.body)), 0.5),
    tasksCreated: handedOff(trace).length,
    linkedReplies: sent.filter(message => message.replyTo.length > 0).length,
    reactions: personMessages(trace).reduce((sum, message) => sum + ownReactions(message).length, 0),
  };
}
export type Metrics = ReturnType<typeof measure>;

export function universalChecks(trace: Trace, startWithoutAsking: boolean, reportsWithheld = false): Check[] {
  const metrics = measure(trace, startWithoutAsking);
  const silent = outcomes(trace).filter(result => !(reportsWithheld && result.status === "done")).filter(result => !result.reported);
  return [
    { id: "every-message-noticed", passed: metrics.unansweredMessages === 0, detail: `${metrics.unansweredMessages} messages had no visible sign within ${RESPONSE_DEADLINE_MS / 1000} s` },
    { id: "every-outcome-reported", passed: silent.length === 0, detail: silent.map(result => `${result.task.identifier} became ${result.status} and the chat said nothing in time`).join("; ") || `${metrics.outcomes} outcomes reported` },
    { id: "no-needless-card", passed: metrics.needlessCards === 0, detail: `${metrics.needlessCards} cards asked for permission that the request already gave` },
    { id: "no-repeated-report", passed: metrics.repeatedReports === 0, detail: `${metrics.repeatedReports} repeated completion reports` },
    { id: "settled", passed: !trace.timedOut, detail: trace.timedOut ? "Work was still open at the time limit" : "All work settled" },
  ];
}

export function answerTo(trace: Trace, step: string): string {
  const asked = trace.messages.find(message => message.step === step);
  if (!asked) throw new Error(`The message "${step}" was not sent, so nothing answers it.`);
  const task = trace.tasks.find(entry => entry.sourceMessageId === asked.id);
  const result = task && agentMessages(trace).find(message => mentions(message, task) &&
    !trace.tasks.some(other => other !== task && mentions(message, other)));
  const answer = result ?? repliesTo(trace, asked).sort((a, b) => a.replyTo.length - b.replyTo.length || a.at - b.at)[0];
  if (!answer) throw new Error(`No answer to the message "${step}" was found, so the reply has nothing to point at.`);
  return answer.id;
}
