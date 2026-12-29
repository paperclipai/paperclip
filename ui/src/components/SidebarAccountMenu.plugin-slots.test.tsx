// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { _resetPluginModuleLoader, registerPluginReactComponent } from "@/plugins/slots";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarAccountMenu } from "./SidebarAccountMenu";

const mockUsePluginSlots = vi.hoisted(() => vi.fn());
const mockUseHiddenSettings = vi.hoisted(() => vi.fn());
const mockUseCanInviteCompanyMembers = vi.hoisted(() => vi.fn());

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: vi.fn().mockResolvedValue({
      user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" },
      session: { userId: "u1" },
    }),
  },
}));

vi.mock("@/hooks/useDeploymentHealth", () => ({
  useDeploymentHealth: () => ({
    status: "ok",
    auth: {
      externalSignInUrl: "https://app.paperclip.ing/v1/stacks/acme/entry-redirect",
      externalSignOutUrl: "/cloud/logout",
      providerLabel: "Paperclip Cloud",
    },
  }),
}));

vi.mock("@/hooks/useHiddenSettings", () => ({
  useHiddenSettings: () => mockUseHiddenSettings(),
}));

vi.mock("@/hooks/useCompanyInviteAccess", () => ({
  useCanInviteCompanyMembers: (enabled?: boolean) => mockUseCanInviteCompanyMembers(enabled),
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

vi.mock("@/context/ThemeContext", () => ({
  useTheme: () => ({
    theme: "dark",
    preference: "dark",
    setTheme: vi.fn(),
    toggleTheme: vi.fn(),
  }),
}));

vi.mock("./SidebarServerInfo", () => ({
  SidebarServerInfo: () => null,
}));

vi.mock("@/plugins/slots", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/plugins/slots")>();
  return {
    ...actual,
    usePluginSlots: mockUsePluginSlots,
  };
});

describe("SidebarAccountMenu plugin slots", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    mockUsePluginSlots.mockReset();
    mockUseHiddenSettings.mockReturnValue({ hidden: new Set<string>(), loaded: true });
    mockUseCanInviteCompanyMembers.mockReset();
    mockUseCanInviteCompanyMembers.mockReturnValue(false);
    _resetPluginModuleLoader();
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    _resetPluginModuleLoader();
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders sidebarFooterAction and sidebarAccountMenuAction plugin slots", async () => {
    registerPluginReactComponent(
      "paperclip-cloud.plugin-support",
      "SlackFeedbackButton",
      ({ slot }) => <div data-testid={`plugin-slot-${slot.id}`}>{slot.displayName}</div>,
    );
    registerPluginReactComponent(
      "paperclip-cloud.plugin-account",
      "AccountMenuInviteAction",
      ({ slot }) => <div data-testid={`plugin-slot-${slot.id}`}>{slot.displayName}</div>,
    );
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
    expect(container.querySelector('a[aria-label="Share feedback"]')).toBeNull();
    const accountAction = document.body.querySelector('[data-testid="plugin-slot-account-invite"]');
    expect(accountAction?.textContent).toBe("Invite (plugin)");
    expect(accountAction?.nextElementSibling?.getAttribute("href")).toBe("/company/settings");

    await act(async () => root.unmount());
  });

  it("renders sidebarAccountMenuHeaderMeta with menuOpen", async () => {
    registerPluginReactComponent(
      "paperclip-cloud.plugin-observability",
      "StagingCommitMeta",
      ({
        slot,
        sidebarAccountMenuHeaderMeta,
      }: {
        slot: { id: string; displayName: string };
        sidebarAccountMenuHeaderMeta?: { menuOpen?: boolean };
      }) => (
        <div
          data-testid={`plugin-slot-${slot.id}`}
          data-menu-open={String(Boolean(sidebarAccountMenuHeaderMeta?.menuOpen))}
        >
          {slot.displayName}
        </div>
      ),
    );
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

    for (const MenuComponent of [SidebarAccountMenu]) {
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

  it("renders no header metadata when no sidebarAccountMenuHeaderMeta slot is registered or when it throws", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    for (const scenario of ["empty", "throws"] as const) {
      _resetPluginModuleLoader();
      consoleErrorSpy.mockClear();
      if (scenario === "throws") {
        registerPluginReactComponent(
          "paperclip-cloud.plugin-observability",
          "StagingCommitMeta",
          () => {
            throw new Error("header metadata render failed");
          },
        );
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

      for (const MenuComponent of [SidebarAccountMenu]) {
        consoleErrorSpy.mockClear();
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
        expect(document.body.textContent).not.toContain("failed to render");
        expect(document.body.textContent).not.toContain("Paperclip Cloud Observability");
        expect(document.body.querySelector(".text-destructive")).toBeNull();
        expect(document.body.querySelector('a[href*="github.com/paperclipai/paperclip/commit/"]')).toBeNull();
        expect(document.body.textContent).toContain("Ada Lovelace");
        if (scenario === "throws") {
          expect(consoleErrorSpy).toHaveBeenCalledWith(
            "Plugin slot render failed",
            expect.objectContaining({
              pluginKey: "paperclip-cloud.plugin-observability",
              slotId: "staging-commit-meta",
            }),
          );
        }

        await act(async () => root.unmount());
      }
    }
  });

  it("gates the standalone Invite action via company.invites hiddenSettings instead of cloud presence", async () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      errorMessage: null,
      error: null,
      retry: vi.fn(),
    });
    mockUseCanInviteCompanyMembers.mockImplementation((enabled?: boolean) => Boolean(enabled));

    for (const MenuComponent of [SidebarAccountMenu]) {
      mockUseCanInviteCompanyMembers.mockClear();
      mockUseHiddenSettings.mockReturnValue({
        hidden: new Set(["company.invites"]),
        loaded: true,
      });

      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

      expect(mockUseCanInviteCompanyMembers).toHaveBeenCalledWith(false);
      expect(document.body.querySelector('a[href="/company/settings/members?tab=invites"]')).toBeNull();

      mockUseCanInviteCompanyMembers.mockClear();
      mockUseHiddenSettings.mockReturnValue({
        hidden: new Set<string>(),
        loaded: true,
      });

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

      expect(mockUseCanInviteCompanyMembers).toHaveBeenCalledWith(true);
      expect(document.body.querySelector('a[href="/company/settings/members?tab=invites"]')).not.toBeNull();

      await act(async () => root.unmount());
    }
  });

  it("renders the standalone Share feedback link whenever no sidebarFooterAction plugin slot is mounted", async () => {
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
            <SidebarAccountMenu deploymentMode="authenticated" open />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const feedbackLink = container.querySelector('a[aria-label="Share feedback"]');
    expect(feedbackLink).not.toBeNull();
    expect(feedbackLink?.getAttribute("href")).toBe("https://paperclip.ing/feedback");

    await act(async () => root.unmount());
  });

  it("falls back to the standalone Share feedback link when a sidebarFooterAction plugin module fails to load", async () => {
    mockUsePluginSlots.mockImplementation(({ slotTypes }: { slotTypes: string[] }) => {
      if (slotTypes.includes("sidebarFooterAction")) {
        return {
          slots: [
            {
              id: "broken-feedback-1",
              type: "sidebarFooterAction",
              displayName: "Broken feedback (plugin)",
              exportName: "MissingExport",
              pluginId: "plugin-support",
              pluginKey: "paperclip-cloud.plugin-support",
              pluginDisplayName: "Paperclip Support",
              pluginVersion: "0.1.7",
            },
            {
              id: "broken-feedback-2",
              type: "sidebarFooterAction",
              displayName: "Broken feedback 2 (plugin)",
              exportName: "AnotherMissingExport",
              pluginId: "plugin-support-2",
              pluginKey: "paperclip-cloud.plugin-support-2",
              pluginDisplayName: "Paperclip Support 2",
              pluginVersion: "0.1.7",
            },
          ],
          isLoading: false,
          errorMessage: null,
          error: null,
          retry: vi.fn(),
        };
      }
      return { slots: [], isLoading: false, errorMessage: null, error: null, retry: vi.fn() };
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

    const feedbackLinks = container.querySelectorAll('a[aria-label="Share feedback"]');
    expect(feedbackLinks).toHaveLength(1);
    expect(feedbackLinks[0]?.getAttribute("href")).toBe("https://paperclip.ing/feedback");

    await act(async () => root.unmount());
  });

  it("aligns account menu row icons on the left without extra size-5 horizontal inset", async () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      errorMessage: null,
      error: null,
      retry: vi.fn(),
    });
    mockUseCanInviteCompanyMembers.mockReturnValue(true);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

    const options = document.body.querySelector("[data-flyout-options]");
    expect(options).not.toBeNull();
    const rows = Array.from(options!.querySelectorAll<HTMLElement>(":scope > a, :scope > button"));
    const labels = rows.map((row) => row.textContent?.trim());
    expect(labels).toEqual(["Settings", "Invite", "Documentation", "Appearance", "Sign out"]);

    for (const row of rows) {
      const iconSlot = row.firstElementChild;
      expect(iconSlot, `missing icon slot for ${row.textContent}`).not.toBeNull();
      expect(iconSlot!.classList.contains("size-4"), `expected size-4 icon slot for ${row.textContent}`).toBe(true);
      expect(iconSlot!.classList.contains("size-5"), `unexpected size-5 icon slot for ${row.textContent}`).toBe(false);
    }

    await act(async () => root.unmount());
  });
});
