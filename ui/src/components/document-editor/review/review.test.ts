// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { verifyDocumentAnchorSelector, type DocumentAnnotationThreadWithComments } from "@paperclipai/shared";
import { DocumentSource } from "../markdown/document-source";
import { documentSchema as schema } from "../schema/document-schema";
import { diffDocuments, diffWords } from "./diff-documents";
import { resolveSuggestionChanges } from "./suggestion-changes";
import { diffMarkdown, mergeRemoteMarkdown, planSuggestionSync, withSuggestions } from "./suggestion-patches";
import { createSelectorForRange, locateQuote, selectedQuote } from "./text-map";
import { openQuestions } from "./thread-text";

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

describe("diffWords", () => {
  it("keeps whole words together, and only the new part of a longer word", () => {
    const changed = (from: string, to: string) => {
      const [before, after] = [parse(from).doc.child(0), parse(to).doc.child(0)];
      return diffWords(before, after).map(({ fromA, toA, fromB, toB }) => [before.textBetween(fromA, toA), after.textBetween(fromB, toB)]);
    };
    expect(changed("We ship red apples today", "We ship green pears today")).toEqual([["red", "green"], ["apples", "pears"]]);
    expect(changed("One long line", "One longer line")).toEqual([["", "er"]]);
    expect(changed("One two", "One two")).toEqual([]);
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
  it("combines edits of different lines", () => {
    expect(mergeRemoteMarkdown("a\nb\nc\n", "a2\nb\nc\n", "a\nb\nc2\n")).toBe("a2\nb\nc2\n");
    expect(mergeRemoteMarkdown("a\n", "a\n", "z\n")).toBe("z\n");
  });

  it.each([
    ["words at different places", "The fox jumps over it.\n", "The quick fox jumps over it.\n", "The fox jumps over it today.\n", "The quick fox jumps over it today.\n"],
    ["words at the same place", "One two\n", "One two mine\n", "One two theirs\n", "One two theirs mine\n"],
    ["the same word changed twice", "The fox jumps over it.\n", "The cat jumps over it.\n", "The dog jumps over it.\n", "The dog cat jumps over it.\n"],
    ["a word one side deleted", "One two three four\n", "One three four\n", "One twoo three four\n", "One twoo three four\n"],
    ["a longer version of the same text", "One\n", "One and two and three\n", "One and two\n", "One and two and three\n"],
    ["new paragraphs at the same place", "One\n", "One\n\nMine\n", "One\n\nTheirs\n", "One\n\nTheirs\n\nMine\n"],
  ])("keeps %s in the same line", (_name, base, local, remote, merged) => {
    expect(mergeRemoteMarkdown(base, local, remote)).toBe(merged);
  });

  it("refuses to mix a rewritten line with other edits", () => {
    expect(mergeRemoteMarkdown("We ship the release on Monday.\n", "We ship the big release on Monday.\n", "Nothing goes out before spring.\n")).toBeNull();
  });
});

describe("openQuestions", () => {
  it("shows one line per agent that has not answered and every question that was not sent", () => {
    const ask = (id: string, agentId: string, state?: string) => ({
      id, authorType: "user", askedAgentId: agentId, ...(state ? { question: { agentId, state } } : {}),
    });
    const thread = {
      comments: [
        ask("first", "writer", "answered"), ask("second", "writer", "working"), ask("third", "writer"),
        ask("fourth", "editor", "unsent"), ask("fifth", "editor", "working"), ask("sixth", "editor", "unanswered"),
      ],
    } as unknown as DocumentAnnotationThreadWithComments;
    const states = (unsent?: Set<string>) => openQuestions(thread, unsent).map(({ comment, state }) => [comment.id, state]);
    expect(states()).toEqual([["third", "working"], ["fourth", "unsent"], ["sixth", "unanswered"]]);
    expect(openQuestions({ comments: [ask("first", "writer", "unanswered"), ask("second", "writer", "answered")] } as unknown as DocumentAnnotationThreadWithComments)).toEqual([]);
    expect(states(new Set(["third"]))).toContainEqual(["third", "unsent"]);
  });
});
