// @vitest-environment jsdom

import { act, type KeyboardEvent, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { issueListBroadcastExclusions } from "@/lib/live-invalidation-policy";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { accountSessionQueryOptions } from "@/api/companies-query";
import { CommandPalette } from "./CommandPalette";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";

const api = vi.hoisted(() => ({
  listIssues: vi.fn(),
  listCompactIssues: vi.fn(),
  listLabels: vi.fn(),
  listAgents: vi.fn(),
  listProjects: vi.fn(),
  getSession: vi.fn(),
  getExperimental: vi.fn(),
  navigate: vi.fn(),
}));

const commandHarness = vi.hoisted(() => ({
  onOpenChange: null as ((open: boolean) => void) | null,
  onValueChange: null as ((value: string) => void) | null,
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    list: api.listIssues,
    listCompact: api.listCompactIssues,
    listLabels: api.listLabels,
  },
}));
vi.mock("@/api/agents", () => ({ agentsApi: { list: api.listAgents } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: api.listProjects } }));
vi.mock("@/api/auth", () => ({ authApi: { getSession: api.getSession } }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: api.getExperimental } }));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: COMPANY_ID }),
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn(), openNewAgent: vi.fn() }),
}));
vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }),
}));
vi.mock("@/hooks/useCombinedInboxTasksEnabled", () => ({
  useCombinedInboxTasksEnabled: () => ({ enabled: false }),
}));
vi.mock("@/hooks/useResponsibilitiesEnabled", () => ({
  useResponsibilitiesEnabled: () => ({ enabled: false }),
}));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children?: ReactNode; [key: string]: unknown }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useNavigate: () => api.navigate,
  useLocation: () => ({ pathname: "/ACME/issues", search: "", hash: "" }),
}));
vi.mock("@/components/AgentIdentity", () => ({
  AgentIdentity: ({ agent }: { agent: { name: string } }) => <span>{agent.name}</span>,
}));
vi.mock("@/components/ui/command", () => ({
  CommandDialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: ReactNode;
  }) => {
    commandHarness.onOpenChange = onOpenChange ?? null;
    return open ? <div data-command-dialog>{children}</div> : null;
  },
  CommandInput: ({
    value,
    onValueChange,
    onKeyDown,
    placeholder,
  }: {
    value?: string;
    onValueChange?: (value: string) => void;
    onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
    placeholder?: string;
  }) => {
    commandHarness.onValueChange = onValueChange ?? null;
    return (
      <input
        data-command-input
        placeholder={placeholder}
        value={value ?? ""}
        onChange={(event) => onValueChange?.(event.target.value)}
        onKeyDown={onKeyDown}
      />
    );
  },
  CommandList: ({ children }: { children?: ReactNode }) => <div data-command-list>{children}</div>,
  CommandEmpty: ({ children }: { children?: ReactNode }) => <div data-command-empty>{children}</div>,
  CommandGroup: ({ heading, children }: { heading?: string; children?: ReactNode }) => (
    <div data-command-group={heading}>{children}</div>
  ),
  CommandItem: ({
    children,
    onSelect,
    "data-testid": testId,
  }: {
    children?: ReactNode;
    onSelect?: () => void;
    "data-testid"?: string;
  }) => (
    <button type="button" data-testid={testId} onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
  CommandSeparator: () => <hr />,
}));

function makeCompactTask(id: string, identifier: string, title: string) {
  return {
    id,
    companyId: COMPANY_ID,
    identifier,
    title,
    assigneeAgentId: null,
  };
}

async function openPaletteWithShortcut() {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
  });
}

async function setPaletteQuery(value: string) {
  await act(async () => {
    commandHarness.onValueChange?.(value);
  });
}

