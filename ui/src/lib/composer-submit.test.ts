// @vitest-environment jsdom

import { afterEach, expect, it, vi } from "vitest";
import { composerSubmitKeyLabel } from "./composer-submit";

afterEach(() => { vi.restoreAllMocks(); });

it.each([
  ["MacIntel", "Return", "⌘+Return"],
  ["iPhone", "Return", "⌘+Return"],
  ["Win32", "Enter", "Ctrl+Enter"],
  ["Linux x86_64", "Enter", "Ctrl+Enter"],
])("names the send key for %s", (platform, plain, withModifier) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  expect(composerSubmitKeyLabel("enter")).toBe(plain);
  expect(composerSubmitKeyLabel("mod-enter")).toBe(withModifier);
});
