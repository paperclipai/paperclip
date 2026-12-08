import { describe, expect, it } from "vitest";
import { planAttachAgentsSave } from "./attach-agents-save-plan";

describe("planAttachAgentsSave", () => {
  it("turns All agents off and still attaches the selected agents and version", () => {
    expect(planAttachAgentsSave({ savedAllAgents: true, draftAllAgents: false, agentIds: ["a"], versionId: "v2" })).toEqual({
      appliesToAllAgents: false,
      attach: { agentIds: ["a"], versionId: "v2" },
    });
  });

  it("only saves the flag when turning All agents on", () => {
    expect(planAttachAgentsSave({ savedAllAgents: false, draftAllAgents: true, agentIds: ["a"], versionId: null })).toEqual({
      appliesToAllAgents: true,
    });
  });

  it("saves nothing while All agents stays on", () => {
    expect(planAttachAgentsSave({ savedAllAgents: true, draftAllAgents: true, agentIds: ["a"], versionId: "v2" })).toEqual({});
  });

  it("attaches without touching the flag when it stays off", () => {
    expect(planAttachAgentsSave({ savedAllAgents: false, draftAllAgents: false, agentIds: [], versionId: null })).toEqual({
      attach: { agentIds: [], versionId: null },
    });
  });
});
