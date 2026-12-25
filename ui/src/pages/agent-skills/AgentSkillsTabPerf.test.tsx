// @vitest-environment jsdom

import { act, type AnchorHTMLAttributes, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, AgentSkillSnapshot, CompanySkillListItem } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { api } from "@/api/client";
import { SkillCardIcon } from "@/components/SkillCardIcon";
import {
  AGENT_RUNTIME_STATE_STALE_TIME_MS,
  agentRuntimeStateQueryOptions,
} from "@/lib/agent-runtime-state-query";
import {
  readPageContentGates,
  resetPageContentGatesForTest,
} from "@/lib/browser-tracing/page-content-gates";
import {
  isAgentDetailReadinessGateEnabled,
  resolveSkillsTabPageContentReady,
} from "../agent-detail/agent-detail-readiness";
import { agentOverviewSkillsSnapshotQueryOptions } from "../agent-detail/overview-queries";
import { AgentSkillsTab } from "./AgentSkillsTab";

const mockAgentsApi = vi.hoisted(() => ({
  skills: vi.fn(),
  syncSkills: vi.fn(),
  runtimeState: vi.fn(),
}));

const mockCompanySkillsApi = vi.hoisted(() => ({
  list: vi.fn(),
  versions: vi.fn(),
}));

const mockInstanceSettingsApi = vi.hoisted(() => ({
  getExperimental: vi.fn(),
}));

