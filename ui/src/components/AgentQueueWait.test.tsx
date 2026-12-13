import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { ExecutionAgentQueue } from "@paperclipai/shared";
import { AgentQueueWait } from "./AgentQueueWait";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

const queue: ExecutionAgentQueue = {
  agentId: "agent-1",
  agentName: "Dot",
  maxConcurrentRuns: 1,
  runningCount: 1,
  position: 1,
  queuedCount: 2,
};

describe("AgentQueueWait", () => {
  it("shows the queue position without offering to change a fixed concurrency limit", () => {
    const fixedQueue = { ...queue, concurrencyConfigurable: false };
    const markup = renderToStaticMarkup(<AgentQueueWait queue={fixedQueue} />);

    expect(markup).toContain("Waiting for Dot");
    expect(markup).toContain("1 of 2 in line");
    expect(markup).not.toContain("Configure");
  });

  it("keeps the configuration link for configurable single-slot agents", () => {
    const markup = renderToStaticMarkup(<AgentQueueWait queue={queue} />);

    expect(markup).toContain("Configure");
  });
});
