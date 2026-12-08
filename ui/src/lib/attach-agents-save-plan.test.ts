import { describe, expect, it } from "vitest";
import { planAttachAgentsSave, runAttachAgentsSave } from "./attach-agents-save-plan";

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

describe("runAttachAgentsSave", () => {
  const plan = { appliesToAllAgents: false, attach: { agentIds: ["a"], versionId: "v2" } };

  it("attaches only after the flag update has finished", async () => {
    const calls: string[] = [];
    await runAttachAgentsSave(plan, {
      updateFlag: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        calls.push("flag");
        return true;
      },
      attach: (agentIds, versionId) => calls.push(`attach:${agentIds.join(",")}:${versionId}`),
    });
    expect(calls).toEqual(["flag", "attach:a:v2"]);
  });

  it("skips the attach when the flag update fails", async () => {
    const calls: string[] = [];
    await runAttachAgentsSave(plan, {
      updateFlag: async () => false,
      attach: () => calls.push("attach"),
    });
    expect(calls).toEqual([]);
  });

  it("attaches directly when the flag does not change", async () => {
    const calls: string[] = [];
    await runAttachAgentsSave({ attach: { agentIds: [], versionId: null } }, { attach: () => calls.push("attach") });
    expect(calls).toEqual(["attach"]);
  });
});
