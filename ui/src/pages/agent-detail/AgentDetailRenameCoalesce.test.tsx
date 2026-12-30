import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import {
  AGENT_DETAIL_STALE_TIME_MS,
  agentDetailQueryKey,
  fetchAgentDetailWithAliases,
} from "@/lib/agent-detail-query";

const COMPANY_ID = "00000000-0000-4000-8000-000000000099";
const AGENT_ID = "00000000-0000-4000-8000-000000000001";

const mockAgentsApi = vi.hoisted(() => ({
  get: vi.fn(),
}));

vi.mock("@/api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: AGENT_ID,
    companyId: COMPANY_ID,
    name: "YAML engineer",
    urlKey: "yaml-engineer",
    status: "idle",
    pauseReason: null,
    pausedAt: null,
    lifecycleState: "ready",
    lifecycleVersion: 1,
    lifecycleError: null,
    defaultEnvironmentId: "env-1",
    ...overrides,
  } as Agent;
}

describe("Agent detail lifecycle-first rename coalescing", () => {
  const previous = makeAgent();
  const retired = makeAgent({ status: "terminated" });
  const active = makeAgent({ id: "00000000-0000-4000-8000-000000000002" });
  const slugKey = agentDetailQueryKey(active.urlKey, COMPANY_ID);

  afterEach(() => {
    mockAgentsApi.get.mockReset();
  });

  it("drops a fresh slug cached before termination without evicting another company", async () => {
    const client = new QueryClient();
    const other = makeAgent({ id: "00000000-0000-4000-8000-000000000003", companyId: "other" });
    const otherKey = agentDetailQueryKey(other.urlKey, other.companyId);
    client.setQueryData(otherKey, other);
    mockAgentsApi.get.mockResolvedValueOnce(previous).mockResolvedValueOnce(retired).mockResolvedValueOnce(active);
    await fetchAgentDetailWithAliases(client, previous.id, COMPANY_ID);
    expect(client.getQueryData(slugKey)).toEqual(previous);
    await fetchAgentDetailWithAliases(client, previous.id, COMPANY_ID);
    expect(client.getQueryData(slugKey)).toBeUndefined();
    expect(client.getQueryData(agentDetailQueryKey(previous.urlKey))).toBeUndefined();
    expect(client.getQueryData(otherKey)).toEqual(other);
    await expect(client.fetchQuery({
      queryKey: slugKey,
      queryFn: () => fetchAgentDetailWithAliases(client, previous.urlKey, COMPANY_ID),
      staleTime: AGENT_DETAIL_STALE_TIME_MS,
    })).resolves.toEqual(active);
  });

  it.each([false, true])("protects a reused slug during an old UUID refresh (successor already loaded: %s)", async loaded => {
    const client = new QueryClient();
    let finish!: (agent: Agent) => void;
    mockAgentsApi.get
      .mockResolvedValueOnce(previous)
      .mockImplementationOnce(() => new Promise<Agent>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(active);
    await fetchAgentDetailWithAliases(client, previous.id, COMPANY_ID);
    const observer = new QueryObserver(client, {
      queryKey: slugKey,
      queryFn: () => fetchAgentDetailWithAliases(client, previous.urlKey, COMPANY_ID),
      staleTime: AGENT_DETAIL_STALE_TIME_MS,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      await client.invalidateQueries({ queryKey: queryKeys.agents.detail(previous.id) });
      expect(mockAgentsApi.get).toHaveBeenNthCalledWith(2, previous.id, COMPANY_ID);
      if (loaded) await fetchAgentDetailWithAliases(client, active.id, COMPANY_ID);
      finish(retired);
      await vi.waitFor(() => {
        expect(client.getQueryData(agentDetailQueryKey(previous.id, COMPANY_ID))).toEqual(retired);
        expect(client.isFetching()).toBe(0);
      });
      expect(mockAgentsApi.get).toHaveBeenCalledTimes(3);
      expect(mockAgentsApi.get).toHaveBeenLastCalledWith(loaded ? active.id : active.urlKey, COMPANY_ID);
      expect(observer.getCurrentResult().data).toEqual(active);
      expect(client.getQueryData(slugKey)).toEqual(active);
    } finally {
      unsubscribe();
      client.clear();
    }
  });

  it("keeps the active agent's reused slug when fetching a terminated agent by ID", async () => {
    const client = new QueryClient();
    mockAgentsApi.get.mockResolvedValueOnce(active).mockResolvedValueOnce(retired).mockResolvedValueOnce(retired);
    await fetchAgentDetailWithAliases(client, active.id, COMPANY_ID);
    await fetchAgentDetailWithAliases(client, retired.id, COMPANY_ID);
    await fetchAgentDetailWithAliases(client, retired.id, COMPANY_ID, { seedDetailCache: false });

    expect(client.getQueryData(slugKey)).toEqual(active);
    expect(client.getQueryData(agentDetailQueryKey(active.urlKey))).toEqual(active);
    await client.invalidateQueries({ queryKey: queryKeys.agents.detail(active.id), refetchType: "none" });
    expect(client.getQueryState(slugKey)?.isInvalidated).toBe(true);
  });

  it("rechecks a reused slug when an in-flight ID lookup returns a terminated agent", async () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [previous]);
    mockAgentsApi.get.mockResolvedValueOnce(retired).mockResolvedValueOnce(active);
    const byId = fetchAgentDetailWithAliases(client, retired.id, COMPANY_ID);
    const bySlug = fetchAgentDetailWithAliases(client, active.urlKey, COMPANY_ID);

    await expect(byId).resolves.toEqual(retired);
    await expect(bySlug).resolves.toEqual(active);
    expect(mockAgentsApi.get).toHaveBeenLastCalledWith(active.urlKey, COMPANY_ID);
  });

  it("recovers UUID lifecycle, UUID detail, and renamed-slug detail fetches when an in-flight old-slug lifecycle fetch rejects with 404", async () => {
    const oldAgent = makeAgent({ name: "YAML engineer", urlKey: "yaml-engineer" });
    const renamedAgent = makeAgent({
      name: "Renamed YAML engineer",
      urlKey: "renamed-yaml-engineer",
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    mockAgentsApi.get.mockResolvedValueOnce(oldAgent);
    await fetchAgentDetailWithAliases(queryClient, "yaml-engineer", COMPANY_ID);
    queryClient.setQueryData(queryKeys.agents.list(COMPANY_ID), [oldAgent]);
    queryClient.setQueryData(agentDetailQueryKey("renamed-yaml-engineer", COMPANY_ID), renamedAgent);
    mockAgentsApi.get.mockClear();

    let rejectOldLifecycle!: (error: Error) => void;
    mockAgentsApi.get.mockImplementation((ref: string) => {
      if (ref === "yaml-engineer") {
        return new Promise<Agent>((_resolve, reject) => { rejectOldLifecycle = reject; });
      }
      if (ref === "renamed-yaml-engineer" || ref === AGENT_ID) {
        return Promise.resolve(renamedAgent);
      }
      return Promise.reject(new Error(`Unexpected ref: ${ref}`));
    });

    const oldSlugLifecycle = fetchAgentDetailWithAliases(queryClient, "yaml-engineer", COMPANY_ID, {
      seedDetailCache: false,
    });
    const uuidLifecycle = fetchAgentDetailWithAliases(queryClient, AGENT_ID, COMPANY_ID, {
      seedDetailCache: false,
      urlKey: "yaml-engineer",
    });
    const uuidDetail = fetchAgentDetailWithAliases(queryClient, AGENT_ID, COMPANY_ID, {
      urlKey: "yaml-engineer",
    });
    const renamedSlugDetail = fetchAgentDetailWithAliases(
      queryClient,
      "renamed-yaml-engineer",
      COMPANY_ID,
    );

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.get).toHaveBeenNthCalledWith(1, "yaml-engineer", COMPANY_ID);

    rejectOldLifecycle(Object.assign(new Error("Agent not found"), { status: 404 }));

    await expect(oldSlugLifecycle).rejects.toThrow("Agent not found");
    const [lifecycleResult, uuidDetailResult, renamedSlugResult] = await Promise.all([
      uuidLifecycle,
      uuidDetail,
      renamedSlugDetail,
    ]);

    expect(lifecycleResult.urlKey).toBe("renamed-yaml-engineer");
    expect(uuidDetailResult.urlKey).toBe("renamed-yaml-engineer");
    expect(renamedSlugResult.urlKey).toBe("renamed-yaml-engineer");
    expect(mockAgentsApi.get).toHaveBeenCalledWith(AGENT_ID, COMPANY_ID);
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(3);
  });

  it("does not coalesce a renamed-slug detail fetch onto an in-flight old-slug lifecycle fetch", async () => {
    const oldAgent = makeAgent({ name: "YAML engineer", urlKey: "yaml-engineer" });
    const renamedAgent = makeAgent({
      name: "Renamed YAML engineer",
      urlKey: "renamed-yaml-engineer",
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    mockAgentsApi.get.mockResolvedValueOnce(oldAgent);
    await fetchAgentDetailWithAliases(queryClient, "yaml-engineer", COMPANY_ID);
    queryClient.setQueryData(queryKeys.agents.list(COMPANY_ID), [oldAgent]);
    mockAgentsApi.get.mockClear();

    let rejectOldLifecycle!: (error: Error) => void;
    mockAgentsApi.get.mockImplementation((ref: string) => {
      if (ref === "yaml-engineer") {
        return new Promise<Agent>((_resolve, reject) => { rejectOldLifecycle = reject; });
      }
      if (ref === "renamed-yaml-engineer") {
        return Promise.resolve(renamedAgent);
      }
      return Promise.reject(new Error(`Unexpected ref: ${ref}`));
    });

    const oldSlugLifecycle = fetchAgentDetailWithAliases(queryClient, "yaml-engineer", COMPANY_ID, {
      seedDetailCache: false,
    });
    const renamedSlugDetail = fetchAgentDetailWithAliases(
      queryClient,
      "renamed-yaml-engineer",
      COMPANY_ID,
    );

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);
    expect(mockAgentsApi.get).toHaveBeenNthCalledWith(1, "yaml-engineer", COMPANY_ID);
    expect(mockAgentsApi.get).toHaveBeenNthCalledWith(2, "renamed-yaml-engineer", COMPANY_ID);

    const renamedResult = await renamedSlugDetail;
    expect(renamedResult.urlKey).toBe("renamed-yaml-engineer");

    rejectOldLifecycle(Object.assign(new Error("Agent not found"), { status: 404 }));
    await expect(oldSlugLifecycle).rejects.toThrow("Agent not found");
  });

  it("propagates genuine 404 errors for same-key lifecycle-first callers without double-fetching", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let rejectLifecycle!: (error: Error) => void;
    mockAgentsApi.get.mockImplementationOnce(
      () => new Promise<Agent>((_resolve, reject) => { rejectLifecycle = reject; }),
    );

    const firstLifecycle = fetchAgentDetailWithAliases(queryClient, AGENT_ID, COMPANY_ID, {
      seedDetailCache: false,
    });
    const secondLifecycle = fetchAgentDetailWithAliases(queryClient, AGENT_ID, COMPANY_ID, {
      seedDetailCache: false,
    });
    const sharedDetail = fetchAgentDetailWithAliases(queryClient, AGENT_ID, COMPANY_ID);

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    rejectLifecycle(Object.assign(new Error("Agent not found"), { status: 404 }));

    await expect(firstLifecycle).rejects.toThrow("Agent not found");
    await expect(secondLifecycle).rejects.toThrow("Agent not found");
    await expect(sharedDetail).rejects.toThrow("Agent not found");
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
  });
});
