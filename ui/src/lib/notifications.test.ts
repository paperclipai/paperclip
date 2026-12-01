// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  getNotifications,
  markNotificationRead,
  recordNotification,
  resetNotificationsForTest,
  setNotificationPrefs,
} from "./notifications";

describe("notifications store", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetNotificationsForTest();
  });

  it("keeps toast-worthy events per company, newest first", () => {
    recordNotification("c1", "run_failed", { title: "Ada run failed", tone: "error", action: { label: "View run", href: "/agents/a/runs/r" } });
    recordNotification("c1", "comment", { title: "Fix login", body: "Bo: looks good" });
    recordNotification("c2", "comment", { title: "Other company" });

    const items = getNotifications("c1");
    expect(items.map((n) => n.title)).toEqual(["Fix login", "Ada run failed"]);
    expect(items[1]).toMatchObject({ category: "run_failed", href: "/agents/a/runs/r", read: false });
    expect(getNotifications("c2")).toHaveLength(1);
  });

  it("skips a repeat delivery of the same event", () => {
    const toast = { title: "Ada run failed", dedupeKey: "run-status:r1:failed" };
    recordNotification("c1", "run_failed", toast);
    recordNotification("c1", "run_failed", toast);
    expect(getNotifications("c1")).toHaveLength(1);
  });

  it("marks one or all as read, and back", () => {
    recordNotification("c1", "comment", { title: "a" });
    recordNotification("c1", "comment", { title: "b" });
    const [first] = getNotifications("c1");
    markNotificationRead("c1", first!.id, true);
    expect(getNotifications("c1").filter((n) => !n.read)).toHaveLength(1);
    markNotificationRead("c1", null, true);
    expect(getNotifications("c1").every((n) => n.read)).toBe(true);
    markNotificationRead("c1", first!.id, false);
    expect(getNotifications("c1").find((n) => n.id === first!.id)?.read).toBe(false);
  });

  it("drops categories turned off for the bell", () => {
    setNotificationPrefs((p) => ({ ...p, categories: { ...p.categories, task_updated: { bell: false, desktop: false } } }));
    recordNotification("c1", "task_updated", { title: "changed the status" });
    expect(getNotifications("c1")).toHaveLength(0);
  });

  it("survives a reload from storage", () => {
    recordNotification("c1", "comment", { title: "kept" }, { read: true });
    resetNotificationsForTest();
    expect(getNotifications("c1")).toMatchObject([{ title: "kept", read: true }]);
  });
});
