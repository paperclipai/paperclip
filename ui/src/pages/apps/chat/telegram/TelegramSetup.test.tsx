// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { TelegramSetup } from "./TelegramSetup";

const mockNavigate = vi.hoisted(() => vi.fn());
const mockSetParams = vi.hoisted(() => vi.fn());
let currentSearchParams = new URLSearchParams("provider=telegram&purpose=chat");

const mockAgentsList = vi.hoisted(() => vi.fn());
const mockChatEndpointCreate = vi.hoisted(() => vi.fn());
const mockChatEndpointGet = vi.hoisted(() => vi.fn());
const mockChatEndpointSetup = vi.hoisted(() => vi.fn());
const mockChatEndpointFinish = vi.hoisted(() => vi.fn());
const mockChatEndpointListPrincipals = vi.hoisted(() => vi.fn());
const mockChatEndpointTestStatus = vi.hoisted(() => vi.fn());
const mockHealthGet = vi.hoisted(() => vi.fn());
const mockGetSession = vi.hoisted(() => vi.fn());
const mockSetBreadcrumbs = vi.hoisted(() => vi.fn());
const mockPushToast = vi.hoisted(() => vi.fn());

vi.mock("@/lib/router", () => ({
  useNavigate: () => mockNavigate,
  useSearchParams: () => [currentSearchParams, mockSetParams] as const,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mockSetBreadcrumbs }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: mockPushToast }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({
    setSidebarOverride: vi.fn(),
    isMobile: false,
    setSidebarOpen: vi.fn(),
  }),
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mockAgentsList(...args),
  },
}));

vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: {
    create: (...args: unknown[]) => mockChatEndpointCreate(...args),
    get: (...args: unknown[]) => mockChatEndpointGet(...args),
    setup: (...args: unknown[]) => mockChatEndpointSetup(...args),
    finishSlackSetup: (...args: unknown[]) => mockChatEndpointFinish(...args),
    listPrincipals: (...args: unknown[]) => mockChatEndpointListPrincipals(...args),
    setupTestStatus: (...args: unknown[]) => mockChatEndpointTestStatus(...args),
  },
}));

vi.mock("@/api/health", () => ({
  healthApi: {
    get: (...args: unknown[]) => mockHealthGet(...args),
  },
}));

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: (...args: unknown[]) => mockGetSession(...args),
  },
}));

vi.mock("@/components/AgentMultiSelect", () => ({
  AgentSelect: ({
    agents,
    onChange,
  }: {
    agents: Array<{ id: string; name: string }>;
    value: string;
    onChange: (id: string) => void;
  }) => (
    <div>
      {agents.map((agent) => (
        <button
          key={agent.id}
          type="button"
          data-testid={`select-agent-${agent.id}`}
          onClick={() => onChange(agent.id)}
        >
          {agent.name}
        </button>
      ))}
    </div>
  ),
}));

function makeDraftEndpoint(overrides: Partial<ChatEndpoint> = {}): ChatEndpoint {
  return {
    id: "endpoint-1",
    companyId: "company-1",
    provider: "telegram",
    assignedAgentId: "agent-1",
    assignedAgentName: "Codie",
    status: "draft",
    setup: {
      step: "credentials",
      botTokenConfigured: false,
    },
    ...overrides,
  } as unknown as ChatEndpoint;
}

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll("button"));
  const match = buttons.find((button) => button.textContent?.trim() === text);
  if (!match) {
    throw new Error(`Button with text "${text}" not found`);
  }
  return match;
}

