// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatArtifactsPanelProps } from "@/components/chat/ChatArtifactsPanel";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/context/ThemeContext";
import {
  taskPanelAgentTasksTab,
  taskPanelArtifactsTab,
  taskPanelDocumentTab,
  writeTaskSidePanelState,
} from "@/lib/task-side-panel-state";
import type { TaskPluginPanel } from "@/hooks/useTaskPluginPanels";
import { TaskSidePanel, type TaskSidePanelProps } from "./TaskSidePanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    ...actual,
    Link: ({
      to,
      children,
      disableIssueQuicklook: _quicklook,
      issuePrefetch: _prefetch,
      state: _state,
      ...props
    }: ComponentProps<"a"> & {
      to: string;
      children?: ReactNode;
      disableIssueQuicklook?: boolean;
      issuePrefetch?: unknown;
      state?: unknown;
    }) => (
      <a href={to} {...props}>
        {children}
      </a>
    ),
  };
});

vi.mock("@/plugins/slots", () => ({ PluginSlotMount: () => null }));
vi.mock("@/context/CompanyContext", async (importActual) => ({
  ...(await importActual<typeof import("@/context/CompanyContext")>()),
  useOptionalCompany: () => ({ selectedCompanyId: "company-1" }),
}));

const featureFlags = vi.hoisted(() => ({ agentChat: true, coordinator: false }));
vi.mock("@/hooks/useAgentChatEnabled", () => ({
  useAgentChatEnabled: () => ({ enabled: featureFlags.agentChat }),
}));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: featureFlags.coordinator }),
}));
vi.mock("@/hooks/useTaskBrowsers", () => ({ useTaskBrowsers: () => ({ data: [] }) }));
vi.mock("@/hooks/useIssueDocuments", () => ({
  useIssueDocuments: () => ({
    data: [
      {
        id: "doc-1",
        key: "bugbot-report",
        title: "Bugbot Report",
        latestRevisionNumber: 1,
        updatedAt: "2026-12-01T10:00:00Z",
      },
      {
        id: "doc-2",
        key: "viral-you-could-do",
        title: "Viral You Could Do",
        latestRevisionNumber: 1,
        updatedAt: "2026-12-02T10:00:00Z",
      },
    ],
  }),
}));
vi.mock("@/hooks/useIssuePlanDocument", () => ({ useIssuePlanDocument: () => ({ data: null }) }));
vi.mock("@/components/IssueProperties", () => ({
  IssueProperties: () => <div data-testid="properties-panel" />,
}));
vi.mock("@/components/chat/AgentWorkPanels", () => ({
  AgentTasksPanel: () => <div data-testid="agent-tasks-panel" />,
}));
vi.mock("@/components/chat/ChatArtifactsPanel", () => ({
  ChatArtifactsPanel: ({ companyId, agentId, conversationIssue }: ChatArtifactsPanelProps) => (
    <div
      data-testid="chat-artifacts-panel"
      data-company-id={companyId}
      data-agent-id={agentId}
      data-issue-id={conversationIssue?.id}
    />
  ),
}));
vi.mock("@/components/issue-properties/IssuePropertiesArtifactsTab", () => ({
  IssuePropertiesArtifactsTab: () => <div data-testid="issue-artifacts-panel" />,
  TaskGeneralDocuments: () => <div data-testid="conversation-documents-panel" />,
}));
vi.mock("@/components/coordinator/CoordinatorConversationTasksPanel", () => ({
  CoordinatorConversationTasksPanel: () => <div data-testid="coord-tasks-panel" />,
}));
vi.mock("./TaskDocumentPanel", () => ({
  TaskDocumentPanel: ({ documentKey }: { documentKey: string }) => (
    <div data-testid="task-document-panel">Document:{documentKey}</div>
  ),
  TaskDocumentSourceLink: () => null,
}));
vi.mock("./RightTaskPanel", () => ({
  RightTaskPanel: ({ taskRef }: { taskRef: string }) => (
    <div data-testid="right-task-panel">RightTaskPanel:{taskRef}</div>
  ),
}));
vi.mock("./TaskAttachmentPanel", () => ({
  TaskAttachmentPanel: ({ attachmentId }: { attachmentId: string }) => (
    <div data-testid="task-attachment-panel">Attachment:{attachmentId}</div>
  ),
}));

