import { describe, expect, it } from "vitest";
import { isWorkModePeriodShortcut } from "./work-mode-shortcut";

function key(init: { key: string; code?: string; metaKey?: boolean; ctrlKey?: boolean }) {
  return {
    key: init.key,
    code: init.code ?? "",
    metaKey: init.metaKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
  };
}

describe("isWorkModePeriodShortcut", () => {
  it("matches Cmd+Period on a US keyboard", () => {
    expect(isWorkModePeriodShortcut(key({ key: ".", code: "Period", metaKey: true }))).toBe(true);
  });

  it("matches Ctrl+Period for Windows and Linux users", () => {
    expect(isWorkModePeriodShortcut(key({ key: ".", code: "Period", ctrlKey: true }))).toBe(true);
  });

  it("does not match Dvorak Cmd+V on the physical Period key", () => {
    expect(isWorkModePeriodShortcut(key({ key: "v", code: "Period", metaKey: true }))).toBe(false);
    expect(isWorkModePeriodShortcut(key({ key: "v", code: "Period", ctrlKey: true }))).toBe(false);
  });

  it("matches when the browser leaves code empty but the key is a period", () => {
    expect(isWorkModePeriodShortcut(key({ key: ".", code: "", metaKey: true }))).toBe(true);
  });

  it("matches an Unidentified key on the physical Period key", () => {
    expect(isWorkModePeriodShortcut(key({ key: "Unidentified", code: "Period", metaKey: true }))).toBe(true);
  });

  it("requires a modifier", () => {
    expect(isWorkModePeriodShortcut(key({ key: ".", code: "Period" }))).toBe(false);
  });
});
