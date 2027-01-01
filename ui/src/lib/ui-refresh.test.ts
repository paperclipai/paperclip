// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { twMerge } from "tailwind-merge";
import { DEVICE_STORAGE_KEYS } from "./device-storage";

function bootDocument() {
  const html = readFileSync(resolve(import.meta.dirname, "../../index.html"), "utf8");
  const page = new DOMParser().parseFromString(html, "text/html");
  const script = page.head.querySelector("script")!;
  new Function("window", "document", script.textContent!)(window, page);
  return page.documentElement.hasAttribute("data-ui-refresh");
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(DEVICE_STORAGE_KEYS.legacyUi);
  localStorage.removeItem("paperclip.ui-refresh");
  vi.resetModules();
});

it("defaults to the refreshed UI and applies Legacy UI changes on the next boot", async () => {
  const first = await import("./ui-refresh");
  expect(bootDocument()).toBe(true);
  expect(first.uiStyle("legacy", "blue")).toBe("blue");
  first.saveLegacyUi(true);
  expect(first.uiRefresh).toBe(true);
  vi.resetModules();
  const next = await import("./ui-refresh");
  expect(bootDocument()).toBe(false);
  expect(next.uiStyle("legacy", "blue")).toBe("legacy");
  next.saveLegacyUi(false);
  vi.resetModules();
  expect(bootDocument()).toBe(true);
  expect((await import("./ui-refresh")).uiRefresh).toBe(true);
});

it.each(["true", "false"])("ignores the retired UI Refresh preference %s", async value => {
  localStorage.setItem("paperclip.ui-refresh", value);
  expect(bootDocument()).toBe(true);
  expect((await import("./ui-refresh")).uiRefresh).toBe(true);
});

it("uses the refreshed UI with blocked storage and lets the switch report failed writes", async () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
  const { uiRefresh, saveLegacyUi } = await import("./ui-refresh");
  expect(bootDocument()).toBe(true);
  expect(uiRefresh).toBe(true);
  expect(() => saveLegacyUi(true)).toThrow("blocked");
});

it("preserves legacy class merging and status defaults when Legacy UI is enabled", async () => {
  localStorage.setItem(DEVICE_STORAGE_KEYS.legacyUi, "true");
  const { cn } = await import("./utils");
  const { issueStatusColor } = await import("./status-colors");
  for (const classes of ["text-micro text-foreground", "text-sm text-copy", "font-mono font-label"]) {
    expect(cn(classes)).toBe(twMerge(classes));
  }
  expect(issueStatusColor.monitoring).toBeUndefined();
  expect(issueStatusColor.in_queue).toBeUndefined();
});
