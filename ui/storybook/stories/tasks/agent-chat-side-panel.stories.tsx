import { useEffect } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { CompanyArtifact, ConversationTaskHandoff, Issue, IssueDocument } from "@paperclipai/shared";
import { PropertiesPanel } from "@/components/PropertiesPanel";
import { TaskSidePanel } from "@/components/task-side-panel";
import { usePanel } from "@/context/PanelContext";
import { storybookIssues } from "../../fixtures/paperclipData";

const AGENT_ID = "agent-codex";
const CHAT_ID = "issue-agent-chat-storybook";
const now = Date.now();
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

const chatIssue: Issue = {
  ...storybookIssues[0]!,
  id: CHAT_ID,
  identifier: "PAP-1600",
  title: "Chat with CodexCoder",
  conversationAgentId: AGENT_ID,
  parentId: null,
};

const handoffs: ConversationTaskHandoff[] = [
  { title: "Roll out the Veto Paperclip connector to the pilot workspace", status: "in_progress", minutes: 4 },
  { title: "Write the rollout checklist for support", status: "in_review", minutes: 38 },
  { title: "Confirm budget override policy with finance", status: "blocked", minutes: 95 },
  { title: "Add hard-stop incident summary to the board view", status: "todo", minutes: 180 },
  { title: "Fix the agent chat side panel layout", status: "done", minutes: 60 * 26 },
  { title: "Draft the onboarding email for new agents", status: "done", minutes: 60 * 50 },
].map((task, index) => ({
  id: `handoff-${index}`,
  issueId: `issue-handoff-${index}`,
  identifier: `PAP-${1610 + index}`,
  title: task.title,
  status: task.status as ConversationTaskHandoff["status"],
  createdAt: ago(task.minutes),
  sourceRunId: null,
  suggestionInteractionId: null,
}));

function doc(key: string, title: string, revision: number, minutes: number): IssueDocument {
  return {
    id: `doc-${key}`,
    companyId: "company-storybook",
    issueId: CHAT_ID,
    key,
    title,
    format: "markdown",
    latestRevisionId: `rev-${key}`,
    latestRevisionNumber: revision,
    createdByAgentId: AGENT_ID,
    createdByUserId: null,
    updatedByAgentId: AGENT_ID,
    updatedByUserId: null,
    lockedAt: null,
    lockedByAgentId: null,
    lockedByUserId: null,
    createdAt: new Date(ago(minutes + 30)),
    updatedAt: new Date(ago(minutes)),
    body: `# ${title}\n\n| Step | Owner | Status |\n| --- | --- | --- |\n| Pilot workspace | CodexCoder | In progress |\n| Support checklist | QA | Review |\n`,
  };
}

const documents: IssueDocument[] = [
  doc("veto-paperclip-rollout", "Veto Paperclip rollout", 3, 12),
  doc("support-checklist", "Support checklist", 1, 140),
];

function artifact(id: string, title: string, mediaKind: CompanyArtifact["mediaKind"], minutes: number, issue: string): CompanyArtifact {
  return {
    id,
    source: mediaKind === "document" ? "document" : "attachment",
    mediaKind,
    title,
    previewText: null,
    contentType: null,
    contentPath: null,
    openPath: null,
    downloadPath: null,
    issue: { id: `issue-${issue}`, identifier: issue, title },
    project: null,
    createdByAgent: { id: AGENT_ID, name: "CodexCoder" },
    updatedAt: ago(minutes),
    href: `/issues/${issue}`,
  };
}

const artifacts: CompanyArtifact[] = [
  artifact("a1", "Veto Paperclip rollout", "document", 12, "PAP-1600"),
  artifact("a2", "side-panel-after.png", "image", 50, "PAP-1614"),
  artifact("a3", "Support checklist", "document", 140, "PAP-1611"),
  artifact("a4", "budget-hard-stop.mp4", "video", 60 * 30, "PAP-1528"),
  artifact("a5", "connector-config.json", "text", 60 * 72, "PAP-1610"),
  artifact("a6", "Onboarding email draft", "document", 60 * 24 * 9, "PAP-1615"),
];

