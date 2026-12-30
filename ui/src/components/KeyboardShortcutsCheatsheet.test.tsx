// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeyboardShortcutsCheatsheetContent } from "./KeyboardShortcutsCheatsheet";

function footerText(platform: string) {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<KeyboardShortcutsCheatsheetContent />);
  return host.querySelector("p")?.textContent;
}

describe("KeyboardShortcutsCheatsheet footer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("says Cmd+number still works in text fields on macOS", () => {
    expect(footerText("MacIntel")).toContain("Shortcuts are disabled in text fields, except ⌘+1–9");
  });

  it("names no exception where the shortcut is unavailable", () => {
    expect(footerText("Win32")).toMatch(/disabled in text fields$/);
  });
});
