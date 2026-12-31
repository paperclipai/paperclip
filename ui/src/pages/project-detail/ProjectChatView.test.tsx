// @vitest-environment jsdom

import { act, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { minichatPageContextSchema, type Agent, type Issue, type MinichatPageContextPayload, type Project, type ProjectChatLane, type ProjectChatTimelineEntry, type ProjectChatTimelinePage } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { projectsApi } from "@/api/projects";
import { BreadcrumbBar } from "@/components/BreadcrumbBar";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { createProjectChatFeedNode, useProjectChatLaneSlot } from "@/components/project-chat/project-chat-feed";
import { ProjectChatRecipientPicker } from "@/components/project-chat/ProjectChatRecipientPicker";
import { PrimaryAgentPresentationProvider } from "@/components/primary-agent/PrimaryAgentPresentation";
import { projectChatDraftKey, useProjectChatRecipient, useProjectChatTimeline, type ProjectChatComposerHandle, type ProjectChatRecipientValue, type ProjectChatTimeline } from "@/components/project-chat/project-chat-room";
import { useTaskPanelPeek, type TaskPanelPeek, type TaskPanelPeekTarget } from "@/context/TaskPanelPeekContext";
import { buildMessageDeepLink } from "@/components/task-chat/MessageThreadControls";
import { loadDraft, saveDraft } from "@/lib/composer-draft";
import { activeProjectChatLane } from "@/lib/project-chat-active-lane";
import {
  clearProjectChatPreferenceMemory,
  readProjectChatPreference,
} from "@/lib/project-chat-preferences";
import { buildProjectChatPageContext, ProjectChatView } from "./ProjectChatView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof PointerEvent === "undefined") {
  (globalThis as { PointerEvent?: typeof MouseEvent }).PointerEvent = MouseEvent;
}
if (typeof ResizeObserver === "undefined") {
  (globalThis as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
if (typeof HTMLElement !== "undefined" && !HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = () => {};
}

const COMPANY_ID = "company-1";
const USER_ID = "user-1";

const AGENTS: Agent[] = [
  {
    id: "agent-alpha",
    companyId: COMPANY_ID,
    name: "Alpha",
    urlKey: "alpha",
    role: "engineer",
    title: "Engineer",
    status: "idle",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
  } as Agent,
  {
    id: "agent-mayer",
    companyId: COMPANY_ID,
    name: "Mayer",
    urlKey: "mayer",
    role: "general",
    title: "Chief of Staff",
    status: "idle",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
  } as Agent,
];

const PROJECT_A: Project = {
  id: "project-a",
  companyId: COMPANY_ID,
  name: "Paperclip Core",
  urlKey: "paperclip-core",
  color: "#2563eb",
  icon: "rocket",
} as Project;

const PROJECT_B: Project = {
  id: "project-b",
  companyId: COMPANY_ID,
  name: "Cloud Console",
  urlKey: "cloud-console",
  color: "#16a34a",
  icon: "globe",
} as Project;

const mockPanelState = vi.hoisted(() => ({
  panelVisible: false,
  listeners: new Set<() => void>(),
  setPanelVisible: vi.fn(),
  togglePanelVisible: vi.fn(),
  openPanel: vi.fn(),
  closePanel: vi.fn(),
}));

const surfaceSpy = vi.hoisted(() => vi.fn());
const lanePeekOpenSpy = vi.hoisted(() => vi.fn());
const latestEntryTaskPeek: { current: TaskPanelPeek | null } = { current: null };
const composer = {
  text: "",
  blocked: null as string | null,
  sending: false,
  accepts: true,
  refuse: vi.fn(),
  announceWait: vi.fn(),
  addText: vi.fn(),
  focus: vi.fn(() => true),
};
const laneMounts = vi.fn();
const laneWindows = new Map<string, number>();
const laneRows = new Map<string, { text: string; at: string; question?: boolean }[]>();
let latestTimeline: ProjectChatTimeline | null = null;
const flushes = new Map<string, (sent: boolean) => void>();
let selectRecipient: (value: ProjectChatRecipientValue, quote?: string) => boolean = () => false;

function ComposerStandIn() {
  const recipient = useProjectChatRecipient()!;
  latestTimeline = useProjectChatTimeline();
  flushes.set(recipient.value, recipient.flush);
  selectRecipient = recipient.select;
  const { registerComposer, draftKey } = recipient;
  const handle = useRef<ProjectChatComposerHandle>({
    blockedReason: () => composer.blocked,
    sending: () => composer.sending,
    refuse: composer.refuse,
    announceWait: composer.announceWait,
    takeText: () => {
      const text = composer.text;
      composer.text = "";
      return text;
    },
    addText: composer.addText,
    acceptsText: () => composer.accepts,
    focus: composer.focus,
  });
  useEffect(() => registerComposer(handle), [registerComposer, draftKey]);
  return <ProjectChatRecipientPicker />;
}

function LaneStandIn({ issueId }: { issueId: string | null }) {
  const slot = useProjectChatLaneSlot()!;
  const { feed, lane } = slot;
  const [rows] = useState(() => (laneRows.get(lane) ?? []).map(({ text, at, question }) => {
    const node = createProjectChatFeedNode(lane, text);
    node.textContent = text;
    return { key: text, ms: Date.parse(at), item: question ? { kind: "pending_question" } as never : null, lane, node };
  }));
  useEffect(() => { laneMounts(lane); }, [lane]);
  useLayoutEffect(() => feed.publish(lane, { ready: true, dock: true, rows, windowStart: laneWindows.get(lane) ?? -Infinity }), [feed, lane, rows, issueId]);
  return <ComposerStandIn />;
}

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: vi.fn(async () => AGENTS),
  },
}));

