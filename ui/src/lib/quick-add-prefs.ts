import { useSyncExternalStore } from "react";

/**
 * How the quick add composer is laid out: which property chips sit in its row
 * (the rest wait in its + menu), whether chips name what they set, and whether
 * the description line shows under the task name. Per browser, like the other
 * composer conveniences.
 */

export const QUICK_ADD_FIELDS = ["Assignee", "Priority", "Labels"] as const;
export type QuickAddField = (typeof QUICK_ADD_FIELDS)[number];

export interface QuickAddPrefs {
  /** Chips in the row, in order. Project is always in the row, last. */
  shown: QuickAddField[];
  /** Chips say "Assignee Auto"; off, they show only the value. */
  labels: boolean;
  /** Keep the description line under the task name. */
  desc: boolean;
}

export const DEFAULT_QUICK_ADD_PREFS: QuickAddPrefs = { shown: [], labels: true, desc: false };

const STORAGE_KEY = "paperclip:quick-add-prefs";
const listeners = new Set<() => void>();
let cached: QuickAddPrefs | null = null;

function isField(value: unknown): value is QuickAddField {
  return typeof value === "string" && (QUICK_ADD_FIELDS as readonly string[]).includes(value);
}

export function normalizeQuickAddPrefs(raw: unknown): QuickAddPrefs {
  if (!raw || typeof raw !== "object") return DEFAULT_QUICK_ADD_PREFS;
  const value = raw as Partial<Record<keyof QuickAddPrefs, unknown>>;
  const shown = Array.isArray(value.shown)
    ? value.shown.filter(isField).filter((field, index, all) => all.indexOf(field) === index)
    : DEFAULT_QUICK_ADD_PREFS.shown;
  return {
    shown,
    labels: typeof value.labels === "boolean" ? value.labels : DEFAULT_QUICK_ADD_PREFS.labels,
    desc: typeof value.desc === "boolean" ? value.desc : DEFAULT_QUICK_ADD_PREFS.desc,
  };
}

export function readQuickAddPrefs(): QuickAddPrefs {
  if (cached) return cached;
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    cached = stored ? normalizeQuickAddPrefs(JSON.parse(stored)) : DEFAULT_QUICK_ADD_PREFS;
  } catch {
    cached = DEFAULT_QUICK_ADD_PREFS;
  }
  return cached;
}

export function writeQuickAddPrefs(patch: Partial<QuickAddPrefs>): void {
  cached = normalizeQuickAddPrefs({ ...readQuickAddPrefs(), ...patch });
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cached));
  } catch {
    // The layout still applies for this session when storage is unavailable.
  }
  listeners.forEach((listener) => listener());
}

/** Moves a chip one step within the row. */
export function moveQuickAddField(shown: readonly QuickAddField[], field: QuickAddField, step: -1 | 1): QuickAddField[] {
  const next = [...shown];
  const from = next.indexOf(field);
  const to = from + step;
  if (from < 0 || to < 0 || to >= next.length) return next;
  next.splice(from, 1);
  next.splice(to, 0, field);
  return next;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY) return;
    cached = null;
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useQuickAddPrefs(): QuickAddPrefs {
  return useSyncExternalStore(subscribe, readQuickAddPrefs, () => DEFAULT_QUICK_ADD_PREFS);
}
