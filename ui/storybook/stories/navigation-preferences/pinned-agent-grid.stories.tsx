import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fireEvent, userEvent, waitFor, within } from "storybook/test";
import { appearanceForPalette, type Agent, type Issue } from "@paperclipai/shared";
import { CoordinatorSidebar } from "@/components/CoordinatorSidebar";
import { PluginLauncherProvider } from "@/plugins/launchers";
import { agentChatPinKey } from "@/components/AgentChatPin";
import { projectPinKey, taskPinKey } from "@/lib/navigation-pin-keys";
import { getRecentTasksStorageKey, recordRecentTask } from "@/lib/recent-tasks";
import { prepareFixtureApi } from "../../support/capability-gaps/api";
import { storybookIssues, storybookProjects } from "../../fixtures/paperclipData";

const COMPANY_ID = "company-storybook";
const USER_ID = "user-board";

const ROSTER_SPECS = [
  { id: "agent-codie", name: "Codie", title: "Staff Engineer", palette: "arctic-blue", status: "running" as const, unread: 3 },
  { id: "agent-mayer", name: "Mayer", title: "Chief of Staff", palette: "cherry-pop", status: "idle" as const, unread: 0, isUnread: true },
  { id: "agent-speko", name: "Speko", title: "Design Lead", palette: "tangerine-cobalt", status: "idle" as const, unread: 0 },
  { id: "agent-nova", name: "Nova", title: "Researcher", palette: "orchid-peach", status: "idle" as const, unread: 12 },
  { id: "agent-atlas", name: "Atlas", title: "Infra Ops", palette: "coral-mint", status: "paused" as const, unread: 0 },
  { id: "agent-quinn", name: "Quinn", title: "QA Lead", palette: "golden-hour", status: "error" as const, unread: 1 },
  { id: "agent-vera", name: "Vera", title: "Product PM", palette: "violet-ember", status: "idle" as const, unread: 0 },
  { id: "agent-finn", name: "Finn", title: "Frontend", palette: "solar-flare", status: "running" as const, unread: 0 },
  { id: "agent-iris", name: "Iris", title: "Data Analyst", palette: "lime-lagoon", status: "idle" as const, unread: 2 },
  { id: "agent-rex", name: "Rex", title: "Security", palette: "deep-tide", status: "idle" as const, unread: 0 },
  { id: "agent-lyra", name: "Lyra", title: "Docs Writer", palette: "flamingo-jade", status: "idle" as const, unread: 0 },
  { id: "agent-koda", name: "Koda", title: "Support", palette: "ultraviolet-tide", status: "idle" as const, unread: 0 },
  { id: "agent-sage", name: "Sage", title: "Release Ops", palette: "arctic-blue", status: "idle" as const, unread: 0 },
] as const;

const STORY_AGENTS: Agent[] = ROSTER_SPECS.map((spec, index) => ({
  id: spec.id,
  companyId: COMPANY_ID,
  name: spec.name,
  urlKey: spec.id,
  role: "engineer",
  title: spec.title,
  icon: null,
  status: spec.status,
  reportsTo: null,
  capabilities: null,
  adapterType: "claude_local",
  adapterConfig: {},
  runtimeConfig: {},
  budgetMonthlyCents: 0,
  spentMonthlyCents: 0,
  pauseReason: null,
  pausedAt: null,
  permissions: { canCreateAgents: false },
  lastHeartbeatAt: null,
  metadata: null,
  appearance: appearanceForPalette(spec.palette),
  createdAt: new Date(1_000 + index),
  updatedAt: new Date(1_000 + index),
}));

const STORY_CHATS: Issue[] = ROSTER_SPECS.map((spec, index) => ({
  ...storybookIssues[0]!,
  id: `00000000-0000-4000-8000-${String(200 + index).padStart(12, "0")}`,
  companyId: COMPANY_ID,
  identifier: `PAP-${200 + index}`,
  title: `Chat with ${spec.name}`,
  status: "in_progress",
  conversationAgentId: spec.id,
  isUnreadForMe: spec.unread > 0 || ("isUnread" in spec && Boolean(spec.isUnread)),
  unreadMessageCount: spec.unread,
  createdAt: new Date(Date.now() - (index + 1) * 60_000),
  updatedAt: new Date(Date.now() - (index + 1) * 60_000),
}));

