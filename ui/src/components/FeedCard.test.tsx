import type { ActivityEvent } from "@paperclipai/shared";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { FeedCard } from "./FeedCard";

vi.mock("@/components/AgentAvatar", () => ({ AgentAvatar: () => null }));
vi.mock("@paperclipai/shared", () => ({}));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));

it.each([
  ["heartbeat.daily_run_limit", "run"],
  ["heartbeat.daily_cost_limit", "cost"],
])("shows reset and manual retry guidance for %s on a feed card", (reason, limit) => {
  const event: ActivityEvent = {
    id: "event-1",
    companyId: "company-1",
    actorType: "system",
    actorId: "system",
    action: "heartbeat.daily_cap_wake_skipped",
    entityType: "issue",
    entityId: "issue-1",
    agentId: "agent-1",
    runId: null,
    details: { reason },
    createdAt: new Date("2026-12-07T10:00:00Z"),
  };

  const html = renderToStaticMarkup(
    <FeedCard
      event={event}
      agentMap={new Map()}
      entityNameMap={new Map([["issue:issue-1", "PAP-1"]])}
      isMuted
    />,
  );

  expect(html).toContain(`skipped a wake at the daily ${limit} limit on`);
  expect(html).toContain("Usage resets at 00:00 UTC. This wake will need to be requested again.");
  expect(html).toContain('href="/issues/PAP-1"');
});