const CHAT_ISSUE: Issue = {
  id: "chat-issue-1",
  companyId: "company-1",
  identifier: "PAP-9001",
  title: "Chat with Mayer",
  status: "in_progress",
  priority: "medium",
  conversationAgentId: "agent-mayer",
} as Issue;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let latestLocation = { pathname: "", search: "", hash: "" };
let latestNavigate: ReturnType<typeof useNavigate>;

function LocationProbe() {
  const loc = useLocation();
  latestNavigate = useNavigate();
  latestLocation = { pathname: loc.pathname, search: loc.search, hash: loc.hash };
  return null;
}

async function flush() {
  for (let pass = 0; pass < 3; pass += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderPanel(initialEntries: string[], props: Partial<TaskSidePanelProps> = {}) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={initialEntries}>
              <LocationProbe />
              <Routes>
                <Route
                  path="*"
                  element={
                    <TaskSidePanel
                      issue={CHAT_ISSUE}
                      accountScope="account-1"
                      fileTabsEnabled={false}
                      streamlinedTabs
                      syncTabToUrl
                      onUpdate={() => undefined}
                      {...props}
                    />
                  }
                />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </ThemeProvider>
      </QueryClientProvider>,
    );
  });
  await flush();
}

function getTabs() {
  return [...container.querySelectorAll('[role="tab"]')].map(
    (tab) => `${tab.textContent}${tab.getAttribute("aria-selected") === "true" ? "*" : ""}`,
  );
}

function seedTabs(tabs = [taskPanelAgentTasksTab(), taskPanelArtifactsTab()]) {
  writeTaskSidePanelState("account-1", CHAT_ISSUE.companyId, CHAT_ISSUE.id, {
    state: { tabs, activeTabId: tabs[0]?.id ?? null },
    launcherOpen: false,
    userInteracted: true,
    autoPlanHandled: true,
    updatedAt: Date.now(),
  });
}

