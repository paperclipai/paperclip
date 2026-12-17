// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { applyMentionChipDecoration } from "../lib/mention-chips";
import { isAtInputHistoryEdge } from "./markdown-input-history";

function rect(top: number): DOMRect {
  return { top, bottom: top + 20, left: 0, right: 100, width: 100, height: 20, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

function rectsFor(node: Node, tops: Map<Node, number>): DOMRect[] {
  const top = tops.get(node);
  return top === undefined ? [] : [rect(top)];
}

describe("isAtInputHistoryEdge", () => {
  afterEach(() => {
    const proto = Range.prototype as unknown as Record<string, unknown>;
    delete proto.getClientRects;
    delete proto.getBoundingClientRect;
    document.body.innerHTML = "";
  });

  function composer() {
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    const mentionLine = document.createElement("p");
    const chip = document.createElement("a");
    chip.href = "agent://agent-1";
    const chipText = document.createTextNode("@Reviewer");
    chip.appendChild(chipText);
    applyMentionChipDecoration(chip, { kind: "agent", agentId: "agent-1", icon: null });
    mentionLine.appendChild(chip);
    const control = document.createElement("div");
    control.setAttribute("contenteditable", "false");
    const controlText = document.createTextNode("TypeScript");
    control.appendChild(controlText);
    const textLine = document.createElement("p");
    const plainText = document.createTextNode("Please check this.");
    textLine.appendChild(plainText);
    editor.append(mentionLine, control, textLine);
    document.body.appendChild(editor);
    return { editor, chip, chipText, controlText, plainText };
  }

  function layout(tops: Map<Node, number>, caretTop: number) {
    const proto = Range.prototype as unknown as Record<string, unknown>;
    proto.getClientRects = function (this: Range) {
      const rects = rectsFor(this.startContainer, tops);
      return Object.assign(rects, { item: (index: number) => rects[index] ?? null });
    };
    proto.getBoundingClientRect = () => rect(caretTop);
  }

  it("measures mention chips as message text", () => {
    const { editor, chip, chipText, plainText } = composer();
    expect(chip.getAttribute("contenteditable")).toBe("false");
    layout(new Map<Node, number>([[chipText, 0], [plainText, 40]]), 40);
    const selection = window.getSelection()!;
    selection.collapse(plainText, 0);
    expect(isAtInputHistoryEdge(editor, selection, "older")).toBe(false);
    expect(isAtInputHistoryEdge(editor, selection, "newer")).toBe(true);
  });

  it("still ignores non-editable editor controls", () => {
    const { editor, controlText, plainText } = composer();
    layout(new Map<Node, number>([[controlText, 0], [plainText, 40]]), 40);
    const selection = window.getSelection()!;
    selection.collapse(plainText, 0);
    expect(isAtInputHistoryEdge(editor, selection, "older")).toBe(true);
  });
});
