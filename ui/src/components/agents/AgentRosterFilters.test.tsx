// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyAgentRosterFilters } from "@/lib/agent-roster-filters";
import { AgentRosterFilters } from "./AgentRosterFilters";

let container: HTMLDivElement | null = null;
let root: Root | null = null;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function renderFilters(props: { showTerminated?: boolean; onShowTerminatedChange?: (show: boolean) => void }) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <AgentRosterFilters
        filters={emptyAgentRosterFilters}
        options={{ status: [], model: [], harness: [], connection: [] }}
        onChange={vi.fn()}
        activeCount={0}
        count={2}
        retryConnections={vi.fn()}
        showTerminated={props.showTerminated}
        onShowTerminatedChange={props.onShowTerminatedChange}
      />,
    );
  });
  return container!;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("AgentRosterFilters terminated toggle", () => {
  it("shows the terminated-agent toggle when handler is provided and hides it when omitted", async () => {
    const withToggle = renderFilters({ showTerminated: false, onShowTerminatedChange: vi.fn() });
    await act(async () => {
      withToggle.querySelector<HTMLButtonElement>('[aria-label="Filter agents"]')?.click();
    });
    expect(document.body.textContent).toContain("Show terminated agents");

    act(() => root?.unmount());
    container?.remove();

    const withoutToggle = renderFilters({ showTerminated: false, onShowTerminatedChange: undefined });
    await act(async () => {
      withoutToggle.querySelector<HTMLButtonElement>('[aria-label="Filter agents"]')?.click();
    });
    expect(document.body.textContent).not.toContain("Show terminated agents");
  });
});
