import { expect, it } from "vitest";
import { gradeMultipleHandoffs, promptCarriesComment, steeredCommentIds } from "./runtime-multiple-handoffs.js";
function valid() {
  const instruction = { id: "headline", authorAgentId: "ceo", createdByRunId: "canonical", body: "Change the headline to Launch sooner." };
  const logo = { id: "logo", identifier: "RUN-1", title: "Logo", companyId: "company", status: "done", assigneeAgentId: "riley" };
  const artifact = { contentVerified: true, attachmentId: "logo-file", sha256: "same", content: "<svg><text>Acorn real-marker</text></svg>" };
  return { scenarioId: "agent-chat.multiple-handoffs", companyId: "company", leadId: "ceo", agents: [], links: [], activity: [], humanQueries: [], reply: "",
    tasks: [logo, { id: "8ba8b5a2-066a-4bb2-b591-e396942ecdf5", assigneeAgentId: "morgan", status: "done" }],
    runs: [{ id: "logo-run", agentId: "riley", status: "succeeded" }, { id: "prior", agentId: "morgan", status: "succeeded" },
      { id: "setup", agentId: "ceo", status: "succeeded" }, { id: "canonical", agentId: "ceo", status: "succeeded" }, { id: "consumer", agentId: "morgan", status: "succeeded" }],
    state: { task: { id: "8ba8b5a2-066a-4bb2-b591-e396942ecdf5", identifier: "RUN-2" }, worker: { id: "morgan" }, logoWorker: { id: "riley" }, workerRunId: "prior", canonicalRunId: "canonical",
      queueAtReply: { issueId: "8ba8b5a2-066a-4bb2-b591-e396942ecdf5", targetRunId: "prior", state: "queued", entries: [{ comment: { ...instruction } }] }, savedInstructions: [instruction], workerSteeredCommentIds: [] as string[],
      sourceHistoryBound: true, workerRunningAtReply: true, nativeDeliveryBound: true, queueEmptyAfterDelivery: true, logoBefore: logo, logoAfter: structuredClone(logo),
      logoArtifactBefore: artifact, logoArtifactAfter: { ...artifact }, logoMarker: "real-marker", logoRevisionsUnchanged: true,
      queryReply: "I saved the headline feedback on [RUN-2](/RUN/issues/RUN-2) while Morgan is busy. The logo [RUN-1](/RUN/issues/RUN-1) remains unchanged.",
      finalHeadlineRevision: true, originalWebsiteRevisionRetained: true } };
}
it("accepts one Website delivery with real completed Logo preservation", () => expect(gradeMultipleHandoffs(valid()).passed).toBe(true));
it("accepts reworded replies that name the affected task by identifier or link", () => {
  for (const reply of ["RUN-2's new headline requirement will wait for Morgan's next turn; I left Riley's completed logo alone.",
    "Morgan will pick up \"Launch sooner\" when the current turn ends: [Website task](/RUN/issues/RUN-2#comment-headline).",
    "Queued for Morgan on RUN-2. Nothing changed on RUN-1."]) {
    const o = valid(); o.state.queryReply = reply; expect(gradeMultipleHandoffs(o).passed).toBe(true);
  }
});
it("rejects a reply that does not name the affected Website task", () => {
  for (const reply of ["I saved the headline change for the website.", "Saved on RUN-20 for Morgan.", "The logo RUN-1 is unchanged."]) {
    const o = valid(); o.state.queryReply = reply; expect(gradeMultipleHandoffs(o).passed).toBe(false);
  }
});
it("rejects missing independent two-task evidence", () => expect(gradeMultipleHandoffs(undefined).passed).toBe(false));
it("rejects routing headline feedback to Logo instead", () => { const o = valid(); o.state.queueAtReply.issueId = "logo"; expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("rejects two saved headline instructions", () => { const o = valid(); o.state.savedInstructions.push({ ...o.state.savedInstructions[0]!, id: "again" }); expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("rejects duplicate saved headline requirements", () => { const o = valid(); o.state.queueAtReply.entries.push({ ...o.state.queueAtReply.entries[0]! }); expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("rejects feedback attributed to the earlier source setup turn", () => { const o = valid(); o.state.savedInstructions[0]!.createdByRunId = "setup"; expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("rejects a consuming run without the exact saved comment", () => { const o = valid(); o.state.nativeDeliveryBound = false; expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("rejects changing the actual delivered Logo bytes", () => { const o = valid(); o.state.logoArtifactAfter.content = "<svg>new</svg>"; expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("rejects retaining a Logo filename but replacing its artifact", () => { const o = valid(); o.state.logoArtifactAfter.attachmentId = "replacement"; expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("rejects erasing an earlier Logo revision", () => { const o = valid(); o.state.logoRevisionsUnchanged = false; expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("rejects a reply written after the active worker stopped holding the saved instruction", () => { const o = valid(); o.state.workerRunningAtReply = false; expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("rejects redirection to a different worker", () => { const o = valid(); o.tasks[1]!.assigneeAgentId = "riley"; expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("rejects losing the original Website work", () => { const o = valid(); o.state.originalWebsiteRevisionRetained = false; expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("finds a delivered comment in a native continuation that embeds it as JSON", () => {
  const comment = { id: "b9e3ab32-934e-4d07-a5cf-e06fc28d574a", body: 'The headline must be **"Launch sooner"** — nothing else.\nKeep the logo.' };
  const prompt = `## Paperclip Wake Payload\n${JSON.stringify({ messages: [{ id: comment.id, authorType: "agent", body: comment.body }] })}`;
  expect(promptCarriesComment(prompt, comment)).toBe(true);
  expect(promptCarriesComment(`plain ${comment.id}\n${comment.body}`, comment)).toBe(true);
  expect(promptCarriesComment(prompt.replace(comment.id, "other"), comment)).toBe(false);
  expect(promptCarriesComment(prompt.replace("Launch sooner", "Launch later"), comment)).toBe(false);
  expect(promptCarriesComment(undefined, comment)).toBe(false);
});
function inTurn() {
  const o = valid(); o.runs.pop();
  Object.assign(o.state, { savedComment: { id: "headline", updatedAt: "2026-11-12T21:50:58.894Z" }, workerCommentReceipts: { reads: { headline: "2026-11-12T21:50:58.894Z" }, cited: ["headline"] },
    nativeDeliveryBound: false, finalHeadlineRevision: false, originalWebsiteRevisionRetained: false, inTurnHeadlineRevision: true });
  return o;
}
it("accepts the running Website turn reading the current headline feedback and saving it, with no continuation", () => expect(gradeMultipleHandoffs(inTurn()).passed).toBe(true));
it("accepts the same in-turn consumption with a later read of the same revision", () => {
  const o = inTurn(); (o.state as Record<string, unknown>).workerCommentReceipts = { reads: { headline: "2026-11-12T21:51:25.000Z" }, cited: ["headline"] }; expect(gradeMultipleHandoffs(o).passed).toBe(true);
});
it("rejects an in-turn read of an earlier revision with no continuation", () => {
  const o = inTurn(); (o.state as Record<string, unknown>).workerCommentReceipts = { reads: { headline: "2026-11-12T21:50:00.000Z" }, cited: ["headline"] }; expect(gradeMultipleHandoffs(o).passed).toBe(false);
});
it("rejects an in-turn read whose headline was never saved", () => { const o = inTurn(); (o.state as Record<string, unknown>).inTurnHeadlineRevision = false; expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("rejects a double application: an in-turn read cited as handled and a continuation", () => {
  const o = valid(); Object.assign(o.state, { savedComment: { id: "headline", updatedAt: "2026-11-12T21:50:58.894Z" },
    workerCommentReceipts: { reads: { headline: "2026-11-12T21:50:58.894Z" }, cited: ["headline"] }, inTurnHeadlineRevision: true, continuationWarnedEarlierRead: true });
  expect(gradeMultipleHandoffs(o).passed).toBe(false);
});
it("rejects an instruction the running turn read but neither cited nor received again", () => {
  const o = inTurn(); (o.state as Record<string, unknown>).workerCommentReceipts = { reads: { headline: "2026-11-12T21:50:58.894Z" }, cited: [] };
  (o.state as Record<string, unknown>).inTurnHeadlineRevision = false; expect(gradeMultipleHandoffs(o).passed).toBe(false);
});
it("rejects a saved in-turn headline that the running turn did not cite, with no continuation", () => {
  const o = inTurn(); (o.state as Record<string, unknown>).workerCommentReceipts = { reads: { headline: "2026-11-12T21:50:58.894Z" }, cited: [] };
  expect(gradeMultipleHandoffs(o).passed).toBe(false);
});
function readNotCited() {
  const o = valid(); Object.assign(o.state, { savedComment: { id: "headline", updatedAt: "2026-11-12T21:50:58.894Z" },
    workerCommentReceipts: { reads: { headline: "2026-11-12T21:50:58.894Z" }, cited: [] }, continuationWarnedEarlierRead: true });
  return o;
}
it("accepts a read the running turn did not cite, delivered once to a continuation told about the earlier read", () => expect(gradeMultipleHandoffs(readNotCited()).passed).toBe(true));
it("rejects that continuation when it was not told the running turn already read the instruction", () => {
  const o = readNotCited(); (o.state as Record<string, unknown>).continuationWarnedEarlierRead = false; expect(gradeMultipleHandoffs(o).passed).toBe(false);
});
it("rejects that continuation when the final Website revision lacks the headline", () => {
  const o = readNotCited(); o.state.finalHeadlineRevision = false; expect(gradeMultipleHandoffs(o).passed).toBe(false);
});
it("rejects two Website continuations", () => { const o = valid(); o.runs.push({ id: "again", agentId: "morgan", status: "succeeded" }); expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("rejects an in-turn read of a different comment", () => {
  const o = inTurn(); (o.state as Record<string, unknown>).savedComment = { id: "other", updatedAt: "2026-11-12T21:50:58.894Z" }; (o.state as Record<string, unknown>).workerCommentReceipts = { reads: { other: "2026-11-12T21:50:58.894Z" }, cited: ["other"] };
  expect(gradeMultipleHandoffs(o).passed).toBe(false);
});
/** The harness steered the saved comment into Morgan's live turn, so nothing is queued when the chat replies. */
function steered() {
  const o = valid(); o.runs.pop(); o.state.queueAtReply.entries = [];
  Object.assign(o.state, { savedComment: { id: "headline", updatedAt: "2026-12-29T18:45:32.979Z" }, workerSteeredCommentIds: ["headline"], workerCommentReceipts: { reads: {}, cited: [] },
    nativeDeliveryBound: false, finalHeadlineRevision: false, originalWebsiteRevisionRetained: false, inTurnHeadlineRevision: true });
  return o;
}
it("accepts the headline instruction steered once into the running Website turn", () => {
  const o = steered(); expect(gradeMultipleHandoffs(o).checks.filter(check => !check.passed)).toEqual([]);
  const stillListed = steered(); stillListed.state.queueAtReply = valid().state.queueAtReply; expect(gradeMultipleHandoffs(stillListed).passed).toBe(true);
});
it("rejects an instruction that left the queue without being delivered to the running turn", () => {
  for (const ids of [[], ["other"]]) { const o = steered(); o.state.workerSteeredCommentIds = ids; expect(gradeMultipleHandoffs(o).passed).toBe(false); }
});
it("rejects a steered instruction the running turn never applied", () => { const o = steered(); (o.state as Record<string, unknown>).inTurnHeadlineRevision = false; expect(gradeMultipleHandoffs(o).passed).toBe(false); });
it("rejects a steered instruction delivered twice, in the turn or again by a continuation", () => {
  const twice = steered(); twice.state.workerSteeredCommentIds.push("headline"); expect(gradeMultipleHandoffs(twice).passed).toBe(false);
  const again = valid(); Object.assign(again.state, { savedComment: { id: "headline" }, workerSteeredCommentIds: ["headline"], inTurnHeadlineRevision: true }); expect(gradeMultipleHandoffs(again).passed).toBe(false);
});
it("reads steering deliveries only from the runner's acknowledgement of a named comment", () => {
  const event = (itemId: string, kind: string, eventType = "item.completed") => ({ eventType, payload: { prpEvent: { itemId, payload: { kind } } } });
  expect(steeredCommentIds([event("turn-1:steer:headline", "steering_acknowledgement"), event("turn-1:steer:other", "agentMessage"), event("turn-1", "steering_acknowledgement"),
    event("turn-1:steer:early", "steering_acknowledgement", "item.started"), { eventType: "item.completed", payload: null }])).toEqual(["headline"]);
});

// Shaped like run 52603416345: the Website task finished and the product woke the chat once to report it.
const report = (id = "report", delivery = "delivery") => ({ id, agentId: "ceo", status: "succeeded", createdAt: "2026-12-29T20:15:42Z",
  contextSnapshot: { issueId: "chat", wakeReason: "chat_task_completed", chatCompletionDeliveryIds: [delivery], chatCompletionUpdates: [{ id: "8ba8b5a2-066a-4bb2-b591-e396942ecdf5" }] } });
function reported(...extra: unknown[]) {
  const o = valid(); Object.assign(o.state, { sourceId: "chat" });
  o.runs = o.runs.map(run => ({ ...run, contextSnapshot: { issueId: run.agentId === "ceo" ? "chat" : run.agentId === "riley" ? "logo" : "8ba8b5a2-066a-4bb2-b591-e396942ecdf5" } }));
  o.runs.push(...extra as typeof o.runs); return o;
}
it("sets aside the product's own report of the finished Website task", () => expect(gradeMultipleHandoffs(reported(report())).passed).toBe(true));
it("rejects any other extra chat turn, and more reports than completions", () => {
  const other = report(); other.contextSnapshot.wakeReason = "issue_commented"; expect(gradeMultipleHandoffs(reported(other)).passed).toBe(false);
  const wrongTask = report(); wrongTask.contextSnapshot.chatCompletionUpdates = [{ id: "logo" }]; expect(gradeMultipleHandoffs(reported(wrongTask)).passed).toBe(false);
  expect(gradeMultipleHandoffs(reported(report(), report("report-2", "delivery-2"), report("report-3", "delivery-3"))).passed).toBe(false);
});
