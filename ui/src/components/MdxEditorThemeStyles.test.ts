import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(fileURLToPath(new URL("../index.css", import.meta.url)), "utf8");

function cssBlock(selector: string): string {
  const start = stylesheet.indexOf(`${selector} {`);
  expect(start, `Missing CSS selector: ${selector}`).toBeGreaterThanOrEqual(0);

  const bodyStart = stylesheet.indexOf("{", start);
  const bodyEnd = stylesheet.indexOf("\n}", bodyStart);
  expect(bodyStart, `Missing CSS block start: ${selector}`).toBeGreaterThanOrEqual(0);
  expect(bodyEnd, `Missing CSS block end: ${selector}`).toBeGreaterThan(bodyStart);

  return stylesheet.slice(bodyStart + 1, bodyEnd);
}

describe("MDXEditor theme integration", () => {
  it("out-specifies the package's own root class rather than relying on stylesheet order", () => {
    expect(
      stylesheet.match(/^[ \t]*\.paperclip-mdxeditor(?:-scope)?[ \t]*[,{]/gm),
      "Every root-level .paperclip-mdxeditor rule needs the :root prefix",
    ).toBeNull();

    expect(stylesheet).toContain(":root .paperclip-mdxeditor-scope,\n:root .paperclip-mdxeditor {");
  });

  it("keeps the desktop font size at the same specificity as the base block", () => {
    expect(stylesheet).toMatch(
      /@media \(min-width: 768px\) \{\n  :root \.paperclip-mdxeditor-scope,\n  :root \.paperclip-mdxeditor \{\n    font-size: 0\.875rem;/,
    );
  });

  it("maps the package's text variables onto our own theme tokens", () => {
    const block = cssBlock(":root .paperclip-mdxeditor");

    expect(block).toContain("--baseTextContrast: var(--foreground)");
    expect(block).toContain("--baseText: var(--muted-foreground)");
    expect(block).toContain("--baseTextEmphasis: var(--foreground)");
    expect(block).toContain("color: var(--foreground)");
    expect(block).toContain("font-size: 1rem");
  });
});
