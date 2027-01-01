import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { TaskChatBubble } from "../task-chat/TaskChatBubble";
import type { TaskChatMessageItem } from "../task-chat/task-chat-model";
import { ChatShareSelectionProvider } from "./selection";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode } & React.ComponentProps<"a">) => <a href={to} {...props}>{children}</a>,
  useLocation: () => ({ pathname: "/PAP/issues/PAP-1", search: "", hash: "", state: null }),
}));
vi.mock("@/hooks/useArtifactsV1Enabled", () => ({ useArtifactsV1Enabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useAgentChatRead", () => ({ useAgentChatRead: () => () => undefined }));
vi.mock("@/components/coordinator/CoordinatorPresentation", () => ({ useCoordinatorPresentation: () => false }));
vi.mock("@/components/EmailMessageCard", () => ({ useEmailComment: () => null }));

const teammate: TaskChatMessageItem = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "message",
  author: "human",
  authorName: "Daniel Reyes",
  isCurrentUser: false,
  text: "Legal is fine with the cap photo.",
  timestamp: "3d ago",
};

function html(withSharing: boolean) {
  const bubble = <TaskChatBubble item={teammate} animateEntry={false} />;
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ThemeProvider>{withSharing ? <ChatShareSelectionProvider items={[teammate]}>{bubble}</ChatShareSelectionProvider> : bubble}</ThemeProvider>
    </QueryClientProvider>,
  );
}

describe("share icon on a teammate's message", () => {
  it("leads the timestamp when Chat sharing is on", () => {
    const markup = html(true);
    expect(markup).toContain('aria-label="Share message"');
    expect(markup.indexOf('aria-label="Share message"')).toBeLessThan(markup.indexOf("3d ago"));
  });

  it("is absent when Chat sharing is off, and the timestamp still shows", () => {
    const markup = html(false);
    expect(markup).not.toContain("Share message");
    expect(markup).toContain("3d ago");
  });
});
