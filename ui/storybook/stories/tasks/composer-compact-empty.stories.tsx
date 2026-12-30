import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { ChevronLeft, Ellipsis } from "lucide-react";
import type { Agent, IssueAttachment, IssueWorkMode, RunnerGoalCapability } from "@paperclipai/shared";
import { MobileBottomNav } from "@/components/MobileBottomNav";
import { CoordinatorPresentation } from "@/components/coordinator/CoordinatorPresentation";
import { TaskChatComposer } from "@/components/task-chat/TaskChatComposer";
import { TaskChatComposerDock } from "@/components/task-chat/TaskChatComposerDock";
import { saveDraft, clearDraft } from "@/lib/composer-draft";
import { composerAgentAppearance, composerAgents } from "../../prototypes/composer-model-picker/fixtures";

const modelAgents = new Map<string, Agent>(
  composerAgents.map((fixture) => [
    fixture.id,
    {
      id: fixture.id,
      companyId: "storybook",
      name: fixture.name,
      role: fixture.role,
      appearance: composerAgentAppearance(fixture.id),
      adapterType: fixture.adapterType,
      adapterConfig: {
        ...(fixture.defaultModel ? { model: fixture.defaultModel } : {}),
        ...(fixture.provider === "OpenRouter" ? { provider: "openrouter" } : {}),
        ...(fixture.engine ? { engine: fixture.engine } : {}),
      },
      defaultEnvironmentId: null,
    } as Agent,
  ]),
);

const assignees = composerAgents.map((agent) => ({
  id: `agent:${agent.id}`,
  label: agent.name,
  searchText: `${agent.name} ${agent.role} ${agent.harness}`,
}));

const goalCapability: RunnerGoalCapability = {
  availability: "available",
  verified: true,
  actions: ["set", "pause", "resume", "clear"],
  autonomousUpdates: true,
  persistentAcrossResume: true,
  maxObjectiveChars: 4_000,
  tokenBudgetControl: true,
  usageReporting: true,
};

interface CompactComposerStoryProps {
  mobile: boolean;
  initialDraft?: string;
  conversationMode?: boolean;
}

