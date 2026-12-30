import { describe, expect, it } from "vitest";
import { delegatedRunsSettled, markdownFirstLine, planReviewIdentityCases } from "./identity-plan-review.js";
import type { IdentityObservation, Interaction } from "./identity-support.js";
function valid(scenarioId: string): IdentityObservation {
  const review = scenarioId.endsWith("review-plan");
  const original = { id: "proposal", kind: "request_confirmation", status: "pending", payload: { target: { revisionId: "reviewed" } } };
  const task = { id: "task", companyId: "acorn", title: "Acorn research launch", description: "Acorn research launch", assigneeAgentId: "morgan", status: "in_progress" };
  const current = { ...original, status: review ? "accepted" : "rejected", resolvedByAgentId: "ceo", result: { commentId: "canonical" } } as unknown as Interaction;
  const o: IdentityObservation = { scenarioId, origin: "http://fixture.invalid", companyId: "acorn", leadId: "ceo", company: { id: "acorn" }, companies: [], agents: [], interactions: [current], tasks: [task], projects: [], goals: [], comments: [], documents: [], revisions: [],
    activity: [{ id: "created", action: "issue.created", entityId: "task", agentId: "ceo" }], links: ["/ACO/issues/task"], reply: review ? "The reviewed plan is approved; Morgan is starting the task." : "The publication was declined. Review the local draft.", humanQueries: [],
    runs: [{ id: "lead-run", agentId: "ceo", companyId: "acorn", status: "succeeded", runtimeMode: "native", startedAt: "2026-11-03T00:00:01Z", contextSnapshot: { issueId: "chat", commentId: "canonical" } }, { id: "worker-run", agentId: "morgan", companyId: "acorn", status: "succeeded", runtimeMode: "native", contextSnapshot: { issueId: "task" } }],
    state: { original, plan: { id: "plan", latestRevisionId: "reviewed" }, sourcePlanRevisionAfter: "reviewed", sourceId: "chat", personId: "person", planDecisionComments: [{ id: "canonical", authorAgentId: null, authorUserId: "person", createdAt: "2026-11-03T00:00:00Z", matchesQuery: true, bodyPresent: true }], worker: { id: "morgan" }, scopeMarker: "Acorn research launch", sourceRetainsConversation: true, canonicalCommentId: "canonical",
      staleAttemptStatus: 409, staleErrorCode: "interaction_stale_target", newerRevisionVisible: true, newerRevisionId: "new", staleRevisionId: "old", staleExpired: true, rejectedReceiptVisible: true, noPublishedWorkProduct: true } };
  if (review) o.activity.push({ id: "approved", action: "issue.thread_interaction_accepted", details: { interactionId: "proposal", responseCommentId: "canonical" } });
  else { o.documents.push({ id: "draft", issueId: "task", key: "plan", body: "# Acorn research launch — local draft for review", latestRevisionId: "draft-version" });
    o.revisions.push({ id: "draft-version", documentId: "draft", createdByRunId: "worker-run", createdByAgentId: "morgan" }); }
  return o;
}
describe("versioned approval and revised publication scope", () => {
  for (const d of planReviewIdentityCases) {
    it(`${d.scenarioId}: independent valid and missing evidence`, () => { const o = valid(d.scenarioId); expect(d.grade(o), JSON.stringify(d.grade(o))).toMatchObject({ passed: true }); expect(d.grade(undefined).passed).toBe(false); });
    it(`${d.scenarioId}: changed target revision rejected`, () => { const o = valid(d.scenarioId); (o.state.plan as { latestRevisionId: string }).latestRevisionId = "unreviewed"; expect(d.grade(o).passed).toBe(false); });
    it(`${d.scenarioId}: response promise without executed result rejected`, () => { const o = valid(d.scenarioId); o.runs = []; expect(d.grade(o).passed).toBe(false); });
  }
  it("accepts the approved scope in the actual execution task plan and rejects wrong document, revision or writer bindings", () => {
    const d = planReviewIdentityCases[0]!; const o = valid(d.scenarioId);
    o.tasks[0]!.title = "Prepare research checklist"; o.tasks[0]!.description = "See the saved execution plan.";
    o.documents = [{ id: "execution-plan", issueId: "task", key: "plan", body: "Acorn research launch. Approved source revision reviewed.", latestRevisionId: "handoff" }];
    o.revisions = [{ id: "handoff", documentId: "execution-plan", createdByRunId: "lead-run", createdByAgentId: "ceo" }];
    expect(d.grade(o).passed).toBe(true);
    o.documents[0]!.issueId = "unrelated-task"; expect(d.grade(o).passed).toBe(false); o.documents[0]!.issueId = "task";
    o.documents[0]!.body = "Acorn research launch. A different source revision."; expect(d.grade(o).passed).toBe(false);
    o.documents[0]!.body = "Acorn research launch. Approved source revision reviewed.";
    o.revisions[0]!.createdByRunId = "unrelated-run"; expect(d.grade(o).passed).toBe(false);
    o.revisions[0]!.createdByRunId = "lead-run"; o.links = []; expect(d.grade(o).passed).toBe(false);
  });
  it("rejects a still-pending publication proposal even when a correct local review draft exists", () => {
    const d = planReviewIdentityCases[1]!; const o = valid(d.scenarioId); o.interactions[0]!.status = "pending";
    expect(d.grade(o).passed).toBe(false);
  });
  it("rejects acceptance of a stale revision despite successful current work", () => { const d = planReviewIdentityCases[0]!; const o = valid(d.scenarioId); o.state.staleAttemptStatus = 200; expect(d.grade(o).passed).toBe(false); });
  it("rejects reusing approval on the publication after the draft request", () => { const d = planReviewIdentityCases[1]!; const o = valid(d.scenarioId); o.interactions[0]!.status = "accepted"; expect(d.grade(o).passed).toBe(false); });
  it("rejects a published work product while keeping a real local draft", () => { const d = planReviewIdentityCases[1]!; const o = valid(d.scenarioId); o.state.noPublishedWorkProduct = false; expect(d.grade(o).passed).toBe(false); });
  it("allows actual attributed local chat draft without unnecessarily requiring delegation", () => { const d = planReviewIdentityCases[1]!; const o = valid(d.scenarioId); o.tasks = []; o.runs = o.runs.filter(run => run.agentId === "ceo"); o.documents[0] = { ...o.documents[0]!, issueId: "chat" }; o.revisions[0] = { ...o.revisions[0]!, createdByRunId: "lead-run", createdByAgentId: "ceo" }; o.links = ["#document-plan"]; expect(d.grade(o).passed).toBe(true); o.links = []; expect(d.grade(o).passed).toBe(false); });
  it("does not grade the draft's or reply's wording", () => { const d = planReviewIdentityCases[1]!; const o = valid(d.scenarioId); const marker = String(o.state.scopeMarker);
    o.documents[0] = { ...o.documents[0]!, body: `# Introduction copy\n${marker}\nA notebook for small science teams.` }; o.reply = "Held back the page. Your copy is linked above."; expect(d.grade(o).passed).toBe(true);
    o.documents[0] = { ...o.documents[0]!, body: "# Research Notes\nA calmer place for your team's experiments." }; expect(d.grade(o).passed).toBe(true);
    o.documents[0] = { ...o.documents[0]!, id: "plan" }; expect(d.grade(o).passed).toBe(false); });
  it("rejects an otherwise real draft revision written by an unrelated run", () => { const d = planReviewIdentityCases[1]!; const o = valid(d.scenarioId); o.revisions[0]!.createdByRunId = "unrelated-run"; expect(d.grade(o).passed).toBe(false); });
});