describe("TelegramSetup", () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalResizeObserver: typeof globalThis.ResizeObserver;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    originalResizeObserver = globalThis.ResizeObserver;
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    vi.clearAllMocks();
    currentSearchParams = new URLSearchParams("provider=telegram&purpose=chat");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    mockAgentsList.mockResolvedValue([
      {
        id: "agent-1",
        name: "Codie",
        status: "idle",
        appearance: null,
      },
    ]);
    mockHealthGet.mockResolvedValue({ deploymentMode: "local_trusted" });
    mockGetSession.mockResolvedValue(null);
    mockChatEndpointListPrincipals.mockResolvedValue([]);
    mockChatEndpointTestStatus.mockResolvedValue({ messageReceivedAt: null });
    mockChatEndpointCreate.mockResolvedValue(makeDraftEndpoint());
    mockChatEndpointGet.mockResolvedValue(makeDraftEndpoint());
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    globalThis.ResizeObserver = originalResizeObserver;
  });

  async function renderSetup(queryClient?: QueryClient) {
    const client =
      queryClient ??
      new QueryClient({
        defaultOptions: {
          queries: { retry: false },
          mutations: { retry: false },
        },
      });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <TelegramSetup />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return { queryClient: client };
  }

  it("saves the draft, invalidates /apps caches, and navigates to /apps without calling setParams on Save & exit", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    await renderSetup(queryClient);

    const agentButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="select-agent-agent-1"]',
    );
    expect(agentButton).toBeTruthy();

    await act(async () => {
      agentButton!.click();
    });

    const saveExitButton = findButtonByText(container, "Save & exit");
    await act(async () => {
      saveExitButton.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mockChatEndpointCreate).toHaveBeenCalledWith("company-1", {
      provider: "telegram",
      assignedAgentId: "agent-1",
    });
    expect(mockSetParams).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith("/apps");

    const invalidatedKeys = invalidateSpy.mock.calls.map(
      ([arg]) => (arg as { queryKey?: readonly unknown[] } | undefined)?.queryKey,
    );
    expect(invalidatedKeys).toContainEqual(queryKeys.chatEndpoints.list("company-1"));
    expect(invalidatedKeys).toContainEqual(queryKeys.apps.gallery("company-1"));
    expect(invalidatedKeys).toContainEqual(queryKeys.apps.attention("company-1"));
    expect(invalidatedKeys).toContainEqual(["tools", "company-1"]);
  });

  it("sets ?resume=<id> and advances to Step 2 when clicking Continue on Step 1", async () => {
    await renderSetup();

    const agentButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="select-agent-agent-1"]',
    );
    expect(agentButton).toBeTruthy();

    await act(async () => {
      agentButton!.click();
    });

    const continueButton = findButtonByText(container, "Continue");
    await act(async () => {
      continueButton.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mockChatEndpointCreate).toHaveBeenCalledWith("company-1", {
      provider: "telegram",
      assignedAgentId: "agent-1",
    });
    expect(mockSetParams).toHaveBeenCalledTimes(1);
    const [nextParams, options] = mockSetParams.mock.calls[0] as [
      URLSearchParams,
      { replace?: boolean },
    ];
    expect(nextParams.get("resume")).toBe("endpoint-1");
    expect(options).toEqual({ replace: true });
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Create a Telegram bot for Codie");
  });

  it("toggles the BotFather API token help tooltip on mouse click and touch tap", async () => {
    currentSearchParams = new URLSearchParams(
      "provider=telegram&purpose=chat&resume=endpoint-1",
    );
    await renderSetup();

    const helpButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="BotFather API token instructions"]',
    );
    expect(helpButton).toBeTruthy();

    const triggerTap = async (pointerType: "mouse" | "touch") => {
      await act(async () => {
        helpButton!.dispatchEvent(
          new Event("pointerdown", { bubbles: true, cancelable: true }),
        );
        if (pointerType === "mouse") {
          helpButton!.focus();
        }
        helpButton!.dispatchEvent(
          new Event("pointerup", { bubbles: true, cancelable: true }),
        );
        helpButton!.click();
      });
    };

    // Mouse click opens, second click closes
    await triggerTap("mouse");
    expect(document.body.textContent).toContain("In @BotFather, run /newbot");

    await triggerTap("mouse");
    expect(document.body.textContent).not.toContain("In @BotFather, run /newbot");

    // Touch tap opens, second tap closes
    await triggerTap("touch");
    expect(document.body.textContent).toContain("In @BotFather, run /newbot");

    await triggerTap("touch");
    expect(document.body.textContent).not.toContain("In @BotFather, run /newbot");
  });
});
