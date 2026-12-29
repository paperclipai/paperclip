// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { minichatPageContextSchema, type Agent, type Issue, type MinichatPageContextPayload, type Project } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { agentChatsApi } from "@/api/agentChats";
import { BreadcrumbBar } from "@/components/BreadcrumbBar";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { PrimaryAgentPresentationProvider } from "@/components/primary-agent/PrimaryAgentPresentation";
import { agentChatsListQuery, AGENT_CHATS_STALE_TIME_MS } from "@/lib/agent-chats-query";
import { saveExperimentalProjectBasedChats } from "@/lib/experimental-project-based-chats";
import {
  clearProjectChatPreferenceMemory,
  readProjectChatPreference,
} from "@/lib/project-chat-preferences";
import { queryKeys } from "@/lib/queryKeys";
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

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: vi.fn(async () => AGENTS),
  },
}));

vi.mock("@/api/agentChats", () => ({
  agentChatsApi: {
    list: vi.fn(async () => [] as Issue[]),
    get: vi.fn(async () => null),
    ensure: vi.fn(async (_companyId: string, agentId: string) => ({
      id: `chat-issue-${agentId}`,
      companyId: COMPANY_ID,
      conversationAgentId: agentId,
      conversationUserId: USER_ID,
      title: `Chat with ${agentId}`,
      status: "in_review",
    }) as Issue),
  },
}));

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

