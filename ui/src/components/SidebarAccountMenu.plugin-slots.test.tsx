// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarAccountMenu } from "./SidebarAccountMenu";

const listCloudStacksMock = vi.hoisted(() => vi.fn());
const mockUsePluginSlots = vi.hoisted(() => vi.fn());

vi.mock("@/api/cloud", () => ({
  cloudApi: { listStacks: listCloudStacksMock },
}));

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: vi.fn().mockResolvedValue({
      user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" },
      session: { userId: "u1" },
    }),
  },
}));

vi.mock("@/hooks/useCloudInstance", () => ({
  useCloudInstance: () => ({ stackSlug: "acme", cloudBaseUrl: "https://app.paperclip.ing" }),
}));

vi.mock("@/hooks/useHiddenSettings", () => ({
  useHiddenSettings: () => ({ hidden: new Set<string>(), loaded: true }),
}));

vi.mock("@/hooks/useCompanyInviteAccess", () => ({
  useCanInviteCompanyMembers: () => false,
}));

vi.mock("@/hooks/useSignOut", () => ({
  useSignOut: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("@/hooks/useStagingCommit", () => ({
  useStagingCommit: () => null,
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "ACM" },
  }),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...rest }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...rest}>{children}</a>
  ),
}));

vi.mock("./ThemeToggle", () => ({
  ThemeToggle: () => <div data-testid="theme-toggle" />,
}));

vi.mock("./SidebarServerInfo", () => ({
  SidebarServerInfo: () => null,
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: mockUsePluginSlots,
  PluginSlotMount: ({ slot }: { slot: { id: string; displayName: string } }) => (
    <div data-testid={`plugin-slot-${slot.id}`}>{slot.displayName}</div>
  ),
}));

describe("SidebarAccountMenu plugin slots", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    listCloudStacksMock.mockReset();
    listCloudStacksMock.mockResolvedValue({
      stacks: [{ stackSlug: "acme", role: "owner", isCurrent: true }],
      slackFeedback: { href: "https://slack.com/app_redirect?channel=C123" },
    });
  });

  afterEach(() => {
    container.remove();
  });

  it("renders sidebarFooterAction and skips /api/cloud/stacks when both sidebar slots are provided by plugins", async () => {
    mockUsePluginSlots.mockImplementation(({ slotTypes }: { slotTypes: string[] }) => {
      if (slotTypes.includes("sidebarFooterAction")) {
        return {
          slots: [{
            id: "slack-feedback",
            type: "sidebarFooterAction",
            displayName: "Slack feedback (plugin)",
            exportName: "SlackFeedbackButton",
            pluginId: "plugin-support",
            pluginKey: "paperclip-cloud.plugin-support",
            pluginDisplayName: "Paperclip Support",
            pluginVersion: "0.1.7",
          }],
          isLoading: false,
          errorMessage: null,
          error: null,
          retry: vi.fn(),
        };
      }
      if (slotTypes.includes("sidebarAccountMenuAction")) {
        return {
          slots: [{
            id: "account-invite",
            type: "sidebarAccountMenuAction",
            displayName: "Invite (plugin)",
            exportName: "AccountMenuInviteAction",
            pluginId: "plugin-account",
            pluginKey: "paperclip-cloud.plugin-account",
            pluginDisplayName: "Paperclip Account",
            pluginVersion: "0.1.4",
          }],
          isLoading: false,
          errorMessage: null,
          error: null,
          retry: vi.fn(),
        };
      }
      return { slots: [], isLoading: false, errorMessage: null, error: null, retry: vi.fn() };
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.health, {
      status: "ok",
      cloud: { stackSlug: "acme", cloudBaseUrl: "https://app.paperclip.ing" },
    });
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <SidebarAccountMenu deploymentMode="authenticated" open />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="plugin-slot-slack-feedback"]')?.textContent).toBe("Slack feedback (plugin)");
    expect(document.body.querySelector('[data-testid="plugin-slot-account-invite"]')?.textContent).toBe("Invite (plugin)");
    expect(listCloudStacksMock).not.toHaveBeenCalled();

    await act(async () => root.unmount());
  });

  it("falls back to legacy cloud portfolio links when no plugin occupies the slots", async () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      errorMessage: null,
      error: null,
      retry: vi.fn(),
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <SidebarAccountMenu deploymentMode="authenticated" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(listCloudStacksMock).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
  });
});
