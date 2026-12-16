// @vitest-environment jsdom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockApi = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}));

const liveConnectionState = vi.hoisted(() => ({
  connectedCompanyId: null as string | null,
}));

vi.mock("./client", () => ({
  api: mockApi,
  detachInflightGet: vi.fn(),
}));

vi.mock("@/context/LiveUpdatesProvider", () => ({
  useHasCompanyLiveConnection: (companyId: string | null | undefined) =>
    Boolean(companyId && liveConnectionState.connectedCompanyId === companyId),
}));

import { toolsApi } from "./tools";
import { useEffectiveProfilesForAgentQuery } from "@/features/connections/ConnectionInstructions";

describe("toolsApi.listActivity", () => {
  beforeEach(() => {
    mockApi.get.mockReset();
    mockApi.get.mockResolvedValue({ events: [], nextCursor: null });
  });

  it("uses the omitted-window contract for all-time activity", async () => {
    await toolsApi.listActivity("company-1", { window: "all", limit: 50 });

    expect(mockApi.get).toHaveBeenCalledWith(
      "/tool-gateway/audit?companyId=company-1&limit=50",
    );
  });

  it("sends bounded activity windows explicitly", async () => {
    await toolsApi.listActivity("company-1", { window: "30d", limit: 50 });

    expect(mockApi.get).toHaveBeenCalledWith(
      "/tool-gateway/audit?companyId=company-1&window=30d&limit=50",
    );
  });
});

describe("useEffectiveProfilesForAgentQuery", () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  function makePayload(tag: string) {
    return {
      agentId: "agent-1",
      profiles: [],
      entries: [],
      bindings: [],
      allowedTools: [],
      allowedToolNames: [tag],
      installedConnections: [],
    };
  }

  function Probe({ companyId, agentId }: { companyId: string; agentId: string }) {
    const query = useEffectiveProfilesForAgentQuery(companyId, agentId);
    return createElement("div", { "data-tools": (query.data?.allowedToolNames ?? []).join(",") });
  }

  function renderProbe(companyId = "company-1", agentId = "agent-1") {
    flushSync(() => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Probe, { companyId, agentId }),
        ),
      );
    });
  }

  beforeEach(() => {
    mockApi.get.mockReset();
    liveConnectionState.connectedCompanyId = null;
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
    queryClient.clear();
  });

  it("absorbs the single initial route_sync socket-open reconcile but refetches on subsequent invalidations", async () => {
    mockApi.get
      .mockResolvedValueOnce(makePayload("v1"))
      .mockResolvedValueOnce(makePayload("v2"));

    // 1. Mount before company WebSocket opens (e.g. route_sync company switch)
    renderProbe();
    await vi.waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(host.firstElementChild?.getAttribute("data-tools")).toBe("v1"));

    // 2. Initial company socket open transitions connected false -> true and invalidates active queries
    liveConnectionState.connectedCompanyId = "company-1";
    renderProbe();
    await queryClient.invalidateQueries();
    expect(mockApi.get).toHaveBeenCalledTimes(1);
    expect(host.firstElementChild?.getAttribute("data-tools")).toBe("v1");

    // 3. Any follow-up invalidation while connected fetches fresh server data immediately
    await queryClient.invalidateQueries();
    await vi.waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(host.firstElementChild?.getAttribute("data-tools")).toBe("v2"));
  });

  it("always fetches fresh server data on WebSocket disconnect-to-reconnect transitions", async () => {
    mockApi.get
      .mockResolvedValueOnce(makePayload("initial"))
      .mockResolvedValueOnce(makePayload("after-reconnect"));

    liveConnectionState.connectedCompanyId = null;
    renderProbe();
    await vi.waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(host.firstElementChild?.getAttribute("data-tools")).toBe("initial"));

    // Socket opens, then immediately drops and reconnects within milliseconds
    liveConnectionState.connectedCompanyId = "company-1";
    renderProbe();
    liveConnectionState.connectedCompanyId = null;
    renderProbe();
    liveConnectionState.connectedCompanyId = "company-1";
    renderProbe();

    await queryClient.invalidateQueries();
    await vi.waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(2));
    expect(mockApi.get).toHaveBeenLastCalledWith(
      "/companies/company-1/tools/profiles/effective/agents/agent-1?view=summary",
      { fresh: true },
    );
    await vi.waitFor(() => expect(host.firstElementChild?.getAttribute("data-tools")).toBe("after-reconnect"));
  });
});
