// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Issue, IssueDocument } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { issuesApi } from "@/api/issues";
import {
  resetIssueChatBootstrapsForTest,
  startIssueChatBootstrap,
} from "@/lib/issue-chat-bootstrap";
import { fetchIssueDetail, seedIssueDetailCache } from "@/lib/issueDetailCache";
import { queryKeys } from "@/lib/queryKeys";
import { useIssuePlanDocument } from "./useIssuePlanDocument";

vi.mock("@/api/issues", () => ({
  issuesApi: { get: vi.fn(), getDocument: vi.fn(), chatBootstrap: vi.fn() },
}));
const issue = {
  id: "task-id", identifier: "TASK-1", companyId: "company-id", title: "Saved task",
  status: "todo", workMode: "standard", priority: "medium", projectId: null,
  parentId: null, description: null, assigneeAgentId: null, assigneeUserId: null,
  executionRunId: null, issueNumber: 1, requestDepth: 0, createdAt: new Date(), updatedAt: new Date(),
} as Issue;
const plan = { id: "plan-id", issueId: issue.id, key: "plan", body: "Saved plan", latestRevisionId: "revision-1" } as IssueDocument;
const planKey = [...queryKeys.issues.documents(issue.id), "plan"];
let client: QueryClient;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
function View({ issueId = issue.id }: { issueId?: string }) {
  const result = useIssuePlanDocument(issueId);
  return <div data-loading={result.isLoading} data-error={result.isError} data-null={result.data === null}>{result.data?.body ?? "No plan"}</div>;
}
async function mount(issueId = issue.id) {
  await act(async () => root.render(<QueryClientProvider client={client}><View issueId={issueId} /></QueryClientProvider>));
}
async function fetchDetail(value: IssueDocument | null | undefined) {
  vi.mocked(issuesApi.get).mockResolvedValue({ ...issue, planDocument: value });
  await fetchIssueDetail(client, issue.identifier!);
}
beforeEach(() => {
  resetIssueChatBootstrapsForTest();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  vi.mocked(issuesApi.get).mockReset();
  vi.mocked(issuesApi.getDocument).mockReset().mockResolvedValue(plan);
  vi.mocked(issuesApi.chatBootstrap).mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  resetIssueChatBootstrapsForTest();
  client.clear();
  host.remove();
});
it.each([null, plan])("uses the fetched task's plan without another loading round trip: %s", async (value) => {
  await fetchDetail(value);
  await mount();
  expect(host.firstElementChild?.getAttribute("data-loading")).toBe("false");
  expect(host.textContent).toBe(value?.body ?? "No plan");
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
});
it.each([null, plan])("uses core plan data while a separate plan request remains pending: %s", async (value) => {
  let release!: () => void;
  vi.mocked(issuesApi.getDocument).mockReturnValue(new Promise<IssueDocument>((resolve, reject) => {
    release = () => value ? resolve(value) : reject(new ApiError("Not found", 404, null));
  }));
  await mount();
  expect(host.firstElementChild?.getAttribute("data-loading")).toBe("true");
  try {
    await act(async () => { await fetchDetail(value); });
    await vi.waitFor(() => {
      expect(host.firstElementChild?.getAttribute("data-loading")).toBe("false");
      expect(host.textContent).toBe(value?.body ?? "No plan");
    });
  } finally {
    await act(async () => { release(); });
  }
});
it.each([null, plan])("recovers an errored plan query from the core projection: %s", async (value) => {
  vi.mocked(issuesApi.getDocument).mockRejectedValue(new Error("Plan request unavailable"));
  await mount();
  await vi.waitFor(() => expect(host.firstElementChild?.getAttribute("data-error")).toBe("true"));
  await act(async () => { await fetchDetail(value); });
  await vi.waitFor(() => {
    expect(host.firstElementChild?.getAttribute("data-error")).toBe("false");
    expect(host.textContent).toBe(value?.body ?? "No plan");
  });
});
it("revalidates document events after seeding an absent plan, including deletion", async () => {
  await fetchDetail(null);
  await mount();
  await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.issues.documents(issue.id) }); });
  expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith(issue.id, "plan");
  expect(client.getQueryData(planKey)).toEqual(plan);
  vi.mocked(issuesApi.getDocument).mockRejectedValue(new ApiError("Not found", 404, null));
  await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.issues.documents(issue.id) }); });
  expect(client.getQueryData(planKey)).toBeNull();
  expect(host.firstElementChild?.getAttribute("data-error")).toBe("false");
});
it.each(["stale", "invalidated"])("fetches a current plan when the seeded query is %s", async (state) => {
  await fetchDetail(null);
  if (state === "stale") client.setQueryData(planKey, null, { updatedAt: Date.now() - 60_000 });
  else await client.invalidateQueries({ queryKey: queryKeys.issues.documents(issue.id) });
  await mount();
  expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith(issue.id, "plan");
  expect(client.getQueryData(planKey)).toEqual(plan);
});
it("fetches normally for list-only snapshots and responses without a plan projection", async () => {
  client.setQueryData(queryKeys.issues.detail(issue.id), issue);
  await fetchDetail(undefined);
  vi.mocked(issuesApi.getDocument).mockReturnValue(new Promise(() => {}));
  await mount();
  expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith(issue.id, "plan");
  expect(host.firstElementChild?.getAttribute("data-loading")).toBe("true");
});
it.each([null, { ...plan, body: "Newer revision", latestRevisionId: "revision-2" }])("does not overwrite a separately fetched plan when task detail finishes later: %s", async (newerPlan) => {
  let finishDetail!: (value: Issue) => void;
  vi.mocked(issuesApi.get).mockReturnValue(new Promise<Issue>((resolve) => { finishDetail = resolve; }));
  const detail = fetchIssueDetail(client, issue.identifier!);
  client.setQueryData(planKey, newerPlan);
  finishDetail({ ...issue, planDocument: plan });
  await detail;
  await mount();
  expect(client.getQueryData(planKey)).toEqual(newerPlan);
  expect(host.textContent).toBe(newerPlan?.body ?? "No plan");
});
it("does not mistake a refreshed list snapshot for a fresh plan after query eviction", async () => {
  await fetchDetail(null);
  client.removeQueries({ queryKey: planKey, exact: true });
  seedIssueDetailCache(client, issue);
  await mount();
  expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith(issue.id, "plan");
  expect(client.getQueryData(planKey)).toEqual(plan);
});
it("does not seed another task's plan or fetch draft conversations", async () => {
  await fetchDetail(plan);
  await mount("different-task");
  expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith("different-task", "plan");
  vi.mocked(issuesApi.getDocument).mockClear();
  await mount("chat:draft");
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
});
it("skips a cold 404 plan fetch when live cached documentSummaries or documents lack plan, and refetches on document invalidation", async () => {
  client.setQueryData(queryKeys.issues.detail(issue.id), { ...issue, documentSummaries: [{ key: "notes" }] });
  await mount();
  await vi.waitFor(() => {
    expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
  expect(host.textContent).toBe("No plan");

  // Live document event invalidates documents(issue.id) -> must refetch and reveal newly created plan.
  await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.issues.documents(issue.id) }); });
  await vi.waitFor(() => {
    expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith(issue.id, "plan");
    expect(host.textContent).toBe("Saved plan");
  });
});
it("skips a cold 404 plan fetch when live cached documents list has no plan key", async () => {
  client.setQueryData([...queryKeys.issues.documents(issue.id), "list"], [{ key: "notes" }]);
  await mount();
  await vi.waitFor(() => {
    expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
});
it("still fetches the plan when documents list lacks plan but fresh detail documentSummaries contains plan", async () => {
  client.setQueryData([...queryKeys.issues.documents(issue.id), "list"], [{ key: "notes" }]);
  client.setQueryData(queryKeys.issues.detail(issue.id), { ...issue, documentSummaries: [{ key: "plan" }] });
  await mount();
  await vi.waitFor(() => {
    expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith(issue.id, "plan");
    expect(host.textContent).toBe("Saved plan");
  });
});

it("waits for an in-flight detail query and skips fetching plan when it resolves without a plan summary", async () => {
  let resolveDetail!: (value: Issue) => void;
  vi.mocked(issuesApi.get).mockReturnValue(new Promise<Issue>((resolve) => {
    resolveDetail = resolve;
  }));

  const detailPromise = client.fetchQuery({
    queryKey: queryKeys.issues.detail(issue.id),
    queryFn: () => issuesApi.get(issue.id),
  });

  await mount();
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
  expect(host.firstElementChild?.getAttribute("data-loading")).toBe("true");

  await act(async () => {
    resolveDetail({ ...issue, documentSummaries: [] } as Issue);
    await detailPromise;
  });

  await vi.waitFor(() => {
    expect(host.firstElementChild?.getAttribute("data-loading")).toBe("false");
    expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
  expect(host.textContent).toBe("No plan");
});

it("avoids scanning the full query cache when waiting for metadata with many cached issues", async () => {
  for (let i = 0; i < 200; i += 1) {
    client.setQueryData(queryKeys.issues.detail(`other-task-${i}`), {
      ...issue,
      id: `other-task-${i}`,
      identifier: `TASK-${i + 100}`,
    });
  }

  let resolveDetail!: (value: Issue) => void;
  vi.mocked(issuesApi.get).mockReturnValue(new Promise<Issue>((resolve) => {
    resolveDetail = resolve;
  }));

  const findAllSpy = vi.spyOn(client.getQueryCache(), "findAll");
  const getAllSpy = vi.spyOn(client.getQueryCache(), "getAll");

  const detailPromise = client.fetchQuery({
    queryKey: queryKeys.issues.detail(issue.id),
    queryFn: () => issuesApi.get(issue.id),
  });

  await mount();
  expect(host.firstElementChild?.getAttribute("data-loading")).toBe("true");
  expect(findAllSpy).not.toHaveBeenCalled();
  // issue-alias-cache performs one O(cache-size) cache.getAll() initialization for a non-UUID ref, then O(1) lookups.
  expect(getAllSpy).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveDetail({ ...issue, documentSummaries: [] } as Issue);
    await detailPromise;
  });

  await vi.waitFor(() => {
    expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
  expect(findAllSpy).not.toHaveBeenCalled();
  expect(getAllSpy).toHaveBeenCalledTimes(1);
});

it("waits for an in-flight detail query and fetches plan immediately when it resolves with a plan summary", async () => {
  let resolveDetail!: (value: Issue) => void;
  vi.mocked(issuesApi.get).mockReturnValue(new Promise<Issue>((resolve) => {
    resolveDetail = resolve;
  }));

  const detailPromise = client.fetchQuery({
    queryKey: queryKeys.issues.detail(issue.id),
    queryFn: () => issuesApi.get(issue.id),
  });

  await mount();
  expect(issuesApi.getDocument).not.toHaveBeenCalled();

  await act(async () => {
    resolveDetail({ ...issue, documentSummaries: [{ key: "plan" }] } as Issue);
    await detailPromise;
  });

  await vi.waitFor(() => {
    expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith(issue.id, "plan");
    expect(host.textContent).toBe("Saved plan");
  });
});

it("waits for an in-flight detail query keyed by issue identifier when mounted with issue id", async () => {
  client.setQueryData(queryKeys.issues.detail(issue.id), issue);
  let resolveDetail!: (value: Issue) => void;
  vi.mocked(issuesApi.get).mockReturnValue(new Promise<Issue>((resolve) => {
    resolveDetail = resolve;
  }));

  const detailPromise = client.fetchQuery({
    queryKey: queryKeys.issues.detail(issue.identifier!),
    queryFn: () => fetchIssueDetail(client, issue.identifier!),
  });

  await mount(issue.id);
  expect(issuesApi.getDocument).not.toHaveBeenCalled();

  await act(async () => {
    resolveDetail({ ...issue, documentSummaries: [] } as Issue);
    await detailPromise;
  });

  await vi.waitFor(() => {
    expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
});

it("falls back to fetching plan if an in-flight detail query errors", async () => {
  let rejectDetail!: (error: Error) => void;
  vi.mocked(issuesApi.get).mockReturnValue(new Promise<Issue>((_resolve, reject) => {
    rejectDetail = reject;
  }));

  const detailPromise = client.fetchQuery({
    queryKey: queryKeys.issues.detail(issue.id),
    queryFn: () => fetchIssueDetail(client, issue.id),
  }).catch(() => undefined);

  await mount();
  expect(issuesApi.getDocument).not.toHaveBeenCalled();

  await act(async () => {
    rejectDetail(new Error("detail failed"));
    await detailPromise;
  });

  await vi.waitFor(() => {
    expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith(issue.id, "plan");
    expect(host.textContent).toBe("Saved plan");
  });
});

it("skips a cold 404 plan fetch when mounted with issue id and live detail is cached only under issue identifier with no plan", async () => {
  const identifierIssue = {
    ...issue,
    id: "issue-uuid-1",
    identifier: "ABC-123",
    documentSummaries: [],
    legacyPlanDocument: null,
  } as Issue;
  client.setQueryData(queryKeys.issues.detail("ABC-123"), identifierIssue);

  await mount("issue-uuid-1");
  await vi.waitFor(() => {
    expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
  expect(host.textContent).toBe("No plan");
});

it("fetches the plan when mounted with issue id and live detail cached under issue identifier lists plan in documentSummaries", async () => {
  const identifierIssue = {
    ...issue,
    id: "issue-uuid-2",
    identifier: "ABC-124",
    documentSummaries: [{ key: "plan" }],
    legacyPlanDocument: null,
  } as Issue;
  client.setQueryData(queryKeys.issues.detail("ABC-124"), identifierIssue);

  await mount("issue-uuid-2");
  await vi.waitFor(() => {
    expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith("issue-uuid-2", "plan");
    expect(host.textContent).toBe("Saved plan");
  });
});

it("skips a cold 404 plan fetch when live detail cached under issue identifier has only legacyPlanDocument and no plan summary", async () => {
  const identifierIssue = {
    ...issue,
    id: "issue-uuid-3",
    identifier: "ABC-125",
    documentSummaries: [],
    legacyPlanDocument: {
      key: "plan",
      title: "Legacy plan",
      body: "Legacy plan body",
      format: "markdown",
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    },
  } as unknown as Issue;
  client.setQueryData(queryKeys.issues.detail("ABC-125"), identifierIssue);

  await mount("issue-uuid-3");
  await vi.waitFor(() => {
    expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
  expect(host.textContent).toBe("No plan");
});

it("bounds cache scans to O(1) after initial alias discovery across many cached issues and pending cache updates", async () => {
  for (let i = 0; i < 250; i += 1) {
    client.setQueryData(queryKeys.issues.detail(`other-task-${i}`), {
      ...issue,
      id: `other-task-${i}`,
      identifier: `TASK-${i + 100}`,
    });
  }

  const targetIssue = {
    ...issue,
    id: "issue-uuid-scale",
    identifier: "ABC-500",
  } as Issue;
  client.setQueryData(queryKeys.issues.detail("ABC-500"), targetIssue);

  let resolveDetail!: (value: Issue) => void;
  vi.mocked(issuesApi.get).mockReturnValue(new Promise<Issue>((resolve) => {
    resolveDetail = resolve;
  }));

  const detailPromise = client.fetchQuery({
    queryKey: queryKeys.issues.detail("ABC-500"),
    queryFn: () => issuesApi.get("ABC-500"),
  });

  const maxAllowedScans = 1;
  let scanCount = 0;
  const originalFindAll = client.getQueryCache().findAll.bind(client.getQueryCache());
  const findAllSpy = vi.spyOn(client.getQueryCache(), "findAll").mockImplementation((...args) => {
    scanCount += 1;
    if (scanCount > maxAllowedScans) {
      throw new Error(`Exceeded cache scan budget: ${scanCount} > ${maxAllowedScans}`);
    }
    return originalFindAll(...args);
  });

  await mount("issue-uuid-scale");
  expect(host.firstElementChild?.getAttribute("data-loading")).toBe("true");
  expect(issuesApi.getDocument).not.toHaveBeenCalled();

  await act(async () => {
    for (let i = 0; i < 25; i += 1) {
      client.setQueryData(queryKeys.issues.detail(`unrelated-update-${i}`), {
        ...issue,
        id: `unrelated-update-${i}`,
        identifier: `OTH-${i}`,
      });
    }
  });

  await act(async () => {
    resolveDetail({ ...targetIssue, documentSummaries: [], legacyPlanDocument: null } as Issue);
    await detailPromise;
  });

  await vi.waitFor(() => {
    expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
  expect(scanCount).toBeLessThanOrEqual(maxAllowedScans);
  findAllSpy.mockRestore();
});

it("canonicalizes identifier via agent-chats cache and skips 404 plan fetch when detail/core has empty documentSummaries", async () => {
  const uuid = "11111111-1111-4111-8111-111111111111";
  const rawChatRow = {
    ...issue,
    id: uuid,
    identifier: "CHAT-42",
    conversationAgentId: "agent-1",
  } as Issue;
  client.setQueryData(queryKeys.agentChats.list("company-id", "user-1"), [rawChatRow]);
  client.setQueryData([...queryKeys.issues.detail(uuid), "core"], {
    ...rawChatRow,
    planDocument: null,
    documentSummaries: [],
  } as Issue);

  await mount("CHAT-42");
  await vi.waitFor(() => {
    expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
  expect(client.getQueryState([...queryKeys.issues.documents(uuid), "plan"])?.data).toBeNull();
  expect(client.getQueryState([...queryKeys.issues.documents("CHAT-42"), "plan"])).toBeUndefined();
});

it("resolves alias from raw agent-chat cache and waits for an in-flight detail/core query before skipping 404 plan fetch", async () => {
  const uuid = "22222222-2222-4222-8222-222222222222";
  const chatKey = queryKeys.agentChats.detail("company-id", "user-1", "agent-1");
  const rawChatRow = {
    ...issue,
    id: uuid,
    identifier: "CHAT-43",
    conversationAgentId: "agent-1",
  } as Issue;
  client.setQueryData(chatKey, rawChatRow);

  let resolveCore!: (value: Issue) => void;
  const corePromise = client.fetchQuery({
    queryKey: [...queryKeys.issues.detail(uuid), "core"],
    queryFn: () => new Promise<Issue>((resolve) => {
      resolveCore = resolve;
    }),
  });

  await mount("CHAT-43");
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
  expect(host.firstElementChild?.getAttribute("data-loading")).toBe("true");

  await act(async () => {
    resolveCore({ ...rawChatRow, planDocument: null, documentSummaries: [] } as Issue);
    await corePromise;
  });

  await vi.waitFor(() => {
    expect(host.firstElementChild?.getAttribute("data-loading")).toBe("false");
    expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
});

it("shares an in-flight chat-bootstrap across agent-chats identifier and UUID aliases with zero /documents/plan fetches", async () => {
  const uuid = "33333333-3333-4333-8333-333333333333";
  const rawChatRow = {
    ...issue,
    id: uuid,
    identifier: "CHAT-44",
    conversationAgentId: "agent-1",
  } as Issue;
  client.setQueryData(queryKeys.agentChats.list("company-id", "user-1"), [rawChatRow]);

  let resolveBootstrap!: (value: { items: Array<{ ref: string; issue: Issue }> }) => void;
  vi.mocked(issuesApi.chatBootstrap).mockReturnValue(
    new Promise((resolve) => {
      resolveBootstrap = resolve as typeof resolveBootstrap;
    }) as ReturnType<typeof issuesApi.chatBootstrap>,
  );

  const bootstrapPromise = startIssueChatBootstrap(client, "company-id", uuid, [uuid, "CHAT-44"]);
  await mount("CHAT-44");
  expect(issuesApi.getDocument).not.toHaveBeenCalled();

  await act(async () => {
    resolveBootstrap({ items: [{ ref: uuid, issue: { ...rawChatRow, planDocument: null } as Issue }] });
    await bootstrapPromise;
  });

  await vi.waitFor(() => {
    expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
});

it("disables refetchOnWindowFocus so window focus does not fire 404 /documents/plan refetches", async () => {
  const uuid = "44444444-4444-4444-8444-444444444444";
  vi.mocked(issuesApi.getDocument).mockRejectedValue(new ApiError("Not found", 404, null));

  await mount(uuid);
  await vi.waitFor(() => {
    expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");
  });
  expect(issuesApi.getDocument).toHaveBeenCalledTimes(1);

  const query = client.getQueryCache().find({
    queryKey: [...queryKeys.issues.documents(uuid), "plan"],
    exact: true,
  });
  expect(query?.observers[0]?.options.refetchOnWindowFocus).toBe(false);
});

it("converges concurrent identifier and UUID mounts onto one canonical UUID key while detail(identifier) is in flight", async () => {
  const uuid = "55555555-5555-4555-8555-555555555555";
  const rawChatRow = {
    ...issue,
    id: uuid,
    identifier: "CHAT-99",
    conversationAgentId: "agent-1",
  } as Issue;
  client.setQueryData(queryKeys.agentChats.list("company-id", "user-1"), [rawChatRow]);

  let rejectDetail!: (error: Error) => void;
  vi.mocked(issuesApi.get).mockReturnValue(new Promise<Issue>((_resolve, reject) => {
    rejectDetail = reject;
  }));
  const detailPromise = client.fetchQuery({
    queryKey: queryKeys.issues.detail("CHAT-99"),
    queryFn: () => issuesApi.get("CHAT-99"),
  }).catch(() => undefined);

  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <View issueId="CHAT-99" />
        <View issueId={uuid} />
      </QueryClientProvider>,
    );
  });

  expect(issuesApi.getDocument).not.toHaveBeenCalled();
  expect(client.getQueryState([...queryKeys.issues.documents("CHAT-99"), "plan"])).toBeUndefined();

  await act(async () => {
    rejectDetail(new Error("detail failed"));
    await detailPromise;
  });

  await vi.waitFor(() => {
    expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith(uuid, "plan");
  });
  expect(client.getQueryState([...queryKeys.issues.documents("CHAT-99"), "plan"])).toBeUndefined();
});

it("skips /documents/plan refetch when cached null ages past 30s and fresh core confirms no plan", async () => {
  const uuid = "66666666-6666-4666-8666-666666666666";
  const staleAt = Date.now() - 60_000;
  const targetPlanKey = [...queryKeys.issues.documents(uuid), "plan"];
  client.setQueryData(targetPlanKey, null, { updatedAt: staleAt });
  client.setQueryData([...queryKeys.issues.detail(uuid), "core"], {
    ...issue,
    id: uuid,
    identifier: "CHAT-100",
    documentSummaries: [],
    planDocument: null,
  } as Issue);

  await mount(uuid);
  await vi.waitFor(() => {
    expect(client.getQueryState(targetPlanKey)?.dataUpdatedAt).toBeGreaterThan(staleAt);
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
  expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");
});

it("defers stale cached null while core metadata is refetching and skips /documents/plan when core confirms no plan", async () => {
  const uuid = "77777777-7777-4777-8777-777777777777";
  const staleAt = Date.now() - 60_000;
  const targetPlanKey = [...queryKeys.issues.documents(uuid), "plan"];
  client.setQueryData(targetPlanKey, null, { updatedAt: staleAt });

  let resolveCore!: (value: Issue) => void;
  const corePromise = client.fetchQuery({
    queryKey: [...queryKeys.issues.detail(uuid), "core"],
    queryFn: () => new Promise<Issue>((resolve) => {
      resolveCore = resolve;
    }),
  });

  await mount(uuid);
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
  expect(host.firstElementChild?.getAttribute("data-loading")).toBe("false");
  expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");

  await act(async () => {
    resolveCore({
      ...issue,
      id: uuid,
      identifier: "CHAT-101",
      documentSummaries: [],
      planDocument: null,
    } as Issue);
    await corePromise;
  });

  await vi.waitFor(() => {
    expect(client.getQueryState(targetPlanKey)?.dataUpdatedAt).toBeGreaterThan(staleAt);
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
});

it("skips stale cached null refetch on known agent-chats thread switch and fetches immediately on invalidation", async () => {
  const uuid = "88888888-8888-4888-8888-888888888888";
  const staleAt = Date.now() - 60_000;
  const targetPlanKey = [...queryKeys.issues.documents(uuid), "plan"];
  const rawChatRow = {
    ...issue,
    id: uuid,
    identifier: "CHAT-102",
    conversationAgentId: "agent-1",
  } as Issue;
  client.setQueryData(queryKeys.agentChats.list("company-id", "user-1"), [rawChatRow]);
  client.setQueryData(targetPlanKey, null, { updatedAt: staleAt });

  await mount("CHAT-102");
  await vi.waitFor(() => {
    expect(client.getQueryState(targetPlanKey)?.dataUpdatedAt).toBeGreaterThan(staleAt);
  });
  expect(issuesApi.getDocument).not.toHaveBeenCalled();
  expect(host.firstElementChild?.getAttribute("data-null")).toBe("true");

  await act(async () => {
    await client.invalidateQueries({ queryKey: queryKeys.issues.documents(uuid) });
  });
  await vi.waitFor(() => {
    expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith(uuid, "plan");
    expect(host.textContent).toBe("Saved plan");
  });
});

it("fetches /documents/plan for a stale cached null agent-chat when fresh metadata gains a plan summary", async () => {
  const uuid = "99999999-9999-4999-8999-999999999999";
  const staleAt = Date.now() - 60_000;
  const targetPlanKey = [...queryKeys.issues.documents(uuid), "plan"];
  const rawChatRow = {
    ...issue,
    id: uuid,
    identifier: "CHAT-103",
    conversationAgentId: "agent-1",
  } as Issue;
  client.setQueryData(queryKeys.agentChats.list("company-id", "user-1"), [rawChatRow]);
  client.setQueryData(targetPlanKey, null, { updatedAt: staleAt });
  client.setQueryData([...queryKeys.issues.detail(uuid), "core"], {
    ...rawChatRow,
    documentSummaries: [{ key: "plan" }],
  } as Issue);

  await mount("CHAT-103");
  await vi.waitFor(() => {
    expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith(uuid, "plan");
    expect(host.textContent).toBe("Saved plan");
  });
});

it("bypasses metadata deferral and fetches /documents/plan immediately when fresh documents list reports a plan while core is still pending", async () => {
  const uuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const staleAt = Date.now() - 60_000;
  const targetPlanKey = [...queryKeys.issues.documents(uuid), "plan"];
  client.setQueryData(targetPlanKey, null, { updatedAt: staleAt });
  client.setQueryData([...queryKeys.issues.documents(uuid), "list"], [{ key: "plan" }]);

  let resolveCore!: (value: Issue) => void;
  const corePromise = client.fetchQuery({
    queryKey: [...queryKeys.issues.detail(uuid), "core"],
    queryFn: () => new Promise<Issue>((resolve) => {
      resolveCore = resolve;
    }),
  });

  await mount(uuid);
  try {
    await vi.waitFor(() => {
      expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith(uuid, "plan");
      expect(host.textContent).toBe("Saved plan");
    });
  } finally {
    await act(async () => {
      resolveCore({ ...issue, id: uuid, documentSummaries: [{ key: "plan" }] } as Issue);
      await corePromise;
    });
  }
});

it("fetches /documents/plan when stale agent-chat metadata is newer than a stale null plan and reports a plan summary", async () => {
  const uuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const now = Date.now();
  const planUpdatedAt = now - 120_000;
  const newerStaleMetadataAt = now - 60_000;
  const targetPlanKey = [...queryKeys.issues.documents(uuid), "plan"];
  const rawChatRow = {
    ...issue,
    id: uuid,
    identifier: "CHAT-104",
    conversationAgentId: "agent-1",
  } as Issue;
  client.setQueryData(queryKeys.agentChats.list("company-id", "user-1"), [rawChatRow]);
  client.setQueryData(targetPlanKey, null, { updatedAt: planUpdatedAt });
  client.setQueryData(
    [...queryKeys.issues.detail(uuid), "core"],
    { ...rawChatRow, documentSummaries: [{ key: "plan" }] } as Issue,
    { updatedAt: newerStaleMetadataAt },
  );

  await mount("CHAT-104");
  await vi.waitFor(() => {
    expect(issuesApi.getDocument).toHaveBeenCalledExactlyOnceWith(uuid, "plan");
    expect(host.textContent).toBe("Saved plan");
  });
});
