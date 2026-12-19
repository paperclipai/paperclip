import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(import.meta.dirname, "index.css"), "utf8");

function readMediaBlocks(source: string, condition: string): string[] {
  const blocks: string[] = [];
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
    blocks.push(source.slice(openIndex, cursor - 1));
  }
  return blocks;
}

describe("question card appearance", () => {
  it("uses the muted search surface for refreshed light-mode answers", () => {
    const rule = css.match(/:where\(\[data-ui-refresh\]\) \.coordinator-workspace \[data-question-answer\][^{]*\{([^}]*)\}/);
    expect(rule?.[1]).toContain("background: var(--muted);");
  });
});

describe("coordinator overlaid composer dock", () => {
  const desktop = readMediaBlocks(css, "min-width:\\s*768px").join("\n");

  it("overlays the dock on the thread from 768px", () => {
    expect(desktop).toMatch(
      /\.coordinator-workspace \.task-chat-composer-dock \{ position: absolute; inset-inline: 0; bottom: 0; \}/,
    );
  });

  it("keeps the refreshed dock transparent between floating surfaces at every viewport size", () => {
    const rule = css.split(':where([data-ui-refresh]) [data-takeover-scroll-scrub="true"] > .task-chat-composer-dock {')[1]?.split("}")[0];
    expect(rule).toContain("background-color: transparent;");
    expect(rule).toContain("backdrop-filter: none;");
  });

  it("backs only the bottom corner band while the dock holds only its own surfaces, so the thread shows past the composer's top corners and is clipped round at the bottom ones", () => {
    const rule = desktop.match(
      /\.coordinator-workspace \.task-chat-composer-dock:not\(:has\(> :not\(([^)]*)\)\)\)\s*\{([^}]*)\}/,
    );
    expect(rule).not.toBeNull();
    const [, allowed, body] = rule!;
    expect(allowed).toContain('[data-testid="task-chat-composer-stack"]');
    expect(allowed).toContain('[data-testid="task-chat-turn-status-island"]');
    expect(allowed).toContain('[data-testid="runner-goal-widget"]');
    expect(body.replace(/\s+/g, " ")).toContain(
      "background: linear-gradient( to top, var(--background) calc(var(--radius-task-composer) + var(--spacing) * 2), transparent 0 );",
    );
  });
});