const STORY_RECENT_TASKS: Issue[] = [
  {
    ...storybookIssues[0]!,
    id: "00000000-0000-4000-8000-000000000101",
    companyId: COMPANY_ID,
    identifier: "PAP-101",
    title: "Prototype pinned agent grid",
    status: "in_progress",
    conversationAgentId: null,
    isUnreadForMe: true,
    createdAt: new Date("2026-12-28T18:00:00Z"),
    updatedAt: new Date("2026-12-28T19:30:00Z"),
  },
  {
    ...storybookIssues[0]!,
    id: "00000000-0000-4000-8000-000000000102",
    companyId: COMPANY_ID,
    identifier: "PAP-102",
    title: "Audit sidebar keyboard navigation",
    status: "todo",
    conversationAgentId: null,
    isUnreadForMe: false,
    createdAt: new Date("2026-12-28T17:00:00Z"),
    updatedAt: new Date("2026-12-28T18:15:00Z"),
  },
  {
    ...storybookIssues[0]!,
    id: "00000000-0000-4000-8000-000000000103",
    companyId: COMPANY_ID,
    identifier: "PAP-103",
    title: "Ship December chat refresh",
    status: "done",
    conversationAgentId: null,
    isUnreadForMe: false,
    createdAt: new Date("2026-12-27T14:00:00Z"),
    updatedAt: new Date("2026-12-27T16:45:00Z"),
  },
];

const STORY_PROJECTS = storybookProjects.slice(0, 2).map((project) => ({ ...project, companyId: COMPANY_ID }));

type Args = {
  pinnedCount: number;
  /** Also pin two projects and a task below the built-in pages. */
  pinContent?: boolean;
};

function PinnedAgentGridSidebarFrame(_args: Args) {
  return (
    <div className="coordinator-workspace flex h-screen bg-background">
      <div className="h-screen w-64 shrink-0">
        <PluginLauncherProvider><CoordinatorSidebar /></PluginLauncherProvider>
      </div>
      <main className="flex flex-1 flex-col items-center justify-center p-8 text-center text-sm text-muted-foreground">
        <p className="font-medium text-foreground">Pinned agent grid (Experimental)</p>
        <p className="mt-1 max-w-sm">
          Click any agent tile above New task to open their chat, drag tiles to reorder, hover to unpin, or click + to pin more agents.
        </p>
      </main>
    </div>
  );
}

const meta = {
  id: "sidebar-pinned-agent-grid",
  title: "Oversight and operation/Navigation, profile, and announcements/Pinned agent grid (Experimental)",
  component: PinnedAgentGridSidebarFrame,
  args: { pinnedCount: 3 },
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/chats/agent-codie"],
    paperclip: {
      capabilities: ["navigation-preferences/preferences", "agent-chat/discovery"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production CoordinatorSidebar with the default pinned agent grid, backed by in-memory Storybook fixtures for agents, chats, and sidebar pins.",
    },
  },
  beforeEach: ({ args }) => {
    let currentPins: string[] = [
      ...STORY_AGENTS.slice(0, args.pinnedCount).map((agent) => agentChatPinKey(COMPANY_ID, agent.id)),
      "/routines",
      "/artifacts",
      ...(args.pinContent
        ? [...STORY_PROJECTS.map(projectPinKey), taskPinKey(COMPANY_ID, STORY_RECENT_TASKS[0]!.id)]
        : []),
    ];

    const savedRecentKey = getRecentTasksStorageKey(COMPANY_ID, USER_ID);
    const previousRecent = localStorage.getItem(savedRecentKey);
    localStorage.removeItem(savedRecentKey);
    STORY_RECENT_TASKS.forEach((task, index) => recordRecentTask(task, USER_ID, 500 - index));

    const fixture = prepareFixtureApi([
      { path: `/api/companies/${COMPANY_ID}/agents`, read: () => STORY_AGENTS },
      { path: `/api/companies/${COMPANY_ID}/chats`, read: () => STORY_CHATS },
      { path: `/api/companies/${COMPANY_ID}/projects`, read: () => STORY_PROJECTS },
      {
        path: `/api/companies/${COMPANY_ID}/issues/summaries`,
        read: ({ url }) => {
          const ids = new Set(url.searchParams.get("ids")?.split(",") ?? []);
          return STORY_RECENT_TASKS.filter((task) => ids.has(task.id)).map((task) => ({
            ...task,
            externalConversationState: null,
            isParticipantForMe: true,
            isArchivedForMe: false,
            subtaskCount: 0,
          }));
        },
      },
      { path: `/api/companies/${COMPANY_ID}/issues/chat-bootstrap`, read: () => ({ items: [] }) },
      {
        path: `/api/companies/${COMPANY_ID}/sidebar-preferences/me/pins`,
        read: ({ method, body }) => {
          if (method === "PUT") {
            const next = body.pins;
            if (Array.isArray(next)) currentPins = next.filter((v): v is string => typeof v === "string");
            return { pins: currentPins, updatedAt: new Date().toISOString() };
          }
          return { pins: currentPins, updatedAt: "2026-12-28T20:00:00Z" };
        },
      },
    ]);

    return () => {
      fixture.cleanup();
      if (previousRecent === null) localStorage.removeItem(savedRecentKey);
      else localStorage.setItem(savedRecentKey, previousRecent);
    };
  },
} satisfies Meta<typeof PinnedAgentGridSidebarFrame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ThreePinnedDark: Story = {
  name: "01 · 3 pinned + unread · Dark",
  args: { pinnedCount: 3 },
  globals: { theme: "dark" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const grid = await canvas.findByRole("region", { name: "Pinned agents" });
    await expect(within(grid).getByRole("link", { name: /Codie/ })).toHaveAttribute("aria-current", "page");
    await expect(within(grid).getByLabelText("3 unread messages from Codie")).toBeVisible();
    await expect(within(grid).getByLabelText("3 unread messages from Codie")).toHaveTextContent("");
    await expect(within(grid).getByLabelText("Unread messages from Mayer")).toBeVisible();
    // Nova, Quinn, and Iris auto-surface because they have unread messages (6 total = 2 full rows).
    await expect(within(grid).getByRole("link", { name: /Nova/ })).toBeVisible();
    await expect(within(grid).queryByRole("button", { name: "Pin agent" })).toBeNull();
  },
};