vi.mock("@/api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

vi.mock("@/api/companySkills", () => ({
  companySkillsApi: mockCompanySkillsApi,
}));

vi.mock("@/api/instanceSettings", () => ({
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

function makeAgent(): Agent {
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
    adapterType: "paperclip_runner",
    adapterConfig: { provider: "codex" },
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

function makeSkillItem(key: string, name: string, iconUrl: string | null = null): CompanySkillListItem {
  return {
    id: `id-${key}`,
    companyId: "company-1",
    key,
    slug: name.toLowerCase(),
    name,
    description: `Description for ${name}`,
    tagline: null,
    sourceType: "managed",
    sourceLocator: null,
    sourceRef: null,
    trustLevel: "markdown_only",
    compatibility: "compatible",
    fileInventory: [],
    folderId: null,
    categories: [],
    iconUrl,
    color: null,
    authorName: null,
    sourceLabel: null,
    starCount: 0,
    installCount: 0,
    attachedAgentCount: 0,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  } as unknown as CompanySkillListItem;
}

function makeSnapshot(desiredSkills: string[] = []): AgentSkillSnapshot {
  return {
    adapterType: "paperclip_runner",
    supported: true,
    mode: "ephemeral",
    desiredSkills,
    entries: [],
    warnings: [],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
  }
}

describe("AgentSkillsTab readiness and perf", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    resetPageContentGatesForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now());
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    resetPageContentGatesForTest();
  });

  it("enables AgentDetail readiness gate for skills tab and resolves pure helper states", () => {
    expect(
      isAgentDetailReadinessGateEnabled({
        routeAgentRef: "worker",
        activeView: "skills",
        agentViewKind: "ready",
        isRedirectingToDefaultTab: false,
      }),
    ).toBe(true);

    expect(
      resolveSkillsTabPageContentReady({
        hasCompanyId: true,
        snapshotViewKind: "ready",
        companySkillsViewKind: "loading",
      }),
    ).toBe(false);

    expect(
      resolveSkillsTabPageContentReady({
        hasCompanyId: true,
        snapshotViewKind: "reconnecting",
        companySkillsViewKind: "ready",
      }),
    ).toBe(false);

    expect(
      resolveSkillsTabPageContentReady({
        hasCompanyId: true,
        snapshotViewKind: "error",
        companySkillsViewKind: "ready",
      }),
    ).toBe(true);
  });

  it("keeps readiness false while a first fetch is paused offline without data", async () => {
    mockAgentsApi.skills.mockResolvedValue(makeSnapshot());
    vi.spyOn(api, "get").mockResolvedValue([]);
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableBetaSkills: false });

    onlineManager.setOnline(false);
    try {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <TooltipProvider>
              <AgentSkillsTab agent={makeAgent()} companyId="company-1" />
            </TooltipProvider>
          </QueryClientProvider>,
        );
      });
      await flush();

      expect(readPageContentGates().contentCount).toBe(1);
      expect(readPageContentGates().pendingContentCount).toBe(1);
      expect(readPageContentGates().lastContentReadyAt).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("marks skills tab ready once snapshot and company skills resolve without waiting for beta versions", async () => {
    const snapshotGate = deferred<AgentSkillSnapshot>();
    const skillsGate = deferred<CompanySkillListItem[]>();
    const versionsGate = deferred<unknown[]>();

    mockAgentsApi.skills.mockReturnValue(snapshotGate.promise);
    vi.spyOn(api, "get").mockReturnValue(skillsGate.promise);
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableBetaSkills: true });
    mockCompanySkillsApi.versions.mockReturnValue(versionsGate.promise);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AgentSkillsTab agent={makeAgent()} companyId="company-1" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(readPageContentGates().contentCount).toBe(1);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    snapshotGate.resolve(makeSnapshot(["paperclipai/paperclip/paperclip"]));
    skillsGate.resolve([
      makeSkillItem("paperclipai/paperclip/paperclip", "Paperclip Core"),
    ]);
    await flush();

    expect(readPageContentGates().pendingContentCount).toBe(0);
    expect(readPageContentGates().lastContentReadyAt).not.toBeNull();
    expect(mockCompanySkillsApi.versions).toHaveBeenCalledTimes(1);
  });

  it("does not flash EmptyLibraryCard while company skills load with a warm snapshot cache", async () => {
    const skillsGate = deferred<CompanySkillListItem[]>();
    vi.spyOn(api, "get").mockReturnValue(skillsGate.promise);
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableBetaSkills: false });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(
      agentOverviewSkillsSnapshotQueryOptions({
        companyId: "company-1",
        agentId: "agent-1",
        enabled: true,
      }).queryKey,
      makeSnapshot(),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AgentSkillsTab agent={makeAgent()} companyId="company-1" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(container.textContent).not.toContain("No skills in the organization library");
    expect(readPageContentGates().pendingContentCount).toBe(1);

    skillsGate.resolve([makeSkillItem("org/alpha", "Alpha")]);
    await flush();

    expect(container.textContent).toContain("Alpha");
    expect(readPageContentGates().pendingContentCount).toBe(0);
  });

  it("resolves readiness and renders QueryErrorState when skills query fails", async () => {
    mockAgentsApi.skills.mockRejectedValue(new Error("skills unavailable"));
    vi.spyOn(api, "get").mockResolvedValue([]);
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableBetaSkills: false });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AgentSkillsTab agent={makeAgent()} companyId="company-1" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(readPageContentGates().pendingContentCount).toBe(0);
    expect(container.textContent).toContain("skills unavailable");
    expect(container.textContent).toContain("Retry");
  });

  it("does not stay stuck on loading skeleton when companyId is undefined", async () => {
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableBetaSkills: false });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AgentSkillsTab agent={makeAgent()} companyId={undefined} />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(readPageContentGates().pendingContentCount).toBe(0);
    expect(container.textContent).toContain("No skills in the organization library");
    expect(mockAgentsApi.skills).not.toHaveBeenCalled();
  });

  it("renders lazy-decoded img tags in SkillCardIcon", async () => {
    await act(async () => {
      root.render(
        <SkillCardIcon
          card={{
            key: "org/alpha",
            name: "Alpha",
            slug: "alpha",
            iconUrl: "/assets/alpha.png",
            color: null,
          }}
        />,
      );
    });

    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("loading")).toBe("lazy");
    expect(img?.getAttribute("decoding")).toBe("async");
  });

  it("configures shared runtime-state query options with 30s staleTime and no window focus refetch", async () => {
    mockAgentsApi.runtimeState.mockResolvedValue({ sessionId: "sess-1" });
    const opts = agentRuntimeStateQueryOptions({
      agentId: "agent-1",
      companyId: "company-1",
      enabled: true,
    });
    expect(opts.staleTime).toBe(AGENT_RUNTIME_STATE_STALE_TIME_MS);
    expect(opts.refetchOnWindowFocus).toBe(false);
    expect(opts.enabled).toBe(true);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await queryClient.fetchQuery(opts);
    await queryClient.fetchQuery(opts);
    expect(mockAgentsApi.runtimeState).toHaveBeenCalledTimes(1);
  });
});
