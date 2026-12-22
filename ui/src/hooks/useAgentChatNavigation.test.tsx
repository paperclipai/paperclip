// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markCachedSession, verifyCachedSession } from "@/lib/cached-session";
import { queryKeys } from "@/lib/queryKeys";
import { useAgentChatNavigation } from "./useAgentChatNavigation";

const mockAuthApi = vi.hoisted(() => ({ getSession: vi.fn() }));
const mockAgentsApi = vi.hoisted(() => ({ list: vi.fn() }));
const mockAgentChatsApi = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock("@/api/auth", () => ({ authApi: mockAuthApi }));
vi.mock("@/api/agents", () => ({ agentsApi: mockAgentsApi }));
vi.mock("@/api/agentChats", () => ({ agentChatsApi: mockAgentChatsApi }));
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

describe("useAgentChatNavigation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentsApi.list.mockResolvedValue([]);
    mockAgentChatsApi.list.mockResolvedValue([]);
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("waits for verified account identity before fetching company chats", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.auth.session, null);
    markCachedSession(queryClient);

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

    expect(mockAgentChatsApi.list).not.toHaveBeenCalled();

    await act(async () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.auth.session });
      verifyCachedSession(queryClient);
      resolveSession({ user: { id: "user-1" } });
    });

    await vi.waitFor(() => {
      expect(mockAgentChatsApi.list).toHaveBeenCalledTimes(1);
    });
    expect(mockAgentChatsApi.list).toHaveBeenCalledWith("company-1", { signal: expect.any(AbortSignal) });
    expect(queryClient.getQueryState(queryKeys.agentChats.list("company-1", null))?.dataUpdateCount ?? 0).toBe(0);
    expect(queryClient.getQueryState(queryKeys.agentChats.list("company-1", "user-1"))?.status).toBe("success");

    await act(async () => root.unmount());
  });
});
