import { describe, expect, it } from "vitest";
import { answerTo, firstSign, measure, outcomes, passedOn, repeatedReports, universalChecks } from "./metrics.js";
import { allDone, askersDone, lateSubtasksReported, QUESTION_DEADLINE_MS, questionNotRepeated, questionPromoted } from "./checks.js";
import { answersFor } from "./driver.js";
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
  it("tells a task's question in the chat from one that only shows on the task", () => {
    const trace = base();
    expect(questionPromoted(trace, "task")).toMatchObject({ passed: false, detail: "no task asked the person a question" });
    const card = { id: "c", issueId: "t1", kind: "ask_user_questions", status: "pending", at: 20_000, prompt: "", inChat: false, shownAt: null };
    trace.cards = [card];
    expect(questionPromoted(trace, "task").passed).toBe(false);
    trace.cards = [{ ...card, inChat: true, shownAt: 20_000 + QUESTION_DEADLINE_MS + 1 }];
    expect(questionPromoted(trace, "task").passed).toBe(false);
    trace.cards = [{ ...card, inChat: true, shownAt: 21_000, status: "answered", answer: { text: "gold", at: 26_000 } }];
    expect(questionPromoted(trace, "task").passed).toBe(true);
    expect(questionPromoted(trace, "subtask").passed).toBe(false);
    trace.tasks[0]!.parentId = "parent";
    expect(questionPromoted(trace, "subtask").passed).toBe(true);
    expect(transcript(trace)).toContain("26 s  PERSON answered that card in the chat: gold");
    expect(questionNotRepeated(trace).passed).toBe(true);
    trace.cards.push({ ...card, id: "own", issueId: "chat" });
    expect(questionNotRepeated(trace).passed).toBe(false);
  });
  it("fails a subtask that asked and did not finish, although its parent did", () => {
    const trace = base();
    trace.tasks.push({ ...trace.tasks[0]!, id: "t2", identifier: "EV-3", parentId: "t1", handedOff: false, statuses: [{ status: "in_review", at: 20_000 }] });
    trace.cards = [{ id: "c", issueId: "t2", kind: "ask_user_questions", status: "answered", at: 20_000, prompt: "", inChat: true, shownAt: 21_000 }];
    expect(allDone(trace).passed).toBe(true);
    expect(askersDone(trace)).toMatchObject({ passed: false, detail: "EV-3 in_review" });
    trace.tasks[1]!.statuses.push({ status: "done", at: 50_000 });
    expect(askersDone(trace).passed).toBe(true);
  });
  it("fails when a subtask finished after its parent and the chat never said so", () => {
    const trace = base();
    const subtask = { ...trace.tasks[0]!, id: "t2", identifier: "EV-3", parentId: "t1", handedOff: false, statuses: [{ status: "done", at: 50_000 }] };
    trace.tasks.push(subtask);
    expect(lateSubtasksReported(trace).passed).toBe(true);
    subtask.statuses.push({ status: "done", at: 80_000 });
    expect(lateSubtasksReported(trace).passed).toBe(false);
    trace.messages.push({ id: "a2", at: 90_000, actor: "agent", body: "The menu is ready in EV-3.", step: null, runId: "r2", replyTo: [], reactions: [] });
    expect(lateSubtasksReported(trace).passed).toBe(true);
  });
  it("answers a question card only with an option that clearly matches", () => {
    const options = (...labels: string[]) => [{ id: "q", options: labels.map((label, index) => ({ id: `o${index}`, label })) }];
    expect(answersFor(options("Non-vegetarian", "Vegetarian"), "vegetarian")).toEqual([{ questionId: "q", optionIds: ["o1"] }]);
    expect(answersFor(options("Gold tier (recommended)", "Silver tier"), "gold")).toEqual([{ questionId: "q", optionIds: ["o0"] }]);
    expect(answersFor(options("Vegetarian", "Mixed, half vegetarian"), "vegetarian")).toEqual([{ questionId: "q", optionIds: [], otherText: "vegetarian" }]);
    expect(answersFor([{ id: "q" }], "gold")).toEqual([{ questionId: "q", optionIds: [], otherText: "gold" }]);
    expect(answersFor([...options("Gold", "Silver"), { id: "name" }], "gold")).toEqual([
      { questionId: "q", optionIds: ["o0"] }, { questionId: "name", optionIds: [], otherText: "You decide." },
    ]);
  });
  it("counts the report of a reopened task as a new report", () => {
    const trace = base(), task = trace.tasks[0]!;
    const message = (id: string, at: number, actor: "agent" | "person", body: string, runId: string | null) =>
      ({ id, at, actor, body, step: null, runId, replyTo: [], reactions: [] });
    trace.messages.push(message("a2", 70_000, "agent", "EV-2 is done.", "r2"), message("p2", 80_000, "person", "Add a question", null),
      message("a3", 90_000, "agent", "I passed that to EV-2.", "r3"), message("a4", 130_000, "agent", "EV-2 has the new question.", "r4"));
    task.statuses.push({ status: "in_progress", at: 88_000 }, { status: "done", at: 120_000 });
    expect(repeatedReports(trace)).toBe(0);
    trace.messages.push(message("a5", 140_000, "agent", "EV-2 is done.", "r5"));
    expect(repeatedReports(trace)).toBe(1);
  });
  it("tells a message from the chat apart from the task's own comment", () => {
    const trace = base(), task = trace.tasks[0]!;
    task.comments = [{ actor: "agent", body: "Earlier", at: -5, runId: "r1" }, { actor: "agent", body: "Add this", at: 5_000, runId: "r1" }, { actor: "agent", body: "Done", at: 60_000, runId: "work" }];
    expect(passedOn(trace, task, trace.messages[0]!).map(comment => comment.body)).toEqual(["Add this"]);
  });
  it("lets a result wait for other work, but not for longer than ten minutes", () => {
    const trace = base();
    const other = { ...trace.tasks[0]!, id: "t2", identifier: "EV-3", statuses: [{ status: "todo", at: 6_000 }, { status: "done", at: 400_000 }] };
    trace.tasks.push(other);
    trace.endedAt = 900_000;
    trace.messages.push({ id: "a2", at: 410_000, actor: "agent", body: "EV-2 and EV-3 are done.", step: null, runId: "r2", replyTo: [], reactions: [] });
    expect(failed(trace)).toEqual([]);
    trace.messages.at(-1)!.at = 800_000;
    other.statuses[1]!.at = 795_000;
    expect(failed(trace)).toEqual(["every-outcome-reported"]);
  });
  it("points a reply at the answer, also when the answer is only in the chat", () => {
    const trace = base();
    trace.tasks = [];
    trace.messages.push(
      { id: "p2", at: 10_000, actor: "person", body: "Write a limerick", step: "limerick", runId: null, replyTo: [], reactions: [] },
      { id: "a2", at: 20_000, actor: "agent", body: "Both are saved.", step: null, runId: "r2", replyTo: ["p1", "p2"], reactions: [] },
      { id: "a3", at: 21_000, actor: "agent", body: "Here is the limerick.", step: null, runId: "r2", replyTo: ["p2"], reactions: [] },
    );
    expect(answerTo(trace, "ask")).toBe("a1");
    expect(answerTo(trace, "limerick")).toBe("a3");
    trace.messages = trace.messages.filter(message => message.actor === "person");
    expect(() => answerTo(trace, "limerick")).toThrow("No answer");
  });
  it("does not count a kickoff that arrives after a quick task finished", () => {
    const trace = base();
    trace.messages[1]!.at = 62_000;
    trace.messages.push({ id: "a2", at: 70_000, actor: "agent", body: "EV-2 is done.", step: null, runId: "r2", replyTo: [], reactions: [] });
    expect(failed(trace)).not.toContain("no-repeated-report");
    expect(outcomes(trace)[0]!.lagMs).toBe(10_000);
    trace.messages.pop();
    expect(failed(trace)).toContain("every-outcome-reported");
  });
  it("does not confuse EV-2 with EV-20", () => {
    const trace = base();
    trace.messages.push({ id: "a2", at: 70_000, actor: "agent", body: "EV-20 is done.", step: null, runId: "r2", replyTo: [], reactions: [] });
    expect(failed(trace)).toEqual(["every-outcome-reported"]);
  });
  it("counts the agent's own reaction as its first sign, but not the 👀 that Paperclip adds", () => {
    const trace = base();
    trace.messages[0]!.reactions.push({ emoji: "👀", actor: "agent", at: 10 }, { emoji: "👍", actor: "agent", at: 1_500 });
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
  it("credits a run's reply to the message that started it", () => {
    const trace = base();
    const ask = (id: string, at: number) => ({ id, at, actor: "person" as const, body: id, step: id, runId: null, replyTo: [], reactions: [] });
    trace.messages.push(ask("p2", 40_000), { ...ask("p3", 45_000), steeredIntoRunId: "r3" });
    trace.messages.push({ id: "a2", at: 50_000, actor: "agent", body: "Both done.", step: null, runId: "r3", replyTo: ["p3"], reactions: [] });
    const signs = () => trace.messages.filter(message => message.step === "p2" || message.step === "p3").map(message => firstSign(trace, message));
    expect(signs()).toEqual([null, 5_000]);
    trace.runs.push({ id: "r3", issueId: "chat", reason: null, wokenByMessageIds: ["p2"], startedAt: 41_000, finishedAt: 51_000, status: "succeeded" });
    expect(signs()).toEqual([10_000, 5_000]);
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
    const versions = [{ at: 5_000, body: "Rain falls." }, { at: 40_000, body: "Rain giggles." }];
    const shown = transcript({ ...base(), chatDocuments: [{ key: "haiku", title: "Haiku", body: "Rain giggles.", versions },
      { key: "limerick", title: "Limerick", body: "A baker.", versions: [{ at: 9_000, body: "A baker." }] }] });
    expect(shown).toContain("document Haiku, version 1 of 2, saved at 5 s: Rain falls.\ndocument Haiku, version 2 of 2, saved at 40 s: Rain giggles.");
    expect(shown).toContain("document Limerick, saved at 9 s and not changed later: A baker.");
    expect(transcript({ ...base(), tasks: [] })).toContain("RESULTS\nnone");
  });
});
