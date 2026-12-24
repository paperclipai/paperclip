import { describe, expect, it } from "vitest";
import { linearControlCommand } from "./surfaces.js";

describe("linearControlCommand", () => {
  it("parses provider-normalized control commands without provider target rules", () => {
    expect(linearControlCommand("/close")).toBe("close");
    expect(linearControlCommand(" /STATUS ")).toBe("status");
    expect(linearControlCommand("/new")).toBe("new");
    expect(linearControlCommand("/stop")).toBe("stop");
    expect(linearControlCommand("/close@anybot")).toBe("close");
    expect(linearControlCommand("<at>Maya in Teams</at> /new")).toBe("new");
    expect(linearControlCommand("<at>Agent</at> /status")).toBe("status");
    expect(linearControlCommand("/close now")).toBeNull();
    expect(linearControlCommand("/connect")).toBeNull();
    expect(linearControlCommand("/deploy")).toBeNull();
    expect(linearControlCommand("new")).toBeNull();
  });

  it("supports bare and mention-prefixed control commands when enabled", () => {
    expect(
      linearControlCommand("new", { allowBare: true, allowLeadingMention: true }),
    ).toBe("new");
    expect(
      linearControlCommand("<at>Agent</at> new", {
        allowBare: true,
        allowLeadingMention: true,
      }),
    ).toBe("new");
    expect(
      linearControlCommand("@Maya in Teams /close", {
        allowBare: true,
        allowLeadingMention: true,
      }),
    ).toBe("close");
    expect(
      linearControlCommand("@Agent stop", {
        allowBare: true,
        allowLeadingMention: true,
      }),
    ).toBe("stop");
    expect(
      linearControlCommand("new login task", {
        allowBare: true,
        allowLeadingMention: true,
      }),
    ).toBeNull();
    expect(
      linearControlCommand("<at>Agent</at> /connect", {
        allowBare: true,
        allowLeadingMention: true,
      }),
    ).toBeNull();
  });
});
