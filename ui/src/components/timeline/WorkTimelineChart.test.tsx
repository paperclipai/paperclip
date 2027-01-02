// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { appearanceForPalette } from "@paperclipai/shared";
import { expect, it, vi } from "vitest";
import { WorkTimelineChart } from "./WorkTimelineChart";

const resolved = vi.hoisted(() => ({ calls: 0, limit: Infinity }));
vi.mock("@paperclipai/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/shared")>();
  return {
    ...actual,
    resolveAgentAppearance: (...args: Parameters<typeof actual.resolveAgentAppearance>) => {
      if (++resolved.calls > resolved.limit) throw new Error("Timeline glyphs exceeded their appearance work limit");
      return actual.resolveAgentAppearance(...args);
    },
  };
});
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
    expect(icon().getAttribute("href")).toMatch(/^\/api\/assets\/33333333-3333-4333-8333-333333333333\/content\?size=\d+$/);
    flushSync(() => icon().dispatchEvent(new Event("error")));
    expect(icon().getAttribute("href")).toMatch(/^\/api\/agent-avatars\/cap-v1\/deep-tide\/rest\.png\?size=48&scale=2&view=portrait$/);
  } finally {
    flushSync(() => root.unmount());
  }
});

it("resolves an appearance once per agent glyph and never for human glyphs on a timeline with hundreds of actors", () => {
  const count = 300;
  const appearance = { ...appearanceForPalette("deep-tide"), customAvatarAssetId: "33333333-3333-4333-8333-333333333333" };
  const actors = Array.from({ length: count }, (_, index) => [
    { id: `agent:agent-${index}`, type: "agent" as const, name: `Agent ${index}`, appearance },
    { id: `user:user-${index}`, type: "user" as const, name: `User ${index}` },
  ]).flat();
  const container = document.createElement("div");
  const root = createRoot(container);
  resolved.calls = 0;
  resolved.limit = count * 2;
  try {
    flushSync(() => root.render(<WorkTimelineChart zoom="hour" nowMs={Date.parse("2026-07-02T12:00:00Z")} data={{
      actors,
      spans: actors.map((actor, index) => ({ actorId: actor.id, laneHint: null, runId: `run-${index}`, issueId: `issue-${index}`, issueIdentifier: null, issueTitle: null,
        start: "2026-07-02T09:00:00Z", end: "2026-07-02T10:00:00Z", status: "completed" as const })),
      events: [], edges: [],
      pagination: { limit: 200, offset: 0, totalIssues: actors.length, hasMore: false },
      window: { from: "2026-07-02T00:00:00Z", to: "2026-07-03T00:00:00Z", capped: false },
    }} />));
    expect(resolved.calls).toBe(container.querySelectorAll('image[data-testid="timeline-agent-icon"]').length);
  } finally {
    resolved.limit = Infinity;
    flushSync(() => root.unmount());
  }
});
