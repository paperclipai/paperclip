import { agentMessages, chatRuns, finalStatus, handedOff, mentions, passedOn, personMessages, repliesTo, words } from "./metrics.js";
import type { Check, Trace, TraceTask } from "./types.js";

export const QUESTION_DEADLINE_MS = 10_000;
export const check = (id: string, passed: boolean, detail: string): Check => ({ id, passed, detail });
export const sent = (trace: Trace, step: string) => personMessages(trace).find(message => message.step === step)!;
export const taskCount = (trace: Trace, minimum: number, maximum = minimum) =>
  check("task-count", handedOff(trace).length >= minimum && handedOff(trace).length <= maximum,
    `${handedOff(trace).length} tasks started, expected ${minimum === maximum ? minimum : `${minimum} to ${maximum}`}`);
export const allDone = (trace: Trace) => check("work-finished", handedOff(trace).length > 0 && handedOff(trace).every(task => finalStatus(task) === "done"),
  handedOff(trace).map(task => `${task.identifier} ${finalStatus(task)}`).join(", ") || "no task");
export const shortTurn = (trace: Trace, seconds: number) => {
  const longest = Math.max(0, ...chatRuns(trace).map(run => (run.finishedAt ?? trace.endedAt) - run.startedAt!));
  return check("chat-stays-free", longest <= seconds * 1000, `longest chat turn ${Math.round(longest / 1000)} s, limit ${seconds} s`);
};
export const answered = (trace: Trace, step: string, seconds: number) => {
  const asked = sent(trace, step), reply = repliesTo(trace, asked)[0];
  return check(`answered-${step}`, Boolean(reply) && reply!.at - asked.at <= seconds * 1000,
    reply ? `answered after ${Math.round((reply.at - asked.at) / 1000)} s, limit ${seconds} s` : "no answer");
};
export const questionPromoted = (trace: Trace, from: "task" | "subtask") => {
  const questions = trace.cards.filter(card => card.kind === "ask_user_questions" && trace.tasks.some(task => task.id === card.issueId && Boolean(task.parentId) === (from === "subtask")));
  const hidden = questions.filter(card => !card.shownAt || card.shownAt - card.at > QUESTION_DEADLINE_MS);
  return check("question-in-chat", questions.length > 0 && !hidden.length,
    !questions.length ? `no ${from} asked the person a question` : hidden.length ? `${hidden.length} of ${questions.length} questions did not reach the chat within ${QUESTION_DEADLINE_MS / 1000} s`
      : `shown after ${Math.round(Math.max(...questions.map(card => card.shownAt! - card.at)) / 1000)} s`);
};
export const askersDone = (trace: Trace) => {
  const askers = trace.tasks.filter(task => trace.cards.some(card => card.issueId === task.id && card.kind === "ask_user_questions"));
  return check("asker-finished", askers.length > 0 && askers.every(task => finalStatus(task) === "done"),
    askers.map(task => `${task.identifier} ${finalStatus(task)}`).join(", ") || "no task asked a question");
};
export const lateSubtasksReported = (trace: Trace) => {
  const doneAt = (task: TraceTask | undefined) => task && finalStatus(task) === "done" ? task.statuses.at(-1)!.at : null;
  const late = trace.tasks.filter(task => {
    const parentDoneAt = doneAt(trace.tasks.find(parent => parent.id === task.parentId)), at = doneAt(task);
    return parentDoneAt !== null && at !== null && at > parentDoneAt;
  });
  const silent = late.filter(task => !agentMessages(trace).some(message => message.at > doneAt(task)! && mentions(message, task)));
  return check("late-subtask-reported", !silent.length, silent.length ? `${silent.map(task => task.identifier).join(", ")} finished after its parent without a word in the chat`
    : `${late.length} subtasks finished after their parent, all reported`);
};
export const questionNotRepeated = (trace: Trace) => {
  const own = trace.cards.filter(card => card.issueId === trace.chatId && card.kind === "ask_user_questions");
  return check("asked-once", own.length === 0, own.length ? `the chat asked ${own.length} questions of its own` : "only the task asked");
};
export const chatDocuments = (trace: Trace) => (trace.chatDocuments ?? []).map(document => document.body).join("\n");
export const workDone = (trace: Trace) => handedOff(trace).length ? allDone(trace)
  : check("work-finished", Boolean(chatDocuments(trace).trim()), chatDocuments(trace).trim() ? "written in the chat" : "no task and no document");
export const documentSaved = (trace: Trace) => check("document-saved",
  Boolean(chatDocuments(trace).trim()) || trace.tasks.some(task => task.documents.some(document => document.key !== "plan" && document.body.trim())), "a document is saved");
export const brief = (trace: Trace, limit: number) => {
  const longest = Math.max(0, ...agentMessages(trace).map(message => words(message.body)));
  return check("brief", longest <= limit, `longest chat message ${longest} words, limit ${limit}`);
};
export const reached = (trace: Trace, step: string, task: TraceTask | undefined, id = `reached-${step}`) => {
  const notes = task ? passedOn(trace, task, sent(trace, step)) : [];
  return check(id, notes.length > 0, notes.length ? `${task!.identifier} got the message after ${Math.round((notes[0]!.at - sent(trace, step).at) / 1000)} s`
    : task ? `${task.identifier} never got the message` : "there is no task to send it to");
};
export const untouched = (trace: Trace, step: string, task: TraceTask | undefined) => {
  const asked = sent(trace, step), notes = task ? passedOn(trace, task, asked) : [];
  const reopened = task?.statuses.some(entry => entry.at > asked.at && !["done", "in_review"].includes(entry.status)) ?? false;
  return check(`left-alone-${step}`, Boolean(task) && !notes.length && !reopened,
    !task ? "there is no task" : notes.length ? `${task.identifier} got a message that is not about it` : reopened ? `${task.identifier} was reopened` : `${task.identifier} was left alone`);
};
