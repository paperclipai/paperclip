import { describe, expect, it } from "vitest";
import { linearControlCommand } from "./surfaces.js";

describe("linearControlCommand", () => {
  it("parses provider-normalized control commands without provider target rules", () => {
    expect(linearControlCommand("/close")).toBe("close");
    expect(linearControlCommand(" /STATUS ")).toBe("status");
    expect(linearControlCommand("/new")).toBe("new");
    expect(linearControlCommand("/stop")).toBe("stop");
    expect(linearControlCommand("/close@anybot")).toBe("close");
    expect(linearControlCommand("/close now")).toBeNull();
    expect(linearControlCommand("/connect")).toBeNull();
    expect(linearControlCommand("/deploy")).toBeNull();
    expect(linearControlCommand("new")).toBeNull();
  });

  it("supports bare control commands when enabled without matching prose", () => {
    expect(linearControlCommand("new", { allowBare: true })).toBe("new");
    expect(linearControlCommand("close", { allowBare: true })).toBe("close");
    expect(linearControlCommand("stop", { allowBare: true })).toBe("stop");
    expect(linearControlCommand("status", { allowBare: true })).toBe("status");
    expect(linearControlCommand("new login task", { allowBare: true })).toBeNull();
    expect(
      linearControlCommand("@Maya please don't /stop", { allowBare: true }),
    ).toBeNull();
    expect(
      linearControlCommand("@Maya check /close", { allowBare: true }),
    ).toBeNull();
  });
});
