import { describe, expect, it } from "vitest";
import { firstSign, measure, outcomes, universalChecks } from "./metrics.js";
import { expectationChecks, transcript } from "./judge.js";
import type { Trace } from "./types.js";

const base = (): Trace => ({
  scenario: "x", label: "t", agent: "claude", startedAt: 0, endedAt: 300_000, timedOut: false, chatId: "chat", updateLevel: null, projects: [], cards: [],
  messages: [
    { id: "p1", at: 0, actor: "person", body: "Write the FAQ", step: "ask", runId: null, replyTo: [], reactions: [] },
    { id: "a1", at: 8_000, actor: "agent", body: "On it in [EV-2](/EV/issues/EV-2).", step: null, runId: "r1", replyTo: ["p1"], reactions: [] },
  ],
  tasks: [{ id: "t1", identifier: "EV-2", title: "FAQ", description: "", createdAt: 6_000, createdByRunId: "r1", parentId: null, handedOff: true,
    statuses: [{ status: "todo", at: 6_000 }, { status: "done", at: 60_000 }], groups: [], documents: [], comments: [] }],
  runs: [{ id: "r1", issueId: "chat", reason: null, startedAt: 1_000, finishedAt: 9_000, status: "succeeded" }],
});
const failed = (trace: Trace) => universalChecks(trace, true).filter(check => !check.passed).map(check => check.id);

describe("coordinator metrics", () => {
  it("counts an unreported completion as silent", () => {
    expect(failed(base())).toEqual(["every-outcome-reported"]);
  });
  it("accepts a timely report and flags a second one", () => {
    const trace = base();
    trace.messages.push({ id: "a2", at: 70_000, actor: "agent", body: "EV-2 is done.", step: null, runId: "r2", replyTo: [], reactions: [] });
    expect(failed(trace)).toEqual([]);
    expect(outcomes(trace)[0]!.lagMs).toBe(10_000);
    trace.messages.push({ id: "a3", at: 90_000, actor: "agent", body: "Again: EV-2 is done.", step: null, runId: "r3", replyTo: [], reactions: [] });
    expect(failed(trace)).toEqual(["no-repeated-report"]);
  });
  it("does not count a kickoff that arrives after a quick task finished", () => {
    const trace = base();
    trace.messages[1]!.at = 62_000;
    trace.messages.push({ id: "a2", at: 70_000, actor: "agent", body: "EV-2 is done.", step: null, runId: "r2", replyTo: [], reactions: [] });
    expect(failed(trace)).not.toContain("no-repeated-report");
  });
  it("does not confuse EV-2 with EV-20", () => {
    const trace = base();
    trace.messages.push({ id: "a2", at: 70_000, actor: "agent", body: "EV-20 is done.", step: null, runId: "r2", replyTo: [], reactions: [] });
    expect(failed(trace)).toEqual(["every-outcome-reported"]);
  });
  it("counts a reaction as the first sign", () => {
    const trace = base();
    trace.messages[0]!.reactions.push({ emoji: "👀", actor: "agent", at: 1_500 });
    expect(measure(trace, true).firstSignMedianMs).toBe(1_500);
  });
  it("credits a sign only to the message it belongs to", () => {
    const trace = base();
    const ask = (id: string, at: number) => ({ id, at, actor: "person" as const, body: id, step: id, runId: null, replyTo: [], reactions: [] });
    trace.messages.push(ask("p2", 7_000), ask("p3", 20_000), ask("p4", 40_000));
    const signs = () => trace.messages.filter(message => message.actor === "person").map(message => firstSign(trace, message));
    expect(signs()).toEqual([6_000, null, null, null]);
    trace.cards.push({ id: "c", issueId: "chat", kind: "ask_user_questions", status: "pending", at: 45_000, prompt: "", sourceMessageIds: ["p2"], inChat: true });
    trace.messages[3]!.steeredIntoRunId = "r2";
    trace.messages.push({ id: "a2", at: 50_000, actor: "agent", body: "Both done.", step: null, runId: "r2", replyTo: ["p2"], reactions: [] });
    expect(signs()).toEqual([6_000, 38_000, 30_000, null]);
    trace.messages.push({ id: "a3", at: 55_000, actor: "agent", body: "Sure.", step: null, runId: "r3", replyTo: [], reactions: [] });
    expect(signs()).toEqual([6_000, 38_000, 30_000, 15_000]);
  });
  it("fails an expectation that the judge did not confirm", () => {
    const scenario = { expects: { right: "It says 36.", quiet: "It says nothing else." } } as never;
    const verdict = { scores: {} as never, worst_moment: "", summary: "", expectations: { right: { met: true, evidence: "36" } } };
    expect(expectationChecks(scenario, verdict).map(check => [check.id, check.passed])).toEqual([["right", true], ["quiet", false]]);
  });
  it("flags a permission card only where the request already allowed the work", () => {
    const trace = base();
    trace.cards.push({ id: "c", issueId: "chat", kind: "suggest_tasks", status: "pending", at: 5_000, prompt: "", inChat: true });
    expect(measure(trace, true).needlessCards).toBe(1);
    expect(measure(trace, false).needlessCards).toBe(0);
  });
  it("shows the judge work that was saved on the chat itself", () => {
    expect(transcript({ ...base(), tasks: [], chatDocuments: [{ key: "faq", title: "Refund FAQ", body: "Within 30 days." }] })).toContain("document Refund FAQ: Within 30 days.");
    expect(transcript({ ...base(), tasks: [] })).toContain("RESULTS\nnone");
  });
});
