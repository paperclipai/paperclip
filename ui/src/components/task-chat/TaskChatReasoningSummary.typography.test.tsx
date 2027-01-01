import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TaskChatReasoningSummary } from "./TaskChatReasoningSummary";

vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children, className }: { children: string; className?: string }) => <div className={className}>{children}</div>,
}));

const css = readFileSync(resolve(import.meta.dirname, "../../index.css"), "utf8");

describe("task chat reasoning typography", () => {
  it("does not shrink coordinator progress text below final conversation text", () => {
    expect(css).toContain(
      ".coordinator-workspace [data-conversation-text] { font-size: var(--coordinator-body-size); line-height: var(--coordinator-body-leading); }",
    );
    expect(css).not.toMatch(/\.coordinator-workspace \[data-conversation-text="progress"\][^{]*\{[^}]*font-size/);
  });

  it("lets headline sections inherit the conversation text size", () => {
    const html = renderToStaticMarkup(
      <TaskChatReasoningSummary text={"**Reading files**\n\nLooking at the layout.\n\n**Fixing styles**"} />,
    );
    expect(html).toContain('data-testid="task-chat-reasoning-sections"');
    expect(html).not.toContain("text-xs");
  });
});
