import { isChromelessDisplayMode } from "./pwa-display-mode";

export const KEYBOARD_SHORTCUT_TEXT_INPUT_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[contenteditable='true']",
  "[contenteditable='plaintext-only']",
  "[role='textbox']",
  "[role='combobox']",
].join(", ");

const PAGE_SEARCH_SHORTCUT_SELECTOR = "[data-page-search-target='true']";
const MODIFIER_ONLY_KEYS = new Set(["Shift", "Meta", "Control", "Alt"]);

export type InboxQuickArchiveKeyAction = "ignore" | "archive" | "disarm";
export type InboxUndoArchiveKeyAction = "ignore" | "undo_archive";
export type IssueDetailGoKeyAction =
  | "ignore"
  | "arm"
  | "navigate_inbox"
  | "focus_comment"
  | "open_file_viewer"
  | "disarm";
export const ISSUE_DETAIL_STATUS_CHORD_KEYS = {
  d: "done",
  t: "todo",
  p: "in_progress",
  r: "in_review",
  b: "blocked",
} as const;
export type IssueDetailStatusKeyAction =
  | "ignore"
  | "arm"
  | "disarm"
  | { status: (typeof ISSUE_DETAIL_STATUS_CHORD_KEYS)[keyof typeof ISSUE_DETAIL_STATUS_CHORD_KEYS] };
export type AttentionQueueKeyAction = "ignore" | "next" | "previous" | "toggle" | "dismiss";
export type CoordinatorDecisionKeyAction =
  | "ignore"
  | "next"
  | "previous"
  | "clear_selection"
  | "archive"
  | "undo_archive"
  | "primary_action"
  | "open_or_review"
  | "open_task"
  | "open_menu";

const INTERACTIVE_ENTER_TARGET_SELECTOR = [
  "button",
  "a[href]",
  "summary",
  "[role='button']",
  "[role='link']",
  "[role='radio']",
  "[role='checkbox']",
  "[role='switch']",
  "[role='menuitem']",
  "[role='option']",
  "[role='tab']",
].join(", ");

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return true;
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || "");
}

/** How this platform labels the main shortcut modifier. */
export function commandKeyLabel(): string {
  return isMacPlatform() ? "⌘" : "Ctrl";
}

/** What this platform calls the Enter key. Use it wherever the UI names that key. */
export function enterKeyLabel(): string {
  return isMacPlatform() ? "Return" : "Enter";
}

export const MAX_SIDEBAR_SHORTCUTS = 9;

export type ShortcutModifier = "Meta" | "Control";

const MAC_SIDEBAR_MODIFIERS: readonly ShortcutModifier[] = ["Meta"];
const IPAD_BROWSER_SIDEBAR_MODIFIERS: readonly ShortcutModifier[] = ["Control", "Meta"];
const IPAD_HOME_SCREEN_SIDEBAR_MODIFIERS: readonly ShortcutModifier[] = ["Meta", "Control"];
const NO_SIDEBAR_MODIFIERS: readonly ShortcutModifier[] = [];

export function sidebarShortcutModifiers(): readonly ShortcutModifier[] {
  if (!isMacPlatform()) return NO_SIDEBAR_MODIFIERS;
  const isIPad = typeof navigator !== "undefined" && navigator.maxTouchPoints > 1;
  if (!isIPad) return MAC_SIDEBAR_MODIFIERS;
  return isChromelessDisplayMode() ? IPAD_HOME_SCREEN_SIDEBAR_MODIFIERS : IPAD_BROWSER_SIDEBAR_MODIFIERS;
}

export function sidebarShortcutSymbol(): string {
  return sidebarShortcutModifiers()[0] === "Control" ? "⌃" : "⌘";
}

export function resolveSidebarShortcutIndex(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  modifiers: readonly ShortcutModifier[],
): number | null {
  if (event.metaKey === event.ctrlKey || event.altKey || event.shiftKey) return null;
  if (!modifiers.includes(event.metaKey ? "Meta" : "Control")) return null;
  const digit = /^[0-9]$/.test(event.key)
    ? event.key
    : /^(?:Digit|Numpad)([1-9])$/.exec(event.code)?.[1];
  const position = Number(digit ?? 0);
  return position >= 1 ? position - 1 : null;
}

export function hasOpenShortcutPopoverOrMenu(root: ParentNode = document): boolean {
  return !!root.querySelector(
    "[role='menu'][data-state='open'], [role='listbox'][data-state='open'], [data-radix-popper-content-wrapper]",
  );
}

export function isInteractiveEnterTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return !!target.closest(INTERACTIVE_ENTER_TARGET_SELECTOR);
}

