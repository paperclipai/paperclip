// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginManager } from "./PluginManager";
import { AdapterManager } from "./AdapterManager";
import { CompanyAccess } from "./CompanyAccess";

const mocks = vi.hoisted(() => ({
  pluginsList: vi.fn(),
  pluginsListBundled: vi.fn(),
  pluginsDisable: vi.fn(),
  adaptersList: vi.fn(),
  adaptersSetDisabled: vi.fn(),
  listMembers: vi.fn(),
  listJoinRequests: vi.fn(),
  approveJoinRequest: vi.fn(),
  listAgents: vi.fn(),
  listIssues: vi.fn(),
}));

vi.mock("@/api/plugins", () => ({
  pluginsApi: {
    list: () => mocks.pluginsList(), listBundled: () => mocks.pluginsListBundled(),
    install: vi.fn(), uninstall: vi.fn(), enable: vi.fn(), disable: (id: string) => mocks.pluginsDisable(id),
  },
}));
vi.mock("@/api/adapters", () => ({
  adaptersApi: {
    list: () => mocks.adaptersList(), install: vi.fn(), remove: vi.fn(),
    setDisabled: (type: string, disabled: boolean) => mocks.adaptersSetDisabled(type, disabled),
    setOverridePaused: vi.fn(), reload: vi.fn(), reinstall: vi.fn(),
  },
}));
vi.mock("@/api/access", () => ({
  accessApi: {
    listMembers: (companyId: string) => mocks.listMembers(companyId),
    listJoinRequests: (companyId: string, status: string) => mocks.listJoinRequests(companyId, status),
    updateMember: vi.fn(), archiveMember: vi.fn(), rejectJoinRequest: vi.fn(),
    approveJoinRequest: (companyId: string, id: string) => mocks.approveJoinRequest(companyId, id),
    listInvites: vi.fn().mockResolvedValue({ invites: [], nextOffset: null }),
    createCompanyInvite: vi.fn(), revokeInvite: vi.fn(),
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: { list: (companyId: string) => mocks.listAgents(companyId) },
}));
vi.mock("@/api/issues", () => ({
  issuesApi: { list: (companyId: string, filters: unknown) => mocks.listIssues(companyId, filters) },
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", name: "Paperclip" } }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: vi.fn() }),
  useToastActions: () => ({ pushToast: vi.fn() }),
}));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/hooks/usePageContentReady", () => ({ usePageContentReady: vi.fn() }));
vi.mock("@/hooks/useHiddenSettings", () => ({ useHiddenSettings: () => ({ hidden: new Set<string>() }) }));
vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({ slots: [], errorMessage: null }),
  PluginSlotMount: () => null,
}));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  Navigate: ({ to }: { to: string }) => <div data-navigate={to} />,
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

async function mount(container: HTMLDivElement, queryClient: QueryClient, node: ReactNode): Promise<Root> {
  const root = createRoot(container);
  await act(async () => {
    root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
  });
  await flush();
  return root;
}

async function remount(root: Root, container: HTMLDivElement, queryClient: QueryClient, node: ReactNode): Promise<Root> {
  await act(async () => { root.unmount(); });
  return mount(container, queryClient, node);
}

