import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * "Enter without Shift" is how a multiline input hand-rolls Enter-to-send. It
 * ignores the person's Cmd/Ctrl+Enter setting and sends on mobile Return. Use
 * `useComposerSubmit` or `useComposerSubmitKey` (ui/src/hooks/useComposerSubmitKey.ts).
 * For another meaning, put `// composer-submit-ok: <reason>` on the line above.
 */
const HAND_ROLLED_SUBMIT = [
  /\bkey\s*===?\s*["']Enter["'][^;{}]*?&&\s*!\s*[\w.]*shiftKey/g,
  /!\s*[\w.]*shiftKey\s*&&[^;{}]*?\bkey\s*===?\s*["']Enter["']/g,
  /\bkey\s*!==?\s*["']Enter["'][^;{}]*?\|\|\s*[\w.]*shiftKey/g,
  /\bsubmitKey=\{?\s*["']enter["']/g,
];

function handRolledSubmits(source: string): number[] {
  if (!/["']enter["']/i.test(source) || !/shiftKey|submitKey/.test(source)) return [];
  const lines = source.split("\n");
  return HAND_ROLLED_SUBMIT.flatMap((pattern) => [...source.matchAll(pattern)])
    .map((match) => source.slice(0, match.index).split("\n").length)
    .filter((line) => !lines[line - 2]?.includes("composer-submit-ok:"));
}

function sourceFiles(root: URL): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const url = new URL(entry.name + (entry.isDirectory() ? "/" : ""), root);
    if (entry.isDirectory()) return sourceFiles(url);
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) return [];
    return [fileURLToPath(url)];
  });
}

describe("composer submit usage", () => {
  it.each([
    'if (event.key === "Enter" && !event.shiftKey) send();',
    'if (!e.shiftKey && e.key === "Enter") send();',
    'if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;',
    '<MarkdownEditor submitKey="enter" />',
  ])("recognizes a hand-rolled Enter-to-send: %s", (source) => {
    expect(handRolledSubmits(source)).toEqual([1]);
    expect(handRolledSubmits(`// composer-submit-ok: reason\n${source}`)).toEqual([]);
  });

  it.each([
    'if (event.key === "Enter") rename();',
    'if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) save();',
    "<MarkdownEditor submitKey={submitKey} />",
  ])("leaves other Enter handling alone: %s", (source) => {
    expect(handRolledSubmits(source)).toEqual([]);
  });

  it("keeps every multiline input on the shared send shortcut", async () => {
    const files = sourceFiles(new URL("../", import.meta.url))
      // The one shared definition.
      .filter((file) => !file.replaceAll("\\", "/").endsWith("/lib/composer-submit.ts"));
    expect(files.length).toBeGreaterThan(100);
    const violations = await Promise.all(files.map(async (file) =>
      handRolledSubmits(await readFile(file, "utf8")).map((line) => `${file}:${line}`)));
    expect(violations.flat()).toEqual([]);
  }, 30_000);
});