export const ThreePinnedLight: Story = {
  name: "02 · 3 pinned + unread · Light",
  args: { pinnedCount: 3 },
  globals: { theme: "light" },
};

export const SixPinnedMultiRow: Story = {
  name: "03 · 6 pinned · Multi-row",
  args: { pinnedCount: 6 },
  globals: { theme: "dark" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const grid = await canvas.findByRole("region", { name: "Pinned agents" });
    // 6 pinned + Iris (auto-surfaced with 2 unread messages).
    await expect(within(grid).getAllByRole("link")).toHaveLength(7);
  },
};

export const TenPinnedScrollable: Story = {
  name: "04 · 10 pinned · Scrollable",
  args: { pinnedCount: 10 },
  globals: { theme: "dark" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const grid = await canvas.findByRole("region", { name: "Pinned agents" });
    await expect(within(grid).getAllByRole("link")).toHaveLength(10);
  },
};

export const PinAgentFlyoutOpen: Story = {
  name: "05 · Pin agent picker open",
  args: { pinnedCount: 4 },
  globals: { theme: "dark" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const page = within(canvasElement.ownerDocument.body);
    const grid = await canvas.findByRole("region", { name: "Pinned agents" });
    await userEvent.hover(grid);
    const addButton = await within(grid).findByRole("button", { name: "Pin agent" });
    await userEvent.click(addButton);
    await expect(await page.findByPlaceholderText("Filter agents…")).toBeVisible();
  },
};

export const DefaultPrimaryAndUnread: Story = {
  name: "06 · Zero pins · Primary + unread",
  args: { pinnedCount: 0 },
  globals: { theme: "dark" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const grid = await canvas.findByRole("region", { name: "Pinned agents" });
    // Unread agents (Codie, Mayer, Nova, Quinn, Iris = 5 tiles, leaving spot 3 for Add).
    await expect(within(grid).getByRole("link", { name: /Codie/ })).toBeVisible();
    await expect(within(grid).getByRole("link", { name: /Nova/ })).toBeVisible();
    await userEvent.hover(grid);
    await expect(within(grid).getByRole("button", { name: "Pin agent" })).toBeVisible();
  },
};

async function holdCommandKey(canvasElement: HTMLElement) {
  const canvas = within(canvasElement);
  const grid = await canvas.findByRole("region", { name: "Pinned agents" });
  await within(grid).findByRole("link", { name: /Codie/ });
  // The shortcut exists on macOS only.
  if (!/mac/i.test(navigator.platform)) return;
  await fireEvent.keyDown(canvasElement.ownerDocument.body, { key: "Meta", metaKey: true });
  // Six agents (three pinned, three unread), two projects and a task; Routines and Library get no number.
  await waitFor(() =>
    expect(
      Array.from(canvasElement.querySelectorAll('[data-slot="sidebar-shortcut-hint"]')).map((hint) => hint.textContent),
    ).toEqual(["⌘1", "⌘2", "⌘3", "⌘4", "⌘5", "⌘6", "⌘7", "⌘8", "⌘9"]),
  );
  // The pinned task is unread: its number covers the dot, in line with the project rows above.
  const rowHints = Array.from(
    canvasElement.querySelectorAll('.design-sidebar-pinned-row [data-slot="sidebar-shortcut-hint"]'),
  );
  await expect(canvasElement.querySelector('.design-sidebar-pinned-row [aria-label="Unread"]')).toContainElement(
    rowHints.at(-1) as HTMLElement,
  );
  await expect(new Set(rowHints.map((hint) => Math.round(hint.getBoundingClientRect().right))).size).toBe(1);
}

export const CommandHeldDark: Story = {
  name: "07 · Cmd held · Number hints · Dark (macOS)",
  args: { pinnedCount: 3, pinContent: true },
  globals: { theme: "dark" },
  play: ({ canvasElement }) => holdCommandKey(canvasElement),
};

export const CommandHeldLight: Story = {
  name: "08 · Cmd held · Number hints · Light (macOS)",
  args: { pinnedCount: 3, pinContent: true },
  globals: { theme: "light" },
  play: ({ canvasElement }) => holdCommandKey(canvasElement),
};
