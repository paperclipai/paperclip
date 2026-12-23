// @vitest-environment jsdom

import { Profiler, type AnchorHTMLAttributes, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, AgentSkillSnapshot, CompanySkillListItem } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { api, ApiError } from "@/api/client";
import { queryKeys } from "@/lib/queryKeys";
import { agentOverviewSkillsSnapshotQueryOptions } from "../agent-detail/overview-queries";
import { AgentSkillsTab } from "./AgentSkillsTab";

const mockAgentsApi = vi.hoisted(() => ({
  skills: vi.fn(),
  syncSkills: vi.fn(),
}));

const mockCompanySkillsApi = vi.hoisted(() => ({
  list: vi.fn(),
  versions: vi.fn(),
}));

const mockInstanceSettingsApi = vi.hoisted(() => ({
  getExperimental: vi.fn(),
}));

vi.mock("../../api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

vi.mock("../../api/companySkills", () => ({
  companySkillsApi: mockCompanySkillsApi,
}));

vi.mock("../../api/instanceSettings", () => ({
  instanceSettingsApi: mockInstanceSettingsApi,
}));

vi.mock("@/lib/router", () => ({
  Link: ({
    children,
    to,
    ...props
  }: {
    children?: ReactNode;
    to: string;
  } & AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
  flushSync(() => {});
}

function makeAgent(adapterType: string): Agent {
  return {
    id: "agent-1",
    companyId: "company-1",
    name: "Worker",
    urlKey: "worker",
    role: "engineer",
    title: null,
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType,
    adapterConfig: adapterType === "paperclip_runner" ? { provider: "codex" } : {},
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    permissions: { canCreateAgents: false },
    lastHeartbeatAt: null,
    metadata: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

function makeLibrarySkills(count: number): CompanySkillListItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `skill-${idx + 1}`,
    companyId: "company-1",
    key: `org/skill-${idx + 1}`,
    slug: `skill-${idx + 1}`,
    name: `Skill ${idx + 1}`,
    description: `Description for skill ${idx + 1}`,
    tagline: null,
    sourceType: "managed",
    sourceLocator: null,
    sourceRef: null,
    trustLevel: "markdown_only",
    compatibility: "compatible",
    fileInventory: [],
    metadata: null,
    folderId: null,
    categories: [],
    iconUrl: null,
    color: null,
    authorName: null,
    sourceLabel: null,
    starCount: 0,
    installCount: 0,
    attachedAgentCount: 0,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  })) as unknown as CompanySkillListItem[];
}

function makeSnapshot(desiredSkills: string[]): AgentSkillSnapshot {
  return {
    adapterType: "paperclip_runner",
    supported: true,
    mode: "ephemeral",
    desiredSkills,
    desiredSkillEntries: desiredSkills.map((key) => ({ key, versionId: null })),
    entries: [],
    warnings: [],
  };
}

describe("AgentSkillsTab Pinned vs Library UX", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableBetaSkills: false });
    mockCompanySkillsApi.versions.mockResolvedValue([]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  async function renderTab(agent: Agent, libraryCount: number, desiredCount: number) {
    const library = makeLibrarySkills(libraryCount);
    const desired = library.slice(0, desiredCount).map((skill) => skill.key);
    vi.spyOn(api, "get").mockResolvedValue(library);
    mockAgentsApi.skills.mockResolvedValue(makeSnapshot(desired));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AgentSkillsTab agent={agent} companyId="company-1" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    return { queryClient, library, desired };
  }

  it("frames sections as Pinned (always-on) and Library (on-demand) for Native Runner agents", async () => {
    await renderTab(makeAgent("paperclip_runner"), 4, 2);

    expect(container.textContent).toContain("Pinned (always-on)");
    expect(container.textContent).toContain("Library (on-demand)");
    expect(container.textContent).toContain("2 pinned");
    expect(container.textContent).toContain("search_skills");
    expect(container.textContent).not.toContain("Enabled on this agent");
  });

  it("keeps Enabled/Available framing for legacy adapters without on-demand search", async () => {
    await renderTab(makeAgent("claude_local"), 4, 2);

    expect(container.textContent).toContain("Enabled on this agent");
    expect(container.textContent).toContain("Available from the library");
    expect(container.textContent).not.toContain("Pinned (always-on)");
  });

  it("keeps Enabled/Available framing for paperclip_runner muse agents without on-demand search", async () => {
    const museAgent: Agent = {
      ...makeAgent("paperclip_runner"),
      adapterConfig: { provider: "muse" },
    };
    await renderTab(museAgent, 4, 2);

    expect(container.textContent).toContain("Enabled on this agent");
    expect(container.textContent).toContain("Available from the library");
    expect(container.textContent).not.toContain("Pinned (always-on)");
    expect(container.textContent).not.toContain("search_skills");
  });

  it("shows a non-blocking soft warning banner above 10 pinned skills with an unpin action", async () => {
    mockAgentsApi.syncSkills.mockResolvedValue(makeSnapshot([]));
    await renderTab(makeAgent("paperclip_runner"), 13, 11);

    expect(container.textContent).toContain("11 skills pinned");
    expect(container.textContent).toContain("10");

    const unpinButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Unpin all to library"),
    );
    expect(unpinButton).toBeTruthy();

    flushSync(() => {
      unpinButton!.click();
    });
    await flushReact();

    expect(container.textContent).toContain("0 pinned");
    expect(container.textContent).not.toContain("11 skills pinned");
  });

  it("does not show the over-budget warning banner at 10 pinned skills", async () => {
    await renderTab(makeAgent("paperclip_runner"), 12, 10);

    expect(container.textContent).not.toContain("Unpin all to library");
  });

  it("reuses the warmed overview agent skills snapshot cache without issuing a duplicate GET /agents/:id/skills", async () => {
    const agent = makeAgent("paperclip_runner");
    const library = makeLibrarySkills(3);
    const desired = [library[0]!.key];
    vi.spyOn(api, "get").mockResolvedValue(library);
    mockAgentsApi.skills.mockResolvedValue(makeSnapshot(desired));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    // Simulate AgentDetail Overview warming the canonical agent.id skills snapshot
    await queryClient.ensureQueryData(
      agentOverviewSkillsSnapshotQueryOptions({
        companyId: "company-1",
        agentId: agent.id,
        enabled: true,
      }),
    );
    expect(mockAgentsApi.skills).toHaveBeenCalledTimes(1);

    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AgentSkillsTab agent={agent} companyId="company-1" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.skills).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("1 pinned");
  });

  it("preserves skills attached externally via CompanySkills when returning to AgentSkillsTab within 30s and toggling another skill", async () => {
    const agent = makeAgent("paperclip_runner");
    const library = makeLibrarySkills(3);
    const initialDesired = [library[0]!.key];
    const afterExternalAttach = [library[0]!.key, library[1]!.key];
    const afterToggleThird = [library[0]!.key, library[1]!.key, library[2]!.key];

    vi.spyOn(api, "get").mockResolvedValue(library);
    mockAgentsApi.skills.mockResolvedValueOnce(makeSnapshot(initialDesired));
    mockAgentsApi.syncSkills.mockResolvedValue(makeSnapshot(afterToggleThird));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    // 1. User visits AgentSkillsTab (warms 30s fresh cache with [skill-1])
    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AgentSkillsTab agent={agent} companyId="company-1" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    expect(container.textContent).toContain("1 pinned");

    // 2. User leaves AgentSkillsTab and attaches skill-2 via CompanySkills, which updates & invalidates the shared cache
    flushSync(() => {
      root.render(<div />);
    });
    const updatedSnapshot = makeSnapshot(afterExternalAttach);
    mockAgentsApi.skills.mockResolvedValueOnce(updatedSnapshot);
    queryClient.setQueryData(queryKeys.agents.skills(agent.id), updatedSnapshot);
    await queryClient.invalidateQueries({ queryKey: queryKeys.agents.skills(agent.id) });

    // 3. User returns to AgentSkillsTab within 30s and toggles skill-3 ON
    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AgentSkillsTab agent={agent} companyId="company-1" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    expect(container.textContent).toContain("2 pinned");

    const switches = [...container.querySelectorAll("button[role='switch']")] as HTMLButtonElement[];
    const thirdToggle = switches.find((button) => button.getAttribute("aria-checked") === "false");
    expect(thirdToggle).toBeTruthy();

    flushSync(() => {
      thirdToggle!.click();
    });
    await new Promise((resolve) => window.setTimeout(resolve, 400));
    await flushReact();

    expect(mockAgentsApi.syncSkills).toHaveBeenCalledWith(
      agent.id,
      afterToggleThird,
      "replace",
      "company-1",
    );
  });

  it("surfaces HTTP 422 agent_skill_limit_exceeded errors cleanly", async () => {
    const limitMessage = "Too many pinned skills for AWS AgentCore (50 selected; maximum is 49).";
    mockAgentsApi.syncSkills.mockRejectedValue(
      new ApiError(limitMessage, 422, {
        error: limitMessage,
        code: "agent_skill_limit_exceeded",
        provider: "aws_agentcore",
        limit: 49,
        current: 50,
      }),
    );

    await renderTab(makeAgent("paperclip_runner"), 3, 1);

    const toggle = container.querySelectorAll("button[role='switch']")[1] as HTMLButtonElement | undefined;
    expect(toggle).toBeTruthy();
    flushSync(() => {
      toggle!.click();
    });

    // Wait past the 250ms autosave debounce
    await new Promise((resolve) => window.setTimeout(resolve, 350));
    await flushReact();

    expect(container.textContent).toContain("Skill limit exceeded");
    expect(container.textContent).toContain(limitMessage);
  });

  it("reuses fresh companySkills, experimentalSettings, and paperclipVersions caches across remounts and refreshes on invalidation", async () => {
    const agent = makeAgent("codex_local");
    const coreSkill: CompanySkillListItem = {
      ...makeLibrarySkills(1)[0]!,
      id: "skill-core",
      key: "paperclipai/paperclip/paperclip",
      slug: "paperclip",
      name: "Paperclip",
    };
    const snapshot: AgentSkillSnapshot = {
      adapterType: agent.adapterType,
      supported: true,
      mode: "ephemeral",
      desiredSkills: [coreSkill.key],
      entries: [],
      warnings: [],
    };
    mockAgentsApi.skills.mockResolvedValue(snapshot);
    const getSpy = vi.spyOn(api, "get").mockResolvedValue([coreSkill]);
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableBetaSkills: true });
    mockCompanySkillsApi.versions.mockResolvedValue([
      {
        id: "ver-1",
        versionNumber: 1,
        releaseId: "rel-1",
        releaseName: "v1.0.0-beta.1",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ]);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AgentSkillsTab agent={agent} companyId="company-1" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(mockInstanceSettingsApi.getExperimental).toHaveBeenCalledTimes(1);
    expect(mockCompanySkillsApi.versions).toHaveBeenCalledTimes(1);

    // Unmount and remount within staleTime window -> 0 extra fetches.
    flushSync(() => {
      root.render(<div />);
    });
    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AgentSkillsTab agent={agent} companyId="company-1" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(mockInstanceSettingsApi.getExperimental).toHaveBeenCalledTimes(1);
    expect(mockCompanySkillsApi.versions).toHaveBeenCalledTimes(1);

    // Invalidation on the companySkills prefix refreshes both list and versions immediately.
    await queryClient.invalidateQueries({ queryKey: queryKeys.companySkills.list("company-1") });
    await flushReact();

    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(mockCompanySkillsApi.versions).toHaveBeenCalledTimes(2);
  });

  it("forwards AbortSignal to AgentSkillsTab read queries and aborts in-flight requests on unmount", async () => {
    const agent = makeAgent("paperclip_runner");
    let skillsSignal: AbortSignal | undefined;
    let listSignal: AbortSignal | undefined;
    let experimentalSignal: AbortSignal | undefined;

    mockAgentsApi.skills.mockImplementation(
      (_agentId: string, _companyId?: string, options?: { signal?: AbortSignal }) => {
        skillsSignal = options?.signal;
        return new Promise(() => {});
      },
    );
    vi.spyOn(api, "get").mockImplementation(
      (_path: string, options?: { signal?: AbortSignal }) => {
        listSignal = options?.signal;
        return new Promise(() => {});
      },
    );
    mockInstanceSettingsApi.getExperimental.mockImplementation(
      (options?: { signal?: AbortSignal }) => {
        experimentalSignal = options?.signal;
        return new Promise(() => {});
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AgentSkillsTab agent={agent} companyId="company-1" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(skillsSignal).toBeInstanceOf(AbortSignal);
    expect(listSignal).toBeInstanceOf(AbortSignal);
    expect(experimentalSignal).toBeInstanceOf(AbortSignal);
    expect(skillsSignal?.aborted).toBe(false);
    expect(listSignal?.aborted).toBe(false);
    expect(experimentalSignal?.aborted).toBe(false);

    flushSync(() => {
      root.unmount();
    });
    expect(skillsSignal?.aborted).toBe(true);
    expect(listSignal?.aborted).toBe(true);
    expect(experimentalSignal?.aborted).toBe(true);
  });

  it("requests /companies/:id/skills?view=list, shares the CompanySkills list cache, and refreshes on prefix invalidation", async () => {
    const agent = makeAgent("paperclip_runner");
    const library = makeLibrarySkills(3);
    const getSpy = vi.spyOn(api, "get").mockResolvedValue(library);
    mockAgentsApi.skills.mockResolvedValue(makeSnapshot([library[0]!.key]));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AgentSkillsTab agent={agent} companyId="company-1" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockCompanySkillsApi.list).not.toHaveBeenCalled();
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledWith(
      "/companies/company-1/skills?view=list",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(container.textContent).toContain("Skill 1");

    await queryClient.invalidateQueries({ queryKey: queryKeys.companySkills.list("company-1") });
    await flushReact();
    expect(getSpy).toHaveBeenCalledTimes(2);

    flushSync(() => {
      root.render(<div />);
    });
    getSpy.mockClear();

    const warmClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    warmClient.setQueryData([...queryKeys.companySkills.list("company-1"), "list"], library);
    warmClient.setQueryData(queryKeys.agents.skills(agent.id), makeSnapshot([library[0]!.key]));

    flushSync(() => {
      root.render(
        <QueryClientProvider client={warmClient}>
          <TooltipProvider>
            <AgentSkillsTab agent={agent} companyId="company-1" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(getSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Skill 1");
  });

  it("searches full descriptions via ?view=list&q on a 240-skill library, surfaces search errors with retry, and bounds render commits", async () => {
    const agent = makeAgent("paperclip_runner");
    const totalSkills = 240;
    const targetIndex = 187;
    const tailNeedle = "tailneedle-187";
    const library = makeLibrarySkills(totalSkills);
    const tailSkill = library[targetIndex]!;
    let failFirstSearch = true;
    let searchCalls = 0;
    const getSpy = vi.spyOn(api, "get").mockImplementation(async (path: string) => {
      if (path === `/companies/company-1/skills?view=list&q=${tailNeedle}`) {
        searchCalls += 1;
        if (failFirstSearch) {
          failFirstSearch = false;
          throw new ApiError("Search backend temporarily unavailable", 500, {
            error: "Search backend temporarily unavailable",
          });
        }
        return [tailSkill];
      }
      return library;
    });
    mockAgentsApi.skills.mockResolvedValue(
      makeSnapshot(library.slice(0, 8).map((skill) => skill.key)),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    let profilerCommits = 0;
    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <Profiler id="agent-skills-tab" onRender={() => { profilerCommits += 1; }}>
              <AgentSkillsTab agent={agent} companyId="company-1" />
            </Profiler>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    const commitsAfterInitialLoad = profilerCommits;
    const input = container.querySelector('input[aria-label="Search skills"]') as HTMLInputElement | null;
    expect(input).toBeTruthy();

    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    flushSync(() => {
      valueSetter?.call(input, tailNeedle);
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await new Promise((resolve) => window.setTimeout(resolve, 250));
    await flushReact();

    expect(searchCalls).toBe(1);
    expect(container.textContent).toContain("Search backend temporarily unavailable");

    const retryButton = [...container.querySelectorAll("button")].find((button) =>
      /retry|try again/i.test(button.textContent ?? ""),
    );
    expect(retryButton).toBeTruthy();

    flushSync(() => {
      retryButton!.click();
    });
    await flushReact();

    expect(searchCalls).toBe(2);
    expect(getSpy).toHaveBeenCalledWith(
      `/companies/company-1/skills?view=list&q=${tailNeedle}`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(container.textContent).toContain(`Skill ${targetIndex + 1}`);
    expect(container.textContent).not.toContain("Search backend temporarily unavailable");
    expect(profilerCommits - commitsAfterInitialLoad).toBeLessThanOrEqual(12);
  });
});
