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

describe("base-layer pointer cursor", () => {
  it("shows the pointer on enabled native buttons and button-role elements", () => {
    const selector = pointerSelector();
    expect(selector).toContain("button:not(:disabled)");
    expect(selector).toContain('[role="button"]:not([aria-disabled="true"])');
  });

  it("keeps disabled, option, and menu-item controls on the default cursor", () => {
    const selector = pointerSelector();
    expect(selector).toContain('[aria-disabled="true"]');
    expect(selector).toContain('[role="option"]');
    expect(selector).toContain('[role="menuitem"]');
  });
});
