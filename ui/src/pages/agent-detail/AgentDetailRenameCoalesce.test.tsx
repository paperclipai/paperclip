import { type QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { createAppQueryClient } from "@/lib/query-client";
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

  let connectivity: ConnectivityStore;
  let queryClient: QueryClient;

  beforeEach(() => {
    connectivity = createConnectivityStore({ browserOnline: true });
    queryClient = createAppQueryClient({ connectivity });
  });

  afterEach(() => {
    queryClient.clear();
    connectivity.dispose();
    mockAgentsApi.get.mockReset();
  });

  it("drops a fresh slug cached before termination without evicting another company", async () => {
    const other = makeAgent({ id: "00000000-0000-4000-8000-000000000003", companyId: "other" });
    const otherKey = agentDetailQueryKey(other.urlKey, other.companyId);
    queryClient.setQueryData(otherKey, other);
    mockAgentsApi.get.mockResolvedValueOnce(previous).mockResolvedValueOnce(retired).mockResolvedValueOnce(active);
    await fetchAgentDetailWithAliases(queryClient, previous.id, COMPANY_ID);
    expect(queryClient.getQueryData(slugKey)).toEqual(previous);
    await fetchAgentDetailWithAliases(queryClient, previous.id, COMPANY_ID);
    expect(queryClient.getQueryData(slugKey)).toBeUndefined();
    expect(queryClient.getQueryData(agentDetailQueryKey(previous.urlKey))).toBeUndefined();
    expect(queryClient.getQueryData(otherKey)).toEqual(other);
    await expect(queryClient.fetchQuery({
      queryKey: slugKey,
      queryFn: () => fetchAgentDetailWithAliases(queryClient, previous.urlKey, COMPANY_ID),
      staleTime: AGENT_DETAIL_STALE_TIME_MS,
    })).resolves.toEqual(active);
  });

  it.each([
    { loaded: false, response: retired },
    { loaded: true, response: retired },
    { loaded: true, response: previous },
  ])("protects a reused slug during an old UUID refresh (loaded $loaded, response $response.status)", async ({ loaded, response }) => {
    let finish!: (agent: Agent) => void;
    mockAgentsApi.get
      .mockResolvedValueOnce(previous)
      .mockImplementationOnce(() => new Promise<Agent>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(active);
    await fetchAgentDetailWithAliases(queryClient, previous.id, COMPANY_ID);
    let refresh!: Promise<Agent>;
    const observer = new QueryObserver(queryClient, {
      queryKey: slugKey,
      queryFn: () => {
        refresh = fetchAgentDetailWithAliases(queryClient, previous.urlKey, COMPANY_ID);
        return refresh;
      },
      staleTime: AGENT_DETAIL_STALE_TIME_MS,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      await queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(previous.id) });
      expect(mockAgentsApi.get).toHaveBeenNthCalledWith(2, previous.id, COMPANY_ID);
      if (loaded) await fetchAgentDetailWithAliases(queryClient, active.id, COMPANY_ID);
      finish(response);
      await refresh;
      await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(mockAgentsApi.get).toHaveBeenCalledTimes(3);
      expect(mockAgentsApi.get).toHaveBeenLastCalledWith(loaded ? active.id : active.urlKey, COMPANY_ID);
      expect(observer.getCurrentResult().data).toEqual(active);
      expect(queryClient.getQueryData(slugKey)).toEqual(active);
      expect(queryClient.getQueryData(agentDetailQueryKey(active.urlKey))).toEqual(active);
      await queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(previous.id), refetchType: "none" });
      expect(queryClient.getQueryState(slugKey)?.isInvalidated).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it("keeps the active agent's reused slug when fetching a terminated agent by ID", async () => {
    mockAgentsApi.get.mockResolvedValueOnce(active).mockResolvedValueOnce(retired).mockResolvedValueOnce(retired);
    await fetchAgentDetailWithAliases(queryClient, active.id, COMPANY_ID);
    await fetchAgentDetailWithAliases(queryClient, retired.id, COMPANY_ID);
    await fetchAgentDetailWithAliases(queryClient, retired.id, COMPANY_ID, { seedDetailCache: false });

    expect(queryClient.getQueryData(slugKey)).toEqual(active);
    expect(queryClient.getQueryData(agentDetailQueryKey(active.urlKey))).toEqual(active);
    await queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(active.id), refetchType: "none" });
    expect(queryClient.getQueryState(slugKey)?.isInvalidated).toBe(true);
  });

  it("rechecks a reused slug when an in-flight ID lookup returns a terminated agent", async () => {
    queryClient.setQueryData(queryKeys.agents.list(COMPANY_ID), [previous]);
    mockAgentsApi.get.mockResolvedValueOnce(retired).mockResolvedValueOnce(active);
    const byId = fetchAgentDetailWithAliases(queryClient, retired.id, COMPANY_ID);
    const bySlug = fetchAgentDetailWithAliases(queryClient, active.urlKey, COMPANY_ID);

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
