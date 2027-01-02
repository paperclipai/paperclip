import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(import.meta.dirname, "index.css"), "utf8");

function readLayerBlocks(source: string, layer: string): string[] {
  const blocks: string[] = [];
  const pattern = new RegExp(`@layer\\s+${layer}\\s*\\{`, "g");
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

describe("scrollbar utility inheritance", () => {
  it("breaks inherited transparent scrollbar-color for direct children in the base layer", () => {
    const baseLayer = readLayerBlocks(css, "base").join("\n");
    expect(baseLayer).toMatch(
      /:is\(\.scrollbar-auto-hide,\s*\.scrollbar-while-scrolling\)\s*>\s*:where\(:not\(\.scrollbar-auto-hide,\s*\.scrollbar-while-scrolling\)\)\s*\{\s*scrollbar-color:\s*auto;\s*\}/,
    );
  });
});
