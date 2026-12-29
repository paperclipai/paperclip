import type { MouseEvent } from "react";
import { describe, expect, it, vi } from "vitest";
import { takeTaskPanelPeekClick, type TaskPanelPeek } from "./TaskPanelPeekContext";

function click(peek: Partial<TaskPanelPeek>, event: Partial<MouseEvent> = {}, taskRef = "PAP-2") {
  const open = vi.fn();
  const taken = takeTaskPanelPeekClick(
    { button: 0, altKey: false, preventDefault: vi.fn(), ...event } as unknown as MouseEvent,
    { open, isOpen: () => false, currentTaskRefs: ["PAP-1"], ...peek },
    { taskRef },
  );
  expect(open).toHaveBeenCalledTimes(taken ? 1 : 0);
  return taken;
}

describe("takeTaskPanelPeekClick", () => {
  it("leaves a plain click to the link unless tasks open beside the page", () => {
    expect(click({})).toBe(false);
    expect(click({}, { altKey: true })).toBe(true);
    expect(click({ opensOnClick: true })).toBe(true);
  });

  it("keeps new-tab clicks and links to the current task", () => {
    expect(click({ opensOnClick: true }, { metaKey: true })).toBe(false);
    expect(click({ opensOnClick: true }, { ctrlKey: true })).toBe(false);
    expect(click({ opensOnClick: true }, { button: 1 })).toBe(false);
    expect(click({ opensOnClick: true }, {}, "PAP-1")).toBe(false);
  });
});