describe("CommandPalette query bounds and search debouncing", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    commandHarness.onOpenChange = null;
    commandHarness.onValueChange = null;

    api.listIssues.mockResolvedValue([]);
    api.listCompactIssues.mockResolvedValue([
      makeCompactTask("issue-1", "ACME-1", "Tighten command palette query"),
    ]);
    api.listLabels.mockResolvedValue([{ id: "label-1", name: "bug" }]);
    api.listAgents.mockResolvedValue([]);
    api.listProjects.mockResolvedValue([]);
    api.getSession.mockResolvedValue({ user: { id: "user-1" } });
    api.getExperimental.mockResolvedValue({ enableExperimentalFileViewer: false });

    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  });

  it("bounds empty-input tasks to index projection with limit 10, skips labels on open, and reuses cached tasks across toggles", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPaletteWithShortcut();

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Tighten command palette query");
    });

    expect(api.listIssues).not.toHaveBeenCalled();
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(api.listCompactIssues).toHaveBeenCalledWith(
      COMPANY_ID,
      { projection: "index", limit: 10 },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(api.listLabels).not.toHaveBeenCalled();

    // Closing and reopening within staleTime reuses cached tasks without re-fetching.
    await act(async () => {
      commandHarness.onOpenChange?.(false);
    });
    await openPaletteWithShortcut();

    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(api.listIssues).not.toHaveBeenCalled();
    expect(api.listLabels).not.toHaveBeenCalled();
  });

  it("debounces keystroke search so typing a 4-character query fires one bounded index search", async () => {
    vi.useFakeTimers();

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPaletteWithShortcut();
    await act(async () => {
      await Promise.resolve();
    });

    api.listCompactIssues.mockClear();
    api.listIssues.mockClear();
    api.listCompactIssues.mockResolvedValue([
      makeCompactTask("issue-2", "ACME-2", "Searchable task result"),
    ]);

    await setPaletteQuery("t");
    await act(async () => {
      vi.advanceTimersByTime(40);
    });
    await setPaletteQuery("te");
    await act(async () => {
      vi.advanceTimersByTime(40);
    });
    await setPaletteQuery("tes");
    await act(async () => {
      vi.advanceTimersByTime(40);
    });
    await setPaletteQuery("test");

    // Still inside the debounce window: zero search requests fired.
    expect(api.listCompactIssues).not.toHaveBeenCalled();
    expect(api.listIssues).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(api.listCompactIssues).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(api.listIssues).not.toHaveBeenCalled();
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(api.listCompactIssues).toHaveBeenCalledWith(
      COMPANY_ID,
      {
        q: "test",
        limit: 10,
        projection: "index",
        includeRoutineExecutions: true,
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(container.textContent).toContain("Searchable task result");

    // Replacing the query immediately hides previous matches during the debounce window
    // so stale tasks cannot be selected as matches for the new input.
    await setPaletteQuery("next");
    expect(container.textContent).not.toContain("Searchable task result");
  });

  it("invalidates cached recent tasks on routine issue list broadcasts", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPaletteWithShortcut();
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Tighten command palette query");
    });
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);

    await act(async () => {
      commandHarness.onOpenChange?.(false);
    });

    api.listCompactIssues.mockResolvedValue([
      makeCompactTask("issue-fresh", "ACME-9", "Newly created live task"),
    ]);

    const exclusions = issueListBroadcastExclusions(COMPANY_ID);
    await act(async () => {
      await client.invalidateQueries({
        queryKey: queryKeys.issues.list(COMPANY_ID),
        predicate: (query) =>
          !exclusions.some((prefix) =>
            prefix.every((part, idx) => query.queryKey[idx] === part),
          ),
      });
    });

    await openPaletteWithShortcut();
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Newly created live task");
    });
    expect(api.listCompactIssues).toHaveBeenCalledTimes(2);
  });

  it("defers label fetching until the query includes a label: operator", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPaletteWithShortcut();
    await setPaletteQuery("deploy");
    expect(api.listLabels).not.toHaveBeenCalled();

    await setPaletteQuery("label:bug");
    await vi.waitFor(() => {
      expect(api.listLabels).toHaveBeenCalledTimes(1);
    });
    expect(api.listLabels).toHaveBeenCalledWith(COMPANY_ID);
  });

  it("does not send an unresolved label: token as literal quick search while labels are still loading", async () => {
    vi.useFakeTimers();
    api.listLabels.mockImplementation(() => new Promise<never>(() => {}));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPaletteWithShortcut();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    api.listCompactIssues.mockClear();

    await setPaletteQuery("label:bug");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    expect(api.listLabels).toHaveBeenCalledTimes(1);
    expect(api.listCompactIssues).not.toHaveBeenCalled();
  });

  it("still runs quick search if the deferred labels request fails", async () => {
    vi.useFakeTimers();
    api.listLabels.mockRejectedValue(new Error("labels unavailable"));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPaletteWithShortcut();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    api.listCompactIssues.mockClear();

    await setPaletteQuery("label:bug deploy");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(api.listLabels).toHaveBeenCalledTimes(1);
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
  });

  it("aborts superseded in-flight quick-search requests when the query changes or the palette closes", async () => {
    vi.useFakeTimers();

    const signalsByQuery = new Map<string, AbortSignal>();
    const resolversByQuery = new Map<string, (value: ReturnType<typeof makeCompactTask>[]) => void>();
    api.listCompactIssues.mockImplementation(
      (_companyId: string, params: { q?: string }, options?: { signal?: AbortSignal }) => {
        if (!params.q) {
          return Promise.resolve([makeCompactTask("issue-1", "ACME-1", "Recent task")]);
        }
        if (options?.signal) signalsByQuery.set(params.q, options.signal);
        return new Promise<ReturnType<typeof makeCompactTask>[]>((resolve) => {
          resolversByQuery.set(params.q!, resolve);
        });
      },
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPaletteWithShortcut();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await setPaletteQuery("slack");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(signalsByQuery.get("slack")?.aborted).toBe(false);

    await setPaletteQuery("deadlock");
    expect(signalsByQuery.get("slack")?.aborted).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(signalsByQuery.get("deadlock")?.aborted).toBe(false);

    await act(async () => {
      commandHarness.onOpenChange?.(false);
    });
    expect(signalsByQuery.get("deadlock")?.aborted).toBe(true);
  });

  it("reuses warm companyProjectsQuery and accountSessionQueryOptions caches beyond 30s without refetching on Cmd+K", async () => {
    vi.useFakeTimers();
    const t0 = new Date("2026-01-10T12:00:00.000Z");
    vi.setSystemTime(t0);

    // Seed caches 45s in the past: older than PALETTE_QUERY_STALE_TIME_MS (30s),
    // but well inside the shared 2-minute staleTime for projects and session.
    const warmedAt = t0.getTime() - 45_000;
    client.setQueryData(
      companyProjectsQuery(COMPANY_ID).queryKey,
      [
        {
          id: "proj-1",
          companyId: COMPANY_ID,
          urlKey: "warm-cached-project",
          name: "Warm Cached Project",
          description: "Loaded by sidebar",
          archivedAt: null,
        } as unknown as Project,
      ],
      { updatedAt: warmedAt },
    );
    client.setQueryData(
      accountSessionQueryOptions.queryKey,
      { user: { id: "user-1" }, session: { userId: "user-1" } },
      { updatedAt: warmedAt },
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPaletteWithShortcut();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(api.listProjects).not.toHaveBeenCalled();
    expect(api.getSession).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Warm Cached Project");
  });

  it("bounds work and rendered DOM items across repeated typing on a 500-agent roster", async () => {
    let urlKeyReads = 0;
    const largeRoster = Array.from({ length: 499 }, (_, idx) => {
      const agent = {
        id: `agent-${idx + 1}`,
        name: `Agent ${idx + 1}`,
        role: "engineer",
        title: `Engineer ${idx + 1}`,
        status: "idle",
      };
      Object.defineProperty(agent, "urlKey", {
        enumerable: true,
        get() {
          urlKeyReads += 1;
          return `agent-${idx + 1}`;
        },
      });
      return agent;
    });
    const mira = {
      id: "agent-500",
      name: "Mira Vale",
      role: "engineer",
      title: "Staff Engineer",
      status: "idle",
    };
    Object.defineProperty(mira, "urlKey", {
      enumerable: true,
      get() {
        urlKeyReads += 1;
        return "mira-vale-2";
      },
    });
    largeRoster.push(mira);
    api.listAgents.mockResolvedValue(largeRoster);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPaletteWithShortcut();
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Agent 1");
    });

    const readsAfterInitialRender = urlKeyReads;
    for (const q of ["a", "ag", "age", "agen", "agent"]) {
      await setPaletteQuery(q);
      const renderedMatches = container.querySelectorAll('[data-testid="command-agent-match"]');
      expect(renderedMatches.length).toBeLessThanOrEqual(8);
      expect(renderedMatches.length).toBeGreaterThan(0);
    }

    await setPaletteQuery("vale-2");
    const miraMatches = container.querySelectorAll('[data-testid="command-agent-match"]');
    expect(miraMatches).toHaveLength(1);
    expect(miraMatches[0]?.querySelector("a[href]")?.getAttribute("href")).toBe("/chats/mira-vale-2");

    expect(api.listAgents).toHaveBeenCalledTimes(1);
    expect(urlKeyReads - readsAfterInitialRender).toBeLessThanOrEqual(8 * 6 + 2);
  });
});
