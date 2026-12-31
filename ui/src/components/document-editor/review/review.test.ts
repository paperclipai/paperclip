// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { verifyDocumentAnchorSelector } from "@paperclipai/shared";
import { DocumentSource } from "../markdown/document-source";
import { documentSchema as schema } from "../schema/document-schema";
import { diffDocuments } from "./diff-documents";
import { resolveSuggestionChanges } from "./suggestion-changes";
import { diffMarkdown, mergeRemoteMarkdown, planSuggestionSync, withSuggestions } from "./suggestion-patches";
import { createSelectorForRange, locateQuote, selectedQuote } from "./text-map";

const parse = (markdown: string) => new DocumentSource(schema, markdown);

describe("diffMarkdown", () => {
  it("describes a changed word, an added paragraph and a removed line", () => {
    const before = "# Title\n\nThe quick fox jumps.\n\nKeep this.\n\n- a\n- b\n";
    const after = "# Title\n\nThe slow fox jumps.\n\nKeep this.\n\nNew paragraph.\n\n- a\n";
    const patches = diffMarkdown(before, after);
    expect(patches.map(({ original, replacement }) => [original, replacement])).toEqual([
      ["quick", "slow"],
      ["", "New paragraph.\n\n"],
      ["- b\n", ""],
    ]);
    expect(withSuggestions(before, patches.map((patch, index) => ({ id: String(index), patch })))).toBe(after);
  });

  it("keeps the thread of a suggestion that grows and withdraws one that is undone", () => {
    const before = "One two three.\n\nFour five six.\n";
    const [first, second] = diffMarkdown(before, "One 2 three.\n\nFour 5 six.\n");
    const existing = [
      { id: "a", patch: first! },
      { id: "b", patch: second! },
    ];
    const plan = planSuggestionSync(before, "One twenty three.\n\nFour five six.\n", existing);
    expect(plan.create).toEqual([]);
    expect(plan.update.map(({ id, patch }) => [id, patch.replacement])).toEqual([["a", "twenty"]]);
    expect(plan.withdraw).toEqual(["b"]);
  });
});

describe("resolveSuggestionChanges", () => {
  it("finds the changed words in the document", () => {
    const source = parse("# Title\n\nThe **quick** fox jumps over it.\n");
    const [patch] = diffMarkdown(source.markdown, "# Title\n\nThe **slow** fox jumps over it.\n");
    const changes = resolveSuggestionChanges(source.doc, source, patch!)!;
    expect(changes).toHaveLength(1);
    expect(source.doc.textBetween(changes[0]!.from, changes[0]!.to)).toBe("quick");
    expect(changes[0]!.inserted!.content.textBetween(0, changes[0]!.inserted!.content.size)).toBe("slow");
  });

  it("marks a change of style as format only and reports added blocks and a missing place", () => {
    const source = parse("One two three\n\nLast\n");
    const [bold] = diffMarkdown(source.markdown, "One **two** three\n\nLast\n");
    expect(resolveSuggestionChanges(source.doc, source, bold!)!.map((change) => change.isFormatOnly)).toEqual([true]);
    const [added] = diffMarkdown(source.markdown, "One two three\n\n- new\n\nLast\n");
    const [insert] = resolveSuggestionChanges(source.doc, source, added!)!;
    expect(insert!.from).toBe(insert!.to);
    expect(insert!.inserted!.content.firstChild!.type.name).toBe("bulletList");
    expect(
      resolveSuggestionChanges(source.doc, source, { original: "absent", replacement: "x", prefix: "", suffix: "", start: 0 }),
    ).toBeNull();
  });
});

describe("diffDocuments", () => {
  it("returns no change for equal documents and separate changes for separate blocks", () => {
    const before = parse("a\n\nb\n\nc").doc;
    expect(diffDocuments(before, parse("a\n\nb\n\nc").doc)).toEqual([]);
    const changes = diffDocuments(before, parse("x\n\nb\n\nc\n\nd").doc);
    expect(changes).toHaveLength(2);
  });
});

describe("comment anchors", () => {
  it("creates a selector the server accepts and finds the same text again", () => {
    const markdown = "# Plan\n\nShip **the thing** today.\n\n- [ ] Ship the thing [now](https://e.co)\n\n| a | b |\n| --- | --- |\n| ship it | ok |\n";
    const source = parse(markdown);
    const target = "Ship the thing now";
    const range = locateQuote(source.doc, { exact: target, prefix: "", suffix: "" })!;
    expect(selectedQuote(source.doc, range)).toBe(target);
    const selector = createSelectorForRange(source.doc, range, markdown)!;
    expect(selector.quote.exact).toBe(target);
    expect(verifyDocumentAnchorSelector({ markdown, selector }).ok).toBe(true);
    expect(locateQuote(source.doc, selector.quote)).toEqual(range);
  });

  it("chooses the right one of several equal quotes", () => {
    const markdown = "alpha same one\n\nbeta same two\n\ngamma same three\n";
    const source = parse(markdown);
    const range = locateQuote(source.doc, { exact: "same", prefix: "beta ", suffix: " two" })!;
    const selector = createSelectorForRange(source.doc, range, markdown)!;
    expect(markdown.slice(selector.position.markdownStart - 5, selector.position.markdownStart)).toBe("beta ");
  });
});

describe("mergeRemoteMarkdown", () => {
  it("combines edits of different lines and refuses edits of the same line", () => {
    expect(mergeRemoteMarkdown("a\nb\nc\n", "a2\nb\nc\n", "a\nb\nc2\n")).toBe("a2\nb\nc2\n");
    expect(mergeRemoteMarkdown("a\nb\n", "a2\nb\n", "a3\nb\n")).toBeNull();
    expect(mergeRemoteMarkdown("a\n", "a\n", "z\n")).toBe("z\n");
  });
});
