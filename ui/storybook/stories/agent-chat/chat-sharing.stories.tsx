import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { ChatShareMessageButton } from "@/components/chat-sharing/ChatShareMessageButton";
import { ChatShareRow, ChatShareSelectionHeader } from "@/components/chat-sharing/ChatShareRows";
import { ChatShareDock } from "@/components/chat-sharing/ChatShareThread";
import { ChatShareExcerpt } from "@/components/chat-sharing/ChatShareExcerpt";
import { ChatShareStack } from "@/components/chat-sharing/ChatShareComposer";
import { ChatShareSelectionProvider } from "@/components/chat-sharing/selection";
import type { TaskChatItem } from "@/components/task-chat/task-chat-model";

const id = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const ITEMS: TaskChatItem[] = [
  { id: id(1), kind: "message", author: "human", isCurrentUser: true, text: "Where did we land on the cover: the cap photo or the wordmark?", timestamp: "4d ago" },
  { id: id(2), kind: "message", author: "agent", authorName: "Designer", text: "The cap-led cover won. It reads as a hat company from across a room.", timestamp: "4d ago" },
  { id: id(3), kind: "message", author: "human", authorName: "Daniel Reyes", isCurrentUser: false, text: "Legal is fine with the cap photo.", timestamp: "3d ago" },
  { id: id(4), kind: "message", author: "agent", authorName: "CEO", text: "Approved up to **$2,000**.", timestamp: "3d ago" },
];

function ChatSharing() {
  return (
    <div className="min-h-dvh bg-background p-6 text-foreground">
      <div className="mx-auto flex max-w-2xl flex-col gap-6">
        <header>
          <h1 className="text-lg font-medium">Chat sharing</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Behind Settings &gt; Experimental &gt; Chat sharing. The share icon on a message starts selection with that message picked. Story
            fixtures only; nothing is sent.
          </p>
        </header>
        <ChatShareSelectionProvider items={ITEMS}>
          <div className="flex flex-col px-3">
            <ChatShareSelectionHeader />
            {ITEMS.map((item) => (
              <ChatShareRow key={item.id} item={item}>
                <div className="flex flex-col gap-1 py-2">
                  <p className="text-xs text-muted-foreground">{item.kind === "message" ? (item.isCurrentUser ? "You" : item.authorName) : null}</p>
                  <p className="text-sm">{item.kind === "message" ? item.text : null}</p>
                  <ChatShareMessageButton itemId={item.id} />
                </div>
              </ChatShareRow>
            ))}
          </div>
          <ChatShareDock companyId={null} issueId={null} currentUserId={null} mobile={false} streamlined attachments={[]} />
        </ChatShareSelectionProvider>
        <section className="flex flex-col gap-3">
          <h2 className="text-sm font-medium">Share step parts</h2>
          <div className="flex items-center gap-6">
            <ChatShareStack count={1} />
            <ChatShareStack count={2} />
            <ChatShareStack count={3} />
          </div>
          <ChatShareExcerpt rows={ITEMS} picked={[ITEMS[1]!, ITEMS[3]!]} />
        </section>
      </div>
    </div>
  );
}

const meta = {
  id: "agent-chat-chat-sharing",
  title: "Tasks and conversations/Agent conversations and project handoff/Chat sharing",
  component: ChatSharing,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["agent-chat/history"],
      status: "proposed",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production selection rows, pinned selection bar, action bar, card stack and excerpt preview from the Chat sharing experimental setting, on story-only messages. Does not render the recipient picker, send a share, or prove Inbox delivery, access checks or agent chat delivery.",
    },
  },
} satisfies Meta<typeof ChatSharing>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Light: Story = { globals: { theme: "light" } };
export const Dark: Story = { globals: { theme: "dark" } };
export const Selecting: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getAllByRole("button", { name: "Share message" })[1]!);
    await expect(canvas.getByText("1 selected")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Select all" }));
    await expect(canvas.getByText("4 selected")).toBeVisible();
  },
};
