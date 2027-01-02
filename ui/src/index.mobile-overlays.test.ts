import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(import.meta.dirname, "index.css"), "utf8");

function readCustomProperty(source: string, name: string): string | null {
  const match = source.match(new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:\\s*([^;]+);`));
  return match ? match[1].trim() : null;
}

function readMediaBlocks(source: string, condition: string): Array<{ start: number; body: string }> {
  const blocks: Array<{ start: number; body: string }> = [];
  const pattern = new RegExp(`@media\\s*\\(\\s*${condition}\\s*\\)\\s*\\{`, "g");
  for (const match of source.matchAll(pattern)) {
    const openIndex = match.index + match[0].length;
    let depth = 1;
    let cursor = openIndex;
    while (cursor < source.length && depth > 0) {
      if (source[cursor] === "{") depth += 1;
      else if (source[cursor] === "}") depth -= 1;
      cursor += 1;
    }
    blocks.push({ start: match.index, body: source.slice(openIndex, cursor - 1) });
  }
  return blocks;
}

describe("index.css mobile toolbar wrapping and bottom-nav clearance", () => {
  it("composes mobile nav offsets from a single --mobile-nav-height token", () => {
    expect(readCustomProperty(css, "--mobile-nav-height")).toBe("4rem");
    expect(readCustomProperty(css, "--tc-composer-visible-nav-offset")).toBe(
      "calc(var(--mobile-nav-height) + var(--spacing) * 1.5 + var(--sz-safe-bottom))",
    );
    expect(readCustomProperty(css, "--mobile-nav-overlay-bottom")).toBe(
      "calc(var(--mobile-nav-height) + var(--spacing) * 3 + var(--sz-safe-bottom))",
    );
    expect(readCustomProperty(css, "--mobile-nav-overlay-max-h")).toBe(
      "calc(100dvh - var(--mobile-nav-overlay-bottom) - var(--spacing) * 4)",
    );
  });

  it("wraps .design-toolbar-actions and expands inbox search below 48rem", () => {
    const mobileBlocks = readMediaBlocks(css, "width\\s*<\\s*48rem");
    const combined = mobileBlocks.map((block) => block.body).join("\n");
    expect(combined).toMatch(/\.design-toolbar-actions\s*\{[^}]*flex-wrap:\s*wrap;[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s);
    expect(combined).toMatch(/\[data-canonical-toolbar="inbox"\]\s*\[data-toolbar-search\]:not\(\[data-toolbar-search-expandable="true"\]\),\s*\[data-canonical-toolbar="inbox"\]\s*\[data-toolbar-search\]\[data-toolbar-search-expandable="true"\]\[data-expanded="true"\]\s*\{[^}]*width:\s*100%;/s);
  });

  it("collapses hidden .agents-org-controls-reveal on mobile list view", () => {
    const mobileBlocks = readMediaBlocks(css, "width\\s*<\\s*48rem");
    const combined = mobileBlocks.map((block) => block.body).join("\n");
    expect(combined).toMatch(/\.agents-org-controls-reveal:not\(\[data-visible="true"\]\)\s*\{[^}]*display:\s*none;/s);
  });

  it("lifts .agent-selection-bar cleanly above MobileBottomNav below 48rem", () => {
    const mobileBlocks = readMediaBlocks(css, "width\\s*<\\s*48rem");
    const combined = mobileBlocks.map((block) => block.body).join("\n");
    expect(combined).toMatch(
      /\.agent-selection-bar\s*\{[^}]*--selection-bar-bottom:\s*calc\(var\(--mobile-nav-height\) \+ var\(--spacing\) \* 3\);/s,
    );
  });

  it("lifts .agent-config-save-bar above MobileBottomNav below 48rem while preserving cascade and reduced-motion order", () => {
    const baseSettingsMatch = css.match(/\.agent-settings-with-save-bar\s*\{[^}]*padding-bottom:\s*calc\(var\(--agent-save-bar-clearance\) \+ var\(--spacing\) \* 4\);[^}]*\}/);
    const mobileSaveBlock = readMediaBlocks(css, "width\\s*<\\s*48rem").find((block) =>
      block.body.includes(".agent-config-save-bar"),
    );
    const reducedMotionBlock = readMediaBlocks(css, "prefers-reduced-motion:\\s*reduce").find((block) =>
      block.body.includes(".agent-config-save-bar"),
    );

    expect(baseSettingsMatch).not.toBeNull();
    expect(mobileSaveBlock).toBeDefined();
    expect(reducedMotionBlock).toBeDefined();
    expect(mobileSaveBlock!.start).toBeGreaterThan(baseSettingsMatch!.index!);
    expect(reducedMotionBlock!.start).toBeGreaterThan(mobileSaveBlock!.start);
    expect(mobileSaveBlock!.body).toMatch(/\.agent-config-save-bar\s*\{[^}]*bottom:\s*var\(--tc-composer-bottom\);[^}]*z-index:\s*var\(--z-20\);/s);
    expect(mobileSaveBlock!.body).toMatch(/\.agent-config-save-bar:not\(\[data-visible="true"\]\)\s*\{[^}]*transform:\s*translateY\(calc\(100% \+ var\(--tc-composer-bottom\)\)\);/s);
    expect(mobileSaveBlock!.body).toMatch(/\.agent-settings-with-save-bar\s*\{[^}]*padding-bottom:\s*calc\(var\(--agent-save-bar-clearance\) \+ var\(--tc-composer-visible-nav-offset\)\);/s);
  });

  it("applies the 44px coarse-pointer touch floor to anchor buttons while keeping compact icon-sm controls exempt", () => {
    const coarseBlocks = readMediaBlocks(css, "pointer:\\s*coarse");
    const combined = coarseBlocks.map((block) => block.body).join("\n");
    expect(combined).toMatch(
      /button,[^}]*:where\(a\[data-slot="button"\]:not\(\[data-variant="link"\]\)\)[^}]*\{\s*min-height:\s*44px;\s*\}/,
    );
    expect(combined).toMatch(
      /\[data-size="icon-sm"\][^}]*\{\s*min-height:\s*0;\s*\}/,
    );
  });

  it("overlays the mobile task-chat composer dock and hides it with compositor-only transform so main content never reflows or jumps", () => {
    // Neither #main-content padding-bottom nor composer dock margin-bottom may
    // animate or change when data-mobile-nav toggles on mobile chat layouts.
    expect(css).not.toMatch(/\[data-layout-chat\]\s+#main-content\s*\{[^}]*transition:\s*padding-bottom/s);
    expect(css).not.toMatch(/\[data-testid="task-chat-composer-dock"\]\s*\{[^}]*transition:[^}]*margin-bottom/s);
    expect(css).not.toMatch(/\[data-mobile-nav="hidden"\][^}]*\[data-testid="task-chat-composer-dock"\]\s*\{[^}]*margin-bottom:\s*calc\(-1/s);

    // #main-content keeps invariant zero bottom padding on mobile chat layouts.
    expect(css).toMatch(
      /\.paperclip-app-shell\[data-mobile="true"\]\[data-layout-chat\]\s+#main-content\s*\{[^}]*padding-bottom:\s*0;/s,
    );

    // Composer dock overlays the scroller via position: absolute and translates
    // off-screen with transform on hide without resizing the scroller.
    expect(css).toMatch(
      /\.paperclip-app-shell\[data-mobile="true"\]:not\(\[data-keyboard-open="true"\]\)\s+#main-content\s+\[data-task-chat-shell\]\s+\[data-testid="task-chat-composer-dock"\]\s*\{[^}]*position:\s*absolute;[^}]*inset-inline:\s*0;[^}]*transform:\s*translateY\(0\);[^}]*will-change:\s*transform;/s,
    );
    expect(css).toMatch(
      /\.paperclip-app-shell\[data-mobile="true"\]:not\(\[data-keyboard-open="true"\]\)\s+#main-content\[data-mobile-nav="hidden"\]\s+\[data-task-chat-shell\]\s+\[data-testid="task-chat-composer-dock"\]\s*\{[^}]*transform:\s*translateY\([^;]+\);[^}]*visibility:\s*hidden;[^}]*pointer-events:\s*none;/s,
    );
    // A pinned dock (the selection actions of Chat sharing) is not hidden with the navigation bar.
    expect(css).toMatch(
      /#main-content\[data-mobile-nav="hidden"\]\s+\[data-task-chat-shell\]\s+\[data-testid="task-chat-composer-dock"\]\[data-dock-pinned="true"\]\s*\{[^}]*transform:\s*translateY\(0\);[^}]*visibility:\s*visible;[^}]*pointer-events:\s*auto;/s,
    );

    // Thread content reserves invariant resting bottom padding for the overlaid
    // dock and bottom nav so the latest message stays clear of both bars.
    expect(css).toMatch(
      /\.paperclip-app-shell\[data-mobile="true"\]:not\(\[data-keyboard-open="true"\]\)\s+#main-content\s+\[data-task-chat-shell\]\s+\[data-testid="task-chat-scroller"\]\s*>\s*\.paperclip-mobile-thread[^{]*\{[^}]*padding-bottom:\s*calc\([^;]*--task-composer-dock-height[^;]*\);/s,
    );
  });

  it("sizes the portalled mobile task side panel to visualViewport and bounds takeover height when the keyboard is open", () => {
    expect(css).toMatch(
      /\.mobile-task-side-panel\s*\{[^}]*--tc-mobile-interaction-card-max-h:\s*calc\(var\(--mobile-chat-viewport-height\)\s*\*\s*0\.5\);[^}]*height:\s*var\(--mobile-chat-viewport-height\);[^}]*max-height:\s*var\(--mobile-chat-viewport-height\);/s,
    );
    expect(css).toMatch(
      /\.mobile-task-side-panel\[data-keyboard-open="true"\]\s*\{[^}]*padding-bottom:\s*0;/s,
    );
    expect(css).toMatch(
      /:where\(\[data-ui-refresh\]\)\s+:is\(\.paperclip-app-shell,\s*\.mobile-task-side-panel\)\[data-mobile="true"\]\[data-keyboard-open="true"\]\s+\[data-takeover-scroll-scrub="true"\]\s+\[data-testid="task-chat-composer-takeover"\]\s*\{[^}]*max-height:\s*min\(\s*var\(--tc-mobile-interaction-card-max-h\),\s*var\(--tc-takeover-room,\s*var\(--tc-mobile-interaction-card-max-h\)\)\s*\);/s,
    );
  });
});
