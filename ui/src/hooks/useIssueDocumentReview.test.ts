import { describe, expect, it } from "vitest";
import { buildDocumentQuestion } from "./useIssueDocumentReview";

describe("buildDocumentQuestion", () => {
  const agent = { id: "0a7f7c0e-6c5e-4f0a-9f0e-2f3b8c1d2e4f", name: "Ada", icon: null };

  it("mentions the agent, quotes the text and links to the comment", () => {
    expect(buildDocumentQuestion({
      agent,
      body: "Is this still right?",
      quote: "First line\nSecond line",
      title: "Launch [draft]",
      href: "/PAP/issues/PAP-1#document-plan&thread=t1",
      isOpenTask: true,
    })).toBe([
      `[@Ada](agent://${agent.id}) Is this still right?`,
      "> First line\n> Second line",
      "Asked in a comment on [Launch \\[draft\\]](/PAP/issues/PAP-1#document-plan&thread=t1). Reply in that comment, and ask anything back there too. In the task chat, only say that you replied.",
      "Answering this does not finish the task, so do not mark the task as done.",
    ].join("\n\n"));
  });

  it("keeps an open task open and says nothing about closed tasks and chats", () => {
    const question = (isOpenTask: boolean) => buildDocumentQuestion({ agent, body: "Why?", quote: null, title: "Plan", href: "#x", isOpenTask });
    expect(question(true)).toContain("do not mark the task as done");
    expect(question(false)).not.toContain("done");
  });

  it("shortens a long quote and leaves out a missing one", () => {
    const question = (quote: string | null) => buildDocumentQuestion({ agent, body: "Why?", quote, title: "Plan", href: "#x", isOpenTask: false });
    expect(question(null)).not.toContain(">");
    expect(question("a".repeat(900))).toContain(`> ${"a".repeat(600)}…`);
  });
});
