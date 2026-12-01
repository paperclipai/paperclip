import { useSyncExternalStore } from "react";
import type { ToastActor, ToastInput, ToastTone } from "../context/ToastContext";

/**
 * In-app notifications: the list under the bell.
 *
 * Every live event that is worth a toast is also kept here, so a person who
 * missed the toast can still find it. Anything that needs a decision stays in
 * the Inbox; this list is the record of what happened. Items and preferences
 * are per browser, kept in localStorage: notifications for company A never
 * show while company B is selected.
 */

export type NotificationCategory =
  | "join_request"
  | "chat_blocked"
  | "run_failed"
  | "run_cancelled"
  | "comment"
  | "task_created"
  | "task_updated";

export interface NotificationCategoryInfo {
  key: NotificationCategory;
  label: string;
}

export const NOTIFICATION_GROUPS: ReadonlyArray<{ label: string; categories: NotificationCategoryInfo[] }> = [
  {
    label: "Needs you · these are in your Inbox too",
    categories: [
      { key: "join_request", label: "Someone asks to join" },
      { key: "chat_blocked", label: "An agent can't start a chat" },
    ],
  },
  {
    label: "Runs",
    categories: [
      { key: "run_failed", label: "A run fails or times out" },
      { key: "run_cancelled", label: "A run is cancelled" },
    ],
  },
  {
    label: "Tasks",
    categories: [
      { key: "comment", label: "Someone comments on a task" },
      { key: "task_created", label: "A task is created" },
      { key: "task_updated", label: "A task changes" },
    ],
  },
];

export interface AppNotification {
  id: string;
  category: NotificationCategory;
  title: string;
  body?: string;
  tone: ToastTone;
  href?: string;
  actor?: Pick<ToastActor, "type" | "id" | "name" | "image">;
  dedupeKey?: string;
  createdAt: number;
  read: boolean;
}

export interface NotificationChannelPrefs {
  bell: boolean;
  desktop: boolean;
}

export interface NotificationPrefs {
  /** Master switch for desktop alerts. */
  desktop: boolean;
  categories: Record<NotificationCategory, NotificationChannelPrefs>;
}

const ALL_CATEGORIES: NotificationCategory[] = NOTIFICATION_GROUPS.flatMap((g) => g.categories.map((c) => c.key));

const DEFAULT_DESKTOP: ReadonlySet<NotificationCategory> = new Set(["join_request", "chat_blocked", "run_failed", "comment"]);

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  desktop: false,
  categories: Object.fromEntries(
    ALL_CATEGORIES.map((key) => [key, { bell: true, desktop: DEFAULT_DESKTOP.has(key) }]),
  ) as Record<NotificationCategory, NotificationChannelPrefs>,
};

const MAX_ITEMS = 100;
const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const ITEMS_KEY_PREFIX = "paperclip.notifications.v1:";
const PREFS_KEY = "paperclip.notifications.prefs.v1";
export const OPEN_NOTIFICATION_EVENT = "paperclip:open-notification";

type Listener = () => void;
const listeners = new Set<Listener>();
const itemsCache = new Map<string, AppNotification[]>();
let prefsCache: NotificationPrefs | null = null;

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function emit() {
  for (const listener of listeners) listener();
}

function readJson<T>(key: string): T | null {
  try {
    const raw = storage()?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    storage()?.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or unavailable: the in-memory copy still works this session.
  }
}

const EMPTY: AppNotification[] = [];

export function getNotifications(companyId: string | null | undefined): AppNotification[] {
  if (!companyId) return EMPTY;
  const cached = itemsCache.get(companyId);
  if (cached) return cached;
  const stored = readJson<AppNotification[]>(ITEMS_KEY_PREFIX + companyId);
  const items = Array.isArray(stored) ? stored.filter((n) => n && typeof n.id === "string") : [];
  itemsCache.set(companyId, items);
  return items;
}

function setNotifications(companyId: string, items: AppNotification[]) {
  itemsCache.set(companyId, items);
  writeJson(ITEMS_KEY_PREFIX + companyId, items);
  emit();
}