async function triggerWindowFocus() {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

describe("Settings manager pages focus and revisit caching", () => {
  let container: HTMLDivElement;
  let now: number;
  let dateNowSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    vi.clearAllMocks();
    now = 1_700_000_000_000;
    dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    mocks.pluginsList.mockResolvedValue([{
      id: "plugin-1", pluginKey: "example-plugin", packageName: "@paperclipai/plugin-example",
      version: "1.0.0", status: "ready", categories: ["utility"], manifestJson: { displayName: "Example Plugin" },
    }]);
    mocks.pluginsListBundled.mockResolvedValue([]);
    mocks.pluginsDisable.mockResolvedValue({ id: "plugin-1", status: "disabled" });
    mocks.adaptersList.mockResolvedValue([
      { type: "claude_local", label: "Claude Code", source: "builtin", modelsCount: 3, disabled: false },
    ]);
    mocks.adaptersSetDisabled.mockResolvedValue({ ok: true });
    mocks.listMembers.mockResolvedValue({
      members: [{
        id: "member-1", companyId: "company-1", principalType: "user", principalId: "user-1",
        status: "active", membershipRole: "owner", createdAt: "2026-04-01T00:00:00.000Z",
        updatedAt: "2026-04-01T00:00:00.000Z", grants: [], removal: { canArchive: true, reason: null },
        user: { id: "user-1", email: "owner@example.com", name: "Owner", image: null },
      }],
      access: { currentUserRole: "owner", canManageMembers: true, canInviteUsers: true, canApproveJoinRequests: true },
    });
    mocks.listJoinRequests.mockResolvedValue([{
      id: "jr-1", companyId: "company-1", requestType: "human", status: "pending_approval",
      requestEmailSnapshot: "new@example.com", createdAt: "2026-04-01T00:00:00.000Z",
    }]);
    mocks.approveJoinRequest.mockResolvedValue({ id: "jr-1", status: "approved" });
    mocks.listAgents.mockResolvedValue([]);
    mocks.listIssues.mockResolvedValue([]);
  });

  afterEach(() => {
    dateNowSpy.mockRestore();
    focusManager.setFocused(undefined);
    container.remove();
  });

  it("caches PluginManager queries across focus and revisit while invalidating on mutation", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let root = await mount(container, queryClient, <PluginManager />);
    expect(mocks.pluginsList).toHaveBeenCalledTimes(1);
    expect(mocks.pluginsListBundled).toHaveBeenCalledTimes(1);

    root = await remount(root, container, queryClient, <PluginManager />);
    expect(mocks.pluginsList).toHaveBeenCalledTimes(1);
    expect(mocks.pluginsListBundled).toHaveBeenCalledTimes(1);

    now += 120_000;
    await triggerWindowFocus();
    expect(mocks.pluginsList).toHaveBeenCalledTimes(1);
    expect(mocks.pluginsListBundled).toHaveBeenCalledTimes(1);

    root = await remount(root, container, queryClient, <PluginManager />);
    expect(mocks.pluginsList).toHaveBeenCalledTimes(2);
    expect(mocks.pluginsListBundled).toHaveBeenCalledTimes(2);

    const disableBtn = container.querySelector('button[title="Disable"]') as HTMLButtonElement | null;
    expect(disableBtn).not.toBeNull();
    await act(async () => { disableBtn!.click(); });
    await flush();
    expect(mocks.pluginsDisable).toHaveBeenCalledWith("plugin-1");
    expect(mocks.pluginsList).toHaveBeenCalledTimes(3);
    expect(mocks.pluginsListBundled.mock.calls.length).toBeGreaterThanOrEqual(3);
    await act(async () => { root.unmount(); });
  });

  it("caches AdapterManager query across focus and revisit while invalidating on mutation", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let root = await mount(container, queryClient, <AdapterManager />);
    expect(mocks.adaptersList).toHaveBeenCalledTimes(1);

    root = await remount(root, container, queryClient, <AdapterManager />);
    expect(mocks.adaptersList).toHaveBeenCalledTimes(1);

    now += 120_000;
    await triggerWindowFocus();
    expect(mocks.adaptersList).toHaveBeenCalledTimes(1);

    root = await remount(root, container, queryClient, <AdapterManager />);
    expect(mocks.adaptersList).toHaveBeenCalledTimes(2);

    const toggleBtn = container.querySelector('button[title="Hide from agent menus"]') as HTMLButtonElement | null;
    expect(toggleBtn).not.toBeNull();
    await act(async () => { toggleBtn!.click(); });
    await flush();
    expect(mocks.adaptersSetDisabled).toHaveBeenCalledWith("claude_local", true);
    expect(mocks.adaptersList).toHaveBeenCalledTimes(3);
    await act(async () => { root.unmount(); });
  });

  it("caches CompanyAccess joinRequests across focus and revisit while invalidating on mutation", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let root = await mount(container, queryClient, <CompanyAccess />);
    expect(mocks.listMembers).toHaveBeenCalledTimes(1);
    expect(mocks.listJoinRequests).toHaveBeenCalledTimes(1);

    root = await remount(root, container, queryClient, <CompanyAccess />);
    expect(mocks.listMembers).toHaveBeenCalledTimes(1);
    expect(mocks.listJoinRequests).toHaveBeenCalledTimes(1);

    now += 120_000;
    await triggerWindowFocus();
    expect(mocks.listMembers).toHaveBeenCalledTimes(1);
    expect(mocks.listJoinRequests).toHaveBeenCalledTimes(1);

    root = await remount(root, container, queryClient, <CompanyAccess />);
    expect(mocks.listMembers).toHaveBeenCalledTimes(2);
    expect(mocks.listJoinRequests).toHaveBeenCalledTimes(2);

    const approveBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Approve human"),
    );
    expect(approveBtn).toBeDefined();
    await act(async () => { approveBtn!.click(); });
    await flush();
    expect(mocks.approveJoinRequest).toHaveBeenCalledWith("company-1", "jr-1");
    expect(mocks.listMembers).toHaveBeenCalledTimes(3);
    expect(mocks.listJoinRequests).toHaveBeenCalledTimes(3);
    await act(async () => { root.unmount(); });
  });

  it("refetches CompanyAccess assignedIssues on dialog reopen within 30s but not on window focus", async () => {
    mocks.listIssues
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "issue-1", identifier: "TASK-101", title: "Newly assigned task" }]);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = await mount(container, queryClient, <CompanyAccess />);

    const findButton = (text: string) =>
      Array.from(document.body.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === text);

    await act(async () => { findButton("Remove")!.click(); });
    await flush();
    expect(mocks.listIssues).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("0 open assigned tasks");

    now += 120_000;
    await triggerWindowFocus();
    expect(mocks.listIssues).toHaveBeenCalledTimes(1);

    await act(async () => { findButton("Cancel")!.click(); });
    await flush();

    now += 5_000;
    await act(async () => { findButton("Remove")!.click(); });
    await flush();
    expect(mocks.listIssues).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("1 open assigned task");
    expect(document.body.textContent).toContain("Newly assigned task");
    await act(async () => { root.unmount(); });
  });
});
