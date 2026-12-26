import { describe, expect, it } from "vitest";
import { matchingOutage, type OutageSignal } from "./matching-outage.js";

const now = 20_000;
const failure = (id: string, at: number, overrides: Partial<OutageSignal> = {}): OutageSignal => ({
  id, companyId: "company", agentId: "agent", finishedAt: at, automatic: true,
  outcome: "unreachable", failureKey: "workspace_discovery_unreachable", ...overrides,
});
describe("matching automatic outage failures", () => {
  it("requires two distinct matching failures in the same scope", () => {
    const row = failure("first", now - 2);
    expect(matchingOutage([row], "company", "agent", now, 1000)).toBeNull();
    expect(matchingOutage([row, row], "company", "agent", now, 1000)).toBeNull();
    expect(matchingOutage([row, failure("second", now - 1)], "company", "agent", now, 1000)?.failureKey)
      .toBe("workspace_discovery_unreachable");
  });
  it("does not combine agents, companies, failure types or old failures", () => {
    for (const overrides of [{ agentId: "other" }, { companyId: "other" }, { failureKey: "model_service_unreachable" },
      { finishedAt: now - 2000 }, { automatic: false }]) {
      expect(matchingOutage([failure("first", now - 2), failure("second", now - 1, overrides)],
        "company", "agent", now, 1000)).toBeNull();
    }
  });
  it("uses only this agent's success as recovery evidence", () => {
    const rows = [failure("first", now - 3), failure("second", now - 2)];
    expect(matchingOutage([...rows, failure("success", now - 1, { outcome: "success", agentId: "other" })],
      "company", "agent", now, 1000)).not.toBeNull();
    expect(matchingOutage([...rows, failure("success", now - 1, { outcome: "success" })],
      "company", "agent", now, 1000)).toBeNull();
  });
  it("does not treat a safeguard or authentication refusal as unreachable", () => {
    expect(matchingOutage([failure("one", now - 2, { outcome: "other", failureKey: "refresh_token_invalidated" }),
      failure("two", now - 1, { outcome: "other", failureKey: "safeguard_refusal" })],
      "company", "agent", now, 1000)).toBeNull();
  });
});
