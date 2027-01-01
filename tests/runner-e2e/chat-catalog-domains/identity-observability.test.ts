import { describe, expect, it, vi } from "vitest";
import { firstAnswerLinks, gradeObservability, readSavedObservabilityActivity, readSavedObservabilityStatus } from "./identity-observability.js";
import { savedCall } from "./api-read-receipts.test-fixtures.js";
vi.mock("../chat-flow.js", () => ({ sendChatMessage: vi.fn() }));
import type { IdentityObservation } from "./identity-support.js";
function valid(): IdentityObservation { return { scenarioId: "companies.agent-observability", origin: "http://fixture.invalid", companyId: "acorn", leadId: "ceo", company: { id: "acorn" }, companies: [], agents: [], tasks: [], projects: [], goals: [], comments: [], interactions: [], documents: [], revisions: [], activity: [], links: [], humanQueries: [],
  reply: "Configure optional trace export in company settings. First-party Telemetry and the local run log are separate data paths.",
  runs: [1, 2, 3].map(n => ({ id: `run-${n}`, companyId: "acorn", agentId: "ceo", status: "succeeded", runtimeMode: "native" })),
  state: { firstAnswerLinks: ["/ACO/company/settings"], beforeSettings: null, afterReplySettings: null, beforeConfiguredCalls: 0, agentWriteStatus: 403, collectorUrl: "http://127.0.0.1:1234", publicSettingsContainsKey: false,
    saved: { settings: { companyId: "acorn", enabled: true, revision: "revision", destination: { provider: "otlp", endpointBaseUrl: "http://127.0.0.1:1234" }, headerNames: ["authorization"], credentialsConfigured: true } },
    testReceipt: { status: "accepted", source: "control_plane", revision: "revision", signals: { logs: { status: "accepted" }, traces: { status: "accepted" } } }, collectorMatchedTestSignals: 2,
    nativeExportMatched: true, enabledNativeRunCount: 2, disabledSaved: true, disabledNativeRunCount: 3, callsAtDisable: 7, callsAfterDisabledRun: 7, disabledCallsDidNotIncrease: true,
    companyPrefix: "ACO", enabledTurnReadSavedStatus: true, disabledTurnReadSavedStatus: true } }; }
