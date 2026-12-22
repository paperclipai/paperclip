// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarAccountMenu } from "./SidebarAccountMenu";
import { SidebarAccountMenu as ProductionSidebarAccountMenu } from "./SidebarAccountMenu.production";

const mockUsePluginSlots = vi.hoisted(() => vi.fn());
const mockFailingSlotIds = vi.hoisted(() => new Set<string>());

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
  PluginSlotMount: ({
    slot,
    componentProps,
    fallback,
  }: {
    slot: { id: string; displayName: string };
    componentProps?: { sidebarAccountMenuHeaderMeta?: { menuOpen?: boolean } };
    fallback?: React.ReactNode;
  }) => {
    if (mockFailingSlotIds.has(slot.id)) {
      return <>{fallback ?? null}</>;
    }
    return (
      <div
        data-testid={`plugin-slot-${slot.id}`}
        data-menu-open={
          componentProps?.sidebarAccountMenuHeaderMeta
            ? String(Boolean(componentProps.sidebarAccountMenuHeaderMeta.menuOpen))
            : undefined
        }
      >
        {slot.displayName}
      </div>
    );
  },
}));

describe("SidebarAccountMenu plugin slots", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    mockUsePluginSlots.mockReset();
    mockFailingSlotIds.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  it("renders sidebarFooterAction and sidebarAccountMenuAction plugin slots", async () => {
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
    const accountAction = document.body.querySelector('[data-testid="plugin-slot-account-invite"]');
    expect(accountAction?.textContent).toBe("Invite (plugin)");
    expect(accountAction?.nextElementSibling?.getAttribute("href")).toBe("/company/settings");

    await act(async () => root.unmount());
  });

  it("renders sidebarAccountMenuHeaderMeta with menuOpen in both menu variants", async () => {
    mockUsePluginSlots.mockImplementation(({ slotTypes }: { slotTypes: string[] }) => {
      if (slotTypes.includes("sidebarAccountMenuHeaderMeta")) {
        return {
          slots: [{
            id: "staging-commit-meta",
            type: "sidebarAccountMenuHeaderMeta",
            displayName: "Staging Commit",
            exportName: "StagingCommitMeta",
            pluginId: "plugin-observability",
            pluginKey: "paperclip-cloud.plugin-observability",
            pluginDisplayName: "Paperclip Cloud Observability",
            pluginVersion: "0.1.6",
          }],
          isLoading: false,
          errorMessage: null,
          error: null,
          retry: vi.fn(),
        };
      }
      return { slots: [], isLoading: false, errorMessage: null, error: null, retry: vi.fn() };
    });

    for (const MenuComponent of [SidebarAccountMenu, ProductionSidebarAccountMenu]) {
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
              <MenuComponent deploymentMode="authenticated" open />
            </TooltipProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      const slotNode = document.body.querySelector('[data-testid="plugin-slot-staging-commit-meta"]');
      expect(slotNode?.textContent).toBe("Staging Commit");
      expect(slotNode?.getAttribute("data-menu-open")).toBe("true");
      expect(slotNode?.parentElement?.className).toContain("pointer-events-auto");
      expect(document.body.querySelector('a[href*="github.com/paperclipai/paperclip/commit/"]')).toBeNull();

      await act(async () => root.unmount());
    }
  });

  it("renders no header metadata when no sidebarAccountMenuHeaderMeta slot is registered or when it fails", async () => {
    for (const scenario of ["empty", "failed"] as const) {
      mockFailingSlotIds.clear();
      if (scenario === "failed") {
        mockFailingSlotIds.add("staging-commit-meta");
        mockUsePluginSlots.mockImplementation(({ slotTypes }: { slotTypes: string[] }) => {
          if (slotTypes.includes("sidebarAccountMenuHeaderMeta")) {
            return {
              slots: [{
                id: "staging-commit-meta",
                type: "sidebarAccountMenuHeaderMeta",
                displayName: "Staging Commit",
                exportName: "StagingCommitMeta",
                pluginId: "plugin-observability",
                pluginKey: "paperclip-cloud.plugin-observability",
                pluginDisplayName: "Paperclip Cloud Observability",
                pluginVersion: "0.1.6",
              }],
              isLoading: false,
              errorMessage: null,
              error: null,
              retry: vi.fn(),
            };
          }
          return { slots: [], isLoading: false, errorMessage: null, error: null, retry: vi.fn() };
        });
      } else {
        mockUsePluginSlots.mockReturnValue({
          slots: [],
          isLoading: false,
          errorMessage: null,
          error: null,
          retry: vi.fn(),
        });
      }

      for (const MenuComponent of [SidebarAccountMenu, ProductionSidebarAccountMenu]) {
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
                <MenuComponent deploymentMode="authenticated" open />
              </TooltipProvider>
            </QueryClientProvider>,
          );
        });
        await act(async () => {
          await Promise.resolve();
        });

        expect(document.body.querySelector('[data-testid="plugin-slot-staging-commit-meta"]')).toBeNull();
        expect(document.body.querySelector('a[href*="github.com/paperclipai/paperclip/commit/"]')).toBeNull();

        await act(async () => root.unmount());
      }
    }
  });
});