export function findDecisionCardPrimaryAction(cardElement: HTMLElement): HTMLElement | null {
  const candidates = Array.from(
    cardElement.querySelectorAll<HTMLElement>(
      "[data-decision-actions] :is(button, a)[data-variant='default'], [data-decision-actions] :is(button, a)[data-variant='cta']",
    ),
  );
  for (const candidate of candidates) {
    if (!candidate.isConnected) continue;
    if ("disabled" in candidate && typeof candidate.disabled === "boolean" && candidate.disabled) continue;
    if (candidate.getAttribute("aria-disabled") === "true") continue;
    if (candidate.closest("[hidden], .hidden, [aria-hidden='true'], [inert]")) continue;
    const style = window.getComputedStyle(candidate);
    if (style.display === "none" || style.visibility === "hidden") continue;
    return candidate;
  }
  return null;
}

export function isKeyboardShortcutTextInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return !!target.closest(KEYBOARD_SHORTCUT_TEXT_INPUT_SELECTOR);
}

export function hasBlockingShortcutDialog(root: ParentNode = document): boolean {
  return !!root.querySelector("[role='dialog'][aria-modal='true']");
}

/**
 * Any open modal, including the app's own Dialog, AlertDialog and Sheet, which
 * Radix renders without `aria-modal`. Popovers do not count.
 */
export function hasOpenModal(root: ParentNode = document): boolean {
  return (
    hasBlockingShortcutDialog(root) ||
    !!root.querySelector(
      "[role='alertdialog'][data-state='open'], [data-slot='dialog-content'][data-state='open'], [data-slot='sheet-content'][data-state='open']",
    )
  );
}

export function isShortcutBlockedByDialog(target: EventTarget | null): boolean {
  return !isKeyboardShortcutTextInputTarget(target) && hasBlockingShortcutDialog();
}

function isVisibleShortcutTarget(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  if ("disabled" in element && typeof element.disabled === "boolean" && element.disabled) return false;
  if (element.closest("[hidden], [aria-hidden='true'], [inert]")) return false;
  if (element.closest("[role='dialog'][aria-modal='true']")) return false;

  const style = window.getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden") return false;

  return element.getClientRects().length > 0 || element === document.activeElement;
}

export function findPageSearchShortcutTarget(root: ParentNode = document): HTMLElement | null {
  const candidates = Array.from(root.querySelectorAll<HTMLElement>(PAGE_SEARCH_SHORTCUT_SELECTOR));
  return candidates.find((candidate) => isVisibleShortcutTarget(candidate)) ?? null;
}

export function focusPageSearchShortcutTarget(root: ParentNode = document): boolean {
  const target = findPageSearchShortcutTarget(root);
  if (!target) return false;

  if (target instanceof HTMLButtonElement && target.hasAttribute("data-toolbar-search-trigger")) {
    target.click();
    return true;
  }

  target.focus();
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    target.select();
  }
  return true;
}

export function shouldBlurPageSearchOnEnter({
  key,
  isComposing,
}: {
  key: string;
  isComposing: boolean;
}): boolean {
  return key === "Enter" && !isComposing;
}

export function shouldBlurPageSearchOnEscape({
  key,
  isComposing,
  currentValue,
}: {
  key: string;
  isComposing: boolean;
  currentValue: string;
}): boolean {
  return key === "Escape" && !isComposing && currentValue.length === 0;
}

export function isModifierOnlyKey(key: string): boolean {
  return MODIFIER_ONLY_KEYS.has(key);
}

export function resolveAttentionQueueKeyAction({
  defaultPrevented,
  key,
  metaKey,
  ctrlKey,
  altKey,
  target,
  hasOpenDialog,
  hasSelection,
}: {
  defaultPrevented: boolean;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  target: EventTarget | null;
  hasOpenDialog: boolean;
  hasSelection: boolean;
}): AttentionQueueKeyAction {
  if (defaultPrevented || metaKey || ctrlKey || altKey || isModifierOnlyKey(key)) return "ignore";
  if (hasOpenDialog || isKeyboardShortcutTextInputTarget(target)) return "ignore";

  switch (key) {
    case "j":
    case "ArrowDown":
      return "next";
    case "k":
    case "ArrowUp":
      return "previous";
    case "Enter":
      return hasSelection ? "toggle" : "ignore";
    case "x":
    case "y":
      return hasSelection ? "dismiss" : "ignore";
    default:
      return "ignore";
  }
}

