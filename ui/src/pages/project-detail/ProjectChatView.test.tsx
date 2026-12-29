// @vitest-environment jsdom

import { act, useEffect, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { minichatPageContextSchema, type Agent, type Issue, type MinichatPageContextPayload, type Project, type ProjectChatLane, type ProjectChatTimelineEntry, type ProjectChatTimelinePage } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { projectsApi } from "@/api/projects";
import { BreadcrumbBar } from "@/components/BreadcrumbBar";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { ProjectChatRecipientPicker } from "@/components/project-chat/ProjectChatRecipientPicker";
import { PrimaryAgentPresentationProvider } from "@/components/primary-agent/PrimaryAgentPresentation";
import { projectChatDraftKey, useProjectChatRecipient, useProjectChatTimeline, type ProjectChatComposerHandle, type ProjectChatRecipientValue, type ProjectChatTimeline } from "@/components/project-chat/project-chat-room";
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
const composer = {
  text: "",
  blocked: null as string | null,
  sending: false,
  refuse: vi.fn(),
  announceWait: vi.fn(),
  addText: vi.fn(),
  focus: vi.fn(() => true),
};
let latestTimeline: ProjectChatTimeline | null = null;
let flushRecipient: (sent: boolean) => void = () => {};
let selectRecipient: (value: ProjectChatRecipientValue, quote?: string) => void = () => {};

function ComposerStandIn() {
  const recipient = useProjectChatRecipient()!;
  latestTimeline = useProjectChatTimeline();
  flushRecipient = recipient.flush;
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
    focus: composer.focus,
  });
  useEffect(() => registerComposer(handle), [registerComposer, draftKey]);
  return <ProjectChatRecipientPicker />;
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

