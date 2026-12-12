import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { ToastViewport } from "@/components/ToastViewport";
import { Button } from "@/components/ui/button";
import { useToastActions } from "@/context/ToastContext";

const runId = "e3c9b8a672bf4be184f02db71f54ab237a15cde9f6b12804d6793ca2354a8fe2";
const title = `Could not open run ${runId}`;
const logUrl = `https://logs.example.com/runs/${runId}?view=execution`;

function ToastLayout({ actionLabel }: { actionLabel: string }) {
  const { pushToast } = useToastActions();
  return (
    <>
      <Button
        onClick={() => pushToast({
          id: "long-content",
          dedupe: false,
          tone: "error",
          title,
          body: logUrl,
          action: { label: actionLabel, href: "/PAP/issues/example" },
          ttlMs: 15000,
        })}
      >
        Show toast
      </Button>
      <ToastViewport />
    </>
  );
}

const meta = {
  id: "feature-toast-layout",
  title: "Tasks and conversations/Inbox, decisions, and search/Toast layout",
  component: ToastLayout,
  args: { actionLabel: "View task" },
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["inbox-search/toasts"],
      status: "current",
      implementation: "production",
      boundary: "static",
      notes: "Production toast viewport and provider with sample text and a local route. No live events are required.",
    },
  },
} satisfies Meta<typeof ToastLayout>;
export default meta;
type Story = StoryObj<typeof meta>;

export const LongTextAndUrl: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Show toast" }));
    const toast = await canvas.findByRole("listitem");
    const content = within(toast);
    const dismiss = content.getByRole("button", { name: "Dismiss notification" });
    await waitFor(() => expect(dismiss).toBeVisible());

    const bounds = toast.getBoundingClientRect();
    await expect(bounds.left).toBeGreaterThanOrEqual(0);
    await expect(bounds.right).toBeLessThanOrEqual(canvasElement.ownerDocument.documentElement.clientWidth);
    for (const text of [
      content.getByText(title),
      content.getByText(logUrl, { selector: "p" }),
      content.getByRole("link", { name: args.actionLabel }),
    ]) {
      const range = text.ownerDocument.createRange();
      range.selectNodeContents(text);
      await expect(range.getBoundingClientRect().right).toBeLessThanOrEqual(dismiss.getBoundingClientRect().left);
    }
  },
};

export const LongActionLabel: Story = {
  args: { actionLabel: logUrl },
  play: LongTextAndUrl.play,
};
