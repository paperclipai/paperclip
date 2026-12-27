// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { aiConnectionsApi } from "@/api/ai-connections";
import { projectsApi } from "@/api/projects";
import { useAgentRosterFilters } from "@/components/agents/AgentRosterFilters";
import { queryKeys } from "@/lib/queryKeys";
import { useStandardMarkdownMentionOptions } from "./useStandardMarkdownMentionOptions";

vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: vi.fn(),
  },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    list: vi.fn(),
  },
}));

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    list: vi.fn(),
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function MentionConsumer({ companyId }: { companyId?: string }) {
  const options = useStandardMarkdownMentionOptions({ companyId });
  return <div data-testid="mentions">{options.map((option) => option.name).join(",")}</div>;
}

function RosterFiltersConsumer({ companyId }: { companyId: string }) {
  const { options } = useAgentRosterFilters(companyId, []);
  return <div data-testid="filters">{options.createdBy.map((option) => option.label).join(",")}</div>;
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("useStandardMarkdownMentionOptions query deduplication", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
        },
      },
    });
    vi.clearAllMocks();
    vi.mocked(agentsApi.list).mockResolvedValue([
      { id: "agent-1", name: "Builder", status: "idle", icon: "bot" },
    ] as never);
    vi.mocked(projectsApi.list).mockResolvedValue([
      { id: "proj-1", name: "Core", archivedAt: null, color: "#000" },
    ] as never);
    vi.mocked(aiConnectionsApi.list).mockResolvedValue([] as never);
    vi.mocked(accessApi.listUserDirectory).mockResolvedValue({
      users: [{ principalId: "user-1", status: "active", user: { id: "user-1", email: null, name: "Alice", image: null } }],
    } as never);
  });

  afterEach(async () => {
    focusManager.setFocused(undefined);
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    container.remove();
    vi.restoreAllMocks();
  });

  it("fetches user directory and agents once across concurrent consumers, remounts, and stale window focus", async () => {
    let nowMs = Date.parse("2026-12-17T08:00:00.000Z");
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MentionConsumer companyId="company-1" />
            <RosterFiltersConsumer companyId="company-1" />
          </QueryClientProvider>,
        );
      });
      await flush();

      expect(accessApi.listUserDirectory).toHaveBeenCalledTimes(1);
      expect(agentsApi.list).toHaveBeenCalledTimes(1);
      expect(projectsApi.list).toHaveBeenCalledTimes(1);
      expect(vi.mocked(accessApi.listUserDirectory).mock.calls[0]?.[1]).toEqual(
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(vi.mocked(agentsApi.list).mock.calls[0]?.[1]).toEqual(
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(container.textContent).toContain("Alice");
      expect(container.textContent).toContain("Builder");

      nowMs += 30_000;
      await act(async () => {
        root.render(<QueryClientProvider client={queryClient}><div /></QueryClientProvider>);
      });
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MentionConsumer companyId="company-1" />
            <RosterFiltersConsumer companyId="company-1" />
          </QueryClientProvider>,
        );
      });
      await flush();

      expect(accessApi.listUserDirectory).toHaveBeenCalledTimes(1);
      expect(agentsApi.list).toHaveBeenCalledTimes(1);
      expect(projectsApi.list).toHaveBeenCalledTimes(1);

      nowMs += 180_000;
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await flush();

      expect(accessApi.listUserDirectory).toHaveBeenCalledTimes(1);
      expect(agentsApi.list).toHaveBeenCalledTimes(1);
      expect(projectsApi.list).toHaveBeenCalledTimes(1);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("refetches user directory and agents after explicit query invalidation", async () => {
    vi.mocked(accessApi.listUserDirectory)
      .mockResolvedValueOnce({
        users: [{ principalId: "user-1", status: "active", user: { id: "user-1", email: null, name: "Alice", image: null } }],
      } as never)
      .mockResolvedValueOnce({
        users: [{ principalId: "user-1", status: "active", user: { id: "user-1", email: null, name: "Bob", image: null } }],
      } as never);
    vi.mocked(agentsApi.list)
      .mockResolvedValueOnce([{ id: "agent-1", name: "Builder", status: "idle", icon: "bot" }] as never)
      .mockResolvedValueOnce([{ id: "agent-1", name: "Shipper", status: "idle", icon: "bot" }] as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MentionConsumer companyId="company-1" />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(container.textContent).toContain("Alice");
    expect(container.textContent).toContain("Builder");

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.access.companyUserDirectory("company-1") });
      await queryClient.invalidateQueries({ queryKey: queryKeys.agents.list("company-1") });
    });
    await flush();

    expect(accessApi.listUserDirectory).toHaveBeenCalledTimes(2);
    expect(agentsApi.list).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Bob");
    expect(container.textContent).toContain("Shipper");
  });
});
