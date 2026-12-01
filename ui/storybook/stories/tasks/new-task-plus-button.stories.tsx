import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { NewTaskPlusButton } from "@/components/NewTaskPlusButton";

function PlusButtonStory() {
  return (
    <div className="min-h-screen bg-background p-8 text-foreground">
      <div className="flex gap-12">
        <div className="flex w-14 flex-col items-center gap-1 rounded-xl border border-border py-2">
          <NewTaskPlusButton />
        </div>
        <div className="flex w-full max-w-md items-center justify-between self-start border-b border-border pb-3">
          <span className="text-sm font-medium">Tasks</span>
          <NewTaskPlusButton variant="bare" side="bottom" label="New task in this view" />
        </div>
      </div>
    </div>
  );
}

const meta = {
  id: "composer-new-task-plus",
  title: "Tasks and conversations/Task creation and lifecycle/Composer/New task plus button",
  component: PlusButtonStory,
  parameters: {
    layout: "fullscreen",
    controls: { disable: true },
    options: { showPanel: false },
    docs: {
      description: {
        component:
          "The quiet plus that opens the new-task composer from a page or sidebar header: a small ghost icon button with a tooltip naming the action and its N shortcut.",
      },
    },
    paperclip: {
      "capabilities": [
        "tasks/create"
      ],
      "status": "current",
      "implementation": "production",
      "boundary": "fixtures",
      "notes": "Opens the new task composer; this example does not create a real task."
    },
  },
} satisfies Meta<typeof PlusButtonStory>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Tooltip: Story = {
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.hover(await page.findByRole("button", { name: "New task" }));
    await expect(await page.findByRole("tooltip")).toHaveTextContent("New task");
  },
};
