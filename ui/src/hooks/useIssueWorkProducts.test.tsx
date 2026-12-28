// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { IssueWorkProduct } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { pullRequestNeedsReview } from "@/lib/issue-pull-requests";
import { __liveUpdatesTestUtils } from "@/context/LiveUpdatesProvider";
import { ArtifactsPanel } from "@/components/ArtifactsPanel";
import { TaskAttachmentPanel } from "@/components/task-side-panel/TaskAttachmentPanel";
import { useIssueWorkProducts } from "./useIssueWorkProducts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function response(products: IssueWorkProduct[]) {
  return { ok: true, status: 200, json: async () => products } as Response;
}

function product(id: string, overrides: Partial<IssueWorkProduct> = {}): IssueWorkProduct {
  return {
    id, type: "pull_request", provider: "github", title: id,
    url: "https://github.com/example/repo/pull/42", metadata: {},
    status: "ready_for_review", reviewState: "needs_board_review",
    updatedAt: new Date("2026-10-06T12:00:00Z"), ...overrides,
  } as IssueWorkProduct;
}

let client: QueryClient;
let root: Root;
let host: HTMLDivElement;
let issueId: string;
let observed: ReturnType<typeof useIssueWorkProducts>;
let saved: IssueWorkProduct[];
let requests: Array<{ path: string; signal: AbortSignal; resolve: (products: IssueWorkProduct[]) => void }>;
let stallSaved: boolean;

let providerRefreshEnabled = true;

function Harness() { observed = useIssueWorkProducts(issueId, { enableProviderRefresh: providerRefreshEnabled }); return null; }
async function render() {
  await act(async () => root.render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>));
}
async function waitFor(assertion: () => void) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    assertion();
  });
}
async function liveUpdate() {
  await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.issues.workProducts(issueId) }); });
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  host = document.createElement("div");
  root = createRoot(host);
  issueId = "work-product-race";
  saved = [product("pr")];
  requests = [];
  stallSaved = false;
  providerRefreshEnabled = true;
  // Keep the real API client, including GET coalescing and abort handling.
  vi.stubGlobal("fetch", vi.fn((path: string, init: RequestInit) => {
    if (!stallSaved && !path.includes("refreshPullRequests=true")) return Promise.resolve(response(saved));
    return new Promise<Response>((resolve) => {
      requests.push({ path, signal: init.signal as AbortSignal, resolve: (products) => resolve(response(products)) });
    });
  }));
});
afterEach(async () => {
  await act(async () => { root.unmount(); client.clear(); requests.forEach((request) => request.resolve([])); });
  host.remove();
  vi.unstubAllGlobals();
});

it("shows a newly saved artifact during GitHub refresh and keeps it after the old response", async () => {
  const pr = saved[0];
  await render();
  await waitFor(() => expect(requests).toHaveLength(1));
  saved = [pr, product("new-artifact", { type: "artifact" })];
  await liveUpdate();
  await waitFor(() => expect(observed.data?.map((row) => row.id)).toEqual(["pr", "new-artifact"]));
  // An artifact arrival does not cancel or restart the unrelated provider request.
  expect(requests).toHaveLength(1);
  await act(async () => requests[0].resolve([{ ...pr, metadata: { state: "merged" } }]));
  await waitFor(() => expect(observed.data?.[0].metadata?.state).toBe("merged"));
  expect(observed.data?.map((row) => row.id)).toEqual(["pr", "new-artifact"]);
});

it("keeps a changed review request when an older provider response arrives last", async () => {
  const original = saved[0];
  await render();
  await waitFor(() => expect(requests).toHaveLength(1));
  saved = [{ ...original, status: "changes_requested", reviewState: "changes_requested", updatedAt: new Date("2026-10-06T12:01:00Z") }];
  await liveUpdate();
  await waitFor(() => {
    expect(observed.data?.[0].reviewState).toBe("changes_requested");
    expect(requests).toHaveLength(2);
  });
  await act(async () => requests[1].resolve([{ ...saved[0], metadata: { state: "open" } }]));
  await waitFor(() => expect(observed.data?.[0].metadata?.state).toBe("open"));
  await act(async () => requests[0].resolve([{ ...original, metadata: { state: "merged" } }]));
  expect(observed.data?.[0].reviewState).toBe("changes_requested");
  expect(observed.data?.[0].metadata?.state).toBe("open");
});

