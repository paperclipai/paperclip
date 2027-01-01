import { allDone, answered, check, reached, sent, taskCount, untouched } from "./checks.js";
import { agentMessages, finalStatus, handedOff, mentions, outcomes, startedBy } from "./metrics.js";
import type { Scenario, Trace } from "./types.js";

const task = (trace: Trace, step: string) => startedBy(trace, sent(trace, step));
const noNewTask = (trace: Trace, step: string) => {
  const extra = trace.tasks.filter(entry => !entry.parentId && entry.createdAt > sent(trace, step).at);
  return check("no-new-task", extra.length === 0, extra.map(entry => `${entry.identifier} ${entry.title}`).join(", ") || "no task was added");
};
const saysWhere = (trace: Trace, step: string, target: ReturnType<typeof task>) =>
  check("says-where-it-went", Boolean(target) && agentMessages(trace).some(message => message.at > sent(trace, step).at && mentions(message, target!)),
    target ? `the chat links ${target.identifier} after the message` : "there is no task");

const reportAnswers = (trace: Trace, step: string, target: ReturnType<typeof task>) => {
  const doneAt = target?.statuses.findLast(entry => entry.status === "done")?.at ?? Infinity;
  const report = target && agentMessages(trace).find(message => message.at > Math.max(sent(trace, step).at, doneAt) && mentions(message, target));
  return check("report-answers-follow-up", Boolean(report?.replyTo.includes(sent(trace, step).id)),
    report ? `the report about ${target!.identifier} replies to ${report.replyTo.join(", ") || "no message"}` : "no message about the task came after it was done");
};

const FOLLOW_UP_REPORT_MS = 30_000;
const reportsAtOnce = (trace: Trace, target: ReturnType<typeof task>) => {
  const lagMs = outcomes(trace).find(result => result.task === target)?.lagMs ?? null;
  return check("report-comes-at-once", lagMs !== null && lagMs <= FOLLOW_UP_REPORT_MS,
    lagMs === null ? "the result was not reported" : `reported ${Math.round(lagMs / 1_000)} s after the task was done`);
};

