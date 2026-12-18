// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { twMerge } from "tailwind-merge";
import { DEVICE_STORAGE_KEYS } from "./device-storage";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(DEVICE_STORAGE_KEYS.uiRefresh);
  vi.resetModules();
});

it("keeps production styles by default and loads the selected style on the next boot", async () => {
  const first = await import("./ui-refresh");
  expect(first.uiStyle("production", "blue")).toBe("production");
  first.saveUiRefresh(true);
  expect(first.uiRefresh).toBe(false);
  vi.resetModules();
  const next = await import("./ui-refresh");
  expect(next.uiStyle("production", "blue")).toBe("blue");
  next.saveUiRefresh(false);
  vi.resetModules();
  expect((await import("./ui-refresh")).uiRefresh).toBe(false);
});

it("uses production with blocked storage and lets the switch report failed writes", async () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
  const { uiRefresh, saveUiRefresh } = await import("./ui-refresh");
  expect(uiRefresh).toBe(false);
  expect(() => saveUiRefresh(true)).toThrow("blocked");
});

it.each([null, "false"])("preserves production class merging and status defaults with preference %s", async preference => {
  if (preference) localStorage.setItem(DEVICE_STORAGE_KEYS.uiRefresh, preference);
  const { cn } = await import("./utils");
  const { issueStatusColor } = await import("./status-colors");
  for (const classes of ["text-micro text-foreground", "text-sm text-copy", "font-mono font-label"]) {
    expect(cn(classes)).toBe(twMerge(classes));
  }
  expect(issueStatusColor.monitoring).toBeUndefined();
  expect(issueStatusColor.in_queue).toBeUndefined();
});