it("starts a fresh stored read when a live update invalidates an in-flight read", async () => {
  const old = product("old", { type: "artifact" });
  client.setQueryData(queryKeys.issues.workProducts(issueId), [old], { updatedAt: 0 });
  stallSaved = true;
  await render();
  await waitFor(() => expect(requests).toHaveLength(1));
  await liveUpdate();
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[0].signal.aborted).toBe(true);
  const added = product("new", { type: "artifact" });
  await act(async () => requests[1].resolve([old, added]));
  await waitFor(() => expect(observed.data?.map((row) => row.id)).toEqual(["old", "new"]));
  await act(async () => requests[0].resolve([old]));
  expect(observed.data?.map((row) => row.id)).toEqual(["old", "new"]);
});

it("skips redundant stored refetch when fresh work products are already seeded and defers PR refresh until enabled", async () => {
  const pr = product("pr-seeded");
  client.setQueryData(queryKeys.issues.workProducts(issueId), [pr]);
  stallSaved = true;
  providerRefreshEnabled = false;
  await render();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(observed.data?.map((row) => row.id)).toEqual(["pr-seeded"]);
  expect(requests).toHaveLength(0);
  providerRefreshEnabled = true;
  await render();
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0].path).toContain("refreshPullRequests=true");
});

it("does not show an old task's provider response after navigating", async () => {
  const original = saved[0];
  await render();
  await waitFor(() => expect(requests).toHaveLength(1));
  issueId = "another-task";
  saved = [product("another-artifact", { type: "artifact" })];
  await render();
  await waitFor(() => expect(observed.data?.[0].id).toBe("another-artifact"));
  await act(async () => requests[0].resolve([{ ...original, metadata: { state: "merged" } }]));
  expect(observed.data?.map((row) => row.id)).toEqual(["another-artifact"]);
});

it.each(["merged", "closed"])("refreshes GitHub after a run finishes with unchanged saved rows (%s)", async (state) => {
  client.setQueryData(queryKeys.issues.detail("PAP-42"), {
    id: issueId, identifier: "PAP-42", assigneeAgentId: "agent", executionRunId: "run",
  });
  await render();
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0].resolve([{ ...saved[0], metadata: { state: "open" } }]));
  await waitFor(() => expect(observed.data?.[0].metadata?.state).toBe("open"));
  expect(pullRequestNeedsReview(observed.data![0])).toBe(true);

  await act(async () => {
    __liveUpdatesTestUtils.invalidateVisibleIssueRunQueries(client, "/PAP/issues/PAP-42", {
      runId: "run", agentId: "agent", status: "succeeded",
    }, { isForegrounded: true });
  });
  await waitFor(() => expect(requests).toHaveLength(2));
  await act(async () => requests[1].resolve([{ ...saved[0], metadata: { state } }]));
  await waitFor(() => expect(pullRequestNeedsReview(observed.data![0])).toBe(false));
  expect(observed.data?.[0].metadata?.state).toBe(state);
});

it("uses a primitive id:updatedAt provider query key and skips provider refresh on manual refetch when disabled", async () => {
  const pr = product("pr-stable");
  saved = [pr];
  providerRefreshEnabled = false;
  await render();
  await waitFor(() => expect(observed.data?.map((row) => row.id)).toEqual(["pr-stable"]));
  expect(requests).toHaveLength(0);

  await act(async () => { await observed.refetch(); });
  expect(requests).toHaveLength(0);

  providerRefreshEnabled = true;
  await render();
  await waitFor(() => expect(requests).toHaveLength(1));
  const activeProviderQueries = client.getQueryCache().findAll({
    queryKey: queryKeys.issues.workProductPullRequestRefresh(issueId),
    type: "active",
  });
  expect(activeProviderQueries).toHaveLength(1);
  expect(activeProviderQueries[0].queryKey).toEqual([
    ...queryKeys.issues.workProductPullRequestRefresh(issueId),
    ["pr-stable:2026-10-06T12:00:00.000Z"],
  ]);

  // A stored refetch with cloned PR objects carrying the same id + updatedAt keeps the same key and does not restart GitHub.
  saved = [{ ...pr, metadata: { localOnly: true } }];
  await liveUpdate();
  await waitFor(() => expect(observed.data?.[0].metadata?.localOnly).toBe(true));
  expect(requests).toHaveLength(1);
});

