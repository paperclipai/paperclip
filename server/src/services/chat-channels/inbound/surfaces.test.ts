import { describe, expect, it } from "vitest";
import { linearControlCommand } from "./surfaces.js";

describe("linearControlCommand", () => {
  it("parses provider-normalized control commands without provider target rules", () => {
    expect(linearControlCommand("/close")).toBe("close");
    expect(linearControlCommand(" /STATUS ")).toBe("status");
    expect(linearControlCommand("/new")).toBe("new");
    expect(linearControlCommand("/close@anybot")).toBe("close");
    expect(linearControlCommand("/close now")).toBeNull();
    expect(linearControlCommand("/deploy")).toBeNull();
  });
});