const laneIssue = (projectId: string, agentId: string) => ({
  id: `lane-${projectId}-${agentId}`,
  companyId: COMPANY_ID,
  conversationAgentId: agentId,
  conversationUserId: USER_ID,
  conversationProjectId: projectId,
  title: `Chat with ${agentId}`,
  status: "in_review",
}) as Issue;

const EMPTY_PAGE: ProjectChatTimelinePage = { lanes: [], entries: [], nextCursor: null };

vi.mock("@/api/projects", () => ({
  projectsApi: { getChat: vi.fn(), ensureChat: vi.fn(), listChatTimeline: vi.fn() },
}));

vi.mock("@/lib/issue-chat-bootstrap", () => ({ startIssueChatBootstrap: vi.fn() }));

vi.mock("@/api/companies-query", () => ({
  accountSessionQueryOptions: {
    queryKey: ["auth", "session"],
    queryFn: async () => ({ user: { id: USER_ID }, session: { userId: USER_ID } }),
  },
  useAccountIdentity: () => ({ current: true }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, issuePrefix: "PAP", name: "Paperclip" },
    companies: [{ id: COMPANY_ID, issuePrefix: "PAP", name: "Paperclip" }],
  }),
  useOptionalCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, issuePrefix: "PAP", name: "Paperclip" },
  }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: false,
    toggleSidebar: vi.fn(),
    setSidebarOpen: vi.fn(),
  }),
}));

vi.mock("@/context/PanelContext", async () => {
  const React = await import("react");
  const setPanelVisible = (next: boolean) => {
    mockPanelState.panelVisible = next;
    mockPanelState.setPanelVisible(next);
    for (const listener of mockPanelState.listeners) listener();
  };
  const togglePanelVisible = () => {
    mockPanelState.panelVisible = !mockPanelState.panelVisible;
    mockPanelState.togglePanelVisible();
    for (const listener of mockPanelState.listeners) listener();
  };
  return {
    usePanel: () => {
      const [, forceUpdate] = React.useReducer((n: number) => n + 1, 0);
      React.useEffect(() => {
        mockPanelState.listeners.add(forceUpdate);
        return () => {
          mockPanelState.listeners.delete(forceUpdate);
        };
      }, []);
      return {
        panelVisible: mockPanelState.panelVisible,
        setPanelVisible,
        togglePanelVisible,
        openPanel: mockPanelState.openPanel,
        closePanel: mockPanelState.closePanel,
      };
    },
  };
});

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: true, loaded: true, userId: USER_ID }),
}));

vi.mock("@/hooks/useResourceMemberships", () => ({
  useResourceMemberships: () => ({ isSuccess: false, data: undefined }),
  resourceMembershipState: () => "joined",
}));

vi.mock("@/hooks/useAgentPrewarm", () => ({
  useAgentPrewarm: () => {},
}));

vi.mock("@/components/AgentCharacter", () => ({
  AgentCharacter: ({ agent }: { agent?: Agent }) => (
    <span data-testid="mock-agent-character">{agent?.name}</span>
  ),
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({ slots: [] }),
  PluginSlotOutlet: () => null,
}));

vi.mock("@/plugins/launchers", () => ({
  usePluginLaunchers: () => ({ launchers: [] }),
  PluginLauncherOutlet: () => null,
}));

vi.mock("@/components/coordinator/CoordinatorPresentation", () => ({
  useCoordinatorPresentation: () => true,
}));

vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: ReactNode }) => {
    latestEntryTaskPeek.current = useTaskPanelPeek();
    return <p>{children}</p>;
  },
}));

vi.mock("@/components/project-chat/ProjectChatPeopleComposer", () => ({
  ProjectChatPeopleComposer: () => <div data-testid="mock-people-composer"><ComposerStandIn /></div>,
}));

