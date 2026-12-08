import { Puzzle } from "lucide-react";
import { describe, expect, it } from "vitest";
import { buildPinnedNavigationItems } from "./CoordinatorSidebar";
import { pluginPagePinKey } from "@/hooks/usePinnedNavigation";

describe("buildPinnedNavigationItems", () => {
  const overviewKey = pluginPagePinKey("example.plugin", "overview");
  const settingsKey = pluginPagePinKey("example.plugin", "settings");
  const destinations = [
    { label: "Overview", to: "/ACME/plugins/example?slot=overview", icon: Puzzle, pinKey: overviewKey },
    { label: "Settings", to: "/ACME/plugins/example?slot=settings", icon: Puzzle, pinKey: settingsKey },
  ];

  it("keeps a fallback plugin page pin highlighted when extra query parameters are present", () => {
    const items = buildPinnedNavigationItems(
      [overviewKey, settingsKey],
      [],
      destinations,
      [],
      [],
      "/ACME/plugins/example?slot=overview&tab=details",
    );
    expect(items.find((item) => item.key === overviewKey)).toMatchObject({ active: true });
    expect(items.find((item) => item.key === settingsKey)).toMatchObject({ active: false });
  });

  it("does not highlight a fallback plugin page pin on a different pathname or missing slot", () => {
    const otherPath = buildPinnedNavigationItems(
      [overviewKey],
      [],
      destinations,
      [],
      [],
      "/ACME/plugins/other?slot=overview",
    );
    expect(otherPath[0]).toMatchObject({ active: false });

    const noSlot = buildPinnedNavigationItems(
      [overviewKey],
      [],
      destinations,
      [],
      [],
      "/ACME/plugins/example?tab=details",
    );
    expect(noSlot[0]).toMatchObject({ active: false });
  });
});