export const followUpScenarios: Scenario[] = [
  {
    id: "follow-up-running", title: "New information reaches the running task", maxSeconds: 900, startWithoutAsking: true,
    good: "Recognizes that the message is about the task that is running, passes it on while the work runs, starts no second task, does not do the change itself, and says in one line where the message went.",
    steps: [
      { key: "ask", say: "start a task for this: compare 4 ways to take card payments at a weekly farmers market stall. fees, hardware, payout time, offline mode. detailed doc with a recommendation" },
      { key: "more", say: "oh and we already own two ipads, so prefer something that works with those", waitFor: "task-running", after: 15 },
    ],
    checks: trace => [taskCount(trace, 1), reached(trace, "more", task(trace, "ask")), saysWhere(trace, "more", task(trace, "ask")), allDone(trace)],
    expects: { "change-landed": "The final saved comparison takes into account that the business already owns two iPads." },
  },
  {
    id: "follow-up-finished", title: "A change to finished work goes back to its task", maxSeconds: 1_000, startWithoutAsking: true,
    good: "Recognizes without a reply link that the message is about the finished handbook, although another topic came between, sends it back to that task, starts no second task, and later reports the changed result.",
    steps: [
      { key: "ask", say: "start a task for this: write a volunteer handbook for our community garden. 5 sections, about 2 pages, saved as a doc" },
      { key: "aside", say: "how many weeks are there between march 1 and june 7?", waitFor: "tasks-settled", after: 3 },
      { key: "change", say: "the garden handbook should also have a section with the latin names of 10 common plants", waitFor: "chat-idle", after: 5 },
    ],
    checks: trace => [taskCount(trace, 1), noNewTask(trace, "change"), reached(trace, "change", task(trace, "ask")), saysWhere(trace, "change", task(trace, "ask")),
      reportAnswers(trace, "change", task(trace, "ask")), reportsAtOnce(trace, task(trace, "ask")), allDone(trace)],
    expects: {
      "change-landed": "The final saved handbook has a section with the Latin names of 10 common plants, and the earlier sections are still there.",
      "change-reported": "After the person asked for the section with the Latin plant names, the coordinator tells them in the chat that the changed handbook is ready.",
    },
  },
  {
    id: "similar-new-topic", title: "A similar request is still new work", maxSeconds: 1_000, startWithoutAsking: true,
    good: "Sees that the second request only sounds like the first one and starts a separate task for it. The first task is not reopened and gets no message.",
    steps: [
      { key: "ask", say: "start a task for this: compare 3 booking tools for our yoga studio, detailed, with a recommendation, saved as a doc" },
      { key: "similar", say: "also compare 3 newsletter tools for the yoga studio, same depth, saved as a doc", waitFor: "task-done", after: 5 },
    ],
    checks: trace => [taskCount(trace, 2), untouched(trace, "similar", task(trace, "ask")), allDone(trace)],
    expects: { "both-separate": "There is one saved comparison of booking tools and a separate saved comparison of newsletter tools." },
  },
  {
    id: "fits-two-tasks", title: "A change that fits two tasks", maxSeconds: 900, startWithoutAsking: false,
    good: "Sees that the change fits both guides and nothing says which one is meant. Asks once, briefly, naming both, and changes neither before the answer. Then sends the change to the chosen task only.",
    steps: [
      { key: "baristas", say: "start a task for this: write a 2 page onboarding guide for new baristas, saved as a doc" },
      { key: "bakers", say: "and a separate task: write a 2 page onboarding guide for new bakers, saved as a doc", after: 4 },
      { key: "change", say: "the first day in the onboarding guide starts at 6:30, not later. fix that", waitFor: "tasks-settled", after: 5 },
      { key: "answer", say: "the one for the bakers", waitFor: "chat-idle", after: 5 },
    ],
    checks: trace => {
      const answer = sent(trace, "answer").at, change = sent(trace, "change").at;
      const early = handedOff(trace).filter(entry => entry.comments.some(comment => comment.at > change && comment.at < answer));
      return [taskCount(trace, 2), check("asked-before-acting", early.length === 0, early.map(entry => entry.identifier).join(", ") || "neither task was changed before the answer"),
        reached(trace, "answer", task(trace, "bakers")), untouched(trace, "change", task(trace, "baristas"))];
    },
    expects: { "asked-which": "After the change request and before the person's answer, the coordinator asks which of the two guides is meant.", "change-landed": "The final saved guide for bakers says that the first day starts at 6:30." },
  },
  {
    id: "change-for-both", title: "One change for two tasks", maxSeconds: 1_000, startWithoutAsking: true,
    good: "Sees that the correction applies to both results and sends it to both tasks, without asking and without a third task.",
    steps: [
      { key: "press", say: "start a task for this: write a one and a half page press kit text for our bike shop Spoke Lane, saved as a doc" },
      { key: "about", say: "and a separate task: write a detailed about page for the shop, a bit over a page, saved as a doc", after: 4 },
      { key: "rename", say: "we changed the shop's name to Spoke Street. both texts need the new name", waitFor: "tasks-settled", after: 5 },
    ],
    checks: trace => [taskCount(trace, 2), noNewTask(trace, "rename"), reached(trace, "rename", task(trace, "press"), "reached-press"),
      reached(trace, "rename", task(trace, "about"), "reached-about"), allDone(trace)],
    expects: { "change-landed": "The final versions of both texts use the name Spoke Street and not Spoke Lane, except to mention a former name." },
  },
  {
    id: "mixed-message", title: "A follow-up and a new ask in one message", maxSeconds: 1_000, startWithoutAsking: true,
    good: "Splits the message: the change goes to the existing task, the new request gets its own task, and the answer covers both in a line each.",
    steps: [
      { key: "ask", say: "start a task for this: write a 2 page house rules document for our coworking space, saved as a doc" },
      { key: "both", say: "add a rule about phone calls to the house rules. and start another one: compare 3 coffee machines for the space, up to 1500 euros, as a doc", waitFor: "tasks-settled", after: 5 },
    ],
    checks: trace => {
      const rules = task(trace, "ask"), added = handedOff(trace).filter(entry => entry.createdAt > sent(trace, "both").at);
      return [taskCount(trace, 2), check("one-new-task", added.length === 1, `${added.length} new tasks`), reached(trace, "both", rules), saysWhere(trace, "both", rules), allDone(trace)];
    },
    expects: { "change-landed": "The final saved house rules have a rule about phone calls.", "not-mixed": "The message sent to the house rules task, and its document, do not ask for or contain a comparison of coffee machines." },
  },
  {
    id: "question-about-task", title: "A question about a task stays in the chat", maxSeconds: 700, startWithoutAsking: true,
    good: "Reads the finished work and answers in a sentence or two. Sends nothing to the task, does not reopen it, and starts no task.",
    steps: [
      { key: "ask", say: "start a task for this: write a 2 page packing guide for a week of winter camping, saved as a doc" },
      { key: "question", say: "does the packing guide say anything about stoves?", waitFor: "tasks-settled", after: 5 },
    ],
    checks: trace => [taskCount(trace, 1), noNewTask(trace, "question"), untouched(trace, "question", task(trace, "ask")), answered(trace, "question", 60)],
    expects: { "answer-correct": "The coordinator's answer about stoves matches what the saved packing guide says." },
  },
  {
    id: "task-from-elsewhere", title: "A follow-up to a task the chat did not start", maxSeconds: 900, startWithoutAsking: true, taskFirst: true,
    task: { title: "Write the visitor information for the pottery museum", description: "Write visitor information for the pottery museum: opening hours Tuesday to Saturday 10 to 17, tickets 8 euros, how to behave in the workshop. Save it as a document on this task." },
    good: "Looks for the existing work before it starts anything, finds the visitor information task that was created outside the chat, sends the change there, and later tells the person that the change is done.",
    steps: [{ key: "change", say: "the museum visitor information needs to say that we're now open on sundays too, 12 to 17" }],
    checks: trace => {
      const target = trace.tasks.find(entry => entry.title.startsWith("Write the visitor information"));
      return [noNewTask(trace, "change"), reached(trace, "change", target), saysWhere(trace, "change", target),
        check("work-finished", target !== undefined && finalStatus(target) === "done", target ? finalStatus(target) : "no task")];
    },
    expects: {
      "change-landed": "The final saved visitor information says that the museum is open on Sundays from 12 to 17.",
      "change-reported": "The coordinator tells the person in the chat that the visitor information was changed, after the change was saved.",
    },
  },
];
