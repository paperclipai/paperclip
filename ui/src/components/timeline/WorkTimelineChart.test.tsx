// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { appearanceForPalette } from "@paperclipai/shared";
import { expect, it, vi } from "vitest";
import { WorkTimelineChart } from "./WorkTimelineChart";

vi.mock("@/lib/router", () => ({ useLocation: () => ({ pathname: "/PAP/timeline" }) }));

it("falls back to the palette portrait when an uploaded agent avatar fails to load", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    flushSync(() => root.render(<WorkTimelineChart zoom="hour" nowMs={Date.parse("2026-07-02T12:00:00Z")} data={{
      actors: [{ id: "agent:codex", type: "agent", name: "Codex", appearance: { ...appearanceForPalette("deep-tide"), customAvatarAssetId: "33333333-3333-4333-8333-333333333333" } }],
      spans: [{ actorId: "agent:codex", laneHint: null, runId: "run-1", issueId: "issue-1", issueIdentifier: null, issueTitle: null,
        start: "2026-07-02T09:00:00Z", end: "2026-07-02T10:00:00Z", status: "completed" }],
      events: [], edges: [],
      pagination: { limit: 200, offset: 0, totalIssues: 1, hasMore: false },
      window: { from: "2026-07-02T00:00:00Z", to: "2026-07-03T00:00:00Z", capped: false },
    }} />));
    const icon = () => container.querySelector('image[data-testid="timeline-agent-icon"]')!;
    expect(icon().getAttribute("href")).toBe("/api/assets/33333333-3333-4333-8333-333333333333/content");
    flushSync(() => icon().dispatchEvent(new Event("error")));
    expect(icon().getAttribute("href")).toMatch(/^\/api\/agent-avatars\/cap-v1\/deep-tide\/rest\.png\?size=(16|24)&scale=2$/);
  } finally {
    flushSync(() => root.unmount());
  }
});
