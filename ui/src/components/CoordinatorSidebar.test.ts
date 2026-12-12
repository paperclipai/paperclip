import { describe, expect, it } from "vitest";
import { buildPinnedNavigationItems, moreDestinations } from "./CoordinatorSidebar";

describe("CoordinatorSidebar More destinations", () => {
  it("lists Approvals in the More menu", () => {
    expect(moreDestinations.map(({ label, to }) => ({ label, to }))).toContainEqual({ label: "Approvals", to: "/approvals" });
  });

  it("turns a pinned Approvals destination into a sidebar shortcut", () => {
    expect(buildPinnedNavigationItems(["/approvals"], [], moreDestinations)).toMatchObject([{ label: "Approvals", to: "/approvals" }]);
  });
});
