// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DiscordSetup } from "./DiscordSetup";

const mockNavigate = vi.hoisted(() => vi.fn());
const mockSetParams = vi.hoisted(() => vi.fn());
let currentSearchParams = new URLSearchParams(
  "provider=discord&purpose=chat&resume=ep-discord-1",
);

const mockAgentsList = vi.hoisted(() => vi.fn());
const mockChatEndpointGet = vi.hoisted(() => vi.fn());
const mockChatEndpointSetup = vi.hoisted(() => vi.fn());
const mockChatEndpointListPrincipals = vi.hoisted(() => vi.fn());
const mockProgressCreate = vi.hoisted(() => vi.fn());
const mockProgressGet = vi.hoisted(() => vi.fn());
const mockProgressGetDiscordBot = vi.hoisted(() => vi.fn());
const mockProgressConsumeDiscordBot = vi.hoisted(() => vi.fn());
const mockPushToast = vi.hoisted(() => vi.fn());

vi.mock("@/lib/router", () => ({
  useNavigate: () => mockNavigate,
  useSearchParams: () => [currentSearchParams, mockSetParams] as const,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "DIS" },
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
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

vi.mock("@/api/companies-query", () => ({
  useAccountIdentity: () => ({
    userId: "user-1",
    settled: true,
    current: true,
    failed: false,
  }),
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mockAgentsList(...args),
  },
}));

vi.mock("@/api/health", () => ({
  healthApi: {
    get: async () => ({ status: "ok", deploymentMode: "local_trusted" }),
  },
}));

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: async () => null,
  },
}));

vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: {
    create: vi.fn(),
    get: (...args: unknown[]) => mockChatEndpointGet(...args),
    setup: (...args: unknown[]) => mockChatEndpointSetup(...args),
    finishSlackSetup: vi.fn(),
    listPrincipals: (...args: unknown[]) =>
      mockChatEndpointListPrincipals(...args),
  },
}));

vi.mock("@/api/agentSetupProgress", () => ({
  agentSetupProgressApi: {
    create: (...args: unknown[]) => mockProgressCreate(...args),
    get: (...args: unknown[]) => mockProgressGet(...args),
    getDiscordBot: (...args: unknown[]) => mockProgressGetDiscordBot(...args),
    consumeDiscordBot: (...args: unknown[]) =>
      mockProgressConsumeDiscordBot(...args),
  },
}));

describe("DiscordSetup temporary handoff cleanup", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();
    currentSearchParams = new URLSearchParams(
      "provider=discord&purpose=chat&resume=ep-discord-1",
    );
    mockPushToast.mockReset();
    mockAgentsList.mockResolvedValue([
      { id: "agent-1", name: "Maya", status: "idle" },
    ]);
    mockChatEndpointListPrincipals.mockResolvedValue([]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    sessionStorage.clear();
  });

  it("surfaces a retryable warning banner when consumeDiscordBot fails and clears the handoff after Retry cleanup succeeds", async () => {
    const validToken = [
      "syntheticBotTokenPartOne12",
      "part2x",
      "syntheticBotTokenSignature12345",
    ].join(".");
    const draftEndpoint: ChatEndpoint = {
      id: "ep-discord-1",
      companyId: "company-1",
      provider: "discord",
      status: "draft",
      assignedAgentId: "agent-1",
      assignedAgentName: "Maya",
      allowDirectMessages: true,
      requireAtMention: true,
      allowGroupChats: true,
      allowUnlinkedPeople: false,
      setup: { step: "provider_setup" },
    };
    const configuredEndpoint: ChatEndpoint = {
      ...draftEndpoint,
      status: "verifying",
      botExternalId: "123456789012345678",
      providerAccountId: "987654321098765432",
      setup: {
        step: "test",
        botTokenConfigured: true,
      },
    };
    const progress = {
      id: "prog-discord-1",
      companyId: "company-1",
      purpose: "discord_bot_connection" as const,
      subjectId: "ep-discord-1",
      status: "done" as const,
      items: [],
      summary: null,
      hasDiscordBot: true,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:05:00.000Z",
    };

    mockChatEndpointGet.mockResolvedValue(draftEndpoint);
    mockChatEndpointSetup.mockResolvedValue(configuredEndpoint);
    mockProgressCreate.mockResolvedValue({
      token: "pcsp_token_123",
      progress,
      urls: {
        checklist: "http://127.0.0.1:3100/api/agent-setup-progress/prog-discord-1/checklist",
        item: "http://127.0.0.1:3100/api/agent-setup-progress/prog-discord-1/items/{key}",
        finish: "http://127.0.0.1:3100/api/agent-setup-progress/prog-discord-1/finish",
        discordBot: "http://127.0.0.1:3100/api/agent-setup-progress/prog-discord-1/discord-bot",
      },
    });
    mockProgressGet.mockResolvedValue(progress);
    mockProgressGetDiscordBot.mockResolvedValue({
      applicationId: "123456789012345678",
      guildId: "987654321098765432",
      botToken: validToken,
    });
    mockProgressConsumeDiscordBot
      .mockRejectedValueOnce(new Error("Temporary storage unavailable"))
      .mockResolvedValueOnce({ ok: true });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <DiscordSetup />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="agent-discord-bot-ready"]'),
      ).not.toBeNull();
    });

    const connectButton = Array.from(
      container.querySelectorAll("button"),
    ).find((button) => button.textContent?.trim() === "Connect bot")!;
    await act(async () => {
      connectButton.click();
    });

    const warningBanner = await vi.waitFor(() => {
      const banner = container.querySelector(
        '[data-testid="discord-handoff-cleanup-warning"]',
      );
      expect(banner).not.toBeNull();
      return banner!;
    });
    expect(warningBanner.textContent).toContain("Temporary storage unavailable");
    expect(mockPushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Couldn't clear temporary setup handoff",
        tone: "error",
      }),
    );
    // Stored handoff was preserved until cleanup succeeded.
    expect(sessionStorage.length).toBeGreaterThan(0);

    const retryButton = Array.from(
      warningBanner.querySelectorAll("button"),
    ).find((button) => button.textContent?.includes("Retry cleanup"))!;
    await act(async () => {
      retryButton.click();
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector(
          '[data-testid="discord-handoff-cleanup-warning"]',
        ),
      ).toBeNull();
    });
    expect(mockProgressConsumeDiscordBot).toHaveBeenCalledTimes(2);
    expect(sessionStorage.length).toBe(0);
  });
});