vi.mock("@/pages/IssueDetail", () => ({
  TaskDetailSurface: (props: {
    conversation?: {
      agent: Agent;
      issue?: Issue | null;
      ownsPage?: boolean;
      projectId?: string | null;
      pageContext?: MinichatPageContextPayload | null;
      suppressBreadcrumbs?: boolean;
      onRegisterTaskPeek?: (open: ((target: TaskPanelPeekTarget) => void) | null) => void;
    };
  }) => {
    surfaceSpy(props);
    const registerTaskPeek = props.conversation?.onRegisterTaskPeek;
    const agentId = props.conversation?.agent.id ?? "";
    useEffect(() => {
      if (!registerTaskPeek) return;
      registerTaskPeek((target) => lanePeekOpenSpy(agentId, target));
      return () => registerTaskPeek(null);
    }, [registerTaskPeek, agentId]);
    return (
      <div
        data-testid="mock-task-detail-surface"
        data-agent-id={props.conversation?.agent.id ?? ""}
        data-project-id={props.conversation?.projectId ?? ""}
        data-page-context-entity-id={props.conversation?.pageContext?.entityId ?? ""}
        data-page-context-url={props.conversation?.pageContext?.pageUrl ?? ""}
      >
        <LaneStandIn issueId={props.conversation?.issue?.id ?? null} />
      </div>
    );
  },
}));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    ...actual,
    Link: ({ to, children, ...props }: { to: string; children: ReactNode } & React.ComponentProps<"a">) => (
      <a href={to} {...props}>{children}</a>
    ),
  };
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

