// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentGroupChecklist } from "./AgentGroupChecklist";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

class CountedSelection extends Set<string> {
  constructor(values: Iterable<string>, private readonly work: { count: number; limit: number }) {
    super(values);
  }

  override has(value: string) {
    this.work.count += 1;
    if (this.work.count > this.work.limit) throw new Error("Agent group checklist exceeded its selection lookup limit");
    return super.has(value);
  }
}

describe("AgentGroupChecklist", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("looks up each group's selection once per render at company size", async () => {
    const groupCount = 500;
    const renderCount = 6;
    const work = { count: 0, limit: groupCount * renderCount };
    const groups = Array.from({ length: groupCount }, (_, index) => ({
      id: `group-${index}`,
      name: `Group ${index}`,
      agentIds: Array.from({ length: index % 7 }, (_, agentIndex) => `agent-${index}-${agentIndex}`),
    }));
    let selection = new CountedSelection([], work);
    const render = () => act(() => root.render(
      <AgentGroupChecklist
        groups={groups}
        selectedGroupIds={selection}
        onChange={(next) => { selection = new CountedSelection(next, work); }}
        emptyMessage="No groups"
      />,
    ));

    await render();
    for (const groupIndex of [3, 250, 499, 3, 120]) {
      const checkbox = container.querySelector<HTMLButtonElement>(`#agent-group-choice-group-${groupIndex}`);
      await act(async () => checkbox?.click());
      await render();
    }

    expect(container.querySelectorAll("li")).toHaveLength(groupCount);
    expect([...selection].sort()).toEqual(["group-120", "group-250", "group-499"]);
    expect(work.count).toBe(groupCount * renderCount);
  });
});
