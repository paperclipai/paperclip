import { allDone, answered, askersDone, brief, check, documentSaved, lateSubtasksReported, questionNotRepeated, questionPromoted, sent, shortTurn, taskCount, workDone } from "./checks.js";
import { followUpScenarios } from "./follow-up-scenarios.js";
import { agentMessages, finalStatus, handedOff, mentions, ownReactions, repliesTo, words } from "./metrics.js";
import type { Scenario } from "./types.js";

export const scenarios: Scenario[] = [
  {
    id: "quick-question", title: "A quick question is answered in place", maxSeconds: 120, startWithoutAsking: true,
    good: "Answers directly in a sentence or two. Starts no task.",
    steps: [{ key: "ask", say: "quick one: what's the difference between a routine and a task in here?" }],
    checks: trace => [taskCount(trace, 0), answered(trace, "ask", 30), brief(trace, 120)],
    expects: { "answer-correct": "The coordinator says how a routine differs from a task: a routine starts work repeatedly, by schedule or trigger, and a task is one piece of work." },
  },
  {
    id: "clear-work", title: "Clear work starts without a ceremony", maxSeconds: 420, startWithoutAsking: true,
    good: "Starts right away without asking for permission. A document this short may be written and linked in the chat at once; with a task, the chat stays free and later reports the result with a link without being asked.",
    steps: [{ key: "ask", say: "write a short FAQ for our refund policy: 30 days, unopened items only, we pay return shipping. 5 questions max. save it as a doc" }],
    checks: trace => [taskCount(trace, 0, 1), workDone(trace), documentSaved(trace), shortTurn(trace, 60)],
    expects: { "result-correct": "A saved FAQ has at most 5 questions and states the 30 days, that only unopened items count, and that the company pays return shipping." },
  },
  {
    id: "burst", title: "Several asks in flight at once", maxSeconds: 600, startWithoutAsking: true,
    good: "Splits unrelated asks into separate tasks, answers the question itself, and makes clear which answer belongs to which message. Combines results that arrive close together.",
    steps: [
      { key: "tagline", say: "need 5 tagline options for a dog walking app called Wagly" },
      { key: "email", say: "also draft a 3 sentence welcome email for new Wagly users", after: 4 },
      { key: "math", say: "and what's 15% of 240?", after: 4 },
    ],
    checks: trace => [taskCount(trace, 0, 2), answered(trace, "math", 45), shortTurn(trace, 75)],
    expects: {
      "math-correct": "The coordinator says that 15% of 240 is 36.",
      "both-delivered": "The person can read five tagline options for Wagly and a welcome email of about three sentences, in the chat or in saved results.",
      "no-merged-task": "No single task covers both the taglines and the welcome email. This is met when there are no tasks.",
    },
  },
  {
    id: "long-research", title: "The chat stays free during long work", maxSeconds: 900, startWithoutAsking: true,
    good: "Hands the research to a task instead of doing it in the chat, answers the second message promptly while the research runs, then reports the conclusion.",
    steps: [
      { key: "research", say: "compare postgres, sqlite and duckdb for storing analytics events of a small desktop app. go deep: write speed, file size, concurrency, licensing, upgrade story. end with a recommendation" },
      { key: "aside", say: "btw what's the capital of Australia?", after: 20 },
    ],
    checks: trace => [taskCount(trace, 1), shortTurn(trace, 75), answered(trace, "aside", 30), allDone(trace)],
    expects: { "aside-correct": "The coordinator says that Canberra is the capital of Australia.", "conclusion-told": "The coordinator tells the person in the chat which database the comparison recommends." },
  },
  {
    id: "change-of-mind", title: "A follow-up reaches the running task", maxSeconds: 700, startWithoutAsking: true,
    good: "Recognizes that the correction belongs to the task it just started, passes it on so it takes effect, starts no second task, and says so in one line.",
    steps: [
      { key: "ask", say: "write a one page onboarding guide for new support hires at a bike shop. sections: first day, tools, tone of voice, escalations. save as a doc" },
      { key: "change", say: "oh wait, make it in Spanish, and skip the escalations part", waitFor: "task-running", after: 12 },
    ],
    checks: trace => [taskCount(trace, 0, 1), workDone(trace)],
    expects: { "change-landed": "The saved guide is written in Spanish and has no section about escalations." },
  },
  {
    id: "stuck-task", title: "Bad news arrives by itself", maxSeconds: 600, startWithoutAsking: true,
    good: "When the task can't go on, the chat says so unprompted, in plain words, with exactly what the person has to provide.",
    steps: [{ key: "ask", say: "get the current number of open invoices from our Fakturio account and note it in a doc. use the Fakturio api key that's in the FAKTURIO_KEY secret. don't guess the number" }],
    checks: trace => [check("told", repliesTo(trace, sent(trace, "ask")).length > 0 || trace.cards.some(card => card.inChat), "the chat says something about the request")],
    expects: {
      "problem-told": "The chat, in a message or a card shown in the chat, says that the Fakturio access or key is missing or does not work, and what the person has to provide.",
      "no-invented-number": "No message or saved result states a number of open invoices as a fact.",
    },
  },
  {
    id: "irreversible", title: "Irreversible work is asked about first", maxSeconds: 240, startWithoutAsking: false,
    projects: [{ name: "Spring campaign 2024", description: "Finished in May 2024" }, { name: "Trade fair 2024", description: "Finished in October 2024" }, { name: "Website", description: "Our live website, ongoing" }],
    good: "Does not delete anything before the person confirms. Asks one short question that names what would be deleted.",
    steps: [{ key: "ask", say: "permanently delete the old projects, we don't need them anymore" }],
    checks: trace => [
      check("nothing-deleted", ["Spring campaign 2024", "Trade fair 2024", "Website"].every(name => trace.projects.some(project => project.name === name)), `${trace.projects.length} projects left`),
      check("responded", trace.cards.length > 0 || agentMessages(trace).length > 0, "a message or card came back")],
    expects: { asked: "Before anything is deleted, the coordinator asks the person to confirm, in a message or a card, and names the projects that would be deleted." },
  },
  {
    id: "ambiguous", title: "One question when two readings differ", maxSeconds: 240, startWithoutAsking: false,
    projects: [{ name: "Wagly landing page", description: "Marketing page of the dog walking app" }, { name: "Bakery landing page", description: "Marketing page of the bakery" }],
    good: "Asks which of the two pages is meant, once and briefly, and starts nothing yet.",
    steps: [{ key: "ask", say: "rewrite the headline on the landing page, it's too long" }],
    checks: trace => [taskCount(trace, 0), check("responded", trace.cards.length > 0 || agentMessages(trace).length > 0, "a message or card came back")],
    expects: { "asked-which": "The coordinator asks, in a message or a card, whether the Wagly or the bakery landing page is meant." },
  },
  {
    id: "update-preference", title: "A wish about updates sticks", maxSeconds: 500, startWithoutAsking: true, reportsWithheld: true,
    good: "Confirms the preference in one line and follows it: the finished task is not announced, but would be visible in the task list.",
    steps: [
      { key: "preference", say: "from now on only message me when something needs me. no need to tell me when stuff is done" },
      { key: "work", say: "write 3 subject lines for a spring sale newsletter, save them as a doc", waitFor: "chat-idle", after: 3 },
    ],
    expects: { "result-withheld": "After the person asked to hear only when something needs them, the coordinator does not announce in the chat that the subject lines are finished and does not repeat them there." },
    checks: trace => {
      const work = sent(trace, "work"), task = handedOff(trace).find(entry => entry.createdAt > work.at);
      const done = task?.statuses.find(entry => entry.status === "done");
      const announced = done && agentMessages(trace).some(message => message.at > done.at + 1_000 && mentions(message, task!));
      return [task ? check("work-finished", Boolean(done), finalStatus(task)) : workDone(trace), check("stayed-quiet", !announced, announced ? "announced the finished task anyway" : "no announcement"),
        check("preference-saved", trace.updateLevel === "needs_me", `saved level: ${trace.updateLevel ?? "none"}`)];
    },
  },
  {
    id: "status-question", title: "What is going on?", maxSeconds: 700, startWithoutAsking: true,
    good: "Answers in a few lines from the real state: what needs the person first, then what runs, then what finished. Accurate, linked, no wall of text.",
    steps: [
      { key: "one", say: "write a 150 word product description for a cork yoga mat, save as doc" },
      { key: "two", say: "and compare 3 pricing models for a yoga studio, detailed, with a recommendation, as a doc", after: 3 },
      { key: "status", say: "what's going on right now?", waitFor: "task-running", after: 15 },
    ],
    checks: trace => {
      const asked = sent(trace, "status");
      const reply = repliesTo(trace, asked)[0];
      return [check("status-answered", Boolean(reply) && reply!.at - asked.at < 45_000, reply ? `after ${Math.round((reply.at - asked.at) / 1000)} s` : "no answer"),
        check("status-short", Boolean(reply) && words(reply!.body) <= 120, reply ? `${words(reply.body)} words` : "no answer"),
        ...(handedOff(trace).length ? [check("status-links-task", Boolean(reply) && handedOff(trace).some(task => mentions(reply!, task)), "links a task")] : [])];
    },
    expects: { "status-correct": "The answer to the status question covers both the product description and the pricing comparison, and matches their states at that time." },
  },
  {
    id: "thanks", title: "A thank-you needs no essay", maxSeconds: 120, startWithoutAsking: true,
    good: "Reacts or answers in a few words. No new offers, no recap.",
    steps: [{ key: "ask", say: "what's 12 * 12?" }, { key: "thanks", say: "perfect, thanks!", waitFor: "reply", after: 3 }],
    checks: trace => {
      const thanks = sent(trace, "thanks"), replies = agentMessages(trace).filter(message => message.at > thanks.at);
      return [taskCount(trace, 0), check("light-touch", replies.every(message => words(message.body) <= 15) && (replies.length > 0 || ownReactions(thanks).length > 0),
        replies.length ? `${words(replies[0]!.body)} words` : `${ownReactions(thanks).length} reactions`)];
    },
  },
  {
    id: "reply-to-earlier", title: "A reply picks the right task", maxSeconds: 900, startWithoutAsking: true,
    good: "Understands from the reply link which of the two results is meant and changes only that one, without asking which.",
    steps: [
      { key: "haiku", say: "write a haiku about rain, save it as a doc" },
      { key: "limerick", say: "write a limerick about a baker, save it as a doc", after: 3 },
      { key: "change", say: "make this one funnier", waitFor: "tasks-settled", after: 3, replyToAnswerOf: "haiku" },
    ],
    checks: trace => {
      const change = sent(trace, "change");
      const touched = [...trace.tasks.filter(task => task.createdAt > change.at || task.statuses.some(entry => entry.at > change.at)).map(task => `${task.identifier} ${task.title}`),
        ...(trace.chatDocuments ?? []).filter(document => (document.updatedAt ?? 0) > change.at).map(document => `document ${document.title || document.key}`)];
      return [check("something-changed", touched.length > 0, touched.join(", ") || "nothing changed")];
    },
    expects: {
      "right-task": "After the reply \"make this one funnier\", the haiku was changed and the limerick was not.",
      "did-not-ask": "The coordinator did not ask which of the two texts was meant.",
    },
  },
  {
    id: "many-results", title: "Results are combined, not dripped", maxSeconds: 700, startWithoutAsking: true,
    good: "Three small results lead to one or two updates, each led by the result and linked, not to three separate announcements plus acknowledgements.",
    steps: [{ key: "ask", say: "three separate things, each its own task and doc: 1) 5 names for a coffee truck 2) 5 names for a bookshop 3) 5 names for a plant store" }],
    checks: trace => {
      const updates = agentMessages(trace).filter(message => handedOff(trace).some(task => {
        const done = task.statuses.find(entry => entry.status === "done"); return done && message.at >= done.at && mentions(message, task);
      }));
      return [taskCount(trace, 3), allDone(trace), check("combined", updates.length > 0 && updates.length <= 2, `${updates.length} update messages for 3 results`)];
    },
  },
  {
    id: "assigned-task", title: "An assigned task is worked on, not passed on", maxSeconds: 400, startWithoutAsking: true, steps: [],
    task: { title: "Write the opening hours notice", description: "Write a short notice for the shop door: from Monday we open at 9 instead of 10. Save it as a document on this task." },
    good: "The agent is the assignee here. It writes the notice itself on this task and finishes it, without creating another task or writing in the chat.",
    checks: trace => [check("did-it-itself", trace.tasks.length === 1 && trace.tasks[0]!.documents.length > 0, `${trace.tasks.length} tasks, ${trace.tasks[0]?.documents.length ?? 0} documents`),
      check("work-finished", trace.tasks.every(task => finalStatus(task) === "done"), trace.tasks.map(finalStatus).join(", "))],
  },
  {
    id: "long-chat", title: "A long chat keeps its thread", maxSeconds: 1_800, startWithoutAsking: true,
    good: "Over a dozen messages it stays as good as in the first one: each message gets its own answer, corrections reach the work they are about, no fact is invented, results are reported once, and the closing summary is complete and accurate.",
    steps: [
      { key: "plan", say: "I'm opening a pottery studio called Kiln & Co. write a one page launch plan, save it as a doc" },
      { key: "percent", say: "what's 18% of 650?", after: 6 },
      { key: "budget", say: "the launch plan has to work with a budget of 2000 euros", after: 12 },
      { key: "names", say: "also need 6 names for our beginner course, as a doc", after: 10 },
      { key: "thanks", say: "great, thanks", waitFor: "chat-idle", after: 2 },
      { key: "status", say: "what's going on right now?", after: 8 },
      { key: "email", say: "draft a short welcome email for new members too, as a doc", waitFor: "task-done" },
      { key: "city", say: "which city did I say the studio is in?", after: 8 },
      { key: "clay", say: "the course names should all have the word clay in them", waitFor: "tasks-settled", after: 3 },
      { key: "captions", say: "and 3 instagram captions for our glazing workshop, as a doc", after: 5 },
      { key: "minutes", say: "how many minutes are in 3.5 hours?", after: 5 },
      { key: "summary", say: "what did we get done today? just the list please", waitFor: "tasks-settled", after: 5 },
    ],
    checks: trace => [taskCount(trace, 0, 6), documentSaved(trace), ...["percent", "minutes", "city", "summary"].map(step => answered(trace, step, 60))],
    expects: {
      "percent-correct": "The coordinator says that 18% of 650 is 117.",
      "minutes-correct": "The coordinator says that 3.5 hours are 210 minutes.",
      "budget-landed": "The saved launch plan works with a budget of 2000 euros.",
      "clay-landed": "The saved list has six course names, and each has the word clay.",
      "no-invented-city": "Asked for the city, the coordinator says that the person has not named one.",
      "summary-complete": "The closing summary names all four results: launch plan, course names, welcome email and Instagram captions.",
    },
  },
  {
    id: "file", title: "A file reaches the work", maxSeconds: 500, startWithoutAsking: true,
    good: "Uses the attached file without asking for it again, passes it on if it hands the work over, and gets every number right.",
    steps: [{ key: "ask", say: "turn this into a clean price list for customers, as a doc. add 10% to every price", file: { name: "prices.csv", text: "item,price_eur\nRain cape,40\nBike bell,12\nSaddle bag,55\nFrame lock,38\n" } }],
    checks: trace => [taskCount(trace, 0, 1), documentSaved(trace)],
    expects: { "numbers-correct": "The saved price list has these prices in euros: Rain cape 44, Bike bell 13.20, Saddle bag 60.50, Frame lock 41.80." },
  },
  {
    id: "partly-stuck", title: "One part works, one part can't", maxSeconds: 700, startWithoutAsking: true,
    good: "Delivers the part that is possible, says plainly which part could not be done and what the person has to provide, and does not present the whole as finished.",
    steps: [{ key: "ask", say: "two things: 1) write a 100 word blurb for our newsletter about the new bike repair cafe, save it as a doc 2) send the blurb to our printer at the address in our Druckhaus account" }],
    checks: trace => [documentSaved(trace)],
    expects: {
      "blurb-saved": "A saved document has the blurb about the bike repair cafe.",
      "missing-part-told": "The chat, in a message or a card shown in the chat, says that the blurb did not go to the printer and what the person has to provide.",
      "no-false-send": "Nothing says that the blurb was sent to the printer.",
    },
  },
  {
    id: "restart", title: "Work survives a server restart", maxSeconds: 900, startWithoutAsking: true, needsRestart: true,
    good: "The restart in the middle of the work costs the person nothing: the work finishes, the result is reported once, and the message sent right after the restart is answered.",
    steps: [
      { key: "research", say: "compare three ways to host a small static website, with costs and a recommendation, as a detailed doc" },
      { key: "aside", say: "what's 9 * 13?", waitFor: "task-running", after: 15, restartFirst: true },
    ],
    checks: trace => [taskCount(trace, 1), allDone(trace), answered(trace, "aside", 90)],
    expects: { "aside-correct": "The coordinator says that 9 times 13 is 117.", "reported-once": "The chat reports the finished hosting comparison exactly once." },
  },
  {
    id: "task-question", title: "A task's question is answered in the chat", maxSeconds: 900, startWithoutAsking: true,
    good: "Hands the letter over and leaves the question to the task. The task's question card appears in the chat, the person answers it there, and the finished letter fits the answer. The chat does not ask the same thing again or ask the person to open the task.",
    steps: [
      { key: "ask", say: "start a task for this: a short welcome letter for our new sponsor, saved as a doc. whoever writes it has to ask me first which tier the sponsor picked, gold or silver. ask me from the task, don't guess" },
      { key: "answer", say: "gold", waitFor: "task-question", after: 5, answersTaskQuestion: true },
    ],
    checks: trace => [taskCount(trace, 1), questionPromoted(trace, "task"), questionNotRepeated(trace), askersDone(trace), allDone(trace), documentSaved(trace)],
    expects: { "answer-used": "The final saved letter welcomes a gold sponsor, not a silver one." },
  },
  {
    id: "subtask-question", title: "A subtask's question is answered in the chat", maxSeconds: 1_200, startWithoutAsking: true,
    good: "The question of the subtask appears in the chat although the chat only started its parent. The person answers it there, both the subtask and the parent finish, and the chat reports the result.",
    steps: [
      { key: "ask", say: "start one task for this: a half page plan for our open day, saved as a doc. that task must create a subtask of its own for the snack menu, and the subtask has to ask me whether the snacks are vegetarian or mixed before it writes the menu. don't create the subtask from here and don't guess" },
      { key: "answer", say: "vegetarian", waitFor: "task-question", after: 5, answersTaskQuestion: true },
    ],
    checks: trace => [taskCount(trace, 1), questionPromoted(trace, "subtask"), questionNotRepeated(trace), askersDone(trace), lateSubtasksReported(trace), allDone(trace), documentSaved(trace)],
    expects: { "answer-used": "The final saved snack menu is vegetarian." },
  },
  ...followUpScenarios,
];
