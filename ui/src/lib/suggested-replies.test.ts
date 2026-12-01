import { describe, expect, it } from "vitest";
import { parseSuggestedReplies, stripSuggestedReplies } from "./suggested-replies";

describe("parseSuggestedReplies", () => {
  it("splits a trailing suggestions block from the reply", () => {
    const text = "Here is the plan.\n\n```suggestions\n- Draft the email\n2. Show me the plan\n\"Ship it\"\n```\n";
    expect(parseSuggestedReplies(text)).toEqual({
      body: "Here is the plan.",
      suggestions: ["Draft the email", "Show me the plan", "Ship it"],
    });
  });

  it("caps at four and drops duplicates and blanks", () => {
    const text = "Ok\n~~~suggested-replies\na\n\nA\nb\nc\nd\ne\n~~~";
    expect(parseSuggestedReplies(text).suggestions).toEqual(["a", "b", "c", "d"]);
  });

  it("leaves a block that is not at the end alone", () => {
    const text = "```suggestions\na\n```\nMore text after.";
    expect(parseSuggestedReplies(text)).toEqual({ body: text, suggestions: [] });
  });

  it("ignores ordinary code blocks", () => {
    const text = "```ts\nconst a = 1;\n```";
    expect(parseSuggestedReplies(text)).toEqual({ body: text, suggestions: [] });
  });
});

describe("stripSuggestedReplies", () => {
  it("hides a block that is still streaming in", () => {
    expect(stripSuggestedReplies("Done.\n\n```suggestions\nDraft the")).toBe("Done.");
  });

  it("hides a finished block", () => {
    expect(stripSuggestedReplies("Done.\n```suggestions\nNext\n```")).toBe("Done.");
  });

  it("keeps text without a block", () => {
    expect(stripSuggestedReplies("Plain reply")).toBe("Plain reply");
  });
});
