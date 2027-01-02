import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(new URL("../../index.css", import.meta.url), "utf8");

function cssBlock(selector: string): string {
  const start = stylesheet.indexOf(`${selector} {`);
  expect(start, `Missing CSS selector: ${selector}`).toBeGreaterThanOrEqual(0);

  const bodyStart = stylesheet.indexOf("{", start);
  const bodyEnd = stylesheet.indexOf("\n}", bodyStart);
  expect(bodyEnd, `Missing CSS block end: ${selector}`).toBeGreaterThan(bodyStart);

  return stylesheet.slice(bodyStart + 1, bodyEnd);
}

describe("task-chat composer styles", () => {
  it.each([
    ["the task-chat composer", ".paperclip-task-chat-composer"],
    ["the routine instructions editor", ".paperclip-routine-instructions"],
  ])("wraps long placeholders within %s instead of clipping them", (_label, scope) => {
    const block = cssBlock(`${scope} .paperclip-mdxeditor [class*="_placeholder_"]`);

    expect(block).toContain("display: block");
    expect(block).toContain("width: 100%");
    expect(block).toContain("overflow-wrap: anywhere");
    expect(block).toContain("white-space: normal");
  });

});
