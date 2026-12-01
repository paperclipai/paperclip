import { describe, expect, it } from "vitest";
import { isSliteInstructionSyncSkill, sliteInstructionSyncEnabled } from "./slite-integration.js";

describe("Slite instruction sync switch", () => {
  it("recognises only the sync skill", () => {
    expect(isSliteInstructionSyncSkill("sync-agent-config-from-slite")).toBe(true);
    expect(isSliteInstructionSyncSkill("slite")).toBe(false);
    expect(isSliteInstructionSyncSkill("read-slite-notes")).toBe(false);
    expect(isSliteInstructionSyncSkill(null)).toBe(false);
  });

  it("is off unless the switch is explicitly on", () => {
    expect(sliteInstructionSyncEnabled(undefined)).toBe(false);
    expect(sliteInstructionSyncEnabled({})).toBe(false);
    expect(sliteInstructionSyncEnabled({ enableSliteInstructionSync: "true" })).toBe(false);
    expect(sliteInstructionSyncEnabled({ enableSliteInstructionSync: true })).toBe(true);
  });
});
