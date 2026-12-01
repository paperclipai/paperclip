import { useEffect } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { QuickAddComposer, QuickAddCustomize, QuickAddDialog } from "@/components/quick-add/QuickAdd";
import { NotificationsBell } from "@/components/NotificationsBell";
import { useDialogActions, type QuickAddOptions } from "@/context/DialogContext";
import { DEFAULT_QUICK_ADD_PREFS, type QuickAddPrefs } from "@/lib/quick-add-prefs";
import { clearNotifications, recordNotification } from "@/lib/notifications";

const agents = [
  { id: "agent-claude", name: "Claude Code" },
  { id: "agent-codex", name: "Codex" },
];
const projects = [
  { id: "project-widgets", name: "widgets" },
  { id: "project-billing", name: "billing-service" },
];
const labels = [
  { id: "label-bug", name: "bug" },
  { id: "label-frontend", name: "frontend" },
];

function Composer({ prefs = DEFAULT_QUICK_ADD_PREFS, compact = false, customize = false }: { prefs?: QuickAddPrefs; compact?: boolean; customize?: boolean }) {
  return (
    <div className="mx-auto w-full max-w-(--sz-680px) pt-16">
      <QuickAddComposer
        agents={agents}
        projects={projects}
        labels={labels}
        defaultProjectId="project-widgets"
        compact={compact}
        prefs={prefs}
        onSubmit={async () => true}
        onClose={() => undefined}
        onRamble={() => undefined}
        onOpenFullForm={() => undefined}
        onCustomize={() => undefined}
      />
      {customize ? <QuickAddCustomize prefs={prefs} onDone={() => undefined} /> : null}
    </div>
  );
}

function OpenQuickAdd(options: QuickAddOptions) {
  const { openQuickAdd } = useDialogActions();
  useEffect(() => {
    openQuickAdd(options);
    // Open once, as a keypress would.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <QuickAddDialog />;
}

const meta = {
  id: "navigation-quick-add",
  title: "Oversight and operation/Navigation, profile, and announcements/Quick add",
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["navigation-preferences/navigation"],
      implementation: "production",
      boundary: "fixtures",
      notes: "Quick add from the Titan prototype: Q (or N, C) and ⌥Space open it, ⇧Q and ⌥⇧R open Ramble. Shorthand p1, #project, +agent and @label; Customize picks the row's chips.",
    },
  },
  decorators: [(Story) => <div className="min-h-dvh bg-background px-4"><Story /></div>],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {
  name: "Empty (the button is Ramble)",
  render: () => <Composer />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByTestId("quick-add-primary")).toHaveAccessibleName("Ramble");
  },
};

export const Shorthand: Story = {
  name: "Typing shorthand",
  render: () => <Composer prefs={{ shown: ["Assignee", "Priority"], labels: true, desc: true }} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByTestId("quick-add-name"), "Fix the flaky retry test p1 #billing +codex @bug @nope");
    await expect(canvas.getByTestId("quick-add-primary")).toHaveAccessibleName("Add task");
    await expect(canvas.getByTestId("quick-add-chip-assignee")).toHaveTextContent("Codex");
  },
};

export const Anywhere: Story = {
  name: "From anywhere (⌥Space)",
  render: () => <Composer compact />,
};

export const Customize: Story = {
  name: "Customize quick add",
  render: () => <Composer prefs={{ shown: ["Priority"], labels: false, desc: false }} customize />,
};

export const Dialog: Story = {
  name: "Dialog over a page",
  render: () => <OpenQuickAdd mode="type" />,
};

export const DialogAnywhere: Story = {
  name: "Dialog from anywhere",
  render: () => <OpenQuickAdd mode="type" anywhere />,
};

export const Ramble: Story = {
  name: "Quick Ramble (⌥⇧R)",
  render: () => <OpenQuickAdd mode="ramble" anywhere />,
};

function SeededBell() {
  useEffect(() => {
    const company = "company-storybook";
    clearNotifications(company);
    recordNotification(company, "task_updated", { title: "Codex moved PAP-71 · Fix the flaky retry test to Done", tone: "success" }, { read: true });
    recordNotification(company, "comment", { title: "Dana commented on PAP-57", body: "Can we ship the installer behind a flag?" });
    recordNotification(company, "run_failed", { title: "PAP-61 failed twice", body: "Typecheck failed after the dashboard change.", tone: "error" });
    recordNotification(company, "task_created", { title: "Claude Code created PAP-58 · Stop an individual run" });
  }, []);
  return (
    <div className="flex h-dvh items-end p-3">
      <NotificationsBell placement="beside" className="size-10" />
    </div>
  );
}

export const Bell: Story = {
  name: "Notifications bell in the rail",
  render: () => <SeededBell />,
  play: async () => {
    const body = within(document.body);
    await userEvent.click(await body.findByRole("button", { name: /Notifications/ }));
    await expect(await body.findByText("Anything that needs a decision is in your Inbox")).toBeInTheDocument();
  },
};
