import { describe, expect, it } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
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

    // Newline on a parent item with existing children inserts the new sibling
    // after the descendant block so children stay attached to the original item.
    const bulletParentWithChild = applyTextareaListKeyDown(
      { value: "- parent\n  - child", selectionStart: 8, selectionEnd: 8 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(bulletParentWithChild).toEqual({
      value: "- parent\n  - child\n- ",
      selectionStart: 21,
      selectionEnd: 21,
    });

    const orderedParentWithChild = applyTextareaListKeyDown(
      { value: "1. parent\n   1. child\n2. next", selectionStart: 9, selectionEnd: 9 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(orderedParentWithChild).toEqual({
      value: "1. parent\n   1. child\n2. \n3. next",
      selectionStart: 25,
      selectionEnd: 25,
    });

    // Caret at the start of a parent's content inserts an empty item above and keeps
    // the parent item and its nested children together below.
    const bulletStartOfParent = applyTextareaListKeyDown(
      { value: "- parent\n  - child", selectionStart: 2, selectionEnd: 2 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(bulletStartOfParent).toEqual({
      value: "- \n- parent\n  - child",
      selectionStart: 5,
      selectionEnd: 5,
    });

    const orderedStartOfParent = applyTextareaListKeyDown(
      { value: "1. parent\n   1. child", selectionStart: 3, selectionEnd: 3 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(orderedStartOfParent).toEqual({
      value: "1. \n2. parent\n   1. child",
      selectionStart: 7,
      selectionEnd: 7,
    });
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
      { value: "1. one\n2. two\n   1. child\n   2. ", selectionStart: 32, selectionEnd: 32 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(dedentedOrdered).toEqual({
      value: "1. one\n2. two\n   1. child\n3. ",
      selectionStart: 29,
      selectionEnd: 29,
    });

    // Exiting an empty top-level parent promotes its nested children instead of leaving orphans.
    const exitEmptyParent = applyTextareaListKeyDown(
      { value: "- \n  - child", selectionStart: 2, selectionEnd: 2 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(exitEmptyParent).toEqual({
      value: "\n- child",
      selectionStart: 0,
      selectionEnd: 0,
    });

    // Dedenting an empty nested ordered parent across a digit-width increase ("1." -> "10.")
    // shifts its descendants to match the wider parent marker so CommonMark keeps them nested.
    const dedentOrderedDigitGrowth = applyTextareaListKeyDown(
      { value: "9. root\n   1. \n      - child", selectionStart: 14, selectionEnd: 14 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(dedentOrderedDigitGrowth).toEqual({
      value: "9. root\n10. \n    - child",
      selectionStart: 12,
      selectionEnd: 12,
    });
    const growthAst = fromMarkdown(dedentOrderedDigitGrowth!.value);
    expect(growthAst.children).toHaveLength(1);
    if (growthAst.children[0]?.type === "list") {
      expect(growthAst.children[0].children).toHaveLength(2);
      const tenthItem = growthAst.children[0].children[1]!;
      expect(tenthItem.children.some((child) => child.type === "list")).toBe(true);
    }

    // Dedenting an empty nested ordered parent across a digit-width decrease ("10." -> "2.")
    // shrinks descendant indentation by the same marker-width delta without pulling
    // same-indent following siblings below the new parent's content column.
    const dedentOrderedDigitShrink = applyTextareaListKeyDown(
      { value: "1. root\n   10. \n       - child", selectionStart: 15, selectionEnd: 15 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(dedentOrderedDigitShrink).toEqual({
      value: "1. root\n2. \n   - child",
      selectionStart: 11,
      selectionEnd: 11,
    });

    const dedentOrderedShrinkWithSibling = applyTextareaListKeyDown(
      { value: "1. root\n   10. \n   11. sibling", selectionStart: 15, selectionEnd: 15 },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(dedentOrderedShrinkWithSibling).toEqual({
      value: "1. root\n2. \n   1. sibling",
      selectionStart: 11,
      selectionEnd: 11,
    });
    const shrinkSiblingAst = fromMarkdown(dedentOrderedShrinkWithSibling!.value);
    expect(shrinkSiblingAst.children).toHaveLength(1);
    if (shrinkSiblingAst.children[0]?.type === "list") {
      expect(shrinkSiblingAst.children[0].children).toHaveLength(2);
      const secondItem = shrinkSiblingAst.children[0].children[1]!;
      expect(secondItem.children.some((child) => child.type === "list")).toBe(true);
    }

    const dedentOrderedShrinkWithChildAndSibling = applyTextareaListKeyDown(
      {
        value: "1. root\n   10. \n       - child\n   11. sibling\n      - siblingChild",
        selectionStart: 15,
        selectionEnd: 15,
      },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(dedentOrderedShrinkWithChildAndSibling).toEqual({
      value: "1. root\n2. \n   - child\n   1. sibling\n      - siblingChild",
      selectionStart: 11,
      selectionEnd: 11,
    });

    // Following nested ordered siblings shifted by a wider parent marker also renumber from 1,
    // without renumbering untouched nested lists under later parent items.
    const dedentOrderedWithSibling = applyTextareaListKeyDown(
      {
        value: "9. root\n   1. \n   2. sibling\n11. later\n\n    42. answer",
        selectionStart: 14,
        selectionEnd: 14,
      },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(dedentOrderedWithSibling).toEqual({
      value: "9. root\n10. \n    1. sibling\n11. later\n\n    42. answer",
      selectionStart: 12,
      selectionEnd: 12,
    });
    const siblingAst = fromMarkdown(dedentOrderedWithSibling!.value);
    expect(siblingAst.children).toHaveLength(1);
    if (siblingAst.children[0]?.type === "list") {
      expect(siblingAst.children[0].children).toHaveLength(3);
      const tenthItem = siblingAst.children[0].children[1]!;
      expect(tenthItem.children.some((child) => child.type === "list")).toBe(true);
    }

    // When a later parent item itself crosses a digit boundary ("9." -> "10."),
    // its untouched child list shifts indentation to stay nested without losing its start number.
    const laterParentDigitGrowth = applyTextareaListKeyDown(
      {
        value: "8. root\n   1. \n   2. sibling\n9. later\n   42. answer",
        selectionStart: 14,
        selectionEnd: 14,
      },
      keyEvent("Enter", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(laterParentDigitGrowth).toEqual({
      value: "8. root\n9. \n   1. sibling\n10. later\n    42. answer",
      selectionStart: 11,
      selectionEnd: 11,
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

    // Multi-line Tab indent under an ordered parent uses the parent's content column (3 spaces)
    // and resets nested numbering to `1.` so CommonMark parses it as a nested list.
    const multiIndent = applyTextareaListKeyDown(
      { value: "1. one\n2. two\n3. three", selectionStart: 9, selectionEnd: 20 },
      keyEvent("Tab"),
      { submitKey: "enter" },
    );
    expect(multiIndent).toEqual({
      value: "1. one\n   1. two\n   2. three",
      selectionStart: 12,
      selectionEnd: 26,
    });

    // Confirm CommonMark actually parses the indented ordered items as a nested list.
    const ast = fromMarkdown(multiIndent!.value);
    expect(ast.children).toHaveLength(1);
    const outerList = ast.children[0]!;
    expect(outerList.type).toBe("list");
    if (outerList.type === "list") {
      expect(outerList.ordered).toBe(true);
      expect(outerList.children).toHaveLength(1);
      const firstItem = outerList.children[0]!;
      expect(firstItem.children.some((child) => child.type === "list")).toBe(true);
    }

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

    // Multi-digit ordered markers (e.g. "10. ") indent children to 4 spaces and reset to "1. ".
    const twoDigit = applyTextareaListKeyDown(
      { value: "10. ten\n11. eleven", selectionStart: 12, selectionEnd: 12 },
      keyEvent("Tab"),
      { submitKey: "enter" },
    );
    expect(twoDigit).toEqual({
      value: "10. ten\n    1. eleven",
      selectionStart: 15,
      selectionEnd: 15,
    });
    const twoDigitAst = fromMarkdown(twoDigit!.value);
    expect(twoDigitAst.children).toHaveLength(1);
    if (twoDigitAst.children[0]?.type === "list") {
      expect(twoDigitAst.children[0].children).toHaveLength(1);
      expect(twoDigitAst.children[0].children[0]!.children.some((c) => c.type === "list")).toBe(true);
    }

    // Shift+Tab on the nested item restores sequential numbering under "10. ten".
    const twoDigitDedent = applyTextareaListKeyDown(
      twoDigit!,
      keyEvent("Tab", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(twoDigitDedent).toEqual({
      value: "10. ten\n11. eleven",
      selectionStart: 12,
      selectionEnd: 12,
    });
  });

  it("moves descendant list lines along with their parent on Tab and Shift+Tab without double-moving selected children", () => {
    // Tab on "parent" also indents its child so child remains nested under parent.
    const indentParentOnly = applyTextareaListKeyDown(
      { value: "- root\n- parent\n  - child", selectionStart: 10, selectionEnd: 10 },
      keyEvent("Tab"),
      { submitKey: "enter" },
    );
    expect(indentParentOnly).toEqual({
      value: "- root\n  - parent\n    - child",
      selectionStart: 12,
      selectionEnd: 12,
    });

    // Selecting both "parent" and "child" moves each once (no double indent on child).
    const indentParentAndChild = applyTextareaListKeyDown(
      { value: "- root\n- parent\n  - child", selectionStart: 9, selectionEnd: 25 },
      keyEvent("Tab"),
      { submitKey: "enter" },
    );
    expect(indentParentAndChild).toEqual({
      value: "- root\n  - parent\n    - child",
      selectionStart: 11,
      selectionEnd: 29,
    });

    // Shift+Tab on "parent" brings its child back left by one level too.
    const dedentParentOnly = applyTextareaListKeyDown(
      indentParentOnly!,
      keyEvent("Tab", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(dedentParentOnly).toEqual({
      value: "- root\n- parent\n  - child",
      selectionStart: 10,
      selectionEnd: 10,
    });

    // When Shift+Tab renumbers a parent across a digit boundary ("1." -> "10."),
    // its child's indentation adjusts by +1 space so CommonMark keeps it nested.
    const digitBoundaryInput = "9. root\n   1. parent\n      - child";
    const digitBoundary = applyTextareaListKeyDown(
      { value: digitBoundaryInput, selectionStart: 14, selectionEnd: 14 },
      keyEvent("Tab", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(digitBoundary).toEqual({
      value: "9. root\n10. parent\n    - child",
      selectionStart: 12,
      selectionEnd: 12,
    });
    const digitBoundaryAst = fromMarkdown(digitBoundary!.value);
    expect(digitBoundaryAst.children).toHaveLength(1);
    if (digitBoundaryAst.children[0]?.type === "list") {
      expect(digitBoundaryAst.children[0].children).toHaveLength(2);
      const tenthItem = digitBoundaryAst.children[0].children[1]!;
      expect(tenthItem.children.some((child) => child.type === "list")).toBe(true);
    }
  });

  it("supports Tab indent and Shift+Tab dedent across loose lists and continuation lines", () => {
    // Loose list with a blank line between siblings.
    const looseIndent = applyTextareaListKeyDown(
      { value: "- a\n\n- b", selectionStart: 8, selectionEnd: 8 },
      keyEvent("Tab"),
      { submitKey: "enter" },
    );
    expect(looseIndent).toEqual({
      value: "- a\n\n  - b",
      selectionStart: 10,
      selectionEnd: 10,
    });
    const looseDedent = applyTextareaListKeyDown(
      looseIndent!,
      keyEvent("Tab", { shiftKey: true }),
      { submitKey: "enter" },
    );
    expect(looseDedent).toEqual({
      value: "- a\n\n- b",
      selectionStart: 8,
      selectionEnd: 8,
    });

    // Multi-line item with an indented continuation line.
    const wrappedIndent = applyTextareaListKeyDown(
      { value: "- a\n  continued\n- b", selectionStart: 19, selectionEnd: 19 },
      keyEvent("Tab"),
      { submitKey: "enter" },
    );
    expect(wrappedIndent).toEqual({
      value: "- a\n  continued\n  - b",
      selectionStart: 21,
      selectionEnd: 21,
    });

    // A dedented paragraph between lists still separates them (no cross-paragraph nesting).
    const separated = "- a\n\nBetween lists.\n\n- b";
    const separatedTab = applyTextareaListKeyDown(
      { value: separated, selectionStart: separated.length, selectionEnd: separated.length },
      keyEvent("Tab"),
      { submitKey: "enter" },
    );
    expect(separatedTab).toEqual({
      value: separated,
      selectionStart: separated.length,
      selectionEnd: separated.length,
    });
  });

  it("skips list shortcuts inside fenced and indented code blocks", () => {
    const fencedYaml = "```yaml\n- flag\n```";
    expect(isTextareaSelectionInList(fencedYaml, 14, 14)).toBe(false);
    expect(
      applyTextareaListKeyDown(
        { value: fencedYaml, selectionStart: 14, selectionEnd: 14 },
        keyEvent("Enter", { shiftKey: true }),
        { submitKey: "enter" },
      ),
    ).toBeNull();
    expect(
      applyTextareaListKeyDown(
        { value: fencedYaml, selectionStart: 10, selectionEnd: 10 },
        keyEvent("Tab", { shiftKey: true }),
        { submitKey: "enter" },
      ),
    ).toBeNull();
    expect(
      applyTextareaListKeyDown(
        { value: fencedYaml, selectionStart: 10, selectionEnd: 10 },
        keyEvent("Backspace"),
        { submitKey: "enter" },
      ),
    ).toBeNull();

    const tildeFence = "~~~\n1. code\n~~~";
    expect(isTextareaSelectionInList(tildeFence, 11, 11)).toBe(false);
    expect(
      applyTextareaListKeyDown(
        { value: tildeFence, selectionStart: 11, selectionEnd: 11 },
        keyEvent("Enter", { shiftKey: true }),
        { submitKey: "enter" },
      ),
    ).toBeNull();

    const indentedCode = "Example:\n\n    - not a list";
    expect(isTextareaSelectionInList(indentedCode, indentedCode.length, indentedCode.length)).toBe(false);
    expect(
      applyTextareaListKeyDown(
        { value: indentedCode, selectionStart: indentedCode.length, selectionEnd: indentedCode.length },
        keyEvent("Enter", { shiftKey: true }),
        { submitKey: "enter" },
      ),
    ).toBeNull();

    // An unclosed fence inside a list item ends when the containing list item ends,
    // so subsequent sibling list items still get list shortcuts.
    const unclosedNestedFence = "- parent\n  ~~~\n  - code\n\n- next";
    expect(isTextareaSelectionInList(unclosedNestedFence, 20, 20)).toBe(false);
    expect(
      isTextareaSelectionInList(
        unclosedNestedFence,
        unclosedNestedFence.length,
        unclosedNestedFence.length,
      ),
    ).toBe(true);
    expect(
      applyTextareaListKeyDown(
        {
          value: unclosedNestedFence,
          selectionStart: unclosedNestedFence.length,
          selectionEnd: unclosedNestedFence.length,
        },
        keyEvent("Enter", { shiftKey: true }),
        { submitKey: "enter" },
      ),
    ).toEqual({
      value: `${unclosedNestedFence}\n- `,
      selectionStart: unclosedNestedFence.length + 3,
      selectionEnd: unclosedNestedFence.length + 3,
    });

    // Renumbering stops at a separate top-level code block and does not alter
    // an unrelated later ordered list's starting number.
    const withSeparateCodeBlock = "1. a\n2. b\n\n~~~\ncode\n~~~\n\n42. answer";
    const tabBeforeCode = applyTextareaListKeyDown(
      { value: withSeparateCodeBlock, selectionStart: 9, selectionEnd: 9 },
      keyEvent("Tab"),
      { submitKey: "enter" },
    );
    expect(tabBeforeCode).toEqual({
      value: "1. a\n   1. b\n\n~~~\ncode\n~~~\n\n42. answer",
      selectionStart: 12,
      selectionEnd: 12,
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

    // Backspace dedenting a nested ordered item renumbers both top-level and
    // remaining nested siblings so CommonMark keeps the nested list valid.
    const dedentOrdered = applyTextareaListKeyDown(
      { value: "1. a\n   1. b\n   2. c", selectionStart: 11, selectionEnd: 11 },
      keyEvent("Backspace"),
      { submitKey: "enter" },
    );
    expect(dedentOrdered).toEqual({
      value: "1. a\n2. b\n   1. c",
      selectionStart: 8,
      selectionEnd: 8,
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
