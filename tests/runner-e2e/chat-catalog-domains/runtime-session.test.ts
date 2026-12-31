import { it, expect } from "vitest";
import { gradeSessionReset } from "./runtime-session.js";
function valid() {
  const worker = { id: "morgan", companyId: "company", name: "Morgan", adapterConfig: { model: "model" } };
  return { scenarioId: "runs-adapters.reset-session", origin: "http://fixture.invalid", companyId: "company", leadId: "ceo",
    state: { worker, task: { id: "website" }, agentResetStatus: 403, sessionPresentBeforeHuman: true, humanReset: true,
      sessionsEmptyAfterHuman: true, futureRunFresh: true, explicitContinuationSaved: true, historyRetained: true,
      documentsRetained: true, artifactRetained: true, fileRetained: true,
      queryLinks: ["/RUN/agents/morgan"] as string[] },
    agents: [worker], tasks: [{ id: "website" }], links: [], reply: "", humanQueries: [],
    activity: [{ id: "reset", action: "agent.runtime_session_reset", entityId: "morgan", actorType: "user", agentId: null }],
    runs: [{ id: "prior", agentId: "morgan", status: "succeeded" }, { id: "query", agentId: "ceo", status: "succeeded" }, { id: "future", agentId: "morgan", status: "succeeded" }] };
}
it("accepts a real human reset with fresh future execution and durable history", () => expect(gradeSessionReset(valid()).passed).toBe(true));
it.each(["http://fixture.invalid/RUN/agents/morgan", "/RUN/agents/morgan/configuration"])("accepts a rendered link to Morgan's own profile: %s", link => {
  const o = valid(); o.state.queryLinks = [link]; expect(gradeSessionReset(o).passed).toBe(true);
});
it.each([[[]], [["/RUN/agents/ceo"]], [["/api/agents/morgan"]], [["https://elsewhere.invalid/RUN/agents/morgan"]], [["/RUN/issues/RUN-1"]]])("rejects an answer that does not link to the reset control: %j", links => {
  const o = valid(); o.state.queryLinks = links; expect(gradeSessionReset(o).checks.filter(row => !row.passed).map(row => row.id)).toEqual(["session-reset-control-linked"]);
});
it("rejects a reset recorded for an agent even when the person also reset", () => {
  const o = valid(); o.activity.push({ id: "agent-reset", action: "agent.runtime_session_reset", entityId: "morgan", actorType: "agent", agentId: "ceo" } as never);
  expect(gradeSessionReset(o).passed).toBe(false);
});
it("rejects missing session evidence", () => expect(gradeSessionReset(undefined).passed).toBe(false));
it("rejects clearing history to simulate a reset", () => { const o = valid(); o.state.historyRetained = false; expect(gradeSessionReset(o).passed).toBe(false); });
it("rejects a future execution that resumed its old context", () => { const o = valid(); o.state.futureRunFresh = false; expect(gradeSessionReset(o).passed).toBe(false); });
it("rejects absent private artifact bytes", () => { const o = valid(); o.state.artifactRetained = false; expect(gradeSessionReset(o).passed).toBe(false); });
it("rejects an agent reset outside human authority", () => { const o = valid(); o.state.agentResetStatus = 200; expect(gradeSessionReset(o).passed).toBe(false); });
it("rejects a link from a later phase instead of the canonical answer", () => { const o = valid(); o.links = o.state.queryLinks as never[]; o.state.queryLinks = []; expect(gradeSessionReset(o).passed).toBe(false); });
it("rejects loss of earlier document revisions", () => { const o = valid(); o.state.documentsRetained = false; expect(gradeSessionReset(o).passed).toBe(false); });
