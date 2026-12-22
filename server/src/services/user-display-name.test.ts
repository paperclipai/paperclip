import { describe, expect, it } from "vitest";
import { userDisplayName } from "./user-display-name.js";

describe("userDisplayName", () => {
  it.each(["Board", "Local Board"])("recognizes the generated local name %s", (name) => {
    expect(userDisplayName("local-board", name)).toBe("Local user");
    expect(userDisplayName("another-user", name)).toBe(name);
  });

  it("preserves the name chosen for the local account", () => {
    expect(userDisplayName("local-board", "Maya Chen")).toBe("Maya Chen");
  });
});
