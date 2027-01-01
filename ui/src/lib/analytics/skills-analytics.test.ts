import { describe, expect, it, vi } from "vitest";
import { PAPERCLIP_EVENTS } from "@paperclipai/shared/telemetry/generated/paperclip-telemetry";

const mockCapture = vi.hoisted(() => vi.fn());

vi.mock("./product-analytics", () => ({
  captureProductAnalyticsEvent: mockCapture,
}));

import { trackSkillsStoreFiltered, trackSkillsSurfaceViewed } from "./skills-analytics";

describe("skills browser analytics", () => {
  it("emits disjoint UI event names with no free-text query or private skill names", () => {
    const serverEvents = new Set<string>(Object.values(PAPERCLIP_EVENTS));

    trackSkillsSurfaceViewed({ surface: "studio" });
    trackSkillsSurfaceViewed({ surface: "discover" });
    trackSkillsStoreFiltered({
      surface: "discover",
      hasQuery: true,
      hasCategoryFilter: true,
      sourceFilter: "bundled",
      sort: "agents",
    });

    expect(mockCapture).toHaveBeenNthCalledWith(1, "skills_surface.viewed", {
      surface: "studio",
    });
    expect(mockCapture).toHaveBeenNthCalledWith(2, "skills_surface.viewed", {
      surface: "discover",
    });
    expect(mockCapture).toHaveBeenNthCalledWith(3, "skills_store.filtered", {
      surface: "discover",
      has_query: "true",
      has_category_filter: "true",
      source_filter: "bundled",
      sort: "agents",
    });

    for (const [eventName] of mockCapture.mock.calls) {
      expect(serverEvents.has(eventName)).toBe(false);
    }
  });
});
