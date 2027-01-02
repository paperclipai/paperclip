// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import {
  findDecisionCardPrimaryAction,
  findPageSearchShortcutTarget,
  focusPageSearchShortcutTarget,
  hasBlockingShortcutDialog,
  isKeyboardShortcutTextInputTarget,
  isShortcutBlockedByDialog,
  resolveAttentionQueueKeyAction,
  resolveCoordinatorDecisionKeyAction,
  resolveIssueDetailGoKeyAction,
  resolveIssueDetailStatusKeyAction,
  resolveInboxQuickArchiveKeyAction,
  resolveInboxUndoArchiveKeyAction,
  shouldBlurPageSearchOnEnter,
  shouldBlurPageSearchOnEscape,
} from "./keyboardShortcuts";

describe("keyboardShortcuts helpers", () => {
  describe("resolveAttentionQueueKeyAction", () => {
    const baseArgs = {
      defaultPrevented: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: document.body,
      hasOpenDialog: false,
      hasSelection: true,
    };

    it.each([
      ["j", "next"],
      ["ArrowDown", "next"],
      ["k", "previous"],
      ["ArrowUp", "previous"],
      ["Enter", "toggle"],
      ["x", "dismiss"],
      ["y", "dismiss"],
    ] as const)("maps %s to %s", (key, expected) => {
      expect(resolveAttentionQueueKeyAction({ ...baseArgs, key })).toBe(expected);
    });

    it("does not act while typing, dialog-bound, modified, or unselected", () => {
      const input = document.createElement("input");
      expect(resolveAttentionQueueKeyAction({ ...baseArgs, key: "j", target: input })).toBe("ignore");
      expect(resolveAttentionQueueKeyAction({ ...baseArgs, key: "j", hasOpenDialog: true })).toBe("ignore");
      expect(resolveAttentionQueueKeyAction({ ...baseArgs, key: "j", metaKey: true })).toBe("ignore");
      expect(resolveAttentionQueueKeyAction({ ...baseArgs, key: "Enter", hasSelection: false })).toBe("ignore");
    });
  });

  describe("resolveCoordinatorDecisionKeyAction", () => {
    const baseArgs = {
      defaultPrevented: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      target: document.body,
      hasOpenDialog: false,
      hasOpenPopoverOrMenu: false,
      hasSelection: true,
      hasUndoableArchive: true,
    };

    it.each([
      ["j", "next"],
      ["ArrowDown", "next"],
      ["k", "previous"],
      ["ArrowUp", "previous"],
      ["Escape", "clear_selection"],
      ["y", "archive"],
      ["u", "undo_archive"],
      ["Enter", "open_or_review"],
      ["o", "open_task"],
      ["m", "open_menu"],
    ] as const)("maps bare %s to %s", (key, expected) => {
      expect(resolveCoordinatorDecisionKeyAction({ ...baseArgs, key })).toBe(expected);
    });

    it("maps Cmd+Enter and Ctrl+Enter to primary_action even from a textarea", () => {
      const textarea = document.createElement("textarea");
      expect(
        resolveCoordinatorDecisionKeyAction({ ...baseArgs, key: "Enter", metaKey: true, target: textarea }),
      ).toBe("primary_action");
      expect(
        resolveCoordinatorDecisionKeyAction({ ...baseArgs, key: "Enter", ctrlKey: true, target: textarea }),
      ).toBe("primary_action");
      expect(
        resolveCoordinatorDecisionKeyAction({ ...baseArgs, key: "Enter", metaKey: true, hasSelection: false }),
      ).toBe("ignore");
    });

    it("ignores bare Enter on interactive buttons/links/radios and ignores shortcuts in text inputs or open menus", () => {
      const button = document.createElement("button");
      const input = document.createElement("input");
      expect(resolveCoordinatorDecisionKeyAction({ ...baseArgs, key: "Enter", target: button })).toBe("ignore");
      expect(resolveCoordinatorDecisionKeyAction({ ...baseArgs, key: "y", target: input })).toBe("ignore");
      expect(resolveCoordinatorDecisionKeyAction({ ...baseArgs, key: "j", hasOpenDialog: true })).toBe("ignore");
      expect(resolveCoordinatorDecisionKeyAction({ ...baseArgs, key: "j", hasOpenPopoverOrMenu: true })).toBe("ignore");
      expect(resolveCoordinatorDecisionKeyAction({ ...baseArgs, key: "y", hasSelection: false })).toBe("ignore");
      expect(resolveCoordinatorDecisionKeyAction({ ...baseArgs, key: "u", hasUndoableArchive: false })).toBe("ignore");
    });
  });

  describe("findDecisionCardPrimaryAction", () => {
    it("returns the visible enabled primary button inside [data-decision-actions]", () => {
      const card = document.createElement("article");
      card.innerHTML = `
        <div data-decision-actions>
          <button type="button" data-slot="button" data-variant="outline">Reject</button>
          <button type="button" data-slot="button" data-variant="default" disabled>Disabled</button>
          <button type="button" data-slot="button" data-variant="default" id="primary">Approve</button>
        </div>
      `;
      document.body.appendChild(card);

      expect(findDecisionCardPrimaryAction(card)?.id).toBe("primary");
      card.remove();
    });

    it("returns null when only secondary buttons or hidden primary buttons exist", () => {
      const card = document.createElement("article");
      card.innerHTML = `
        <div data-decision-actions>
          <button type="button" data-slot="button" data-variant="outline">Reject</button>
          <div hidden><button type="button" data-slot="button" data-variant="default">Hidden</button></div>
        </div>
      `;
      document.body.appendChild(card);

      expect(findDecisionCardPrimaryAction(card)).toBeNull();
      card.remove();
    });
  });

  it("detects editable shortcut targets", () => {
    const wrapper = document.createElement("div");
    wrapper.innerHTML = `
      <div contenteditable="true"><span id="contenteditable-child">Editable</span></div>
      <div role="textbox"><span id="textbox-child">Textbox</span></div>
      <button id="button">Action</button>
    `;

    const editableChild = wrapper.querySelector("#contenteditable-child");
    const textboxChild = wrapper.querySelector("#textbox-child");
    const button = wrapper.querySelector("#button");

    expect(isKeyboardShortcutTextInputTarget(editableChild)).toBe(true);
    expect(isKeyboardShortcutTextInputTarget(textboxChild)).toBe(true);
    expect(isKeyboardShortcutTextInputTarget(button)).toBe(false);
  });

  it("reports when a modal dialog is open", () => {
    const root = document.createElement("div");
    root.innerHTML = `<div role="dialog" aria-modal="true"></div>`;

    expect(hasBlockingShortcutDialog(root)).toBe(true);
    expect(hasBlockingShortcutDialog(document.createElement("div"))).toBe(false);
  });

  it("does not search the page for a dialog while someone types", () => {
    const search = vi.spyOn(document, "querySelector");
    try {
      expect(isShortcutBlockedByDialog(document.createElement("textarea"))).toBe(false);
      expect(search).not.toHaveBeenCalled();
      isShortcutBlockedByDialog(document.createElement("div"));
      expect(search).toHaveBeenCalled();
    } finally {
      search.mockRestore();
    }
  });

  it("ignores non-dialog elements that happen to be aria-modal", () => {
    const root = document.createElement("div");
    root.innerHTML = `<section aria-modal="true"></section>`;

    expect(hasBlockingShortcutDialog(root)).toBe(false);
  });

  it("finds the visible page search shortcut target", () => {
    const root = document.createElement("div");
    const hidden = document.createElement("input");
    hidden.setAttribute("data-page-search-target", "true");
    vi.spyOn(hidden, "getClientRects").mockReturnValue([] as unknown as DOMRectList);

    const visible = document.createElement("input");
    visible.setAttribute("data-page-search-target", "true");
    vi.spyOn(visible, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);

    root.append(hidden, visible);
    document.body.appendChild(root);

    expect(findPageSearchShortcutTarget(root)).toBe(visible);

    root.remove();
  });

  it("focuses and selects the page search shortcut target", () => {
    const root = document.createElement("div");
    const input = document.createElement("input");
    input.value = "existing query";
    input.setAttribute("data-page-search-target", "true");
    vi.spyOn(input, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    root.appendChild(input);
    document.body.appendChild(root);

    expect(focusPageSearchShortcutTarget(root)).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);

    root.remove();
  });

  it("blurs page search on a plain Enter press", () => {
    expect(shouldBlurPageSearchOnEnter({
      key: "Enter",
      isComposing: false,
    })).toBe(true);
  });

  it("keeps focus while composing with an IME", () => {
    expect(shouldBlurPageSearchOnEnter({
      key: "Enter",
      isComposing: true,
    })).toBe(false);
  });

  it("blurs page search on Escape when the field is already empty", () => {
    expect(shouldBlurPageSearchOnEscape({
      key: "Escape",
      isComposing: false,
      currentValue: "",
    })).toBe(true);
  });

  it("keeps focus on the first Escape while the field still has text", () => {
    expect(shouldBlurPageSearchOnEscape({
      key: "Escape",
      isComposing: false,
      currentValue: "query",
    })).toBe(false);
  });

  it("archives only the first clean y press", () => {
    const button = document.createElement("button");

    expect(resolveInboxQuickArchiveKeyAction({
      armed: true,
      defaultPrevented: false,
      key: "y",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: button,
      hasOpenDialog: false,
    })).toBe("archive");
  });

  it("ignores non-y keypresses", () => {
    const button = document.createElement("button");

    expect(resolveInboxQuickArchiveKeyAction({
      armed: true,
      defaultPrevented: false,
      key: "n",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: button,
      hasOpenDialog: false,
    })).toBe("ignore");
  });

  it("stays inert for modifier combos before a real keypress", () => {
    const button = document.createElement("button");

    expect(resolveInboxQuickArchiveKeyAction({
      armed: true,
      defaultPrevented: false,
      key: "Meta",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: button,
      hasOpenDialog: false,
    })).toBe("ignore");

    expect(resolveInboxQuickArchiveKeyAction({
      armed: true,
      defaultPrevented: false,
      key: "y",
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      target: button,
      hasOpenDialog: false,
    })).toBe("ignore");
  });

  it("ignores input typing instead of archiving", () => {
    const input = document.createElement("input");

    expect(resolveInboxQuickArchiveKeyAction({
      armed: true,
      defaultPrevented: false,
      key: "y",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: input,
      hasOpenDialog: false,
    })).toBe("ignore");
  });

  it("undoes only a clean lowercase u press when an archive is available", () => {
    const button = document.createElement("button");

    expect(resolveInboxUndoArchiveKeyAction({
      hasUndoableArchive: true,
      defaultPrevented: false,
      key: "u",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: button,
      hasOpenDialog: false,
    })).toBe("undo_archive");
  });

  it("keeps uppercase U available for mark-unread handling", () => {
    const button = document.createElement("button");

    expect(resolveInboxUndoArchiveKeyAction({
      hasUndoableArchive: true,
      defaultPrevented: false,
      key: "U",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: button,
      hasOpenDialog: false,
    })).toBe("ignore");
  });

  it("arms go-to-inbox on a clean g press", () => {
    const button = document.createElement("button");

    expect(resolveIssueDetailGoKeyAction({
      armed: false,
      defaultPrevented: false,
      key: "g",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: button,
      hasOpenDialog: false,
    })).toBe("arm");
  });

  it("navigates to inbox on i after g", () => {
    const button = document.createElement("button");

    expect(resolveIssueDetailGoKeyAction({
      armed: true,
      defaultPrevented: false,
      key: "i",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: button,
      hasOpenDialog: false,
    })).toBe("navigate_inbox");
  });

  it("focuses the comment composer on c after g", () => {
    const button = document.createElement("button");

    expect(resolveIssueDetailGoKeyAction({
      armed: true,
      defaultPrevented: false,
      key: "c",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: button,
      hasOpenDialog: false,
    })).toBe("focus_comment");
  });

  it("opens the file viewer on f after g", () => {
    const button = document.createElement("button");

    expect(resolveIssueDetailGoKeyAction({
      armed: true,
      defaultPrevented: false,
      key: "f",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: button,
      hasOpenDialog: false,
    })).toBe("open_file_viewer");
  });

  it("disarms go-to-inbox instead of firing from an editor", () => {
    const input = document.createElement("textarea");

    expect(resolveIssueDetailGoKeyAction({
      armed: true,
      defaultPrevented: false,
      key: "i",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: input,
      hasOpenDialog: false,
    })).toBe("disarm");
  });

  it("sets status from an s chord and disarms on other keys", () => {
    const button = document.createElement("button");
    const press = (armed: boolean, key: string, target: EventTarget = button) =>
      resolveIssueDetailStatusKeyAction({
        armed,
        defaultPrevented: false,
        key,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        target,
        hasOpenDialog: false,
      });

    expect(press(false, "s")).toBe("arm");
    expect(press(false, "d")).toBe("ignore");
    expect(press(true, "d")).toEqual({ status: "done" });
    expect(press(true, "t")).toEqual({ status: "todo" });
    expect(press(true, "p")).toEqual({ status: "in_progress" });
    expect(press(true, "r")).toEqual({ status: "in_review" });
    expect(press(true, "b")).toEqual({ status: "blocked" });
    expect(press(true, "c")).toBe("disarm");
    expect(press(true, "d", document.createElement("textarea"))).toBe("disarm");
    expect(press(false, "s", document.createElement("textarea"))).toBe("ignore");
  });

  it("ignores repeated keydown events for coordinator decision actions except next/previous", () => {
    const base = {
      defaultPrevented: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      repeat: true,
      target: document.body,
      hasOpenDialog: false,
      hasOpenPopoverOrMenu: false,
      hasSelection: true,
      hasUndoableArchive: true,
    };

    expect(resolveCoordinatorDecisionKeyAction({ ...base, key: "j" })).toBe("next");
    expect(resolveCoordinatorDecisionKeyAction({ ...base, key: "ArrowDown" })).toBe("next");
    expect(resolveCoordinatorDecisionKeyAction({ ...base, key: "k" })).toBe("previous");
    expect(resolveCoordinatorDecisionKeyAction({ ...base, key: "ArrowUp" })).toBe("previous");
    expect(resolveCoordinatorDecisionKeyAction({ ...base, key: "y" })).toBe("ignore");
    expect(resolveCoordinatorDecisionKeyAction({ ...base, key: "u" })).toBe("ignore");
    expect(resolveCoordinatorDecisionKeyAction({ ...base, key: "Enter" })).toBe("ignore");
    expect(resolveCoordinatorDecisionKeyAction({ ...base, key: "Enter", metaKey: true })).toBe("ignore");
    expect(resolveCoordinatorDecisionKeyAction({ ...base, key: "o" })).toBe("ignore");
    expect(resolveCoordinatorDecisionKeyAction({ ...base, key: "m" })).toBe("ignore");
    expect(resolveCoordinatorDecisionKeyAction({ ...base, key: "Escape" })).toBe("ignore");
  });
});
