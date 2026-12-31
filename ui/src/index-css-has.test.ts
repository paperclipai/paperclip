import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const srcDir = fileURLToPath(new URL(".", import.meta.url));

function topLevelParts(selector: string, separators: string): string[] {
  const parts = [""];
  let depth = 0;
  for (let index = 0; index < selector.length; index += 1) {
    const character = selector[index]!;
    if (character === "\\") {
      parts[parts.length - 1] += character + (selector[index += 1] ?? "");
      continue;
    }
    if (character === "(" || character === "[") depth += 1;
    if (character === ")" || character === "]") depth -= 1;
    if (depth === 0 && separators.includes(character)) parts.push("");
    else parts[parts.length - 1] += character;
  }
  return parts.map((part) => part.trim()).filter(Boolean);
}

function withoutNegations(compound: string): string {
  let result = "";
  for (let index = 0; index < compound.length; index += 1) {
    if (!compound.startsWith(":not(", index)) {
      result += compound[index];
      continue;
    }
    let depth = 0;
    for (; index < compound.length; index += 1) {
      if (compound[index] === "(") depth += 1;
      if (compound[index] === ")" && (depth -= 1) === 0) break;
    }
  }
  return result;
}

export function restylesWholeSubtree(selector: string): boolean {
  return topLevelParts(selector, ",").some((branch) => {
    const compounds = topLevelParts(branch, " >+~\n\t");
    const hasIndex = compounds.findIndex((compound) => compound.includes(":has("));
    if (hasIndex === -1 || hasIndex === compounds.length - 1) return false;
    return !/^[a-z]|[.#[]/i.test(withoutNegations(compounds.at(-1)!));
  });
}

describe("restylesWholeSubtree", () => {
  it.each([
    [".chip:has(> [data-label]) > :not([data-label])", true],
    [".a, .chip:has(> [data-label]) *", true],
    [".group:has([data-open]) .status", false],
    [".chip:has(> [data-label])", false],
    [".row > :not(:last-child)", false],
  ])("%s → %s", (selector, expected) => {
    expect(restylesWholeSubtree(selector)).toBe(expected);
  });
});

it("keeps every :has() rule from restyling all descendants when anything on the page changes", () => {
  const css = readFileSync(join(srcDir, "index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const selectors = [...css.matchAll(/([^{};]+)\{/g)].map((match) => match[1]!.trim());
  expect(selectors.filter((selector) => selector.includes(":has(")).length).toBeGreaterThan(10);
  expect(selectors.filter(restylesWholeSubtree)).toEqual([]);
});

it("uses no group-has or peer-has classes, because Tailwind compiles them to such rules", () => {
  const pattern = new RegExp(`\\b(?:group|peer)-${"has"}-`);
  const offenders = readdirSync(srcDir, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(?:tsx?|css)$/.test(file))
    .filter((file) => pattern.test(readFileSync(join(srcDir, file), "utf8")));
  expect(offenders).toEqual([]);
});