it("deduplicates work-products and attachments across identifier-to-UUID transition via alias cache", async () => {
  const canonicalUuid = "11111111-1111-4111-8111-111111111111";
  const identifier = "ACME-77";
  client.setQueryData(queryKeys.issues.detail(identifier), {
    id: canonicalUuid,
    identifier,
  });

  const fetchedPaths: string[] = [];
  vi.stubGlobal("fetch", vi.fn((path: string) => {
    fetchedPaths.push(path);
    if (path.includes("/attachments")) {
      return Promise.resolve({ ok: true, status: 200, json: async () => [] } as Response);
    }
    return Promise.resolve(response([product("art-1", { type: "artifact" })]));
  }));

  let currentRef = identifier;
  function AliasHarness() {
    observed = useIssueWorkProducts(currentRef, { enableProviderRefresh: false });
    return (
      <>
        <TaskAttachmentPanel issueId={currentRef} attachmentId="att-1" />
        <ArtifactsPanel taskId={currentRef} />
      </>
    );
  }

  await act(async () => {
    root.render(<QueryClientProvider client={client}><AliasHarness /></QueryClientProvider>);
  });
  await waitFor(() => expect(observed.data?.map((row) => row.id)).toEqual(["art-1"]));

  currentRef = canonicalUuid;
  await act(async () => {
    root.render(<QueryClientProvider client={client}><AliasHarness /></QueryClientProvider>);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

  const workProductFetches = fetchedPaths.filter((p) => p.includes("/work-products"));
  const attachmentFetches = fetchedPaths.filter((p) => p.includes("/attachments"));
  expect(workProductFetches).toHaveLength(1);
  expect(workProductFetches[0]).toContain(canonicalUuid);
  expect(attachmentFetches).toHaveLength(1);
  expect(attachmentFetches[0]).toContain(canonicalUuid);
});

it("switches from identifier key to canonical UUID key when issues.detail resolves later", async () => {
  const canonicalUuid = "22222222-2222-4222-8222-222222222222";
  const identifier = "ACME-88";
  const fetchedPaths: string[] = [];
  vi.stubGlobal("fetch", vi.fn((path: string) => {
    fetchedPaths.push(path);
    return Promise.resolve(response([product("art-late", { type: "artifact" })]));
  }));

  function LateAliasHarness() {
    observed = useIssueWorkProducts(identifier, { enableProviderRefresh: false });
    return null;
  }

  await act(async () => {
    root.render(<QueryClientProvider client={client}><LateAliasHarness /></QueryClientProvider>);
  });
  await waitFor(() => expect(observed.data?.map((row) => row.id)).toEqual(["art-late"]));
  expect(fetchedPaths).toHaveLength(1);
  expect(fetchedPaths[0]).toContain(identifier);

  client.setQueryData(queryKeys.issues.detail(identifier), { id: canonicalUuid, identifier });
  client.setQueryData(queryKeys.issues.workProducts(canonicalUuid), [product("art-canonical", { type: "artifact" })]);
  await act(async () => {
    root.render(<QueryClientProvider client={client}><LateAliasHarness /></QueryClientProvider>);
  });
  await waitFor(() => expect(observed.data?.map((row) => row.id)).toEqual(["art-canonical"]));
  expect(fetchedPaths).toHaveLength(1);
});

it("keeps unchanged PR enriched metadata while another PR refreshes from GitHub", async () => {
  const pr1 = product("pr-1", { updatedAt: new Date("2026-10-06T12:00:00Z") });
  const pr2 = product("pr-2", { updatedAt: new Date("2026-10-06T12:00:00Z") });
  saved = [pr1, pr2];
  await render();
  await waitFor(() => expect(requests).toHaveLength(1));

  await act(async () =>
    requests[0].resolve([
      { ...pr1, metadata: { state: "open", checksStatus: "passing" } },
      { ...pr2, metadata: { state: "open", checksStatus: "pending" } },
    ]),
  );
  await waitFor(() => expect(observed.data?.[0].metadata?.checksStatus).toBe("passing"));

  // pr-2 updates its updatedAt, starting a new provider refresh; pr-1 must keep its enriched metadata.
  const pr2Updated = { ...pr2, updatedAt: new Date("2026-10-06T12:05:00Z") };
  saved = [pr1, pr2Updated];
  await liveUpdate();
  await waitFor(() => expect(requests).toHaveLength(2));

  expect(observed.data?.[0].metadata?.checksStatus).toBe("passing");

  await act(async () =>
    requests[1].resolve([
      { ...pr1, metadata: { state: "open", checksStatus: "passing" } },
      { ...pr2Updated, metadata: { state: "open", checksStatus: "passing" } },
    ]),
  );
  await waitFor(() => expect(observed.data?.[1].metadata?.checksStatus).toBe("passing"));
});
