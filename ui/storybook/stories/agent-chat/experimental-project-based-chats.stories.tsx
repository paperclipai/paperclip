import { expect, within } from "storybook/test";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { appearanceForPalette } from "@paperclipai/shared";
import { ExperimentalProjectBasedChatsSetting } from "@/components/ExperimentalProjectBasedChatsSetting";
import { CoordinatorProjectTasksPanel } from "@/components/coordinator/CoordinatorConversationTasksPanel";
import { CoordinatorPresentation } from "@/components/coordinator/CoordinatorPresentation";
import { TaskPanelPeekContext } from "@/context/TaskPanelPeekContext";
import { prepareFixtureApi } from "../../support/capability-gaps/api";

function ProjectBasedChatsSurface() {
  return (
    <CoordinatorPresentation.Provider value>
      <div className="coordinator-workspace min-h-dvh bg-background p-6 text-foreground">
        <div className="mx-auto max-w-2xl space-y-6">
          <ExperimentalProjectBasedChatsSetting />
          <div className="rounded-xl border border-border bg-card p-4">
            <TaskPanelPeekContext.Provider
              value={{
                opensOnClick: true,
                open: () => {},
                isOpen: () => false,
                currentTaskRefs: [],
              }}
            >
              <CoordinatorProjectTasksPanel companyId="company-story" projectId="project-story" />
            </TaskPanelPeekContext.Provider>
          </div>
        </div>
      </div>
    </CoordinatorPresentation.Provider>
  );
}

const meta = {
  id: "agent-chat-experimental-project-based-chats",
  title: "Tasks and conversations/Agent conversations and project handoff/Experimental project-based chats",
  component: ProjectBasedChatsSurface,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Production ExperimentalProjectBasedChatsSetting toggle and CoordinatorProjectTasksPanel with assigned agent indicators on right-rail task items.",
      },
    },
    paperclip: {
      capabilities: ["agent-chat/discovery", "agent-chat/history"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Renders production ExperimentalProjectBasedChatsSetting and CoordinatorProjectTasksPanel backed by fixture API responses.",
    },
  },
  beforeEach: () =>
    prepareFixtureApi([
      {
        path: "/api/workspace-preferences/me",
        read: () => ({
          userId: "user-board",
          coordinatorWorkspaceEnabled: true,
          updatedAt: new Date().toISOString(),
        }),
      },
      {
        path: /\/api\/companies\/[^/]+\/agents$/,
        read: () => [
          {
            id: "agent-mayer",
            companyId: "company-story",
            name: "Mayer",
            urlKey: "mayer",
            role: "general",
            title: "Chief of Staff",
            status: "idle",
            adapterType: "process",
            adapterConfig: {},
            runtimeConfig: {},
            appearance: appearanceForPalette("bubblegum-sky"),
          },
          {
            id: "agent-codie",
            companyId: "company-story",
            name: "Codie",
            urlKey: "codie",
            role: "engineer",
            title: "Staff Engineer",
            status: "idle",
            adapterType: "process",
            adapterConfig: {},
            runtimeConfig: {},
            appearance: appearanceForPalette("coral-mint"),
          },
        ],
      },
      {
        path: /\/api\/projects\/[^/]+\/chat-tasks/,
        read: () => ({
          items: [
            {
              id: "story-task-1",
              issueId: "story-task-1",
              identifier: "PAP-101",
              title: "Wire project-based chats toggle and top header picker",
              status: "in_progress",
              assigneeAgentId: "agent-codie",
              group: "working",
              groupReason: "Working",
              createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
              updatedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
            },
            {
              id: "story-task-2",
              issueId: "story-task-2",
              identifier: "PAP-102",
              title: "Review per-project sidebar persistence",
              status: "in_review",
              assigneeAgentId: "agent-mayer",
              group: "waiting_on_you",
              groupReason: "Needs approval",
              createdAt: new Date(Date.now() - 120 * 60_000).toISOString(),
              updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
            },
          ],
          nextCursor: null,
        }),
      },
    ]).cleanup,
} satisfies Meta<typeof ProjectBasedChatsSurface>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DefaultDark: Story = {
  name: "01 · Settings toggle & project tasks rail (Dark)",
  globals: { theme: "dark" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("switch", { name: "Project-based chats" }),
    ).toBeVisible();
    await expect(
      await canvas.findByText("Wire project-based chats toggle and top header picker"),
    ).toBeVisible();
    await expect(await canvas.findByText("Codie")).toBeVisible();
    await expect(canvas.queryByText("PAP-101")).toBeNull();
  },
};

export const DefaultLight: Story = {
  name: "02 · Settings toggle & project tasks rail (Light)",
  globals: { theme: "light" },
};
