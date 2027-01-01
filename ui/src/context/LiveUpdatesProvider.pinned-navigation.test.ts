import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { __liveUpdatesTestUtils } from "./LiveUpdatesProvider";

const event = (userId: string) => ({
  entityType: "company",
  entityId: "company-1",
  action: "sidebar_preferences.pinned_navigation_updated",
  actorType: "user",
  actorId: userId,
  details: { userId, pinCount: 2 },
});

describe("LiveUpdatesProvider sidebar pins", () => {
  it("refreshes this person's pins when another of their clients changes them", () => {
    const client = new QueryClient();
    const mine = queryKeys.sidebarPreferences.pinnedNavigation("company-1", "user-1");
    client.setQueryData(mine, { pins: ["/apps"], updatedAt: null });

    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", event("user-2"), { userId: "user-1", agentId: null });
    expect(client.getQueryState(mine)?.isInvalidated).toBe(false);

    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", event("user-1"), { userId: "user-1", agentId: null });
    expect(client.getQueryState(mine)?.isInvalidated).toBe(true);
  });
});
