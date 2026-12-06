// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { TaskChatRunnerActivityGroup } from "./TaskChatRunnerActivityGroup";
import type { TaskChatActivityPhaseItem, TaskChatToolItem } from "./task-chat-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function toolItem(
  id: string,
  name: string,
  target: string,
  status: TaskChatToolItem["status"] = "completed",
): TaskChatToolItem {
  return {
    id,
    kind: "tool",
    name,
    rawName: name,
    target,
    status,
  };
}

function renderGroup(item: TaskChatActivityPhaseItem, defaultExpanded = false) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root!.render(<TaskChatRunnerActivityGroup item={item} defaultExpanded={defaultExpanded} />);
  });
  return container;
}

describe("TaskChatRunnerActivityGroup disclosure carets", () => {
  it("fades out the completed status summary caret unless hovered, focused, or expanded", () => {
    const phase: TaskChatActivityPhaseItem = {
      id: "phase-completed",
      kind: "activity_phase",
      active: false,
      summary: "",
      items: [
        toolItem("cmd-1", "Bash", "pnpm test"),
        toolItem("grep-1", "Grep", "TaskChatRunnerActivityGroup"),
      ],
    };

    const el = renderGroup(phase);
    const toggle = el.querySelector<HTMLButtonElement>('[data-testid="task-chat-activity-phase-toggle"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.textContent).toContain("Ran commands, searched files");
    expect(toggle?.classList.contains("group/activity-phase")).toBe(true);

    const caret = toggle?.querySelector<SVGElement>('[data-testid="task-chat-activity-phase-caret"]');
    expect(caret).not.toBeNull();
    expect(caret?.classList.contains("tc-hover-disclosure-caret")).toBe(true);
    expect(caret?.classList.contains("opacity-0")).toBe(true);
    expect(caret?.classList.contains("opacity-80")).toBe(false);
    expect(caret?.classList.contains("transition-[opacity,transform]")).toBe(true);
    expect(caret?.classList.contains("duration-(--motion-duration-fast)")).toBe(true);
    expect(caret?.classList.contains("ease-(--motion-ease-standard)")).toBe(true);
    expect(caret?.classList.contains("motion-reduce:transition-none")).toBe(true);
    expect(caret?.classList.contains("group-hover/activity-phase:opacity-100")).toBe(true);
    expect(caret?.classList.contains("group-focus-visible/activity-phase:opacity-100")).toBe(true);
    expect(caret?.classList.contains("rotate-90")).toBe(false);

    act(() => {
      toggle!.click();
    });
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(caret?.classList.contains("rotate-90")).toBe(true);
    expect(caret?.classList.contains("opacity-80")).toBe(true);
    expect(caret?.classList.contains("opacity-0")).toBe(false);

    act(() => {
      toggle!.click();
    });
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(caret?.classList.contains("rotate-90")).toBe(false);
    expect(caret?.classList.contains("opacity-80")).toBe(false);
    expect(caret?.classList.contains("opacity-0")).toBe(true);
  });

  it("fades out the active status toggle caret unless hovered, focused, or expanded", () => {
    const phase: TaskChatActivityPhaseItem = {
      id: "phase-active",
      kind: "activity_phase",
      active: true,
      summary: "",
      items: [toolItem("cmd-1", "Bash", "pnpm test", "in_progress")],
    };

    const el = renderGroup(phase);
    const toggle = el.querySelector<HTMLButtonElement>('[data-testid="task-chat-activity-phase-toggle"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.classList.contains("group/activity-phase")).toBe(true);

    const caret = toggle?.querySelector<SVGElement>('[data-testid="task-chat-activity-phase-caret"]');
    expect(caret).not.toBeNull();
    expect(caret?.classList.contains("tc-hover-disclosure-caret")).toBe(true);
    expect(caret?.classList.contains("opacity-0")).toBe(true);
    expect(caret?.classList.contains("group-hover/activity-phase:opacity-100")).toBe(true);
    expect(caret?.classList.contains("group-focus-visible/activity-phase:opacity-100")).toBe(true);
  });

  it("fades out disclosure carets on expanded activity rows and folded read runs unless hovered, focused, or open", () => {
    const phase: TaskChatActivityPhaseItem = {
      id: "phase-expanded",
      kind: "activity_phase",
      active: false,
      summary: "",
      items: [
        toolItem("read-1", "Read", "src/a.ts"),
        toolItem("read-2", "Read", "src/b.ts"),
        toolItem("read-3", "Read", "src/c.ts"),
        toolItem("cmd-1", "Bash", "git status"),
      ],
    };

    const el = renderGroup(phase, true);

    const readRunButton = el.querySelector<HTMLButtonElement>("[data-activity-read-run] > button");
    expect(readRunButton).not.toBeNull();
    expect(readRunButton?.classList.contains("group/read-run")).toBe(true);

    const readRunCaret = readRunButton?.querySelector<SVGElement>('[data-testid="task-chat-read-run-caret"]');
    expect(readRunCaret).not.toBeNull();
    expect(readRunCaret?.classList.contains("tc-hover-disclosure-caret")).toBe(true);
    expect(readRunCaret?.classList.contains("opacity-0")).toBe(true);
    expect(readRunCaret?.classList.contains("opacity-80")).toBe(false);
    expect(readRunCaret?.classList.contains("transition-[opacity,transform]")).toBe(true);
    expect(readRunCaret?.classList.contains("group-hover/read-run:opacity-100")).toBe(true);
    expect(readRunCaret?.classList.contains("group-focus-visible/read-run:opacity-100")).toBe(true);

    act(() => {
      readRunButton!.click();
    });
    expect(readRunButton?.getAttribute("aria-expanded")).toBe("true");
    expect(readRunCaret?.classList.contains("rotate-90")).toBe(true);
    expect(readRunCaret?.classList.contains("opacity-80")).toBe(true);
    expect(readRunCaret?.classList.contains("opacity-0")).toBe(false);

    const rowButton = el.querySelector<HTMLButtonElement>('[data-activity-item-id="cmd-1"] > button');
    expect(rowButton).not.toBeNull();
    expect(rowButton?.classList.contains("group/activity-row")).toBe(true);

    const rowCaret = rowButton?.querySelector<SVGElement>('[data-testid="task-chat-activity-row-caret"]');
    expect(rowCaret).not.toBeNull();
    expect(rowCaret?.classList.contains("tc-hover-disclosure-caret")).toBe(true);
    expect(rowCaret?.classList.contains("opacity-0")).toBe(true);
    expect(rowCaret?.classList.contains("opacity-80")).toBe(false);
    expect(rowCaret?.classList.contains("transition-[opacity,transform]")).toBe(true);
    expect(rowCaret?.classList.contains("group-hover/activity-row:opacity-100")).toBe(true);
    expect(rowCaret?.classList.contains("group-focus-visible/activity-row:opacity-100")).toBe(true);

    act(() => {
      rowButton!.click();
    });
    expect(rowButton?.getAttribute("aria-expanded")).toBe("true");
    expect(rowCaret?.classList.contains("rotate-90")).toBe(true);
    expect(rowCaret?.classList.contains("opacity-80")).toBe(true);
    expect(rowCaret?.classList.contains("opacity-0")).toBe(false);
  });
});
