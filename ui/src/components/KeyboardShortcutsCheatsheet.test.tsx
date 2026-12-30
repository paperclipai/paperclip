// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeyboardShortcutsCheatsheetContent } from "./KeyboardShortcutsCheatsheet";

const SHORTCUT_LABEL = "Open pinned agent, project or task";

function renderHelp(platform: string, coordinatorDecisions = true) {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <KeyboardShortcutsCheatsheetContent coordinatorDecisions={coordinatorDecisions} />,
  );
  return { text: host.textContent, footer: host.querySelector("p")?.textContent };
}

describe("KeyboardShortcutsCheatsheet sidebar number shortcut", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lists Cmd+number on macOS and says it still works in text fields", () => {
    const { text, footer } = renderHelp("MacIntel");
    expect(text).toContain(SHORTCUT_LABEL);
    expect(footer).toContain("Shortcuts are disabled in text fields, except ⌘+1–9");
  });

  it("names Ctrl+number on an iPad, where Safari keeps Cmd+number", () => {
    Object.defineProperty(navigator, "maxTouchPoints", { value: 5, configurable: true });
    const { text, footer } = renderHelp("MacIntel");
    Reflect.deleteProperty(navigator, "maxTouchPoints");
    expect(text).toContain(`${SHORTCUT_LABEL}⌃+1–9`);
    expect(footer).toContain("except ⌃+1–9");
  });

  it.each([
    ["on other platforms", "Win32", true],
    ["in the classic workspace, which has no numbered pins", "MacIntel", false],
  ])("leaves it out %s", (_case, platform, coordinatorDecisions) => {
    const { text, footer } = renderHelp(platform, coordinatorDecisions);
    expect(text).not.toContain(SHORTCUT_LABEL);
    expect(footer).toMatch(/disabled in text fields$/);
  });
});
