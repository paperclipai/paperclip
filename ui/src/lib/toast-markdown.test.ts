import { describe, expect, it } from "vitest";
import { prepareToastMarkdown } from "./toast-markdown";

describe("prepareToastMarkdown", () => {
  it("preserves complete markdown within the length budget", () => {
    const input = "## Ready **for review**\nSee [the plan](/plan) and `pnpm verify`.";
    expect(prepareToastMarkdown(input, 240)).toBe(input);
  });

  it("flattens reference links whose definitions were lost to server cutoff while keeping defined ones", () => {
    expect(prepareToastMarkdown("See [the plan][p] for details.", 240))
      .toBe("See the plan for details.");
    expect(prepareToastMarkdown("See [the plan][p].\n\n[p]: /plan", 240))
      .toBe("See [the plan][p].\n\n[p]: /plan");
  });

  it("cleans up truncated links, emphasis, and inline code at the cutoff", () => {
    expect(prepareToastMarkdown("See [the plan](https://example.com/very/long/path", 240))
      .toBe("See the plan");
    expect(prepareToastMarkdown("Status: **almost done", 240))
      .toBe("Status: almost done");
    expect(prepareToastMarkdown("Run `pnpm verify", 240))
      .toBe("Run pnpm verify");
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