const agentDetail = {
  id: AGENT_ID,
  companyId: "company-storybook",
  name: "CodexCoder",
  urlKey: "codexcoder",
  role: "engineer",
  title: "Product lead",
  icon: null,
  status: "idle",
  reportsTo: "agent-ceo",
  capabilities: "Turns what you say into bets, specs and issues, and checks that what ships matches the spec.",
  adapterType: "codex_local",
  adapterConfig: { model: "gpt-5.5" },
  runtimeConfig: {},
  budgetMonthlyCents: 20_000,
  spentMonthlyCents: 6_240,
  pauseReason: null,
  pausedAt: null,
  permissions: {},
  lastHeartbeatAt: ago(3),
  metadata: null,
  createdAt: ago(60 * 24 * 30),
  updatedAt: ago(3),
  chainOfCommand: [{ id: "agent-ceo", name: "CEO", role: "ceo", title: "Chief executive" }],
  access: {},
};

type FetchWindow = Window & { __agentChatPanelFetch?: boolean };
if (typeof window !== "undefined" && !(window as FetchWindow).__agentChatPanelFetch) {
  (window as FetchWindow).__agentChatPanelFetch = true;
  const previous = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, window.location.origin);
    if (url.pathname === `/api/issues/${CHAT_ID}/chat-handoffs`) {
      return Response.json({ items: handoffs, nextCursor: null });
    }
    if (url.pathname === `/api/issues/${CHAT_ID}/documents`) {
      return Response.json(documents);
    }
    if (url.pathname.startsWith(`/api/issues/${CHAT_ID}/documents/`)) {
      const key = decodeURIComponent(url.pathname.split("/").pop() ?? "");
      const found = documents.find((candidate) => candidate.key === key);
      return found ? Response.json(found) : new Response(null, { status: 404 });
    }
    if (url.pathname === "/api/companies/company-storybook/artifacts") {
      return Response.json({ artifacts, nextCursor: null });
    }
    if (url.pathname === `/api/agents/${AGENT_ID}`) {
      return Response.json(agentDetail);
    }
    return previous(input, init);
  };
}

const noUpdate = () => {};

function AgentChatShell({ storageScope }: { storageScope: string }) {
  const { openPanel, closePanel, panelVisible, setPanelVisible } = usePanel();
  // The panel provider can reset visibility once its workspace settings load,
  // so keep asking for the panel until it is showing.
  useEffect(() => {
    if (!panelVisible) setPanelVisible(true);
  }, [panelVisible, setPanelVisible]);
  useEffect(() => {
    openPanel(
      <TaskSidePanel issue={chatIssue} accountScope={storageScope} fileTabsEnabled={false} onUpdate={noUpdate} />,
      { contentMode: "full-bleed" },
    );
    return () => closePanel();
  }, [openPanel, closePanel, storageScope]);

  return (
    <div className="flex h-dvh bg-background text-foreground">
      <main className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-12 items-center border-b border-border px-5 text-sm font-medium">Chat with CodexCoder</div>
        <div className="flex-1 space-y-4 p-6 text-sm text-muted-foreground">
          <p>I've rolled the connector out to the pilot workspace and written up the steps.</p>
          <p>The support checklist is waiting for your review.</p>
        </div>
      </main>
      <PropertiesPanel />
    </div>
  );
}

const meta = {
  id: "tasks-agent-chat-side-panel",
  title: "Tasks and conversations/Task creation and lifecycle/Agent chat side panel",
  component: AgentChatShell,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["tasks/properties", "tasks/discussion"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Production PropertiesPanel and TaskSidePanel beside an agent chat. Tasks, documents and artifacts are fixtures served through a story-level fetch stub.",
    },
  },
  args: { storageScope: "storybook-agent-chat" },
} satisfies Meta<typeof AgentChatShell>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

/** The About view: who the agent is, above the chat's own details. */
export const About: Story = {
  args: { storageScope: "storybook-agent-chat-about" },
  play: async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "3" }));
  },
};
