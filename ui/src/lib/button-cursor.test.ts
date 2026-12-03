import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(fileURLToPath(new URL("../index.css", import.meta.url)), "utf8");

function baseLayerBlock(): string {
  const start = stylesheet.indexOf("@layer base {");
  expect(start, "Missing @layer base block").toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let index = stylesheet.indexOf("{", start); index < stylesheet.length; index += 1) {
    if (stylesheet[index] === "{") depth += 1;
    if (stylesheet[index] === "}") {
      depth -= 1;
      if (depth === 0) return stylesheet.slice(start, index + 1);
    }
  }
  throw new Error("Unterminated @layer base block");
}

function pointerSelector(): string {
  const block = baseLayerBlock();
  const declaration = block.indexOf("cursor: pointer;");
  expect(declaration, "Missing pointer cursor rule in @layer base").toBeGreaterThanOrEqual(0);
  const selectorStart = block.lastIndexOf("}", declaration) + 1;
  return block.slice(selectorStart, declaration).replace(/\s+/g, " ").trim();
}

function pointerSelectors(): string[] {
  return pointerSelector()
    .split(",")
    .map((selector) => selector.replace(/^@layer base \{\s*/, "").replace(/\s*\{$/, "").trim());
}

describe("base-layer pointer cursor", () => {
  it("shows the pointer on enabled native buttons and button-role elements", () => {
    const selectors = pointerSelectors();
    expect(selectors).toContain("button:not(:disabled):not([aria-disabled=\"true\"]):not([role=\"option\"]):not([role=\"menuitem\"]):not([role=\"menuitemcheckbox\"]):not([role=\"menuitemradio\"])");
    expect(selectors).toContain('[role="button"]:not([aria-disabled="true"])');
  });

  it("keeps disabled, option, and menu-item controls on the default cursor", () => {
    const [nativeButton] = pointerSelectors();
    for (const exclusion of ['[aria-disabled="true"]', '[role="option"]', '[role="menuitem"]', '[role="menuitemcheckbox"]', '[role="menuitemradio"]']) {
      expect(nativeButton).toContain(`:not(${exclusion})`);
    }
  });
});