const EMPTY_PINS = { orderedKeys: [] as string[], error: null, reorder: vi.fn() };
vi.mock("@/components/AgentChatPin", () => ({
  useAgentChatPins: () => EMPTY_PINS,
  agentChatPinKey: (companyId: string, agentId: string) => `agent-chat:${companyId}:${agentId}`,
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
        Chat with {props.conversation?.agent.name}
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
    saveExperimentalProjectBasedChats(false);
    clearProjectChatPreferenceMemory();
    vi.mocked(agentsApi.list).mockResolvedValue(AGENTS);
    vi.mocked(agentChatsApi.list).mockResolvedValue([]);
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

  function renderProject(project: Project, primaryAgentId: string | null = "agent-mayer") {
    const primaryAgent = AGENTS.find((agent) => agent.id === primaryAgentId) ?? null;
    act(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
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

  it("defaults to the user's primary agent, opens the right sidebar by default, and renders project + agent picker in the header", async () => {
    renderProject(PROJECT_A, "agent-mayer");

    await vi.waitFor(() => {
      const switcher = container.querySelector<HTMLButtonElement>('[data-desktop-contextual-nav="agent-chat"]');
      expect(switcher?.textContent).toContain("Mayer");
    });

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
      expect(container.querySelector('[data-desktop-contextual-nav="agent-chat"]')?.textContent).toContain("Mayer");
    });

    // Switch Project A's agent to Alpha.
    const switcher = container.querySelector<HTMLButtonElement>('[data-desktop-contextual-nav="agent-chat"]')!;
    act(() => {
      switcher.click();
    });
    const alphaOption = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes("Alpha"),
    ) as HTMLElement | undefined;
    expect(alphaOption).toBeTruthy();
    act(() => {
      alphaOption!.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="mock-task-detail-surface"]')?.getAttribute("data-agent-id")).toBe(
        "agent-alpha",
      );
    });

    // Close right sidebar on Project A.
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

    // Navigate to Project B: should default to primary agent (Mayer) and right sidebar open!
    renderProject(PROJECT_B, "agent-mayer");
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="mock-task-detail-surface"]')?.getAttribute("data-agent-id")).toBe(
        "agent-mayer",
      );
    });

    expect(container.querySelector("h1")?.textContent).toContain("Cloud Console");
    expect(mockPanelState.panelVisible).toBe(true);

    // Return to Project A: should restore Alpha and right sidebar closed!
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

  it("shares the canonical agentChatsListQuery options and stays bounded over a 300-agent roster", async () => {
    const sharedOptions = agentChatsListQuery(COMPANY_ID, USER_ID);
    expect(sharedOptions.queryKey).toEqual(queryKeys.agentChats.list(COMPANY_ID, USER_ID));
    expect(sharedOptions.staleTime).toBe(AGENT_CHATS_STALE_TIME_MS);
    expect(sharedOptions.refetchOnWindowFocus).toBe(false);

    saveExperimentalProjectBasedChats(true);
    const AGENT_COUNT = 300;
    let nameReads = 0;
    const MAX_NAME_READS = AGENT_COUNT * 40;
    const largeRoster: Agent[] = Array.from({ length: AGENT_COUNT }, (_, idx) => {
      const label = `Teammate ${String(AGENT_COUNT - idx).padStart(3, "0")}`;
      const agent = {
        id: `agent-${idx}`,
        companyId: COMPANY_ID,
        urlKey: `teammate-${idx}`,
        role: "engineer",
        title: "Engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
      } as Agent;
      Object.defineProperty(agent, "name", {
        enumerable: true,
        get() {
          nameReads += 1;
          if (nameReads > MAX_NAME_READS) {
            throw new Error(`Exceeded deterministic roster name read budget (${nameReads} > ${MAX_NAME_READS})`);
          }
          return label;
        },
      });
      return agent;
    });
    const largeChats: Issue[] = Array.from({ length: 120 }, (_, idx) => ({
      id: `chat-${idx}`,
      companyId: COMPANY_ID,
      conversationAgentId: `agent-${idx}`,
      conversationUserId: USER_ID,
      title: `Chat ${idx}`,
      status: "in_review",
      unreadMessageCount: idx % 3 === 0 ? 1 : 0,
      isUnreadForMe: idx % 3 === 0,
    }) as Issue);

    vi.mocked(agentsApi.list).mockResolvedValue(largeRoster);
    vi.mocked(agentChatsApi.list).mockResolvedValue(largeChats);

    try {
      const primaryAgent = largeRoster[150]!;
      act(() => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <PrimaryAgentPresentationProvider
                value={{
                  companyId: COMPANY_ID,
                  primaryAgentId: primaryAgent.id,
                  primaryAgent,
                  loading: false,
                  onChange: vi.fn(),
                }}
              >
                <BreadcrumbProvider companyName="Paperclip">
                  <BreadcrumbBar showPropertiesToggle />
                  <ProjectChatView
                    key={PROJECT_A.id}
                    project={PROJECT_A}
                    companyId={COMPANY_ID}
                    canonicalProjectRef={PROJECT_A.urlKey}
                  />
                </BreadcrumbProvider>
              </PrimaryAgentPresentationProvider>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });

      await vi.waitFor(() => {
        const switcher = container.querySelector<HTMLButtonElement>('[data-desktop-contextual-nav="agent-chat"]');
        expect(switcher?.textContent).toContain("Teammate 150");
      });

      const switcher = container.querySelector<HTMLButtonElement>('[data-desktop-contextual-nav="agent-chat"]')!;
      act(() => {
        switcher.click();
      });
      await vi.waitFor(() => {
        expect(document.body.querySelectorAll('[role="option"]').length).toBeGreaterThanOrEqual(AGENT_COUNT);
      });

      expect(nameReads).toBeGreaterThan(0);
      expect(nameReads).toBeLessThanOrEqual(MAX_NAME_READS);

      // Closing the popover must remain strictly linear (no quadratic scan or O(N log N) re-sort).
      const readsWhenOpen = nameReads;
      act(() => {
        switcher.click();
      });
      await flush();
      expect(nameReads - readsWhenOpen).toBeLessThanOrEqual(AGENT_COUNT * 4);
    } finally {
      saveExperimentalProjectBasedChats(false);
    }
  });

  it("keeps the conversation prop referentially stable across PanelContext re-renders so TaskDetailSurface openPanel cannot loop", async () => {
    saveExperimentalProjectBasedChats(true);
    try {
      renderProject(PROJECT_A);
      await vi.waitFor(() => {
        expect(surfaceSpy).toHaveBeenCalled();
      });
      const before = surfaceSpy.mock.calls.at(-1)?.[0]?.conversation;
      expect(before).toBeTruthy();

      // Trigger a PanelContext re-render (as openPanel() does when TaskDetailSurface mounts the right sidebar).
      act(() => {
        for (const listener of mockPanelState.listeners) listener();
      });
      await flush();

      const after = surfaceSpy.mock.calls.at(-1)?.[0]?.conversation;
      expect(after).toBe(before);
    } finally {
      saveExperimentalProjectBasedChats(false);
    }
  });
});
