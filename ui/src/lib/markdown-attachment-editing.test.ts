import { describe, expect, it } from "vitest";
import { canEditMarkdown } from "./markdown-attachment-editing";
import { TEXT_PREVIEW_MAX_BYTES } from "./text-preview";

function legacyCanEditMarkdown(text: string) {
  return Boolean(text.trim()) && !/^(?:---|\+\+\+)\r?\n|\r|!\[|\]\[|^\s*\[[^\]]+\]:|<[^>]+>/m.test(text)
    && [...text.matchAll(/\]\(\s*<?([^\s)>]+)/g)].every((link) => /^https?:\/\//i.test(link[1] ?? ""));
}

const cases: Array<[string, boolean]> = [
  ["", false],
  ["   \n\t ", false],
  ["# Report\n\nPlain **bold** text.\n", true],
  ["- item one\n- item two\n", true],
  ["See [docs](https://example.com/docs).", true],
  ["See [docs]( <https://example.com/docs>).", false],
  ["See [docs](HTTP://EXAMPLE.COM).", true],
  ["See [docs](./local.md).", false],
  ["See [docs](mailto:a@example.com).", false],
  ["See [docs](<).", false],
  ["---\ntitle: x\n---\nbody", false],
  ["+++\ntitle = 'x'\n+++\nbody", false],
  ["intro\n---\nbody", false],
  ["intro\n--- \nbody", true],
  ["intro\u2028---\nbody", false],
  ["text---\nmore", true],
  ["line\r\nline", false],
  ["![alt](https://example.com/a.png)", false],
  ["[a][ref]", false],
  ["[ref]: https://example.com", false],
  ["   [ref]: https://example.com", false],
  ["intro\n\n  \t[ref]: https://example.com", false],
  ["intro\u00a0[ref]: x", true],
  ["\u00a0[ref]: x", false],
  ["intro [ref]: x", true],
  ["[]: x", true],
  ["[ref] : x", true],
  ["[ref\nspan]: x", false],
  ["[x [y]: z", false],
  ["<div>html</div>", false],
  ["a <b> c", false],
  ["a <> c", true],
  ["a << > c", false],
  ["a < b and c > d", false],
  ["a < b\nc > d", false],
  ["a > b < c", true],
  ["Compare 3 < 4 only", true],
];

const alphabet = [
  "a", "h", "x", ":", "/", " ", "\t", "\n", "\r", "\u00a0", "\u2028", "[", "]", "(", ")", "<", ">", "!", "-", "+",
  "---\n", "+++\n", "](", "http://", "https://", "[r]: ",
];

function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("canEditMarkdown", () => {
  it.each(cases)("classifies %j as %s", (text, expected) => {
    expect(legacyCanEditMarkdown(text)).toBe(expected);
    expect(canEditMarkdown(text)).toBe(expected);
  });

  it("matches the previous regex check on randomized inputs", () => {
    const random = seededRandom(23971);
    let accepted = 0;
    for (let run = 0; run < 50_000; run += 1) {
      const length = Math.floor(random() * 16);
      let text = "";
      for (let index = 0; index < length; index += 1) text += alphabet[Math.floor(random() * alphabet.length)];
      const expected = legacyCanEditMarkdown(text);
      if (expected) accepted += 1;
      expect(canEditMarkdown(text), JSON.stringify(text)).toBe(expected);
    }
    expect(accepted).toBeGreaterThan(1_000);
  });

  it.each([
    ["whitespace lines", "   \n"],
    ["blank lines", "\n"],
    ["space newline pairs", " \n"],
    ["unclosed angle brackets", "<"],
    ["unclosed reference brackets", "[x\n"],
    ["empty link targets", "](" + " ".repeat(30) + ")"],
  ])("checks a full-size attachment of %s in linear time", (_name, unit) => {
    const text = "a\n" + unit.repeat(Math.floor((TEXT_PREVIEW_MAX_BYTES - 2) / unit.length));
    const started = performance.now();
    canEditMarkdown(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
