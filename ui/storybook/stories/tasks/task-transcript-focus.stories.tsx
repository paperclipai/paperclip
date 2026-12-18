import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { TaskChatComposer } from "@/components/task-chat/TaskChatComposer";
import { TaskChatComposerDock } from "@/components/task-chat/TaskChatComposerDock";
import { TaskChatThreadView } from "@/components/task-chat/TaskChatThreadView";
import { TaskChatPresentationProvider } from "@/components/task-chat/presentation-mode";
import type { TaskChatMessageItem } from "@/components/task-chat/task-chat-model";
import { Button } from "@/components/ui/button";

const items: TaskChatMessageItem[] = Array.from({ length: 24 }, (_, index) => ({
  id: `sample-${index}`,
  kind: "message",
  author: index % 2 === 0 ? "human" : "agent",
  authorName: index % 2 === 0 ? "You" : "Researcher",
  text: index === 23
    ? "The final review is ready. Select this text to check that the transcript leaves text selection alone.\n\n[Read the report](#report)"
    : `Update ${index + 1}: The launch review records what we checked, what we learned, and which decisions remain open.`,
}));

function TaskTranscriptFocus() {
  const [reviewed, setReviewed] = useState(false);
  return (
    <TaskChatPresentationProvider mode="streamlined">
      <div className="flex h-dvh flex-col bg-background text-foreground">
        <header className="flex shrink-0 items-center justify-between border-b px-6 py-3">
          <h1 className="text-sm font-medium">Tasks / Review the launch</h1>
          <Button variant="outline" size="sm" onClick={() => setReviewed(value => !value)}>{reviewed ? "Reviewed" : "Mark reviewed"}</Button>
        </header>
        <main className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col px-6">
          <div className="flex min-h-0 flex-1 flex-col" data-task-chat-shell="" data-testid="task-chat-thread">
            <TaskChatThreadView
              items={items}
              transcriptKind="task"
              renderMessageActions={item => item.id === "sample-23"
                ? <Button variant="outline" size="sm" onClick={() => setReviewed(value => !value)}>Toggle review</Button>
                : null}
            />
            <TaskChatComposerDock mobile={false} streamlined>
              <TaskChatComposer workMode="standard" onAdd={async () => {}} />
            </TaskChatComposerDock>
          </div>
        </main>
      </div>
    </TaskChatPresentationProvider>
  );
}

const meta = {
  id: "task-transcript-focus",
  title: "Tasks and conversations/Task creation and lifecycle/Task chat/Transcript keyboard focus",
  component: TaskTranscriptFocus,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["tasks/discussion"],
      implementation: "production",
      boundary: "fixtures",
      notes: "Uses the production task transcript and composer. The conversation and review action use fixture data.",
    },
  },
  globals: { theme: "light" },
} satisfies Meta<typeof TaskTranscriptFocus>;

export default meta;
type Story = StoryObj<typeof meta>;
export const KeyboardFocus: Story = {};
