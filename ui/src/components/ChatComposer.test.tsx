// @vitest-environment jsdom

import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatComposer } from "./ChatComposer";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function Harness({
  initialValue,
  submitKey = "enter",
  singleLine = false,
  onSubmit = () => {},
}: {
  initialValue: string;
  submitKey?: "enter" | "mod-enter";
  singleLine?: boolean;
  onSubmit?: () => void;
}) {
  const [value, setValue] = useState(initialValue);
  return (
    <ChatComposer
      value={value}
      onChange={setValue}
      onSubmit={onSubmit}
      submitKey={submitKey}
      singleLine={singleLine}
    />
  );
}

describe("ChatComposer list editing", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  it("leaves plain Return to insert a line in mod-enter mode and sends with the button", () => {
    const onSubmit = vi.fn();
    const root = createRoot(container);
    flushSync(() => {
      root.render(<Harness initialValue="first line" submitKey="mod-enter" onSubmit={onSubmit} />);
    });
    const textarea = container.querySelector("textarea")!;
    textarea.focus();
    const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    flushSync(() => textarea.dispatchEvent(key));
    expect(key.defaultPrevented).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
    const modifiedKey = new KeyboardEvent("keydown", {
      key: "Enter", ctrlKey: true, bubbles: true, cancelable: true,
    });
    flushSync(() => textarea.dispatchEvent(modifiedKey));
    expect(modifiedKey.defaultPrevented).toBe(true);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    onSubmit.mockClear();
    const send = container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!;
    expect(send).not.toBeNull();
    flushSync(() => send.click());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    flushSync(() => root.unmount());
  });

  it("supports adding, indenting, dedenting, and deleting bulleted and numbered lists in enter-to-submit mode", () => {
    const onSubmit = vi.fn();
    const root = createRoot(container);
    flushSync(() => {
      root.render(<Harness initialValue="- first" submitKey="enter" onSubmit={onSubmit} />);
    });

    const textarea = container.querySelector("textarea")!;
    textarea.focus();
    textarea.setSelectionRange(7, 7);

    // Shift+Enter adds the next bullet without submitting.
    const shiftEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    flushSync(() => {
      textarea.dispatchEvent(shiftEnter);
    });
    expect(shiftEnter.defaultPrevented).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(textarea.value).toBe("- first\n- ");

    // Tab indents the new bullet item.
    textarea.setSelectionRange(10, 10);
    const tab = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    flushSync(() => {
      textarea.dispatchEvent(tab);
    });
    expect(tab.defaultPrevented).toBe(true);
    expect(textarea.value).toBe("- first\n  - ");

    // Shift+Tab dedents back to top level.
    textarea.setSelectionRange(12, 12);
    const shiftTab = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    flushSync(() => {
      textarea.dispatchEvent(shiftTab);
    });
    expect(shiftTab.defaultPrevented).toBe(true);
    expect(textarea.value).toBe("- first\n- ");

    // Backspace right after the top-level marker removes the empty bullet cleanly.
    textarea.setSelectionRange(10, 10);
    const backspace = new KeyboardEvent("keydown", {
      key: "Backspace",
      bubbles: true,
      cancelable: true,
    });
    flushSync(() => {
      textarea.dispatchEvent(backspace);
    });
    expect(backspace.defaultPrevented).toBe(true);
    expect(textarea.value).toBe("- first\n");

    // Plain Enter still submits.
    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    flushSync(() => {
      textarea.dispatchEvent(enter);
    });
    expect(enter.defaultPrevented).toBe(true);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    flushSync(() => root.unmount());
  });

  it("leaves Tab untouched outside lists and in singleLine mode", () => {
    const root = createRoot(container);
    flushSync(() => {
      root.render(<Harness initialValue="plain text" submitKey="enter" />);
    });

    const textarea = container.querySelector("textarea")!;
    textarea.setSelectionRange(10, 10);
    const tab = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    flushSync(() => {
      textarea.dispatchEvent(tab);
    });
    expect(tab.defaultPrevented).toBe(false);
    expect(textarea.value).toBe("plain text");

    flushSync(() => {
      root.render(<Harness initialValue="- single" submitKey="enter" singleLine />);
    });
    const single = container.querySelector("textarea")!;
    single.setSelectionRange(8, 8);
    const singleTab = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    flushSync(() => {
      single.dispatchEvent(singleTab);
    });
    expect(singleTab.defaultPrevented).toBe(false);

    flushSync(() => root.unmount());
  });
});
