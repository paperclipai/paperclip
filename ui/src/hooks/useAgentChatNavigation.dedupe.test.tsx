// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { markCachedSession, verifyCachedSession } from "@/lib/cached-session";
import { queryKeys } from "@/lib/queryKeys";
import { useAgentChatNavigation } from "./useAgentChatNavigation";
import { useCachedUnreadChatCount } from "./useCachedUnreadChatCount";

const mockAuthApi = vi.hoisted(() => ({ getSession: vi.fn() }));
const mockAgentsApi = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock("@/api/auth", () => ({ authApi: mockAuthApi }));
vi.mock("@/api/agents", () => ({ agentsApi: mockAgentsApi }));
vi.mock("@/api/companies", () => ({ companiesApi: {} }));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));
vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }),
}));
vi.mock("@/lib/router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("./useAgentChatEnabled", () => ({
  useAgentChatEnabled: () => ({ enabled: true, loaded: true }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("useAgentChatNavigation & useCachedUnreadChatCount hydration dedupe", () => {
  let apiGetSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentsApi.list.mockResolvedValue([]);
    apiGetSpy = vi.spyOn(api, "get").mockResolvedValue([]);
  });

  afterEach(() => {
    apiGetSpy.mockRestore();
    document.body.innerHTML = "";
  });

  it("fires agentChatsApi.list once across pending to settled session hydration and forwards AbortSignal", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let resolveSession!: (value: { user: { id: string } }) => void;
    mockAuthApi.getSession.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSession = resolve;
      }),
    );

    function Probe() {
      useAgentChatNavigation();
      return null;
    }

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(apiGetSpy).not.toHaveBeenCalled();

    await act(async () => {
      resolveSession({ user: { id: "user-1" } });
    });

    await vi.waitFor(() => {
      expect(apiGetSpy).toHaveBeenCalledTimes(1);
    });
    expect(apiGetSpy).toHaveBeenCalledWith(
      "/companies/company-1/chats",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(queryClient.getQueryState(queryKeys.agentChats.list("company-1", null))?.dataUpdateCount ?? 0).toBe(0);
    expect(queryClient.getQueryState(queryKeys.agentChats.list("company-1", "user-1"))?.status).toBe("success");

    await act(async () => root.unmount());
  });

  it("reads settled cache key in useCachedUnreadChatCount without extra getSession or list fetches", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.auth.session, null);
    markCachedSession(queryClient);
    queryClient.setQueryData(queryKeys.agentChats.list("company-1", null), [{ isUnreadForMe: true }]);
    queryClient.setQueryData(queryKeys.agentChats.list("company-1", "user-1"), [
      { isUnreadForMe: true },
      { isUnreadForMe: false },
      { isUnreadForMe: true },
    ]);

    let latestCount = -1;
    function Probe() {
      latestCount = useCachedUnreadChatCount("company-1");
      return null;
    }

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    expect(latestCount).toBe(0);
    expect(mockAuthApi.getSession).not.toHaveBeenCalled();
    expect(apiGetSpy).not.toHaveBeenCalled();

    await act(async () => {
      verifyCachedSession(queryClient);
      queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    });

    await vi.waitFor(() => {
      expect(latestCount).toBe(2);
    });
    expect(mockAuthApi.getSession).not.toHaveBeenCalled();
    expect(apiGetSpy).not.toHaveBeenCalled();

    await act(async () => root.unmount());
  });

  it("supports local_trusted / unauthenticated null session fallback with a single fetch", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let resolveSession!: (value: null) => void;
    mockAuthApi.getSession.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSession = resolve;
      }),
    );

    function Probe() {
      useAgentChatNavigation();
      return null;
    }

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    expect(apiGetSpy).not.toHaveBeenCalled();

    await act(async () => {
      resolveSession(null);
    });

    await vi.waitFor(() => {
      expect(apiGetSpy).toHaveBeenCalledTimes(1);
    });
    expect(apiGetSpy).toHaveBeenCalledWith(
      "/companies/company-1/chats",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(queryClient.getQueryState(queryKeys.agentChats.list("company-1", null))?.status).toBe("success");

    await act(async () => root.unmount());
  });

  it("shares one session and one chats fetch when both hooks mount together, survive badge remount, and ignore aged window focus", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let resolveSession!: (value: { user: { id: string } }) => void;
    mockAuthApi.getSession.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSession = resolve;
      }),
    );
    mockAgentsApi.list.mockResolvedValue([
      { id: "agent-1", status: "idle" },
      { id: "agent-2", status: "idle" },
      { id: "agent-3", status: "idle" },
    ]);
    apiGetSpy.mockResolvedValue([
      { id: "c1", conversationAgentId: "agent-1", isUnreadForMe: true },
      { id: "c2", conversationAgentId: "agent-2", isUnreadForMe: false },
      { id: "c3", conversationAgentId: "agent-3", isUnreadForMe: true },
    ]);

    let latestCount = -1;
    let setShowBadge!: (show: boolean) => void;

    function BadgeProbe() {
      latestCount = useCachedUnreadChatCount("company-1");
      return null;
    }

    function CombinedProbe() {
      const [showBadge, updateShowBadge] = useState(true);
      setShowBadge = updateShowBadge;
      useAgentChatNavigation();
      return showBadge ? <BadgeProbe /> : null;
    }

    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <CombinedProbe />
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockAuthApi.getSession).toHaveBeenCalledTimes(1);
      expect(apiGetSpy).not.toHaveBeenCalled();
      expect(latestCount).toBe(0);

      await act(async () => {
        resolveSession({ user: { id: "user-1" } });
      });

      await vi.waitFor(() => {
        expect(apiGetSpy).toHaveBeenCalledTimes(1);
        expect(latestCount).toBe(2);
      });
      expect(mockAuthApi.getSession).toHaveBeenCalledTimes(1);

      await act(async () => {
        setShowBadge(false);
      });
      await act(async () => {
        setShowBadge(true);
      });
      nowSpy.mockReturnValue(baseNow + 120_000);
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await Promise.resolve();
      });

      expect(mockAuthApi.getSession).toHaveBeenCalledTimes(1);
      expect(apiGetSpy).toHaveBeenCalledTimes(1);
      expect(latestCount).toBe(2);
    } finally {
      focusManager.setFocused(undefined);
      nowSpy.mockRestore();
      await act(async () => root.unmount());
    }
  });
});
