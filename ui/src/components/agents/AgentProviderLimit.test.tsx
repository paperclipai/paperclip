// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentProviderLimit } from "@paperclipai/shared";
import { AgentProviderLimitBadge, AgentProviderLimitStatus, TaskAgentProviderLimitNotice } from "./AgentProviderLimit";

const roots: Root[] = [];
const start = Date.parse("2026-12-06T12:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
});

function render(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return container;
}

function limit(patch: Partial<AgentProviderLimit> = {}): AgentProviderLimit {
  return {
    resetAt: new Date(start + (3 * 60 + 12) * 60_000).toISOString(),
    reported: true,
    category: "quota_exhausted",
    since: new Date(start - 60_000).toISOString(),
    ...patch,
  };
}

describe("AgentProviderLimitBadge", () => {
  it("counts down to the reset and disappears when the limit ends", () => {
    const container = render(
      <AgentProviderLimitBadge agent={{ name: "QA", providerLimit: limit({ resetAt: new Date(start + 90_000).toISOString() }) }} />,
    );
    expect(container.textContent).toBe("Back in 2m");
    act(() => { vi.advanceTimersByTime(31_000); });
    expect(container.textContent).toBe("Back in 59s");
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(container.querySelector("[data-testid='agent-provider-limit']")).toBeNull();
  });

  it("says when no reset time was reported", () => {
    const container = render(<AgentProviderLimitBadge agent={{ name: "QA", providerLimit: limit({ reported: false }) }} />);
    expect(container.querySelector("[data-testid='agent-provider-limit']")?.getAttribute("title"))
      .toContain("no reset time was reported");
  });

  it("renders nothing without a limit", () => {
    expect(render(<AgentProviderLimitBadge agent={{ name: "QA", providerLimit: null }} />).textContent).toBe("");
    expect(render(<AgentProviderLimitBadge agent={undefined} />).textContent).toBe("");
  });
});

describe("AgentProviderLimitStatus", () => {
  it("shows the countdown and when new work starts", () => {
    const container = render(<AgentProviderLimitStatus agent={{ name: "QA", providerLimit: limit() }} />);
    expect(container.textContent).toContain("Back in 3h12m");
    expect(container.textContent).toContain("new work starts at");
  });

  it("renders nothing without a limit", () => {
    expect(render(<AgentProviderLimitStatus agent={{ name: "QA", providerLimit: null }} />).textContent).toBe("");
  });
});

describe("TaskAgentProviderLimitNotice", () => {
  it("tells an open task when its agent works again", () => {
    const container = render(<TaskAgentProviderLimitNotice agent={{ name: "QA", providerLimit: limit() }} taskStatus="todo" />);
    expect(container.textContent).toContain("QA reached its provider usage limit. Work on this task resumes in 3h12m");
  });

  it("stays hidden on finished tasks", () => {
    const container = render(<TaskAgentProviderLimitNotice agent={{ name: "QA", providerLimit: limit() }} taskStatus="done" />);
    expect(container.textContent).toBe("");
  });
});
