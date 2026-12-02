// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useKeyboardShortcuts, type QuickAddShortcut } from "./useKeyboardShortcuts";
import type { NavShortcutId } from "../lib/nav-shortcuts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function TestHarness({
  onNewIssue,
  onNewSession,
  onQuickAdd,
  onSearch,
  onGoToInbox,
  onGoTo,
  onToggleSidebar,
  onTogglePanel,
  onNavigateHistory,
}: {
  onNewIssue: () => void;
  onNewSession?: () => void;
  onQuickAdd?: (shortcut: QuickAddShortcut) => void;
  onSearch?: () => void;
  onGoToInbox?: () => void;
  onGoTo?: (destination: NavShortcutId) => void;
  onToggleSidebar?: () => void;
  onTogglePanel?: () => void;
  onNavigateHistory?: (delta: -1 | 1) => void;
}) {
  useKeyboardShortcuts({
    onNewIssue,
    onNewSession,
    onQuickAdd,
    onSearch,
    onGoToInbox,
    onGoTo,
    onToggleSidebar,
    onTogglePanel,
    onNavigateHistory,
  });

  return <div>keyboard shortcuts test</div>;
}

describe("useKeyboardShortcuts", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  it("opens New session with Command or Control plus J and keeps Q on Quick Add", () => {
    const root = createRoot(container);
    const onNewSession = vi.fn();
    const onQuickAdd = vi.fn();
    act(() => root.render(<TestHarness onNewIssue={vi.fn()} onNewSession={onNewSession} onQuickAdd={onQuickAdd} />));

    const press = (key: string, modifiers: KeyboardEventInit = {}, target: EventTarget = document) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const input = document.createElement("input");
    container.appendChild(input);
    expect(press("j")).toBe(false);
    expect(press("J", { metaKey: true, shiftKey: true })).toBe(false);
    expect(press("j", { metaKey: true }, input)).toBe(true);
    expect(press("j", { ctrlKey: true })).toBe(true);
    expect(press("j", { ctrlKey: true, repeat: true })).toBe(true);
    expect(press("q", {}, input)).toBe(false);
    expect(press("q")).toBe(true);
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    container.appendChild(dialog);
    expect(press("j", { metaKey: true })).toBe(false);

    expect(onNewSession).toHaveBeenCalledTimes(2);
    expect(onQuickAdd).toHaveBeenCalledExactlyOnceWith({ mode: "type", anywhere: false });
    act(() => root.unmount());
  });

  it("steps history with modified brackets and keeps bare brackets for the sidebar and panel", () => {
    const root = createRoot(container);
    const onNavigateHistory = vi.fn();
    const onToggleSidebar = vi.fn();
    const onTogglePanel = vi.fn();

    act(() => {
      root.render(<TestHarness
        onNewIssue={vi.fn()}
        onToggleSidebar={onToggleSidebar}
        onTogglePanel={onTogglePanel}
        onNavigateHistory={onNavigateHistory}
      />);
    });

    const press = (key: string, modifiers: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers });
      document.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const handled = [
      press("[", { metaKey: true }),
      press("]", { metaKey: true }),
      press("[", { ctrlKey: true }),
      press("]", { ctrlKey: true }),
      press("["),
      press("]"),
    ];
    const extraModifierHandled = press("[", { metaKey: true, altKey: true });

    act(() => root.unmount());

    expect(handled).toEqual([true, true, true, true, true, true]);
    expect(extraModifierHandled).toBe(false);
    expect(onNavigateHistory.mock.calls).toEqual([[-1], [1], [-1], [1]]);
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);
    expect(onTogglePanel).toHaveBeenCalledTimes(1);
  });

  it("ignores events already claimed by another handler", () => {
    const root = createRoot(container);
    const onNewIssue = vi.fn();

    act(() => {
      root.render(<TestHarness onNewIssue={onNewIssue} />);
    });

    const event = new KeyboardEvent("keydown", {
      key: "c",
      bubbles: true,
      cancelable: true,
    });
    event.preventDefault();
    document.dispatchEvent(event);

    expect(onNewIssue).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
  });

  it("focuses the current page search target on slash", () => {
    const root = createRoot(container);
    const onSearch = vi.fn();
    const input = document.createElement("input");
    input.setAttribute("data-page-search-target", "true");
    vi.spyOn(input, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    document.body.appendChild(input);

    act(() => {
      root.render(<TestHarness onNewIssue={vi.fn()} onSearch={onSearch} />);
    });

    document.dispatchEvent(new KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    }));

    expect(document.activeElement).toBe(input);
    expect(onSearch).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
    input.remove();
  });

  it("falls back to quick search when the page has no search target", () => {
    const root = createRoot(container);
    const onSearch = vi.fn();

    act(() => {
      root.render(<TestHarness onNewIssue={vi.fn()} onSearch={onSearch} />);
    });

    document.dispatchEvent(new KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    }));

    expect(onSearch).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });

  it("ignores bare shortcuts while a modal dialog is open", () => {
    const root = createRoot(container);
    const onNewIssue = vi.fn();
    const onSearch = vi.fn();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.appendChild(dialog);

    act(() => {
      root.render(<TestHarness onNewIssue={onNewIssue} onSearch={onSearch} />);
    });

    for (const key of ["c", "/"]) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    }
    expect(onNewIssue).not.toHaveBeenCalled();
    expect(onSearch).not.toHaveBeenCalled();

    dialog.remove();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true, cancelable: true }));
    expect(onNewIssue).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });

  it("does not intercept the retired Cmd/Ctrl+B collapse shortcut", () => {
    const root = createRoot(container);

    act(() => {
      root.render(<TestHarness onNewIssue={vi.fn()} />);
    });

    const metaEvent = new KeyboardEvent("keydown", {
      key: "b",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(metaEvent);
    expect(metaEvent.defaultPrevented).toBe(false);

    const ctrlEvent = new KeyboardEvent("keydown", {
      key: "b",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(ctrlEvent);
    expect(ctrlEvent.defaultPrevented).toBe(false);

    act(() => {
      root.unmount();
    });
  });

  const pressKey = (key: string) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    document.dispatchEvent(event);
    return event;
  };

  it("navigates to the inbox on the g \u2192 i chord", () => {
    const root = createRoot(container);
    const onGoToInbox = vi.fn();
    const onNewIssue = vi.fn();

    act(() => {
      root.render(<TestHarness onNewIssue={onNewIssue} onGoToInbox={onGoToInbox} />);
    });

    // Bare "i" does nothing.
    pressKey("i");
    expect(onGoToInbox).not.toHaveBeenCalled();

    pressKey("g");
    const chordEvent = pressKey("i");
    expect(onGoToInbox).toHaveBeenCalledTimes(1);
    expect(chordEvent.defaultPrevented).toBe(true);

    // Chord disarms after firing.
    pressKey("i");
    expect(onGoToInbox).toHaveBeenCalledTimes(1);
    expect(onNewIssue).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
  });

  it("swallows armed chord keys instead of firing bare shortcuts", () => {
    const root = createRoot(container);
    const onGoToInbox = vi.fn();
    const onNewIssue = vi.fn();

    act(() => {
      root.render(<TestHarness onNewIssue={onNewIssue} onGoToInbox={onGoToInbox} />);
    });

    // g \u2192 c is the issue-detail focus-comment chord; globally it must not
    // open the new-issue dialog.
    pressKey("g");
    pressKey("c");
    expect(onNewIssue).not.toHaveBeenCalled();
    expect(onGoToInbox).not.toHaveBeenCalled();

    // Bare "c" still creates.
    pressKey("c");
    expect(onNewIssue).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });

  it("navigates with the g → letter chords", () => {
    const root = createRoot(container);
    const onGoTo = vi.fn();
    const onNewIssue = vi.fn();

    act(() => {
      root.render(<TestHarness onNewIssue={onNewIssue} onGoTo={onGoTo} />);
    });

    for (const [key, destination] of [
      ["h", "home"],
      ["i", "inbox"],
      ["b", "projects"],
      ["l", "loops"],
      ["a", "overview"],
      ["f", "files"],
      ["m", "chats"],
      ["o", "sessions"],
      ["t", "tasks"],
      ["e", "agents"],
    ] as const) {
      pressKey("g");
      const event = pressKey(key);
      expect(event.defaultPrevented).toBe(true);
      expect(onGoTo).toHaveBeenLastCalledWith(destination);
    }
    expect(onGoTo).toHaveBeenCalledTimes(10);

    // Bare letters do not navigate.
    pressKey("h");
    expect(onGoTo).toHaveBeenCalledTimes(10);
    expect(onNewIssue).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
  });

  it("prefers onGoToInbox for g → i when both are given", () => {
    const root = createRoot(container);
    const onGoTo = vi.fn();
    const onGoToInbox = vi.fn();

    act(() => {
      root.render(<TestHarness onNewIssue={vi.fn()} onGoTo={onGoTo} onGoToInbox={onGoToInbox} />);
    });

    pressKey("g");
    pressKey("i");
    expect(onGoToInbox).toHaveBeenCalledTimes(1);
    expect(onGoTo).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
  });

  it("does not fire chords or bare keys while typing", () => {
    const root = createRoot(container);
    const onGoTo = vi.fn();
    const onNewIssue = vi.fn();
    const input = document.createElement("input");
    document.body.appendChild(input);

    act(() => {
      root.render(<TestHarness onNewIssue={onNewIssue} onGoTo={onGoTo} />);
    });

    for (const key of ["g", "h", "n", "c"]) {
      input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    }
    expect(onGoTo).not.toHaveBeenCalled();
    expect(onNewIssue).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
    input.remove();
  });

  it("opens a new task on n and toggles the sidebar on [", () => {
    const root = createRoot(container);
    const onNewIssue = vi.fn();
    const onToggleSidebar = vi.fn();

    act(() => {
      root.render(<TestHarness onNewIssue={onNewIssue} onToggleSidebar={onToggleSidebar} />);
    });

    expect(pressKey("n").defaultPrevented).toBe(true);
    expect(onNewIssue).toHaveBeenCalledTimes(1);

    // Cmd/Ctrl+N stays with the browser.
    const metaN = new KeyboardEvent("keydown", { key: "n", metaKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(metaN);
    expect(metaN.defaultPrevented).toBe(false);
    expect(onNewIssue).toHaveBeenCalledTimes(1);

    pressKey("[");
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);

    // Cmd+\ toggles too, even from a text field.
    const field = document.createElement("textarea");
    document.body.appendChild(field);
    const metaBackslash = new KeyboardEvent("keydown", { key: "\\", metaKey: true, bubbles: true, cancelable: true });
    field.dispatchEvent(metaBackslash);
    expect(metaBackslash.defaultPrevented).toBe(true);
    expect(onToggleSidebar).toHaveBeenCalledTimes(2);
    field.remove();

    act(() => {
      root.unmount();
    });
  });


  it("opens the quick add on Q, Ramble on ⇧Q, and from anywhere on ⌥Space and ⌥⇧R", () => {
    const root = createRoot(container);
    const onQuickAdd = vi.fn();
    function QuickHarness() {
      useKeyboardShortcuts({ onNewIssue: vi.fn(), onQuickAdd });
      return <input aria-label="field" />;
    }
    act(() => {
      root.render(<QuickHarness />);
    });

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "q", bubbles: true, cancelable: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Q", shiftKey: true, bubbles: true, cancelable: true }));
    // While typing in a field, bare Q is just a letter but ⌥Space and ⌥⇧R still open the quick add.
    const input = container.querySelector("input")!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "q", bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "R", code: "KeyR", altKey: true, shiftKey: true, bubbles: true, cancelable: true }));

    expect(onQuickAdd.mock.calls.map(([shortcut]) => shortcut)).toEqual([
      { mode: "type", anywhere: false },
      { mode: "ramble", anywhere: false },
      { mode: "type", anywhere: true },
      { mode: "ramble", anywhere: true },
    ]);

    act(() => {
      root.unmount();
    });
  });
});