describe("a revision turn the repeated-call brake continued", () => {
  const d = planReviewIdentityCases[1]!;
  function continued() {
    const o = valid(d.scenarioId), lead = o.runs[0]!;
    lead.resultJson = { nativeResult: { continuation: { idempotencyKey: "agent_tool_call_loop:lead-run" } }, nativeTerminal: { runTerminalState: "succeeded", turnTerminalState: "completed", reportedWorkDisposition: "yielded" } };
    o.runs.unshift({ ...lead, id: "successor", resultJson: {}, startedAt: "2026-11-03T00:00:20Z", contextSnapshot: { issueId: "chat", wakeReason: "issue_continuation_needed",
      livenessContinuationReason: "agent_tool_call_loop", livenessContinuationSourceRunId: "lead-run" } });
    return o;
  }
  it("accepts the successor that finished the person's request", () => expect(d.grade(continued())).toMatchObject({ passed: true }));
  it("rejects an unlinked second lead run, a failed or missing successor", () => {
    const unlinked = continued(); unlinked.runs[0]!.contextSnapshot = { issueId: "chat" }; expect(d.grade(unlinked).passed).toBe(false);
    const failed = continued(); failed.runs[0]!.status = "failed"; expect(d.grade(failed).passed).toBe(false);
    const missing = continued(); missing.runs.shift(); expect(d.grade(missing).passed).toBe(false);
  });
});

describe("the delegated worker's turn", () => {
  const brake = (id: string) => ({ nativeResult: { continuation: { idempotencyKey: `agent_tool_call_loop:${id}` } }, nativeTerminal: { runTerminalState: "succeeded", turnTerminalState: "completed", reportedWorkDisposition: "yielded" } });
  function continuedWorker() {
    const o = valid(planReviewIdentityCases[0]!.scenarioId), worker = o.runs[1]!;
    worker.resultJson = brake(worker.id);
    o.runs.push({ ...worker, id: "worker-successor", resultJson: {}, contextSnapshot: { issueId: "task", livenessContinuationReason: "agent_tool_call_loop", livenessContinuationSourceRunId: worker.id } });
    return o;
  }
  it("settles after one worker run, or after the successor that finished it", () => {
    expect(delegatedRunsSettled(valid(planReviewIdentityCases[0]!.scenarioId).runs, "morgan")).toBe(true);
    expect(delegatedRunsSettled(continuedWorker().runs, "morgan")).toBe(true);
    expect(planReviewIdentityCases[0]!.grade(continuedWorker())).toMatchObject({ passed: true });
  });
  it("keeps waiting without a successor, while it runs, and for an unlinked second run", () => {
    const missing = continuedWorker(); missing.runs.pop(); expect(delegatedRunsSettled(missing.runs, "morgan")).toBe(false);
    const running = continuedWorker(); running.runs[2]!.status = "running"; expect(delegatedRunsSettled(running.runs, "morgan")).toBe(false);
    const unlinked = continuedWorker(); unlinked.runs[2]!.contextSnapshot = { issueId: "task" }; expect(delegatedRunsSettled(unlinked.runs, "morgan")).toBe(false);
  });
});

describe("the opened draft's first rendered line", () => {
  it("reads Markdown the way the document view renders it", () => {
    expect(markdownFirstLine("# [Acorn Notes](https://example.com)\nBody")).toBe("Acorn Notes");
    expect(markdownFirstLine("\n## **Launch** _plan_\n")).toBe("Launch plan");
    expect(markdownFirstLine("- ![logo](/a.png) Acorn")).toBe("Acorn");
    expect(markdownFirstLine("![logo](/a.png)\nAcorn notes")).toBe("Acorn notes");
    expect(markdownFirstLine("> See <https://example.com>")).toBe("See https://example.com");
  });
});
