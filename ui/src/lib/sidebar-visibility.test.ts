import { describe, expect, it } from "vitest";
import { sidebarPlacement } from "./sidebar-visibility";

describe("sidebar visibility", () => {
  it("preserves current placement without an override", () => {
    expect(sidebarPlacement("always", undefined, 0)).toBe("sidebar");
    expect(sidebarPlacement("more", undefined, 3)).toBe("more");
  });

  it("can promote and hide items", () => {
    expect(sidebarPlacement("always", "more", 5)).toBe("more");
    expect(sidebarPlacement("more", "always")).toBe("sidebar");
  });

  it("shows a conditional item only with a nonzero badge", () => {
    expect(sidebarPlacement("always", "badged", 0)).toBe("more");
    expect(sidebarPlacement("more", "badged", 1)).toBe("sidebar");
    expect(sidebarPlacement("always", "badged")).toBe("sidebar");
  });
});
