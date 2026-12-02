/**
 * Go-to shortcuts for the primary navigation: press G, then a letter.
 *
 * One registry feeds the sidebar hints, the rail tooltips, the command
 * palette, the shortcuts cheatsheet and the global keyboard handler, so a
 * hint can never disagree with the key that actually fires.
 */
export type NavShortcutId =
  | "home"
  | "inbox"
  | "approvals"
  | "tasks"
  | "projects"
  | "loops"
  | "overview"
  | "files"
  | "chats"
  | "sessions"
  | "agents"
  | "settings";

export interface NavShortcut {
  id: NavShortcutId;
  /** The letter pressed after G, lowercase. */
  key: string;
  /** The nav label, as the sidebar shows it. */
  label: string;
  /** Company-relative path; the router adds the company prefix. */
  path: string;
}

export const NAV_SHORTCUTS: readonly NavShortcut[] = [
  { id: "home", key: "h", label: "Home", path: "/home" },
  { id: "inbox", key: "i", label: "Inbox", path: "/inbox" },
  { id: "approvals", key: "p", label: "Approvals", path: "/approvals" },
  { id: "tasks", key: "t", label: "Tasks", path: "/issues" },
  { id: "projects", key: "b", label: "Projects", path: "/projects" },
  { id: "loops", key: "l", label: "Loops", path: "/routines" },
  { id: "overview", key: "a", label: "Overview", path: "/overview" },
  { id: "files", key: "f", label: "Files", path: "/artifacts" },
  { id: "chats", key: "m", label: "Agents", path: "/chats" },
  { id: "sessions", key: "o", label: "Sessions", path: "/sessions" },
  { id: "agents", key: "e", label: "All agents", path: "/agents" },
  { id: "settings", key: "s", label: "Settings", path: "/company/settings" },
];

const BY_ID = new Map(NAV_SHORTCUTS.map((shortcut) => [shortcut.id, shortcut]));
const BY_KEY = new Map(NAV_SHORTCUTS.map((shortcut) => [shortcut.key, shortcut]));

export function getNavShortcut(id: NavShortcutId): NavShortcut {
  return BY_ID.get(id)!;
}

export function findNavShortcutByKey(key: string): NavShortcut | undefined {
  return BY_KEY.get(key.toLowerCase());
}

/** Keycaps for a go-to shortcut, e.g. ["G", "I"]. */
export function navShortcutKeys(id: NavShortcutId): string[] {
  return ["G", getNavShortcut(id).key.toUpperCase()];
}

/** Where a go-to shortcut lands. G H is always Home, the task composer. */
export function resolveNavShortcutPath(id: NavShortcutId): string {
  return getNavShortcut(id).path;
}

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
}

/** The label for the platform's command modifier: ⌘ on Apple, Ctrl elsewhere. */
export function modKeyLabel(): string {
  return isApplePlatform() ? "⌘" : "Ctrl";
}

export const HISTORY_SHORTCUTS = [
  { key: "[", delta: -1, label: "Go back" },
  { key: "]", delta: 1, label: "Go forward" },
] as const;

/** Bare-key shortcuts shown on buttons. N, C and Q all open the quick add. */
export const NEW_TASK_KEYS = ["N"] as const;

/** The quick add, from the Titan prototype: Q types a task, ⇧Q rambles one. */
export const QUICK_ADD_KEYS = ["Q"] as const;

export const NEW_SESSION_KEY = "j";
export const NEW_SESSION_ARIA_SHORTCUT = "Meta+J Control+J";

export function newSessionKeys(): string[] {
  return [modKeyLabel(), NEW_SESSION_KEY.toUpperCase()];
}

export const QUICK_RAMBLE_KEYS = ["⇧", "Q"] as const;
/** The same composer from anywhere in Paperclip, even while typing in a field. */
export const QUICK_ADD_ANYWHERE_KEYS = ["⌥", "Space"] as const;
export const QUICK_RAMBLE_ANYWHERE_KEYS = ["⌥", "⇧", "R"] as const;

/** Folds the sidebar to its icon rail and back. Bare [ still works too. */
export function sidebarToggleKeys(): string[] {
  return [modKeyLabel(), "\\"];
}

export function commandMenuKeys(): string[] {
  return [modKeyLabel(), "K"];
}

/** Asks the shortcuts cheatsheet to open (from the command menu); the layout that owns it listens. */
export const OPEN_SHORTCUTS_EVENT = "paperclip:open-shortcuts";
