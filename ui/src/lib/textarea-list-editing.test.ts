import { describe, expect, it } from "vitest";
import {
  applyTextareaListKeyDown,
  isTextareaSelectionInList,
  type TextareaListKeyEvent,
} from "./textarea-list-editing";

function keyEvent(
  key: string,
  overrides: Partial<TextareaListKeyEvent> = {},
): TextareaListKeyEvent {
  return {
    key,
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    isComposing: false,
    ...overrides,
  };
}

describe("textarea list editing", () => {
  it("continues unordered and ordered lists on Shift+Enter in enter-to-submit mode", () => {
    const bullet = applyTextareaListKeyDown(
      { value: "- first", selectionStart: 7, selectionEnd: 7 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(bullet).toEqual({
      value: "- first\n- ",
      selectionStart: 10,
      selectionEnd: 10,
    });

    const ordered = applyTextareaListKeyDown(
      { value: "1. one\n2. three", selectionStart: 6, selectionEnd: 6 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(ordered).toEqual({
      value: "1. one\n2. \n3. three",
      selectionStart: 10,
      selectionEnd: 10,
    });

    // Non-list lines pass through untouched so the browser inserts a normal newline.
    const plain = applyTextareaListKeyDown(
      { value: "hello", selectionStart: 5, selectionEnd: 5 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(plain).toBeNull();
  });

  it("dedents empty nested list items and exits empty top-level items on newline", () => {
    const dedented = applyTextareaListKeyDown(
      { value: "- parent\n  - ", selectionStart: 13, selectionEnd: 13 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(dedented).toEqual({
      value: "- parent\n- ",
      selectionStart: 11,
      selectionEnd: 11,
    });

    const exited = applyTextareaListKeyDown(
      { value: "- parent\n- ", selectionStart: 11, selectionEnd: 11 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(exited).toEqual({
      value: "- parent\n",
      selectionStart: 9,
      selectionEnd: 9,
    });

    const dedentedOrdered = applyTextareaListKeyDown(
      { value: "1. one\n2. two\n  1. child\n  2. ", selectionStart: 30, selectionEnd: 30 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(dedentedOrdered).toEqual({
      value: "1. one\n2. two\n  1. child\n3. ",
      selectionStart: 28,
      selectionEnd: 28,
    });
  });

  it("uses plain Enter for list continuation in mod-enter mode", () => {
    const next = applyTextareaListKeyDown(
      { value: "- [x] done", selectionStart: 10, selectionEnd: 10 },
      keyEvent("Enter"),
      { submitKey: "mod-enter" },
    );
    expect(next).toEqual({
      value: "- [x] done\n- [ ] ",
      selectionStart: 17,
      selectionEnd: 17,
    });

    const shiftInModEnter = applyTextareaListKeyDown(
      { value: "- item", selectionStart: 6, selectionEnd: 6 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "mod-enter" },
    );
    expect(shiftInModEnter).toBeNull();
  });

  it("indents with Tab and dedents or un-lists with Shift+Tab across single and multi-line selections", () => {
    const indented = applyTextareaListKeyDown(
      { value: "- one\n- two", selectionStart: 11, selectionEnd: 11 },
      keyEvent("Tab"),
      { submitKey: "enter" },
    );
    expect(indented).toEqual({
      value: "- one\n  - two",
      selectionStart: 13,
      selectionEnd: 13,
    });

    const dedented = applyTextareaListKeyDown(
      indented!,
      keyEvent("Tab", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(dedented).toEqual({
      value: "- one\n- two",
      selectionStart: 11,
      selectionEnd: 11,
    });

    const unlisted = applyTextareaListKeyDown(
      dedented!,
      keyEvent("Tab", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(unlisted).toEqual({
      value: "- one\ntwo",
      selectionStart: 9,
      selectionEnd: 9,
    });

    // Multi-line Tab indent and Shift+Tab dedent
    const multiIndent = applyTextareaListKeyDown(
      { value: "1. one\n2. two\n3. three", selectionStart: 9, selectionEnd: 20 },
      keyEvent("Tab"),
      { submitKey: "enter" },
    );
    expect(multiIndent).toEqual({
      value: "1. one\n  2. two\n  3. three",
      selectionStart: 11,
      selectionEnd: 24,
    });

    const multiDedent = applyTextareaListKeyDown(
      multiIndent!,
      keyEvent("Tab", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(multiDedent).toEqual({
      value: "1. one\n2. two\n3. three",
      selectionStart: 9,
      selectionEnd: 20,
    });
  });

  it("removes or dedents list markers cleanly on Backspace right after the marker", () => {
    const dedentNested = applyTextareaListKeyDown(
      { value: "- one\n  - two", selectionStart: 10, selectionEnd: 10 },
      keyEvent("Backspace"),
      { submitKey: "enter" },
    );
    expect(dedentNested).toEqual({
      value: "- one\n- two",
      selectionStart: 8,
      selectionEnd: 8,
    });

    const removeTopMarker = applyTextareaListKeyDown(
      dedentNested!,
      keyEvent("Backspace"),
      { submitKey: "enter" },
    );
    expect(removeTopMarker).toEqual({
      value: "- one\ntwo",
      selectionStart: 6,
      selectionEnd: 6,
    });

    // Backspace inside text content passes through untouched.
    const midWord = applyTextareaListKeyDown(
      { value: "- one", selectionStart: 5, selectionEnd: 5 },
      keyEvent("Backspace"),
      { submitKey: "enter" },
    );
    expect(midWord).toBeNull();
  });

  it("does not intercept Tab outside list lines or in singleLine mode", () => {
    expect(
      applyTextareaListKeyDown(
        { value: "plain text", selectionStart: 5, selectionEnd: 5 },
        keyEvent("Tab"),
        { submitKey: "enter" },
      ),
    ).toBeNull();

    expect(
      applyTextareaListKeyDown(
        { value: "- single", selectionStart: 8, selectionEnd: 8 },
        keyEvent("Tab"),
        { submitKey: "enter", singleLine: true },
      ),
    ).toBeNull();

    expect(isTextareaSelectionInList("plain\n- item", 0, 12)).toBe(false);
    expect(isTextareaSelectionInList("- one\n2. two", 2, 10)).toBe(true);
  });
});