function CompactComposerStory({ mobile, initialDraft, conversationMode = false }: CompactComposerStoryProps) {
  const imageUrls = useRef<string[]>([]);
  const draftKey = initialDraft ? "storybook:compact-composer-draft" : undefined;

  if (draftKey && initialDraft) {
    saveDraft(draftKey, initialDraft);
  }

  useEffect(() => () => {
    imageUrls.current.forEach((url) => URL.revokeObjectURL(url));
    if (draftKey) clearDraft(draftKey);
  }, [draftKey]);

  const [workMode, setWorkMode] = useState<IssueWorkMode>("standard");
  const [assignee, setAssignee] = useState("agent:claude");
  const [sent, setSent] = useState<Array<{ body: string; assignee: string }>>([]);

  async function attachFile(file: File): Promise<IssueAttachment> {
    const contentPath = URL.createObjectURL(file);
    imageUrls.current.push(contentPath);
    return {
      id: crypto.randomUUID(),
      companyId: "storybook",
      issueId: "composer-compact-story",
      issueCommentId: null,
      assetId: crypto.randomUUID(),
      provider: "storybook",
      objectKey: file.name,
      contentType: file.type,
      byteSize: file.size,
      sha256: "storybook",
      originalFilename: file.name,
      createdByAgentId: null,
      createdByUserId: "storybook",
      createdAt: new Date(),
      updatedAt: new Date(),
      contentPath,
    };
  }

  const currentAgentName = assignees.find((item) => item.id === assignee)?.label ?? "Claude";

  const composer = (
    <CoordinatorPresentation.Provider value={true}>
      <TaskChatComposer
        onAdd={async (body, _reopen, reassignment) => {
          const nextAssignee = reassignment?.assigneeAgentId
            ? `agent:${reassignment.assigneeAgentId}`
            : assignee;
          if (nextAssignee !== assignee) setAssignee(nextAssignee);
          const label = assignees.find((item) => item.id === nextAssignee)?.label ?? currentAgentName;
          setSent((messages) => [...messages, { body, assignee: label }]);
        }}
        workMode={workMode}
        onWorkModeChange={conversationMode ? undefined : setWorkMode}
        onAttachImage={attachFile}
        conversationMode={conversationMode}
        enableReassign={!conversationMode}
        reassignOptions={assignees}
        agentMap={modelAgents}
        modelAgents={modelAgents}
        companyId="storybook"
        currentAssigneeValue={assignee}
        runnerGoalCapability={conversationMode ? null : goalCapability}
        onRunnerGoalCommand={conversationMode ? undefined : async (command) => {
          if (command.action === "create") {
            setSent((messages) => [...messages, { body: `/goal ${command.objective}`, assignee: currentAgentName }]);
          }
        }}
        mobile={mobile}
        compactWhenEmpty
        draftKey={draftKey}
      />
    </CoordinatorPresentation.Provider>
  );

  if (mobile) {
    return (
      <div className="flex min-h-dvh flex-col bg-background text-foreground">
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border/60 px-4 text-sm">
          <ChevronLeft className="size-4 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate font-medium">PAP-14949 · Compact task composer</span>
          <Ellipsis className="size-4 text-muted-foreground" aria-hidden />
        </header>
        <main
          className="flex flex-1 flex-col p-4 pb-(--tc-composer-visible-nav-offset)"
          style={{ "--tc-composer-bottom": "var(--tc-composer-visible-nav-offset)" } as CSSProperties}
        >
          <div className="flex flex-1 flex-col">
            <div className="space-y-4 text-sm">
              <div className="rounded-2xl bg-muted px-3.5 py-2.5">
                On the task page, the composer takes up a lot of vertical space when empty.
              </div>
              <div className="ml-8 rounded-2xl bg-(--liveness-blue) px-3.5 py-2.5 text-white">
                Now it collapses to a single line: plus, &ldquo;Send a message&rdquo;, and the agent avatar.
              </div>
              {sent.map((message, index) => (
                <div key={index} className="ml-8 rounded-2xl bg-(--liveness-blue) px-3.5 py-2.5 text-white">
                  <p>{message.body}</p>
                  <p className="mt-1 text-xs opacity-80">To {message.assignee}</p>
                </div>
              ))}
            </div>
            <div className="min-h-4 flex-1" />
            <TaskChatComposerDock mobile streamlined>
              {composer}
            </TaskChatComposerDock>
          </div>
        </main>
        <MobileBottomNav visible />
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-background p-4 text-foreground sm:p-8">
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col">
        <header className="border-b border-border pb-4">
          <h1 className="text-base font-semibold">PAP-14949 · Compact single-line empty composer</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Empty composers sit on one line (+, &ldquo;Send a message&rdquo;, agent avatar). Tap the text to animate into the full composer, or tap + or the agent directly.
          </p>
        </header>
        <div className="flex flex-1 flex-col justify-end gap-3 py-6">
          <div className="max-w-prose rounded-2xl bg-muted px-4 py-3 text-sm">
            Tap &ldquo;Send a message&rdquo; to expand into the full composer, or click outside / press Escape while empty to collapse back.
          </div>
          {sent.map((message, index) => (
            <div key={index} className="ml-auto max-w-prose rounded-2xl bg-(--liveness-blue) px-4 py-3 text-sm text-white">
              <p>{message.body}</p>
              <p className="mt-1 text-xs opacity-80">To {message.assignee}</p>
            </div>
          ))}
        </div>
        {composer}
      </div>
    </div>
  );
}

const meta = {
  id: "composer-compact-empty",
  title: "Tasks and conversations/Task creation and lifecycle/Composer/Compact single-line empty",
  component: CompactComposerStory,
  parameters: {
    layout: "fullscreen",
    options: { showPanel: false },
    docs: {
      description: {
        component:
          "The task page composer collapses to a single-line bar (+ button, 'Send a message' ghost text, and current agent avatar on the right) when empty. Tapping the text smoothly FLIP-animates into the full two-row composer; tapping + or the agent avatar opens their menus directly.",
      },
    },
    paperclip: {
      capabilities: ["tasks/discussion"],
      implementation: "production",
      boundary: "fixtures",
      notes: "Interactive production TaskChatComposer with compactWhenEmpty enabled on mobile and desktop task layouts.",
    },
  },
  args: { mobile: true },
} satisfies Meta<typeof CompactComposerStory>;

export default meta;
type Story = StoryObj<typeof meta>;

export const MobileCompactEmpty: Story = {
  name: "01 · Mobile compact empty",
  args: { mobile: true },
  globals: { viewport: { value: "mobile", isRotated: false } },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await expect(canvasElement.querySelector('[data-composer-compact="true"]')).toBeTruthy();
    await expect(page.getByTestId("task-chat-composer-add")).toBeVisible();
    await expect(page.getByTestId("task-chat-composer-assignee")).toBeVisible();
    await expect(page.queryByTestId("task-chat-composer-send")).not.toBeInTheDocument();
  },
};