describe("ProjectChatView", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let queryClient: QueryClient;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    clearProjectChatPreferenceMemory();
    vi.mocked(agentsApi.list).mockResolvedValue(AGENTS);
    vi.mocked(projectsApi.getChat).mockReset().mockImplementation(async (projectId, agentId) => laneIssue(projectId, agentId));
    vi.mocked(projectsApi.ensureChat).mockReset().mockImplementation(async (projectId, agentId) => laneIssue(projectId, agentId));
    vi.mocked(projectsApi.listChatTimeline).mockReset().mockResolvedValue(EMPTY_PAGE);
    Object.assign(composer, { text: "", blocked: null, sending: false, accepts: true });
    composer.refuse.mockReset();
    composer.addText.mockReset();
    laneMounts.mockReset();
    laneRows.clear();
    laneWindows.clear();
    flushes.clear();
    mockPanelState.panelVisible = false;
    mockPanelState.setPanelVisible.mockReset();
    mockPanelState.togglePanelVisible.mockReset();
    mockPanelState.openPanel.mockReset();
    mockPanelState.closePanel.mockReset();
    surfaceSpy.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    queryClient.clear();
    container.remove();
    document.body.innerHTML = "";
    window.localStorage.clear();
    clearProjectChatPreferenceMemory();
  });

  let navigateProject: ReturnType<typeof useNavigate> | null = null;
  function NavigateProbe() {
    navigateProject = useNavigate();
    return null;
  }

  function renderProject(project: Project, primaryAgentId: string | null = "agent-mayer", url = "/") {
    const primaryAgent = AGENTS.find((agent) => agent.id === primaryAgentId) ?? null;
    act(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[url]}>
            <NavigateProbe />
            <PrimaryAgentPresentationProvider
              value={{
                companyId: COMPANY_ID,
                primaryAgentId,
                primaryAgent,
                loading: false,
                onChange: vi.fn(),
              }}
            >
              <BreadcrumbProvider companyName="Paperclip">
                <BreadcrumbBar showPropertiesToggle />
                <ProjectChatView
                  key={project.id}
                  project={project}
                  companyId={COMPANY_ID}
                  canonicalProjectRef={project.urlKey}
                />
              </BreadcrumbProvider>
            </PrimaryAgentPresentationProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  const picker = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="project-chat-recipient"]'))
    .find((button) => !button.closest(".hidden")) ?? null;
  const surface = () => container.querySelector('[data-testid="project-chat-lane-surface"]:not(.hidden) [data-testid="mock-task-detail-surface"]');
  const surfaceAgent = () => surface()?.getAttribute("data-agent-id");
  const draftKey = (recipient: ProjectChatRecipientValue) =>
    projectChatDraftKey({ companyId: COMPANY_ID, userId: USER_ID, projectId: PROJECT_A.id, recipient });
  async function pick(name: string) {
    act(() => picker()!.click());
    await vi.waitFor(() => expect(document.body.querySelectorAll('[data-mobile-entity-picker-list] button').length).toBeGreaterThan(0));
    const option = Array.from(document.body.querySelectorAll<HTMLElement>('[data-mobile-entity-picker-list] button')).find((row) => row.textContent?.includes(name));
    expect(option).toBeTruthy();
    act(() => option!.click());
    await flush();
  }

  it("defaults to the user's primary agent, opens the right sidebar, and offers the agent only in the composer", async () => {
    renderProject(PROJECT_A, "agent-mayer");

    await vi.waitFor(() => {
      expect(picker()?.textContent).toContain("To Mayer");
    });
    expect(container.querySelector('[data-desktop-contextual-nav="agent-chat"]')).toBeNull();

    const heading = container.querySelector("h1");
    expect(heading?.textContent).toContain("Paperclip Core");

    expect(surfaceAgent()).toBe("agent-mayer");
    expect(surface()?.getAttribute("data-project-id")).toBe("project-a");
    expect(mockPanelState.panelVisible).toBe(true);
    expect(surfaceSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation: expect.objectContaining({
          projectId: "project-a",
          suppressBreadcrumbs: true,
        }),
      }),
    );
  });

  it("remembers selected agent and right sidebar state independently per project", async () => {
    renderProject(PROJECT_A, "agent-mayer");
    await vi.waitFor(() => {
      expect(picker()?.textContent).toContain("Mayer");
    });
    await pick("Alpha");
    await vi.waitFor(() => {
      expect(surfaceAgent()).toBe(
        "agent-alpha",
      );
    });

    const toggleBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Hide properties"]')!;
    expect(toggleBtn).not.toBeNull();
    act(() => {
      toggleBtn.click();
    });
    await flush();

    expect(mockPanelState.panelVisible).toBe(false);
    expect(readProjectChatPreference(COMPANY_ID, USER_ID, PROJECT_A.id)).toEqual({
      agentId: "agent-alpha",
      sidebarOpen: false,
    });

    renderProject(PROJECT_B, "agent-mayer");
    await vi.waitFor(() => {
      expect(surfaceAgent()).toBe(
        "agent-mayer",
      );
    });

    expect(container.querySelector("h1")?.textContent).toContain("Cloud Console");
    expect(mockPanelState.panelVisible).toBe(true);

    renderProject(PROJECT_A, "agent-mayer");
    await vi.waitFor(() => {
      expect(surfaceAgent()).toBe(
        "agent-alpha",
      );
    });
    expect(mockPanelState.panelVisible).toBe(false);
  });

  it("shows Project settings and View project tasks (without agent-specific items) in the header kebab menu", async () => {
    renderProject(PROJECT_A, "agent-mayer");
    await vi.waitFor(() => {
      expect(surfaceAgent()).toBe("agent-mayer");
      expect(container.querySelector('[data-testid="project-chat-actions-menu"]')).not.toBeNull();
    });

    const menuTrigger = container.querySelector<HTMLButtonElement>('[data-testid="project-chat-actions-menu"]')!;
    expect(menuTrigger).not.toBeNull();
    act(() => {
      menuTrigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
      menuTrigger.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
    });

    const items = [...document.body.querySelectorAll<HTMLAnchorElement>('[role="menu"] [role="menuitem"]')];
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      "Project settings",
      "View project tasks",
    ]);

    const settingsLink = document.body.querySelector<HTMLAnchorElement>('[data-testid="project-settings-link"]');
    expect(settingsLink).not.toBeNull();
    expect(settingsLink?.getAttribute("href")).toBe("/projects/paperclip-core/configuration");

    const tasksLink = document.body.querySelector<HTMLAnchorElement>('[data-testid="project-tasks-link"]');
    expect(tasksLink).not.toBeNull();
    expect(tasksLink?.getAttribute("href")).toBe("/projects/paperclip-core/issues/all");
  });

  it("still shows Project settings and View project tasks when no active agents are available", async () => {
    vi.mocked(agentsApi.list).mockResolvedValue([]);
    renderProject(PROJECT_A, null);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="mock-people-composer"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="project-chat-actions-menu"]')).not.toBeNull();
    });

    const menuTrigger = container.querySelector<HTMLButtonElement>('[data-testid="project-chat-actions-menu"]')!;
    act(() => {
      menuTrigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
      menuTrigger.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
    });

    const items = [...document.body.querySelectorAll<HTMLAnchorElement>('[role="menu"] [role="menuitem"]')];
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      "Project settings",
      "View project tasks",
    ]);
    expect(items[1]?.getAttribute("href")).toBe("/projects/paperclip-core/issues/all");
  });

  it("passes schema-valid project pageContext into TaskDetailSurface and updates it when switching projects", async () => {
    const contextA = buildProjectChatPageContext(PROJECT_A, PROJECT_A.urlKey);
    expect(minichatPageContextSchema.parse(contextA)).toEqual({
      kind: "project",
      kindLabel: "Project",
      entityTitle: "Paperclip Core",
      entityId: "project-a",
      pageUrl: "/projects/paperclip-core",
      params: [
        { label: "Project", value: "Paperclip Core" },
        { label: "Project ID", value: "project-a", mono: true },
        { label: "Slug", value: "paperclip-core", mono: true },
      ],
    });

    renderProject(PROJECT_A, "agent-mayer");
    await vi.waitFor(() => {
      expect(surface()?.getAttribute("data-page-context-entity-id")).toBe("project-a");
      expect(surface()?.getAttribute("data-page-context-url")).toBe("/projects/paperclip-core");
    });

    renderProject(PROJECT_B, "agent-mayer");
    await vi.waitFor(() => {
      expect(surface()?.getAttribute("data-page-context-entity-id")).toBe("project-b");
      expect(surface()?.getAttribute("data-page-context-url")).toBe("/projects/cloud-console");
    });
  });

  it("moves unsent text to the new recipient and keeps each recipient's own draft", async () => {
    renderProject(PROJECT_A);
    await vi.waitFor(() => expect(surfaceAgent()).toBe("agent-mayer"));
    saveDraft(draftKey("agent:agent-alpha"), "Earlier note");
    composer.text = "Please check the logs";
    await pick("Alpha");
    await vi.waitFor(() => expect(surfaceAgent()).toBe("agent-alpha"));
    expect(loadDraft(draftKey("agent:agent-alpha"))).toBe("Earlier note\n\nPlease check the logs");
    expect(loadDraft(draftKey("agent:agent-mayer"))).toBe("");
    expect(activeProjectChatLane()).toBe("lane-project-a-agent-alpha");
  });

  it("starts a reply with a quote for the agent it answers", async () => {
    renderProject(PROJECT_A);
    await vi.waitFor(() => expect(surfaceAgent()).toBe("agent-mayer"));
    composer.text = "Looks good";
    act(() => selectRecipient("agent:agent-alpha", "> Alpha: Ready\n\n"));
    await vi.waitFor(() => expect(surfaceAgent()).toBe("agent-alpha"));
    expect(loadDraft(draftKey("agent:agent-alpha"))).toBe("> Alpha: Ready\n\nLooks good");
    act(() => selectRecipient("agent:agent-alpha", "> Alpha: More\n\n"));
    expect(composer.addText).toHaveBeenLastCalledWith("> Alpha: More\n\n");
  });

  it("waits for a message that is being sent before it changes the recipient", async () => {
    renderProject(PROJECT_A);
    await vi.waitFor(() => expect(surfaceAgent()).toBe("agent-mayer"));
    composer.sending = true;
    composer.text = "On its way";
    await pick("Alpha");
    expect(surfaceAgent()).toBe("agent-mayer");
    expect(composer.text).toBe("On its way");
    composer.sending = false;
    composer.text = "";
    act(() => flushes.get("agent:agent-mayer")!(true));
    await vi.waitFor(() => expect(surfaceAgent()).toBe("agent-alpha"));
    expect(loadDraft(draftKey("agent:agent-alpha"))).toBe("");
  });

  it("keeps the recipient when the message being sent is refused, so its text stays with the agent it was for", async () => {
    renderProject(PROJECT_A);
    await vi.waitFor(() => expect(surfaceAgent()).toBe("agent-mayer"));
    composer.sending = true;
    await pick("Alpha");
    composer.sending = false;
    composer.text = "Refused text";
    act(() => flushes.get("agent:agent-mayer")!(false));
    act(() => flushes.get("agent:agent-mayer")!(true));
    await flush();
    expect(surfaceAgent()).toBe("agent-mayer");
    expect(composer.text).toBe("Refused text");
  });

  it("keeps the recipient and says why when attached files would be lost", async () => {
    renderProject(PROJECT_A);
    await vi.waitFor(() => expect(surfaceAgent()).toBe("agent-mayer"));
    composer.blocked = "Remove the files first.";
    await pick("Alpha");
    expect(composer.refuse).toHaveBeenCalledWith("Remove the files first.");
    expect(surfaceAgent()).toBe("agent-mayer");
  });

  it("keeps the messages and the people composer when no agent is left", async () => {
    vi.mocked(agentsApi.list).mockResolvedValue(AGENTS.map((agent) => ({ ...agent, status: "terminated" })));
    vi.mocked(projectsApi.listChatTimeline).mockResolvedValue({
      lanes: [], nextCursor: null,
      entries: [{
        id: "old-answer", kind: "message", laneId: "lane-old", body: "The page is live",
        author: { type: "agent", id: "agent-mayer", name: "Mayer" }, recipient: { type: "user", id: USER_ID, name: "Dana" },
        replyTo: null, attachments: [], createdAt: "2026-01-01T00:00:00.000Z",
      }],
    });
    renderProject(PROJECT_A);
    await vi.waitFor(() => expect(container.querySelector('[data-testid="mock-people-composer"]')).not.toBeNull());
    expect(container.textContent).toContain("The page is live");
    expect(container.textContent).toContain("No active agents available for this project.");
    expect(picker()?.textContent).toContain("Only people");
    act(() => selectRecipient("agent:agent-mayer", "> Mayer: The page is live"));
    expect(composer.addText).toHaveBeenCalledWith("> Mayer: The page is live");
    expect(picker()?.textContent).toContain("Only people");
  });

  it("remembers people only, and a link to an agent's conversation wins over it", async () => {
    renderProject(PROJECT_A);
    await vi.waitFor(() => expect(picker()).not.toBeNull());
    await pick("Only people");
    await vi.waitFor(() => expect(picker()?.textContent).toContain("Only people"));
    expect(readProjectChatPreference(COMPANY_ID, USER_ID, PROJECT_A.id)).toMatchObject({ peopleOnly: true, agentId: "agent-mayer" });
    act(() => root!.unmount());
    root = createRoot(container);
    renderProject(PROJECT_A, "agent-mayer", "/?chat=agent-alpha");
    await vi.waitFor(() => expect(picker()?.textContent).toContain("To Alpha"));
  });

  const entry = (id: string, laneId: string | null, second: number): ProjectChatTimelineEntry => ({
    id, laneId, kind: "message", body: id, replyTo: null, attachments: [],
    author: { type: "user", id: "user-2", name: "Sam" },
    recipient: { type: "agent", id: "agent-mayer", name: "Mayer" },
    createdAt: new Date(Date.UTC(2026, 0, 5, 9, 0, second)).toISOString(),
  });
  const lane = (agentId: string, mine = true): ProjectChatLane => ({
    issueId: mine ? `lane-project-a-${agentId}` : "lane-sam", mine, agentId,
    agentName: agentId === "agent-mayer" ? "Mayer" : "Alpha", userId: mine ? USER_ID : "user-2",
    userName: mine ? "Dana" : "Sam", working: false, needsRetry: false, pendingQuestions: 0,
  });
  const feedRows = () => Array.from(container.querySelectorAll('[data-testid="project-chat-rows"] > *'));
  const order = (...ids: string[]) => {
    const positions = ids.map((id) => feedRows().findIndex((row) => row.textContent!.includes(id)));
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
    expect(positions).not.toContain(-1);
    for (const id of ids) expect(feedRows().filter((row) => row.textContent!.includes(id))).toHaveLength(1);
  };

  it("shows every conversation once in order and fills in older pages", async () => {
    const lanes = [lane("agent-mayer"), lane("agent-mayer", false)];
    const own = lanes[0]!.issueId;
    laneRows.set("agent:agent-mayer", [{ text: "own-2", at: entry("", own, 2).createdAt }, { text: "own-5", at: entry("", own, 5).createdAt }]);
    vi.mocked(projectsApi.listChatTimeline).mockImplementation(async (_projectId, cursor) => cursor
      ? { lanes, nextCursor: null, entries: [entry("sam-1", "lane-sam", 1), entry("own-2", own, 2), entry("sam-3", "lane-sam", 3)] }
      : { lanes, nextCursor: "older", entries: [entry("sam-3", "lane-sam", 3), entry("people-4", null, 4), entry("own-5", own, 5)] });
    renderProject(PROJECT_A);
    await vi.waitFor(() => expect(feedRows()).toHaveLength(3));
    order("sam-3", "people-4", "own-5");
    expect(latestTimeline!.otherLanes.map((item) => item.issueId)).toEqual(["lane-sam"]);
    await act(async () => { await latestTimeline!.loadOlder(); });
    await vi.waitFor(() => expect(feedRows()).toHaveLength(5));
    order("sam-1", "own-2", "sam-3", "people-4", "own-5");
  });

  it("keeps every message, its place in the page and the open side panel when the agent changes", async () => {
    const lanes = [lane("agent-mayer"), lane("agent-alpha")];
    laneRows.set("agent:agent-mayer", [{ text: "mayer-1", at: entry("", "", 1).createdAt }, { text: "mayer-3", at: entry("", "", 3).createdAt }]);
    laneRows.set("agent:agent-alpha", [{ text: "alpha-2", at: entry("", "", 2).createdAt }]);
    vi.mocked(projectsApi.listChatTimeline).mockResolvedValue({
      lanes, nextCursor: null,
      entries: [entry("mayer-1", lanes[0]!.issueId, 1), entry("alpha-2", lanes[1]!.issueId, 2), entry("mayer-3", lanes[0]!.issueId, 3)],
    });
    renderProject(PROJECT_A);
    await vi.waitFor(() => expect(laneMounts).toHaveBeenCalledTimes(2));
    order("mayer-1", "alpha-2", "mayer-3");
    const nodes = feedRows();
    const scroller = container.querySelector('[data-testid="task-chat-scroller"]');
    const pageOwner = () => Array.from(new Map(surfaceSpy.mock.calls.map(([props]) => [props.conversation.agent.id, props.conversation.ownsPage])))
      .filter(([, owns]) => owns).map(([id]) => id);
    expect(pageOwner()).toEqual(["agent-mayer"]);
    for (const name of ["Alpha", "Only people", "Mayer", "Alpha"]) {
      await pick(name);
      await vi.waitFor(() => expect(picker()?.textContent).toContain(name));
      expect(feedRows()).toEqual(nodes);
      expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
    }
    expect(container.querySelector('[data-testid="task-chat-scroller"]')).toBe(scroller);
    expect(laneMounts).toHaveBeenCalledTimes(2);
    expect(pageOwner()).toEqual(["agent-mayer"]);
  });

  it("keeps older messages visible when an opened conversation has loaded only its newest part", async () => {
    const own = lane("agent-mayer");
    laneWindows.set("agent:agent-mayer", Date.parse(entry("", null, 5).createdAt));
    laneRows.set("agent:agent-mayer", [{ text: "open-question", at: entry("", null, 0).createdAt, question: true }, { text: "own-3", at: entry("", null, 3).createdAt }, { text: "own-5", at: entry("", null, 5).createdAt }]);
    vi.mocked(projectsApi.listChatTimeline).mockResolvedValue({
      lanes: [own], nextCursor: null,
      entries: [entry("people-1", null, 1), entry("own-2", own.issueId, 2), entry("own-3", own.issueId, 3), entry("own-5", own.issueId, 5)],
    });
    renderProject(PROJECT_A);
    await vi.waitFor(() => expect(laneMounts).toHaveBeenCalled());
    await vi.waitFor(() => expect(feedRows()).toHaveLength(5));
    order("open-question", "people-1", "own-2", "own-3", "own-5");
  });

  it("closes the conversation that was used longest ago when more than six are open", async () => {
    const roster = Array.from({ length: 9 }, (_, index) => ({ ...AGENTS[0]!, id: `agent-${index}`, urlKey: `mate-${index}`, name: `Mate ${index}` }) as Agent);
    vi.mocked(agentsApi.list).mockResolvedValue(roster);
    renderProject(PROJECT_A, null);
    await vi.waitFor(() => expect(picker()).not.toBeNull());
    for (const { name } of roster) await pick(name);
    const open = () => Array.from(container.querySelectorAll("[data-project-chat-lane]")).map((node) => node.getAttribute("data-project-chat-lane"));
    await vi.waitFor(() => expect(open().length).toBeLessThanOrEqual(6));
    expect(open()).toContain("agent:agent-8");
    expect(open()).toContain("agent:agent-7");
    expect(open()).not.toContain("agent:agent-1");
  });

  it("keeps the recipient when the next composer still holds an unconfirmed message", async () => {
    vi.mocked(projectsApi.listChatTimeline).mockResolvedValue({ lanes: [lane("agent-mayer"), lane("agent-alpha")], nextCursor: null, entries: [] });
    renderProject(PROJECT_A);
    await vi.waitFor(() => expect(laneMounts).toHaveBeenCalledTimes(2));
    composer.text = "Please check";
    composer.accepts = false;
    await pick("Alpha");
    expect(surfaceAgent()).toBe("agent-mayer");
    expect(composer.addText).toHaveBeenCalledWith("Please check");
    expect(composer.refuse).toHaveBeenCalledOnce();
  });

  it("keeps the picker's work linear over a 300-agent roster", async () => {
    const count = 300;
    let nameReads = 0;
    const roster = Array.from({ length: count }, (_, index) => {
      const agent = { ...AGENTS[0]!, id: `agent-${index}`, urlKey: `teammate-${index}` } as Agent;
      const label = `Teammate ${String(count - index).padStart(3, "0")}`;
      Object.defineProperty(agent, "name", { enumerable: true, get: () => { nameReads += 1; return label; } });
      return agent;
    });
    vi.mocked(agentsApi.list).mockResolvedValue(roster);
    renderProject(PROJECT_A, null);
    await vi.waitFor(() => expect(picker()).not.toBeNull());
    act(() => picker()!.click());
    await vi.waitFor(() => expect(document.body.querySelectorAll('[data-mobile-entity-picker-list] button').length).toBeGreaterThanOrEqual(count));
    expect(nameReads).toBeLessThanOrEqual(count * 40);
    const opened = nameReads;
    act(() => picker()!.click());
    await flush();
    expect(nameReads - opened).toBeLessThanOrEqual(count * 4);
  });

  it("keeps the conversation prop referentially stable across PanelContext re-renders so TaskDetailSurface openPanel cannot loop", async () => {
      renderProject(PROJECT_A);
      await vi.waitFor(() => {
        expect(surfaceSpy).toHaveBeenCalled();
      });
      const before = surfaceSpy.mock.calls.at(-1)?.[0]?.conversation;
      expect(before).toBeTruthy();

      act(() => {
        for (const listener of mockPanelState.listeners) listener();
      });
      await flush();

      const after = surfaceSpy.mock.calls.at(-1)?.[0]?.conversation;
      expect(after).toBe(before);
  });

  it("gives page ownership to the linked conversation when reopening a copied message deep link from another agent", async () => {
    const lanes = [lane("agent-mayer"), lane("agent-alpha")];
    vi.mocked(projectsApi.listChatTimeline).mockResolvedValue({
      lanes,
      nextCursor: null,
      entries: [entry("mayer-1", lanes[0]!.issueId, 1), entry("alpha-2", lanes[1]!.issueId, 2)],
    });
    const copiedLink = buildMessageDeepLink("6f1c1c52-0a5e-4c39-9f0e-0f4b8d1c2a77", {
      currentHref: "https://app.paperclip.ing/PAP/projects/paperclip-core?chat=agent-mayer",
      projectChatAgentId: "agent-alpha",
    });
    const target = new URL(copiedLink);
    renderProject(PROJECT_A, "agent-mayer", `${target.pathname}${target.search}${target.hash}`);

    await vi.waitFor(() => expect(laneMounts).toHaveBeenCalledTimes(2));
    expect(picker()?.textContent).toContain("To Alpha");
    expect(surfaceAgent()).toBe("agent-alpha");
    const pageOwners = Array.from(new Map(surfaceSpy.mock.calls.map(([props]) => [props.conversation.agent.id, props.conversation.ownsPage])))
      .filter(([, owns]) => owns)
      .map(([id]) => id);
    expect(pageOwners).toEqual(["agent-alpha"]);
  });

  it("provides TaskPanelPeekContext with opensOnClick to project chat feed entries so task links open in the right-hand task drawer", async () => {
    latestEntryTaskPeek.current = null;
    lanePeekOpenSpy.mockClear();
    const mayerLane = lane("agent-mayer");
    vi.mocked(projectsApi.listChatTimeline).mockResolvedValue({
      lanes: [mayerLane],
      nextCursor: null,
      entries: [entry("people-msg-1", null, 1)],
    });
    renderProject(PROJECT_A, "agent-mayer");

    await vi.waitFor(() => {
      expect(latestEntryTaskPeek.current?.opensOnClick).toBe(true);
    });
    const entryPeek = latestEntryTaskPeek.current as TaskPanelPeek | null;
    expect(entryPeek?.currentTaskRefs).toContain(mayerLane.issueId);

    act(() => {
      entryPeek!.open({ taskRef: "PAP-15871", title: "Confirm card" });
    });
    expect(lanePeekOpenSpy).toHaveBeenCalledWith("agent-mayer", {
      taskRef: "PAP-15871",
      title: "Confirm card",
    });
  });

  it("moves page ownership to the linked agent when navigating to another agent's ?chat=&tab= deep link on an open project page", async () => {
    const lanes = [lane("agent-mayer"), lane("agent-alpha")];
    vi.mocked(projectsApi.listChatTimeline).mockResolvedValue({
      lanes,
      nextCursor: null,
      entries: [entry("mayer-1", lanes[0]!.issueId, 1), entry("alpha-2", lanes[1]!.issueId, 2)],
    });
    renderProject(PROJECT_A, "agent-mayer", "/?chat=agent-mayer");
    await vi.waitFor(() => expect(laneMounts).toHaveBeenCalledTimes(2));

    const pageOwner = () =>
      Array.from(new Map(surfaceSpy.mock.calls.map(([props]) => [props.conversation.agent.id, props.conversation.ownsPage])))
        .filter(([, owns]) => owns)
        .map(([id]) => id);
    expect(pageOwner()).toEqual(["agent-mayer"]);

    // Switching composer to Alpha while panel is open keeps Mayer as page owner (even though ?chat= becomes agent-alpha)
    await pick("Alpha");
    await vi.waitFor(() => expect(picker()?.textContent).toContain("Alpha"));
    expect(pageOwner()).toEqual(["agent-mayer"]);

    // Navigate in-place to Alpha's deep-linked tab: Alpha must immediately take page ownership without Mayer ever rendering ownsPage=true for the new URL
    surfaceSpy.mockClear();
    act(() => {
      navigateProject!("/?chat=agent-alpha&tab=document:bugbot-report");
    });
    await flush();

    expect(surfaceAgent()).toBe("agent-alpha");
    expect(pageOwner()).toEqual(["agent-alpha"]);
    expect(
      surfaceSpy.mock.calls.some(
        ([props]) => props.conversation.agent.id === "agent-mayer" && props.conversation.ownsPage,
      ),
    ).toBe(false);
  });
});