export function getNotificationPrefs(): NotificationPrefs {
  if (prefsCache) return prefsCache;
  const stored = readJson<Partial<NotificationPrefs>>(PREFS_KEY);
  const categories = { ...DEFAULT_NOTIFICATION_PREFS.categories };
  for (const key of ALL_CATEGORIES) {
    const saved = stored?.categories?.[key];
    if (saved) categories[key] = { bell: saved.bell !== false, desktop: saved.desktop === true };
  }
  prefsCache = { desktop: stored?.desktop === true, categories };
  return prefsCache;
}

export function setNotificationPrefs(update: (prefs: NotificationPrefs) => NotificationPrefs) {
  prefsCache = update(getNotificationPrefs());
  writeJson(PREFS_KEY, prefsCache);
  emit();
}

function newId() {
  return `n_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function showDesktopAlert(item: AppNotification) {
  if (typeof window === "undefined" || typeof window.Notification === "undefined") return;
  if (window.Notification.permission !== "granted") return;
  // While Paperclip is in front, the toast already says it.
  if (typeof document !== "undefined" && !document.hidden && document.hasFocus()) return;
  try {
    const alert = new window.Notification(item.title, { body: item.body, tag: item.dedupeKey ?? item.id });
    alert.onclick = () => {
      window.focus();
      window.dispatchEvent(new CustomEvent(OPEN_NOTIFICATION_EVENT, { detail: { id: item.id, href: item.href } }));
      alert.close();
    };
  } catch {
    // Some webviews expose Notification but refuse to construct one.
  }
}

/** Keep a toast-worthy event under the bell (and as a desktop alert when enabled). */
export function recordNotification(
  companyId: string,
  category: NotificationCategory,
  toast: ToastInput,
  options: { read?: boolean } = {},
) {
  const prefs = getNotificationPrefs();
  const channel = prefs.categories[category];
  if (!channel?.bell && !(prefs.desktop && channel?.desktop)) return;
  const now = Date.now();
  const items = getNotifications(companyId);
  const dedupeKey = toast.dedupeKey;
  if (dedupeKey && items.some((n) => n.dedupeKey === dedupeKey && now - n.createdAt < DEDUPE_WINDOW_MS)) return;

  const item: AppNotification = {
    id: newId(),
    category,
    title: toast.title,
    body: toast.body,
    tone: toast.tone ?? "info",
    href: toast.action?.href,
    actor: toast.actor
      ? { type: toast.actor.type, id: toast.actor.id, name: toast.actor.name, image: toast.actor.image ?? null }
      : undefined,
    dedupeKey,
    createdAt: now,
    read: options.read === true,
  };
  if (channel?.bell) setNotifications(companyId, [item, ...items].slice(0, MAX_ITEMS));
  if (prefs.desktop && channel?.desktop && !options.read) showDesktopAlert(item);
}

export function markNotificationRead(companyId: string, id: string | null, read: boolean) {
  const items = getNotifications(companyId);
  setNotifications(
    companyId,
    items.map((n) => (id === null || n.id === id ? { ...n, read } : n)),
  );
}

export function clearNotifications(companyId: string) {
  setNotifications(companyId, []);
}

function subscribe(listener: Listener) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (!event.key) return;
    if (event.key === PREFS_KEY) prefsCache = null;
    else if (event.key.startsWith(ITEMS_KEY_PREFIX)) itemsCache.delete(event.key.slice(ITEMS_KEY_PREFIX.length));
    else return;
    listener();
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function useNotifications(companyId: string | null | undefined): AppNotification[] {
  return useSyncExternalStore(subscribe, () => getNotifications(companyId), () => EMPTY);
}

export function useNotificationPrefs(): NotificationPrefs {
  return useSyncExternalStore(subscribe, getNotificationPrefs, () => DEFAULT_NOTIFICATION_PREFS);
}

export type DesktopPermission = "granted" | "denied" | "default" | "unsupported";

export function desktopPermission(): DesktopPermission {
  if (typeof window === "undefined" || typeof window.Notification === "undefined") return "unsupported";
  return window.Notification.permission;
}

export async function requestDesktopPermission(): Promise<DesktopPermission> {
  if (desktopPermission() === "unsupported") return "unsupported";
  try {
    return await window.Notification.requestPermission();
  } catch {
    return desktopPermission();
  }
}

/** For tests: forget everything held in memory. */
export function resetNotificationsForTest() {
  itemsCache.clear();
  prefsCache = null;
}