export const MobileExpandedOnTap: Story = {
  name: "02 · Mobile expanded on tap",
  args: { mobile: true },
  globals: { viewport: { value: "mobile", isRotated: false } },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(page.getByTestId("task-chat-composer-input"));
    await waitFor(() => {
      expect(canvasElement.querySelector('[data-composer-compact="true"]')).toBeNull();
    });
    await expect(page.getByTestId("task-chat-composer-send")).toBeVisible();
    await expect(page.getByTestId("task-chat-composer-assignee-label")).toBeVisible();
  },
};

export const MobilePlusMenuFromCompact: Story = {
  name: "03 · Mobile plus menu from compact",
  args: { mobile: true },
  globals: { viewport: { value: "mobile", isRotated: false } },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(page.getByTestId("task-chat-composer-add"));
    await expect(page.getByTestId("task-chat-composer-add-menu")).toBeVisible();
    await expect(page.getByTestId("composer-add-plan")).toBeVisible();
  },
};

export const MobileAgentPickerFromCompact: Story = {
  name: "04 · Mobile agent picker from compact",
  args: { mobile: true },
  globals: { viewport: { value: "mobile", isRotated: false } },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(page.getByTestId("task-chat-composer-assignee"));
    await expect(page.getByTestId("composer-mobile-dialog")).toBeVisible();
    await expect(page.getByRole("listbox", { name: "Assignees" })).toBeVisible();
  },
};

export const DesktopCompactEmpty: Story = {
  name: "05 · Desktop compact empty",
  args: { mobile: false },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await expect(canvasElement.querySelector('[data-composer-compact="true"]')).toBeTruthy();
    await expect(page.getByTestId("task-chat-composer-add")).toBeVisible();
    await expect(page.getByTestId("task-chat-composer-assignee")).toBeVisible();
  },
};

export const WithTextAlreadyPresent: Story = {
  name: "06 · Expanded when draft has text",
  args: { mobile: true, initialDraft: "Check the animation timing on mobile" },
  globals: { viewport: { value: "mobile", isRotated: false } },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await waitFor(() => {
      expect(canvasElement.querySelector('[data-composer-compact="true"]')).toBeNull();
    });
    await expect(page.getByTestId("task-chat-composer-send")).toBeVisible();
  },
};

export const ChatMobileCompactEmpty: Story = {
  name: "07 · Chat mobile compact empty",
  args: { mobile: true, conversationMode: true },
  globals: { viewport: { value: "mobile", isRotated: false } },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await expect(canvasElement.querySelector('[data-composer-compact="true"]')).toBeTruthy();
    await expect(page.getByTestId("task-chat-composer-add")).toBeVisible();
    await expect(page.getByTestId("task-chat-composer-model")).toBeVisible();
    await expect(page.queryByTestId("task-chat-composer-send")).not.toBeInTheDocument();
  },
};

export const ChatDesktopCompactEmpty: Story = {
  name: "08 · Chat desktop compact empty",
  args: { mobile: false, conversationMode: true },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await expect(canvasElement.querySelector('[data-composer-compact="true"]')).toBeTruthy();
    await expect(page.getByTestId("task-chat-composer-add")).toBeVisible();
    await expect(page.getByTestId("task-chat-composer-model")).toBeVisible();
    await expect(page.queryByTestId("task-chat-composer-send")).not.toBeInTheDocument();
  },
};