export function resolveCoordinatorDecisionKeyAction({
  defaultPrevented,
  key,
  metaKey,
  ctrlKey,
  altKey,
  shiftKey,
  repeat = false,
  target,
  hasOpenDialog,
  hasOpenPopoverOrMenu = false,
  hasSelection,
  hasUndoableArchive,
}: {
  defaultPrevented: boolean;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  target: EventTarget | null;
  hasOpenDialog: boolean;
  hasOpenPopoverOrMenu?: boolean;
  hasSelection: boolean;
  hasUndoableArchive: boolean;
}): CoordinatorDecisionKeyAction {
  if (defaultPrevented || altKey || isModifierOnlyKey(key)) return "ignore";
  if (hasOpenDialog || hasOpenPopoverOrMenu) return "ignore";

  // Cmd+Enter (Mac) / Ctrl+Enter triggers the selected card's primary action,
  // including when focus is inside a field within that selected card.
  // composer-submit-ok: list shortcut, always needs the modifier.
  if ((metaKey || ctrlKey) && !shiftKey && key === "Enter") {
    return hasSelection && !repeat ? "primary_action" : "ignore";
  }

  if (metaKey || ctrlKey) return "ignore";
  if (isKeyboardShortcutTextInputTarget(target)) return "ignore";

  if (key === "u" && !shiftKey && hasUndoableArchive) {
    return repeat ? "ignore" : "undo_archive";
  }

  switch (key) {
    case "j":
    case "ArrowDown":
      return shiftKey ? "ignore" : "next";
    case "k":
    case "ArrowUp":
      return shiftKey ? "ignore" : "previous";
    case "Escape":
      return hasSelection && !repeat ? "clear_selection" : "ignore";
    case "y":
      return hasSelection && !shiftKey && !repeat ? "archive" : "ignore";
    case "Enter":
      if (!hasSelection || shiftKey || repeat || isInteractiveEnterTarget(target)) return "ignore";
      return "open_or_review";
    case "o":
      return hasSelection && !shiftKey && !repeat ? "open_task" : "ignore";
    case "m":
      return hasSelection && !shiftKey && !repeat ? "open_menu" : "ignore";
    default:
      return "ignore";
  }
}

export function resolveInboxQuickArchiveKeyAction({
  armed,
  defaultPrevented,
  key,
  metaKey,
  ctrlKey,
  altKey,
  target,
  hasOpenDialog,
}: {
  armed: boolean;
  defaultPrevented: boolean;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  target: EventTarget | null;
  hasOpenDialog: boolean;
}): InboxQuickArchiveKeyAction {
  if (!armed) return "ignore";
  if (defaultPrevented) return "ignore";
  if (metaKey || ctrlKey || altKey || isModifierOnlyKey(key)) return "ignore";
  if (hasOpenDialog || isKeyboardShortcutTextInputTarget(target)) return "ignore";
  if (key.toLowerCase() === "y") return "archive";
  return "ignore";
}

export function resolveInboxUndoArchiveKeyAction({
  hasUndoableArchive,
  defaultPrevented,
  key,
  metaKey,
  ctrlKey,
  altKey,
  target,
  hasOpenDialog,
}: {
  hasUndoableArchive: boolean;
  defaultPrevented: boolean;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  target: EventTarget | null;
  hasOpenDialog: boolean;
}): InboxUndoArchiveKeyAction {
  if (!hasUndoableArchive) return "ignore";
  if (defaultPrevented) return "ignore";
  if (metaKey || ctrlKey || altKey || isModifierOnlyKey(key)) return "ignore";
  if (hasOpenDialog || isKeyboardShortcutTextInputTarget(target)) return "ignore";
  if (key === "u") return "undo_archive";
  return "ignore";
}

export function resolveIssueDetailGoKeyAction({
  armed,
  defaultPrevented,
  key,
  metaKey,
  ctrlKey,
  altKey,
  target,
  hasOpenDialog,
}: {
  armed: boolean;
  defaultPrevented: boolean;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  target: EventTarget | null;
  hasOpenDialog: boolean;
}): IssueDetailGoKeyAction {
  if (defaultPrevented) return armed ? "disarm" : "ignore";
  if (metaKey || ctrlKey || altKey || isModifierOnlyKey(key)) return "ignore";
  if (hasOpenDialog || isKeyboardShortcutTextInputTarget(target)) {
    return armed ? "disarm" : "ignore";
  }

  const normalizedKey = key.toLowerCase();
  if (!armed) return normalizedKey === "g" ? "arm" : "ignore";
  if (normalizedKey === "i") return "navigate_inbox";
  if (normalizedKey === "c") return "focus_comment";
  if (normalizedKey === "f") return "open_file_viewer";
  if (normalizedKey === "g") return "arm";
  return "disarm";
}

export function resolveIssueDetailStatusKeyAction({
  armed,
  defaultPrevented,
  key,
  metaKey,
  ctrlKey,
  altKey,
  target,
  hasOpenDialog,
}: {
  armed: boolean;
  defaultPrevented: boolean;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  target: EventTarget | null;
  hasOpenDialog: boolean;
}): IssueDetailStatusKeyAction {
  if (defaultPrevented) return armed ? "disarm" : "ignore";
  if (metaKey || ctrlKey || altKey || isModifierOnlyKey(key)) return "ignore";
  if (hasOpenDialog || isKeyboardShortcutTextInputTarget(target)) {
    return armed ? "disarm" : "ignore";
  }

  const normalizedKey = key.toLowerCase();
  if (!armed) return normalizedKey === "s" ? "arm" : "ignore";
  if (normalizedKey in ISSUE_DETAIL_STATUS_CHORD_KEYS) {
    return { status: ISSUE_DETAIL_STATUS_CHORD_KEYS[normalizedKey as keyof typeof ISSUE_DETAIL_STATUS_CHORD_KEYS] };
  }
  if (normalizedKey === "s") return "arm";
  return "disarm";
}
