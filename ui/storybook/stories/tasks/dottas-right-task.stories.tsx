import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import {
  rightTaskDecorator,
  RightTaskProductPage,
} from "../../support/right-task/RightTaskStory";

const meta = {
  id: "tasks-dottas-right-task",
  title: "Tasks and conversations/Task creation and lifecycle/Dotta's Right Task",
  decorators: [rightTaskDecorator],
  parameters: {
    layout: "fullscreen",
    docs: { story: { inline: false, height: "780px" } },
    paperclip: {
      capabilities: ["tasks/discussion", "tasks/properties"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production Layout, IssueDetail (TaskDetailSurface), PropertiesPanel, TaskSidePanel, and RightTaskPanel backed by an interactive in-memory task/document/file fixture store. Verifies center vs. right-panel composer alignment, sending replies in either pane, top Open task promotion, and multi-level breadcrumb drill-down.",
    },
  },
  render: () => <RightTaskProductPage />,
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

async function waitForRightTaskReady(body: HTMLElement) {
  const page = within(body);
  const rightPanel = await page.findByTestId("right-task-topbar", {}, { timeout: 15000 });
  const rightRoot = rightPanel.closest<HTMLElement>('[data-right-task-panel="true"]')!;
  const main = body.querySelector<HTMLElement>("#main-content")!;
  await waitFor(
    () => {
      expect(within(rightRoot).getAllByText("Fix Stripe webhook retry backoff").length).toBeGreaterThan(0);
      expect(within(main).getAllByText("Ship Q4 checkout latency reduction").length).toBeGreaterThan(0);
    },
    { timeout: 15000 },
  );
  return { page, main, rightRoot };
}

function findComposerBox(root: HTMLElement): HTMLElement | null {
  const editor = root.querySelector<HTMLElement>('[contenteditable="true"], textarea');
  if (!editor) return null;
  return editor.closest<HTMLElement>('form, [class*="rounded-2xl"], [class*="rounded-xl"]') ?? editor;
}

export const SideBySideAlignedComposers: Story = {
  parameters: {
    docs: {
      description: {
        story:
          "Center task (PAP-301) beside right-panel task (PAP-302) rendered with the same TaskDetailSurface. Both message composers sit flush at the same vertical baseline.",
      },
    },
  },
  play: async ({ canvasElement }) => {
    const { main, rightRoot } = await waitForRightTaskReady(canvasElement.ownerDocument.body);
    await waitFor(
      () => {
        const centerComposer = findComposerBox(main);
        const rightComposer = findComposerBox(rightRoot);
        expect(centerComposer).toBeTruthy();
        expect(rightComposer).toBeTruthy();
        const centerRect = centerComposer!.getBoundingClientRect();
        const rightRect = rightComposer!.getBoundingClientRect();
        expect(centerRect.height).toBeGreaterThan(0);
        expect(rightRect.height).toBeGreaterThan(0);
        expect(Math.abs(centerRect.bottom - rightRect.bottom)).toBeLessThanOrEqual(2);
      },
      { timeout: 15000 },
    );
  },
};

export const SendMessageInRightPanel: Story = {
  parameters: {
    docs: {
      description: {
        story:
          "Sending a reply directly from the right-panel task composer appends it to PAP-302 without disturbing PAP-301 in the center pane.",
      },
    },
  },
  play: async ({ canvasElement }) => {
    const { rightRoot } = await waitForRightTaskReady(canvasElement.ownerDocument.body);
    const right = within(rightRoot);
    const editor = await waitFor(
      () => {
        const el = rightRoot.querySelector<HTMLElement>('[contenteditable="true"]');
        expect(el).toBeTruthy();
        return el!;
      },
      { timeout: 15000 },
    );
    await userEvent.click(editor);
    await userEvent.type(editor, "Looks solid — ship with 15% jitter.");
    const sendButton = await right.findByRole("button", { name: /send/i });
    await userEvent.click(sendButton);
    await expect(await right.findByText("Looks solid — ship with 15% jitter.", {}, { timeout: 10000 })).toBeVisible();
  },
};

export const OpenTaskPromotesToCenter: Story = {
  parameters: {
    docs: {
      description: {
        story:
          "Clicking the top Open task link promotes PAP-302 into the full center task page.",
      },
    },
  },
  play: async ({ canvasElement }) => {
    const { main, rightRoot } = await waitForRightTaskReady(canvasElement.ownerDocument.body);
    const openLink = within(rightRoot).getByTestId("right-task-open-full");
    await userEvent.click(openLink);
    await waitFor(
      () => {
        expect(within(main).getAllByText("Fix Stripe webhook retry backoff").length).toBeGreaterThan(0);
      },
      { timeout: 15000 },
    );
  },
};

export const DrillIntoPlanWithBreadcrumb: Story = {
  parameters: {
    docs: {
      description: {
        story:
          "Clicking a Plan inside the right-panel task opens it in place with a PAP-302 > Plan breadcrumb. Clicking PAP-302 returns cleanly to the task conversation.",
      },
    },
  },
  play: async ({ canvasElement }) => {
    const { rightRoot } = await waitForRightTaskReady(canvasElement.ownerDocument.body);
    const right = within(rightRoot);
    const planButton = await right.findByRole("button", { name: "Plan" });
    await userEvent.click(planButton);

    const breadcrumb = await right.findByTestId("right-task-breadcrumb");
    await expect(breadcrumb).toHaveTextContent("PAP-302");
    await expect(breadcrumb).toHaveTextContent("Webhook Retry Backoff Plan");
    await expect(await right.findByText(/capped exponential backoff/i, {}, { timeout: 10000 })).toBeVisible();

    await userEvent.click(within(breadcrumb).getByRole("button", { name: "PAP-302" }));
    await waitFor(() => expect(right.queryByTestId("right-task-breadcrumb")).not.toBeInTheDocument());
    await expect(right.getAllByText("Fix Stripe webhook retry backoff").length).toBeGreaterThan(0);
  },
};

export const DeepBreadcrumbStack: Story = {
  parameters: {
    docs: {
      description: {
        story:
          "Multi-level drill-down inside the right panel: PAP-302 -> Tasks -> peek subtask PAP-303 -> PAP-303's Plan, then jump straight back via any breadcrumb segment.",
      },
    },
  },
  play: async ({ canvasElement }) => {
    const { rightRoot } = await waitForRightTaskReady(canvasElement.ownerDocument.body);
    const right = within(rightRoot);

    await userEvent.click(await right.findByRole("button", { name: /^Tasks/ }));
    const breadcrumb1 = await right.findByTestId("right-task-breadcrumb");
    await expect(breadcrumb1).toHaveTextContent("Tasks");

    const peekChild = await right.findByRole("button", { name: /Open PAP-303 in the side panel/i }, { timeout: 10000 });
    await userEvent.click(peekChild);

    await waitFor(
      () => {
        expect(right.getAllByText("Add idempotency key migration for Stripe events").length).toBeGreaterThan(0);
      },
      { timeout: 15000 },
    );
    const breadcrumb2 = await right.findByTestId("right-task-breadcrumb");
    await expect(breadcrumb2).toHaveTextContent("PAP-302");
    await expect(breadcrumb2).toHaveTextContent("Tasks");
    await expect(breadcrumb2).toHaveTextContent("PAP-303");
    await expect(right.getByTestId("right-task-open-full").getAttribute("href")).toContain("/issues/PAP-303");

    const childPlanBtn = await right.findByRole("button", { name: "Plan" }, { timeout: 10000 });
    await userEvent.click(childPlanBtn);
    await expect(await right.findByText(/stripe_webhook_deliveries/i, {}, { timeout: 10000 })).toBeVisible();
    const breadcrumb3 = await right.findByTestId("right-task-breadcrumb");
    await expect(breadcrumb3).toHaveTextContent("Idempotency Key Migration Plan");
  },
};

export const PropertiesAndArtifactsDrillDown: Story = {
  parameters: {
    docs: {
      description: {
        story:
          "Inspect the right-panel task's Properties or Artifacts -> Attachment in place with breadcrumbs.",
      },
    },
  },
  play: async ({ canvasElement }) => {
    const { rightRoot } = await waitForRightTaskReady(canvasElement.ownerDocument.body);
    const right = within(rightRoot);

    await userEvent.click(await right.findByRole("button", { name: "Properties" }));
    await expect(await right.findByTestId("right-task-breadcrumb")).toHaveTextContent("Properties");
    await userEvent.click(within(right.getByTestId("right-task-breadcrumb")).getByRole("button", { name: "PAP-302" }));

    await userEvent.click(await right.findByRole("button", { name: "Artifacts" }));
    await expect(await right.findByTestId("right-task-breadcrumb")).toHaveTextContent("Artifacts");
    const specLink = await right.findByText("Architecture Spec: Retry Jitter", {}, { timeout: 10000 });
    await userEvent.click(specLink);
    await expect(await right.findByTestId("right-task-breadcrumb")).toHaveTextContent("Architecture Spec: Retry Jitter");
    await expect(await right.findByText(/synchronized retries amplify load spikes/i, {}, { timeout: 10000 })).toBeVisible();
  },
};

export const WorkspaceFilesDrillDown: Story = {
  parameters: {
    docs: {
      description: {
        story:
          "Opening Files from the right-panel task browses its workspace and opens stripe-retry.ts inside the panel with a breadcrumb, without modifying the center page URL.",
      },
    },
  },
  play: async ({ canvasElement }) => {
    const { rightRoot } = await waitForRightTaskReady(canvasElement.ownerDocument.body);
    const right = within(rightRoot);

    await userEvent.click(await right.findByRole("button", { name: "Files" }));
    await expect(await right.findByTestId("right-task-breadcrumb")).toHaveTextContent("Files");
    const fileRow = await right.findByText("stripe-retry.ts", {}, { timeout: 10000 });
    await userEvent.click(fileRow);
    await expect(await right.findByTestId("right-task-breadcrumb")).toHaveTextContent("stripe-retry.ts");
    await expect(await right.findByText(/computeStripeRetryDelayMs/i, {}, { timeout: 10000 })).toBeVisible();
  },
};

export const LegacyReaderComparison: Story = {
  parameters: {
    rightTask: { enabled: false },
    docs: {
      description: {
        story:
          "Direct comparison with Dotta's Right Task turned OFF: PAP-302 renders in the legacy read-only TaskPanelReader with no composer.",
      },
    },
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await expect(await page.findByText("Fix Stripe webhook retry backoff", {}, { timeout: 15000 })).toBeVisible();
    await expect(page.queryByTestId("right-task-topbar")).not.toBeInTheDocument();
  },
};

export const ExperimentalSettingsCard: Story = {
  parameters: {
    rightTask: { enabled: false, initialOpenTaskRef: null },
    docs: {
      description: {
        story: "The Settings -> Experimental toggle card for Dotta's Right Task.",
      },
    },
  },
  render: () => <RightTaskProductPage route="/PAP/instance/settings/experimental" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    const heading = await page.findByText("Dotta's Right Task", {}, { timeout: 15000 });
    heading.scrollIntoView({ block: "center" });
    const toggle = await page.findByRole("switch", { name: /Toggle Dotta's Right Task/i });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
  },
};

export const LightModeSideBySide: Story = {
  globals: { theme: "light" },
  parameters: {
    docs: {
      description: {
        story: "Light mode verification of center and right-panel task views with aligned composers.",
      },
    },
  },
  play: SideBySideAlignedComposers.play,
};