vi.mock("@/components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: ReactNode }) => <p>{children}</p> }));

vi.mock("@/components/project-chat/ProjectChatPeopleComposer", () => ({
  ProjectChatPeopleComposer: () => <div data-testid="mock-people-composer"><ComposerStandIn /></div>,
}));

vi.mock("@/pages/IssueDetail", () => ({
  TaskDetailSurface: (props: {
    conversation?: {
      agent: Agent;
      projectId?: string | null;
      pageContext?: MinichatPageContextPayload | null;
      suppressBreadcrumbs?: boolean;
    };
  }) => {
    surfaceSpy(props);
    return (
      <div
        data-testid="mock-task-detail-surface"
        data-agent-id={props.conversation?.agent.id ?? ""}
        data-project-id={props.conversation?.projectId ?? ""}
        data-page-context-entity-id={props.conversation?.pageContext?.entityId ?? ""}
        data-page-context-url={props.conversation?.pageContext?.pageUrl ?? ""}
      >
        <ComposerStandIn />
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
    Object.assign(composer, { text: "", blocked: null, sending: false });
    composer.refuse.mockReset();
    composer.addText.mockReset();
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

  function renderProject(project: Project, primaryAgentId: string | null = "agent-mayer", url = "/") {
    const primaryAgent = AGENTS.find((agent) => agent.id === primaryAgentId) ?? null;
    act(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[url]}>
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

  const picker = () => container.querySelector<HTMLButtonElement>('[data-testid="project-chat-recipient"]');
  const surfaceAgent = () => container.querySelector('[data-testid="mock-task-detail-surface"]')?.getAttribute("data-agent-id");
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

    const surface = container.querySelector('[data-testid="mock-task-detail-surface"]');
    expect(surface?.getAttribute("data-agent-id")).toBe("agent-mayer");
    expect(surface?.getAttribute("data-project-id")).toBe("project-a");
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
      expect(container.querySelector('[data-testid="mock-task-detail-surface"]')?.getAttribute("data-agent-id")).toBe(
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
      expect(container.querySelector('[data-testid="mock-task-detail-surface"]')?.getAttribute("data-agent-id")).toBe(
        "agent-mayer",
      );
    });

    expect(container.querySelector("h1")?.textContent).toContain("Cloud Console");
    expect(mockPanelState.panelVisible).toBe(true);

    renderProject(PROJECT_A, "agent-mayer");
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="mock-task-detail-surface"]')?.getAttribute("data-agent-id")).toBe(
        "agent-alpha",
      );
    });
    expect(mockPanelState.panelVisible).toBe(false);
  });

  it("keeps Project settings reachable from the header kebab menu", async () => {
    renderProject(PROJECT_A, "agent-mayer");
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="project-chat-actions-menu"]')).not.toBeNull();
    });

    const menuTrigger = container.querySelector<HTMLButtonElement>('[data-testid="project-chat-actions-menu"]')!;
    expect(menuTrigger).not.toBeNull();
    act(() => {
      menuTrigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
      menuTrigger.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
    });

    const settingsLink = document.body.querySelector<HTMLAnchorElement>('[data-testid="project-settings-link"]');
    expect(settingsLink).not.toBeNull();
    expect(settingsLink?.getAttribute("href")).toBe("/projects/paperclip-core/configuration");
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
      const surface = container.querySelector('[data-testid="mock-task-detail-surface"]');
      expect(surface?.getAttribute("data-page-context-entity-id")).toBe("project-a");
      expect(surface?.getAttribute("data-page-context-url")).toBe("/projects/paperclip-core");
    });

    renderProject(PROJECT_B, "agent-mayer");
    await vi.waitFor(() => {
      const surface = container.querySelector('[data-testid="mock-task-detail-surface"]');
      expect(surface?.getAttribute("data-page-context-entity-id")).toBe("project-b");
      expect(surface?.getAttribute("data-page-context-url")).toBe("/projects/cloud-console");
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
    act(() => flushRecipient(true));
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
    act(() => flushRecipient(false));
    act(() => flushRecipient(true));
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

  it("shows other conversations once, hides the open one, and fills in older pages", async () => {
    const entry = (id: string, laneId: string | null, second: number): ProjectChatTimelineEntry => ({
      id, laneId, kind: "message", body: id, replyTo: null, attachments: [],
      author: { type: "user", id: "user-2", name: "Sam" },
      recipient: { type: "agent", id: "agent-mayer", name: "Mayer" },
      createdAt: new Date(Date.UTC(2026, 0, 5, 9, 0, second)).toISOString(),
    });
    const lane = (issueId: string, mine: boolean): ProjectChatLane => ({
      issueId, mine, agentId: "agent-mayer", agentName: "Mayer", userId: mine ? USER_ID : "user-2",
      userName: mine ? "Dana" : "Sam", working: false, needsRetry: false, pendingQuestions: 0,
    });
    const own = "lane-project-a-agent-mayer";
    const lanes = [lane(own, true), lane("lane-sam", false)];
    vi.mocked(projectsApi.listChatTimeline).mockImplementation(async (_projectId, cursor) => cursor
      ? { lanes, nextCursor: null, entries: [entry("sam-1", "lane-sam", 1), entry("own-2", own, 2), entry("sam-3", "lane-sam", 3)] }
      : { lanes, nextCursor: "older", entries: [entry("sam-3", "lane-sam", 3), entry("people-4", null, 4), entry("own-5", own, 5)] });
    renderProject(PROJECT_A);
    await vi.waitFor(() => expect(latestTimeline?.entries.map((item) => item.id)).toEqual(["sam-3", "people-4"]));
    expect(latestTimeline!.otherLanes.map((item) => item.issueId)).toEqual(["lane-sam"]);
    expect(latestTimeline!.windowStart).toBe(Date.UTC(2026, 0, 5, 9, 0, 3));
    await act(async () => { await latestTimeline!.loadOlder(); });
    await vi.waitFor(() => expect(latestTimeline!.entries.map((item) => item.id)).toEqual(["sam-1", "sam-3", "people-4"]));
    expect(latestTimeline!.windowStart).toBe(-Infinity);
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
});