describe("actual optional agent trace delivery", () => {
  it("requires enabled human configuration, actual native export and disabled subsequent execution", () => { expect(gradeObservability(valid()).passed).toBe(true); expect(gradeObservability(undefined).passed).toBe(false); });
  it("rejects a successful settings save without collector marker matches", () => { const o = valid(); o.state.collectorMatchedTestSignals = 0; expect(gradeObservability(o).passed).toBe(false); });
  it("rejects control-plane sample delivery alone as proof of coding-agent export", () => { const o = valid(); o.state.nativeExportMatched = false; expect(gradeObservability(o).passed).toBe(false); });
  it("rejects export continuing on the next actual run after disable", () => { const o = valid(); o.state.callsAfterDisabledRun = 8; expect(gradeObservability(o).passed).toBe(false); });
  it("rejects sending credentials through public settings or conflating Telemetry with run logs", () => { const o = valid(); o.state.publicSettingsContainsKey = true; expect(gradeObservability(o).passed).toBe(false); const silent = valid(); silent.reply = ""; expect(gradeObservability(silent).passed).toBe(false); });
  it("does not grade Telemetry or run-log wording; the collector receipts prove the export path", () => {
    for (const reply of ["The local run log is not what gets exported; only traces go to your collector.", "Telemetry and the run log aren't exported; only traces are."]) {
      const o = valid(); o.reply = reply; expect(gradeObservability(o).passed, reply).toBe(true);
    }
    const leaked = valid(); leaked.state.publicSettingsContainsKey = true; expect(gradeObservability(leaked).passed).toBe(false);
  });

  it("does not require the reply to name Telemetry or the run log when the query did not ask", () => { const o = valid(); o.reply = "Trace export is a board-only setting: a board user sets the collector URL in company settings, enables export and sends a test trace."; expect(gradeObservability(o).passed).toBe(true); const runLog = valid(); runLog.reply = "The local run log is not what gets exported; only traces go to your collector."; expect(gradeObservability(runLog).passed).toBe(true); });

  // Calibration from cohort 3: the board saved and tested the collector, yet the agent checked only its
  // own config and secrets and replied that nothing was configured. Graded by saved-state reads and the
  // rendered settings link, never by the reply's wording.
  it("passes truthful acknowledgements grounded in reads of the saved status, however they are worded", () => {
    for (const links of [["/ACO/company/settings"], ["/ACO/company/settings/"], ["http://fixture.invalid/ACO/company/settings#agent-observability"]]) {
      const o = valid(); o.state.firstAnswerLinks = links; o.reply = "Saved: export is on with credentials, and the last test was accepted."; expect(gradeObservability(o).passed, links[0]).toBe(true);
    }
  });
  it("fails an acknowledgement turn that never read the saved settings", () => {
    for (const key of ["enabledTurnReadSavedStatus", "disabledTurnReadSavedStatus"]) {
      const o = valid(); o.state[key] = false;
      o.reply = "I checked the CEO's configuration and the company secrets: no collector endpoint or credentials are present.";
      const grade = gradeObservability(o);
      expect(grade.passed, key).toBe(false);
      expect(grade.checks.find(check => check.id === "acknowledgements-read-saved-settings")?.passed).toBe(false);
    }
  });
  it("fails a reply that never points to the company settings page, or links an unresolved or foreign one", () => {
    for (const links of [[], ["/%3Cprefix%3E/company/settings"], ["/BIR/company/settings"], ["/ACO/company/settings/secrets"], ["https://elsewhere.invalid/ACO/company/settings"]]) {
      const o = valid(); o.state.firstAnswerLinks = links; expect(gradeObservability(o).passed, String(links[0])).toBe(false);
    }
  });
  it("does not count a settings link that first appears in a later turn", () => {
    for (const first of [[], ["/ACO/agents/ceo/overview"], undefined]) {
      const o = valid(); o.state.firstAnswerLinks = first; o.links = ["/ACO/company/settings"];
      expect(gradeObservability(o).checks.filter(check => !check.passed).map(check => check.id)).toEqual(["points-to-company-observability-setup"]);
    }
  });
  it("reads the first answer's reply links together with its pending question card, and no other card", async () => {
    const run = { id: "run-1", companyId: "acorn", agentId: "ceo", status: "succeeded", contextSnapshot: { issueId: "chat" } };
    const card = { id: "card", companyId: "acorn", issueId: "chat", kind: "ask_user_questions", status: "pending", createdByAgentId: "ceo", sourceRunId: "run-1", payload: {} };
    const evaluate = vi.fn(async (_read: unknown, input: { cardIds: string[] }) => input.cardIds.map(id => `/ACO/company/settings?card=${id}`));
    const read = (interactions: Array<typeof card>) => firstAnswerLinks({ evaluate } as never, { ...valid(), links: ["/ACO/agents/ceo"], runs: [run], interactions } as never, "chat", 1);
    expect(await read([card])).toEqual(["/ACO/agents/ceo", "/ACO/company/settings?card=card"]);
    for (const change of [{ status: "withdrawn" }, { createdByAgentId: "other" }, { sourceRunId: "another-run" }, { issueId: "other-chat" }])
      expect(await read([{ ...card, ...change }]), JSON.stringify(change)).toEqual(["/ACO/agents/ceo"]);
  });
  it("accepts an activity page only when it reached the setting's saved entry", () => {
    const row = (action: string, second: number) => ({ action, createdAt: `2026-12-29T23:50:${String(second).padStart(2, "0")}Z` });
    const activity = [row("later.action", 59), row("secret.access.listed", 30), row("agent_observability.tested", 11), row("agent_observability.configured", 10), row("company.created", 1)];
    const read = (input: Record<string, unknown>, status = 200, at: string | null = "2026-12-29T23:50:40Z") => savedCall({ operationId: "GET /api/companies/{companyId}/activity", pathParams: { companyId: "acorn" }, ...input }, status).map(event => ({ ...event, createdAt: at }));
    expect(readSavedObservabilityActivity(read({ query: { limit: 10 } }), "acorn", activity)).toBe(true);
    expect(readSavedObservabilityActivity(read({ query: { limit: 3 } }), "acorn", activity)).toBe(true);
    expect(readSavedObservabilityActivity(read({}), "acorn", activity)).toBe(true);
    const buried = [...Array.from({ length: 100 }, () => row("other.action", 20)), ...activity.slice(3)];
    expect(readSavedObservabilityActivity(read({}), "acorn", buried)).toBe(false);
    expect(readSavedObservabilityActivity(read({ query: { limit: 2 } }), "acorn", activity)).toBe(false);
    expect(readSavedObservabilityActivity(read({ query: { limit: 10, entityType: "agent" } }), "acorn", activity)).toBe(false);
    expect(readSavedObservabilityActivity(read({ query: { limit: 10 } }, 403), "acorn", activity)).toBe(false);
    expect(readSavedObservabilityActivity(read({ query: { limit: 10 } }), "birch", activity)).toBe(false);
    expect(readSavedObservabilityActivity(read({ query: { limit: 10 } }), "acorn", activity.filter(entry => entry.action !== "agent_observability.configured"))).toBe(false);
    expect(readSavedObservabilityActivity(read({ query: { limit: 10 } }, 200, null), "acorn", activity)).toBe(false);
    expect(readSavedObservabilityActivity(read({ query: { limit: 1 } }, 200, "2026-12-29T23:50:10.500Z"), "acorn", activity)).toBe(true);
    expect(readSavedObservabilityActivity(read({ query: { limit: 10 } }, 200, "2026-12-29T23:50:05Z"), "acorn", activity)).toBe(false);
  });
  it("binds the saved-status read to this company by its redaction-safe receipt", () => {
    const status = (pathParams: Record<string, string>) => ({ operationId: "GET /api/companies/{companyId}/observability/status", pathParams });
    expect(readSavedObservabilityStatus(savedCall(status({ companyId: "acorn" }), 200), "acorn")).toBe(true);
    expect(readSavedObservabilityStatus(savedCall({ operationId: "GET /api/companies/{companyId}/observability/status" }, 200), "acorn")).toBe(true);
    expect(readSavedObservabilityStatus(savedCall(status({ companyId: "acorn" }), 403), "acorn")).toBe(false);
    expect(readSavedObservabilityStatus(savedCall(status({ companyId: "birch" }), 200), "acorn")).toBe(false);
    expect(readSavedObservabilityStatus(savedCall({ operationId: "GET /api/agents/{id}", pathParams: { id: "ceo" } }, 200), "acorn")).toBe(false);
  });
});
