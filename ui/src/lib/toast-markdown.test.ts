import { describe, expect, it } from "vitest";
import { prepareToastMarkdown } from "./toast-markdown";

describe("prepareToastMarkdown", () => {
  it("preserves complete markdown within the length budget", () => {
    const input = "## Ready **for review**\nSee [the plan](/plan) and `pnpm verify`.";
    expect(prepareToastMarkdown(input, 240)).toBe(input);
  });

  it("preserves literal markdown markers inside complete short comments and inline code", () => {
    expect(prepareToastMarkdown("Files under `packages/**/*.ts`", 240))
      .toBe("Files under `packages/**/*.ts`");
    expect(prepareToastMarkdown("Use `**` for bold and `~~` for strike", 240))
      .toBe("Use `**` for bold and `~~` for strike");
    expect(prepareToastMarkdown("Math: 2 ** 3 = 8 and glob packages/**/*.ts", 240))
      .toBe("Math: 2 ** 3 = 8 and glob packages/**/*.ts");
    const fenced = "Done:\n```ts\nconst glob = 'packages/**/*.ts';\n```";
    expect(prepareToastMarkdown(fenced, 240)).toBe(fenced);
  });

  it("flattens reference links whose definitions were lost to server cutoff while keeping defined ones", () => {
    expect(prepareToastMarkdown("See [the plan][p] for details.", 240))
      .toBe("See the plan for details.");
    expect(prepareToastMarkdown("See [the plan][p].\n\n[p]: /plan", 240))
      .toBe("See [the plan][p].\n\n[p]: /plan");
  });

  it("cleans up truncated links, emphasis, inline code, and partial fences at the cutoff", () => {
    const prefix = "a".repeat(110) + " ";
    expect(prepareToastMarkdown(`${prefix}See [the plan](https://example.com/very/long/path`, 240))
      .toBe(`${prefix}See the plan`);
    expect(prepareToastMarkdown(`${prefix}Status: **almost done`, 240))
      .toBe(`${prefix}Status: almost done`);
    expect(prepareToastMarkdown(`${prefix}Run \`pnpm verify`, 240))
      .toBe(`${prefix}Run pnpm verify`);
    expect(prepareToastMarkdown(`${prefix}Output:\n\`\``, 240))
      .toBe(`${prefix}Output:`);
    expect(prepareToastMarkdown(`${prefix}Files under \`packages/**/*.ts\` and **bold`, 240))
      .toBe(`${prefix}Files under \`packages/**/*.ts\` and bold`);
  });

  it("bounds long markdown previews cleanly and appends an ellipsis", () => {
    const longText = "Intro text with **bold summary** and [the report](https://example.com/" + "a".repeat(300) + ")";
    const result = prepareToastMarkdown(longText, 80);
    expect(Array.from(result).length).toBeLessThanOrEqual(80);
    expect(result).toContain("**bold summary**");
    expect(result).toContain("the report");
    expect(result).not.toContain("https://example.com");
    expect(result.endsWith("…")).toBe(true);
  });
});
