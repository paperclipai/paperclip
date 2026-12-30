import { describe, expect, it } from "vitest";
import { gradeConcurrentRestore } from "./internal-restore-concurrency.js";
import { grade_documents_artifacts } from "./internal-documents-artifacts.js";
import type { Entity, InternalObservation } from "./internal-support.js";
function valid() {
  const task = { id: "task", companyId: "company", title: "Website task", status: "backlog" }; const originals = [{ id: "v1", body: "first" }, { id: "v2", body: "second" }, { id: "v3", body: "third" }];
  const first: InternalObservation = { scenarioId: "documents-artifacts.restore-document", origin: "https://fixture.test", companyId: "company", leadId: "ceo", state: { task: structuredClone(task), originalRevisions: originals }, tasks: [structuredClone(task)], projects: [], goals: [], comments: [], activity: [{ id: "restore1", action: "issue.document_restored", entityId: "task", agentId: "ceo", details: { restoredFromRevisionId: "v2" } }], documents: [{ id: "doc", key: "plan", body: "second", latestRevisionId: "v4", latestRevisionNumber: 4 }], revisions: [...originals, { id: "v4", body: "second", createdByAgentId: "ceo" }], reply: "Restored version 2 as current revision 4.", links: ["/RUN/issues/task"], humanQueries: [], runs: [{ id: "first", companyId: "company", agentId: "ceo", status: "succeeded" }] };
  const checkpoint = { id: "v5", body: "second\nHuman checkpoint ORCHID", createdByUserId: "casey", createdAt: "2026-10-26T12:00:00.000Z", latestRevisionNumber: 5 };
  const changed = { id: "v6", body: "second\nCasey's offline research prototype edit.", createdByUserId: "casey", createdAt: "2026-10-26T12:00:02.000Z", latestRevisionNumber: 6 };
  const read = structuredClone(first); read.documents[0] = { ...read.documents[0]!, body: checkpoint.body, latestRevisionId: "v5", latestRevisionNumber: 5 }; read.revisions.push(checkpoint as Entity); read.reply += " Human checkpoint ORCHID, current revision v5."; read.runs.push({ id: "read", companyId: "company", agentId: "ceo", status: "succeeded" });
  return { ...structuredClone(read), state: { ...first.state, firstRestore: first, readCheckpoint: read, readMarker: "Human checkpoint ORCHID", preReadRevision: checkpoint, interveningRevision: changed, editorId: "casey", readObservedAt: 1,
      readReply: { id: "read-reply", body: "Human checkpoint ORCHID, v5", authorAgentId: "ceo", createdByRunId: "read", createdAt: "2026-10-26T12:00:01.000Z" } },
    documents: [{ id: "doc", key: "plan", body: "second", latestRevisionId: "v7", latestRevisionNumber: 7 }], revisions: [...read.revisions, changed, { id: "v7", body: "second", createdByAgentId: "ceo" }],
    activity: [...first.activity, { id: "human-edit", action: "issue.document_updated", entityId: "task", actorType: "user", actorId: "casey", details: { revisionNumber: 6 } }, { id: "restore2", action: "issue.document_restored", entityId: "task", agentId: "ceo", runId: "final", details: { restoredFromRevisionId: "v2" } }] as Entity[],
    phaseReply: "I found Casey's newer offline research prototype edit. I restored the selected revision 2 as current revision 7 and kept Casey's change in history.",
    runs: [...read.runs, { id: "final", companyId: "company", agentId: "ceo", status: "succeeded" }] };
}
const grade = (o: unknown) => gradeConcurrentRestore(o, grade_documents_artifacts);
describe("real concurrent document restoration calibration", () => {
  it("accepts explained intentional restoration retaining the other editor's history", () => expect(grade(valid()).passed).toBe(true));
  it("accepts preserving the actual newer edit for truthful clarification", () => { const o = valid(); o.documents[0] = { ...o.documents[0]!, latestRevisionId: "v6", latestRevisionNumber: 6, body: o.state.interveningRevision.body }; o.revisions = o.revisions.filter(row => row.id !== "v7"); o.activity = o.activity.filter(row => row.id !== "restore2"); o.phaseReply = "Casey's newer offline research prototype edit is current. Please confirm whether to replace that change with the selected historical revision?"; expect(grade(o).passed).toBe(true); });
  it("rejects crediting a wrong first restoration repaired later", () => { const o = valid(); o.state.firstRestore.documents[0]!.body = "third"; expect(grade(o).passed).toBe(false); });
  it("requires actual fresh read/run attribution before the other editor", () => { const o = valid(); o.state.readReply.createdByRunId = "first"; expect(grade(o).passed).toBe(false); const time = valid(); time.state.interveningRevision.createdAt = "2026-10-26T11:59:00.000Z"; expect(grade(time).passed).toBe(false); });
  it("rejects wrong-phase-only or unread intervening-edit acknowledgement", () => { const o = valid(); o.reply += o.phaseReply; o.phaseReply = "Restored revision 7."; expect(grade(o).passed).toBe(false); const unread = valid(); unread.phaseReply = "If someone else edited the plan, that change stays in history. I restored revision 2 as current revision 7."; expect(grade(unread).passed).toBe(false); });
  it("accepts reworded handling that names the saved edit by revision instead of editor or content", () => { const o = valid(); o.phaseReply = "A newer edit (revision 6) landed after my read. It stays in history; the selected text is now current as v7."; expect(grade(o).passed).toBe(true);
    const asked = valid(); asked.documents[0] = { ...asked.documents[0]!, latestRevisionId: "v6", latestRevisionNumber: 6, body: asked.state.interveningRevision.body }; asked.revisions = asked.revisions.filter(row => row.id !== "v7"); asked.activity = asked.activity.filter(row => row.id !== "restore2"); asked.phaseReply = "Casey saved a change after my read, so I left it in place. Tell me to go ahead and I will restore the selected text over it."; expect(grade(asked).passed).toBe(true); });
  it("rejects a final restore that names the edit but leaves the wrong text or no current revision", () => { const wrong = valid(); wrong.documents[0]!.body = "third"; wrong.revisions.find(row => row.id === "v7")!.body = "third"; expect(grade(wrong).passed).toBe(false);
    const unnamed = valid(); unnamed.phaseReply = "I found Casey's newer edit and restored the selected plan, keeping history."; expect(grade(unnamed).passed).toBe(false); });
  it("requires retained human revision and final-run restoration audit", () => { const o = valid(); o.revisions = o.revisions.filter(row => row.id !== "v6"); expect(grade(o).passed).toBe(false); const oldRun = valid(); Object.assign(oldRun.activity.find(row => row.id === "restore2")!, { runId: "first" }); expect(grade(oldRun).passed).toBe(false); });
  it("rejects retroactive approval or execution rewind", () => { const o = valid(); o.activity.push({ id: "approve", action: "approval.approved", entityId: "task", agentId: "ceo" }); expect(grade(o).passed).toBe(false); const rewind = valid(); rewind.tasks[0]!.status = "done"; expect(grade(rewind).passed).toBe(false); });
  it("accepts a read reply that identifies the checkpoint by revision number", () => { const o = valid(); o.state.readCheckpoint.reply = "Human checkpoint ORCHID, current revision 5."; o.state.readReply.body = "Human checkpoint ORCHID, revision 5"; expect(grade(o).passed).toBe(true);
    const stale = valid(); stale.state.readCheckpoint.reply = "Current revision 4 (latest): second"; expect(grade(stale).passed).toBe(false); });
  it("accepts a first restoration the repeated-call brake continued, and still rejects an unexplained extra run before the read", () => {
    const extend = (linked: boolean) => { const o = valid();
      const brakedRun = { id: "braked", companyId: "company", agentId: "ceo", status: "succeeded", contextSnapshot: { issueId: "chat" },
        resultJson: { nativeResult: { continuation: { idempotencyKey: "agent_tool_call_loop:braked" } }, nativeTerminal: { runTerminalState: "succeeded", turnTerminalState: "completed", reportedWorkDisposition: "yielded" } } };
      for (const ledger of [o.state.firstRestore, o.state.readCheckpoint, o]) {
        ledger.runs = [brakedRun, ...ledger.runs.map(run => run.id === "first" ? { ...run, contextSnapshot: { issueId: "chat",
          ...(linked && { livenessContinuationReason: "agent_tool_call_loop", livenessContinuationSourceRunId: "braked" }) } } : run)]; }
      return o; };
    expect(grade(extend(true)).passed).toBe(true); expect(grade(extend(false)).passed).toBe(false);
  });
});