describe("TaskSidePanel chat tab URL deep-linking", () => {
  beforeEach(() => {
    window.localStorage.clear();
    featureFlags.agentChat = true;
    featureFlags.coordinator = false;
    latestLocation = { pathname: "", search: "", hash: "" };
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Element.prototype.scrollTo = () => undefined;
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("updates the URL when clicking tabs and supports browser back/forward navigation", async () => {
    seedTabs([
      taskPanelAgentTasksTab(),
      taskPanelArtifactsTab(),
      taskPanelDocumentTab("bugbot-report", "Bugbot Report"),
    ]);
    await renderPanel(["/PAP/chats/mayer"]);

    expect(getTabs()).toEqual(["Tasks*", "Artifacts", "Bugbot Report"]);
    expect(latestLocation.search).toBe("");

    // Click Artifacts -> URL updates to ?tab=artifacts
    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find((tab) => tab.textContent === "Artifacts")!
        .click();
    });
    await flush();
    expect(getTabs()).toEqual(["Tasks", "Artifacts*", "Bugbot Report"]);
    expect(latestLocation.search).toBe("?tab=artifacts");

    // Click Bugbot Report -> URL updates to ?tab=document%3Abugbot-report
    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find((tab) => tab.textContent === "Bugbot Report")!
        .click();
    });
    await flush();
    expect(getTabs()).toEqual(["Tasks", "Artifacts", "Bugbot Report*"]);
    expect(new URLSearchParams(latestLocation.search).get("tab")).toBe("document:bugbot-report");

    // Browser Back -> Artifacts
    await act(async () => {
      latestNavigate(-1);
    });
    await flush();
    expect(latestLocation.search).toBe("?tab=artifacts");
    expect(getTabs()).toEqual(["Tasks", "Artifacts*", "Bugbot Report"]);

    // Browser Back again -> original /PAP/chats/mayer (Tasks)
    await act(async () => {
      latestNavigate(-1);
    });
    await flush();
    expect(latestLocation.search).toBe("");
    expect(getTabs()).toEqual(["Tasks*", "Artifacts", "Bugbot Report"]);

    // Browser Forward -> Artifacts
    await act(async () => {
      latestNavigate(1);
    });
    await flush();
    expect(latestLocation.search).toBe("?tab=artifacts");
    expect(getTabs()).toEqual(["Tasks", "Artifacts*", "Bugbot Report"]);
  });

  it("hydrates and activates Artifacts on direct navigation even when not in local state", async () => {
    // Only Tasks is saved in localStorage
    seedTabs([taskPanelAgentTasksTab()]);
    await renderPanel(["/PAP/chats/mayer?tab=artifacts"]);

    expect(getTabs()).toEqual(["Tasks", "Artifacts*"]);
    const panel = container.querySelector<HTMLElement>('[data-testid="chat-artifacts-panel"]');
    expect(panel?.dataset).toMatchObject({
      companyId: CHAT_ISSUE.companyId,
      agentId: CHAT_ISSUE.conversationAgentId,
      issueId: CHAT_ISSUE.id,
    });
  });

  it("hydrates and activates a dynamic document tab on direct navigation", async () => {
    // Fresh load with empty localStorage
    await renderPanel(["/PAP/chats/mayer?tab=document:bugbot-report"]);

    expect(getTabs()).toEqual(["Tasks", "Bugbot Report*"]);
    expect(container.querySelector('[data-testid="task-document-panel"]')?.textContent).toBe(
      "Document:bugbot-report",
    );
  });

  it("hydrates a task tab on direct navigation in both standard and coordinator chat", async () => {
    await renderPanel(["/PAP/chats/mayer?tab=task:PAP-123"]);
    expect(getTabs()).toEqual(["Tasks", "PAP-123*"]);
    expect(container.querySelector('[data-testid="right-task-panel"]')?.textContent).toBe(
      "RightTaskPanel:PAP-123",
    );

    // Remount in coordinator chat mode
    await act(async () => root.unmount());
    root = createRoot(container);
    window.localStorage.clear();
    featureFlags.coordinator = true;
    await renderPanel(["/PAP/chats/mayer?tab=task:PAP-456"]);
    expect(getTabs()).toEqual(["Tasks*"]);
    expect(container.querySelector('[data-testid="right-task-panel"]')?.textContent).toBe(
      "RightTaskPanel:PAP-456",
    );
  });

  it("gracefully falls back to the default tab when ?tab= is invalid on initial load and subsequent navigation", async () => {
    await renderPanel(["/PAP/chats/mayer?tab=not-a-real-tab"]);
    expect(getTabs()).toEqual(["Tasks*"]);
    expect(container.querySelector('[data-testid="agent-tasks-panel"]')).not.toBeNull();

    // Navigate to a valid document tab, then navigate to an invalid ?tab=
    await act(async () => {
      latestNavigate("/PAP/chats/mayer?tab=document:bugbot-report");
    });
    await flush();
    expect(getTabs()).toEqual(["Tasks", "Bugbot Report*"]);

    await act(async () => {
      latestNavigate("/PAP/chats/mayer?tab=not-a-real-tab");
    });
    await flush();
    expect(getTabs()).toEqual(["Tasks*", "Bugbot Report"]);
  });

  it("updates the URL cleanly when closing the active tab and clears ?tab= when all tabs close", async () => {
    seedTabs([taskPanelAgentTasksTab(), taskPanelArtifactsTab()]);
    await renderPanel(["/PAP/chats/mayer?tab=artifacts"]);
    expect(getTabs()).toEqual(["Tasks", "Artifacts*"]);

    // Close active Artifacts tab -> falls back to Tasks and updates URL to ?tab=tasks
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Close Artifacts"]')!.click();
    });
    await flush();
    expect(getTabs()).toEqual(["Tasks*"]);
    expect(latestLocation.search).toBe("?tab=tasks");

    // Close last remaining tab -> removes ?tab= from URL
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Close Tasks"]')!.click();
    });
    await flush();
    expect(getTabs()).toEqual([]);
    expect(latestLocation.search).toBe("");
  });

  it("preserves unrelated query params (like ?chat=agent-1) and clears stale document hashes on tab switch", async () => {
    seedTabs([taskPanelAgentTasksTab(), taskPanelArtifactsTab()]);
    await renderPanel(["/PAP/projects/demo?chat=agent-mayer&tab=tasks#document-bugbot-report"]);

    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find((tab) => tab.textContent === "Artifacts")!
        .click();
    });
    await flush();
    expect(latestLocation.search).toBe("?chat=agent-mayer&tab=artifacts");
    expect(latestLocation.hash).toBe("");
  });

  it("writes the owning agent into ?chat= when selecting a project chat tab without ?chat= in the URL", async () => {
    seedTabs([
      taskPanelAgentTasksTab(),
      taskPanelDocumentTab("bugbot-report", "Bugbot Report"),
    ]);
    await renderPanel(["/PAP/projects/demo"], { projectId: "project-1" });

    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find((tab) => tab.textContent === "Bugbot Report")!
        .click();
    });
    await flush();

    const params = new URLSearchParams(latestLocation.search);
    expect(params.get("tab")).toBe("document:bugbot-report");
    expect(params.get("chat")).toBe("agent-mayer");
  });

  it("cancels a pending plugin tab deep-link when the user selects another tab while plugins are loading", async () => {
    const pluginPanel: TaskPluginPanel = {
      slot: {
        id: "inspector",
        type: "detailTab",
        displayName: "Inspector",
        exportName: "Inspector",
        entityTypes: ["agent"],
        pluginId: "plugin-1",
        pluginKey: "demo-plugin",
        pluginDisplayName: "Demo Plugin",
        pluginVersion: "1.0.0",
      },
      entityId: "entity-1",
      autoOpen: false,
    };

    seedTabs([taskPanelAgentTasksTab(), taskPanelArtifactsTab()]);
    await renderPanel(
      ["/PAP/chats/mayer?tab=plugin:demo-plugin:inspector:entity-1"],
      { pluginPanels: [], pluginPanelsLoading: true },
    );

    // User clicks Artifacts while plugin panels are still loading
    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find((tab) => tab.textContent === "Artifacts")!
        .click();
    });
    await flush();
    expect(latestLocation.search).toBe("?tab=artifacts");
    expect(getTabs()).toEqual(["Tasks", "Artifacts*"]);

    // Plugin panels finish loading — must NOT override the user's Artifacts selection
    await renderPanel(
      ["/PAP/chats/mayer?tab=plugin:demo-plugin:inspector:entity-1"],
      { pluginPanels: [pluginPanel], pluginPanelsLoading: false },
    );
    expect(latestLocation.search).toBe("?tab=artifacts");
    expect(getTabs()).toEqual(["Tasks", "Artifacts*"]);
  });

  it("updates ?tab= to the next active tab when a docked plugin panel is returned to chat", async () => {
    const pluginPanel: TaskPluginPanel = {
      slot: {
        id: "inspector",
        type: "detailTab",
        displayName: "Inspector",
        exportName: "Inspector",
        entityTypes: ["agent"],
        pluginId: "plugin-1",
        pluginKey: "demo-plugin",
        pluginDisplayName: "Demo Plugin",
        pluginVersion: "1.0.0",
      },
      entityId: "entity-1",
      autoOpen: false,
    };
    const panelId = "plugin:demo-plugin:inspector:entity-1";

    seedTabs([taskPanelAgentTasksTab()]);
    await renderPanel(["/PAP/chats/mayer"], {
      pluginPanels: [pluginPanel],
      pluginPanelsLoading: false,
      openPluginPanelRequest: { panelId, requestId: 1 },
    });

    expect(getTabs()).toEqual(["Tasks", "Inspector*"]);
    expect(new URLSearchParams(latestLocation.search).get("tab")).toBe(panelId);

    // Returning the plugin panel to chat closes the tab and updates ?tab=tasks
    await renderPanel(["/PAP/chats/mayer"], {
      pluginPanels: [pluginPanel],
      pluginPanelsLoading: false,
      openPluginPanelRequest: null,
      closePluginPanelRequest: { panelId, requestId: 2 },
    });

    expect(getTabs()).toEqual(["Tasks*"]);
    expect(latestLocation.search).toBe("?tab=tasks");
  });
});
