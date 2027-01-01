// @vitest-environment jsdom

import { act, type MouseEvent, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { CommandPalette } from "./CommandPalette";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const COMPANY_ID = "company-1";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  getExperimental: vi.fn(),
  listAgents: vi.fn(),
  combinedInboxTasksEnabled: false,
  responsibilitiesEnabled: false,
  teamsEnabled: false,
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    list: vi.fn().mockResolvedValue([]),
    listCompact: vi.fn().mockResolvedValue([]),
    listLabels: vi.fn().mockResolvedValue([]),
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: { list: mocks.listAgents },
}));
vi.mock("@/api/projects", () => ({
  projectsApi: { list: vi.fn().mockResolvedValue([]) },
}));
vi.mock("@/api/auth", () => ({
  authApi: { getSession: vi.fn().mockResolvedValue({ user: { id: "user-1" } }) },
}));
vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: { getExperimental: mocks.getExperimental },
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: COMPANY_ID }),
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn(), openNewAgent: vi.fn() }),
}));
vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }),
}));
vi.mock("@/hooks/useCombinedInboxTasksEnabled", () => ({
  useCombinedInboxTasksEnabled: () => ({ enabled: mocks.combinedInboxTasksEnabled }),
}));
vi.mock("@/hooks/useResponsibilitiesEnabled", () => ({
  useResponsibilitiesEnabled: () => ({ enabled: mocks.responsibilitiesEnabled }),
}));
vi.mock("@/hooks/useTeamsEnabled", () => ({
  useTeamsEnabled: () => ({ enabled: mocks.teamsEnabled, loaded: true, error: null, retry: vi.fn() }),
}));
vi.mock("@/lib/router", () => ({
  Link: ({
    to,
    onClick,
    children,
    ...props
  }: {
    to: string;
    onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
    children?: ReactNode;
    [key: string]: unknown;
  }) => (
    <a
      href={to}
      onClick={(event) => {
        event.preventDefault();
        onClick?.(event);
        mocks.navigate(to);
      }}
      {...props}
    >
      {children}
    </a>
  ),
  useNavigate: () => mocks.navigate,
  useLocation: () => ({ pathname: "/ACME/issues", search: "", hash: "" }),
}));
vi.mock("@/components/AgentIdentity", () => ({
  AgentIdentity: ({ agent }: { agent: { name: string } }) => <span>{agent.name}</span>,
}));

async function openPalette() {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
  });
}

async function typeQuery(value: string) {
  const input = document.body.querySelector<HTMLInputElement>('[data-slot="command-input"]');
  expect(input).not.toBeNull();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input!;
}

function getVisibleItems(): HTMLElement[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>('[data-slot="command-item"]'));
}

function findItemByExactLabel(label: string): HTMLElement | undefined {
  return getVisibleItems().find((item) => item.textContent?.trim() === label);
}

describe("CommandPalette", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getExperimental.mockResolvedValue({});
    mocks.listAgents.mockResolvedValue([]);
    mocks.combinedInboxTasksEnabled = false;
    mocks.responsibilitiesEnabled = false;
    mocks.teamsEnabled = false;

    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  });

  it("keeps a fixed list height so the modal does not shrink or jump when search results are empty", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPalette();

    const list = document.body.querySelector('[data-slot="command-list"]');
    expect(list).not.toBeNull();
    expect(list?.classList.contains("h-(--sz-300px)")).toBe(true);
    expect(list?.classList.contains("max-h-(--sz-60vh)")).toBe(true);
    expect(document.body.querySelector('[data-testid="command-search-all"]')).toBeNull();

    const input = await typeQuery("zzzznonexistentquery");

    expect(input.value).toBe("zzzznonexistentquery");
    const searchAll = document.body.querySelector('[data-testid="command-search-all"]');
    expect(searchAll).not.toBeNull();
    expect(searchAll?.textContent).toContain("zzzznonexistentquery");
    const visibleItems = getVisibleItems();
    expect(visibleItems).toHaveLength(1);
    expect(visibleItems[0]).toBe(searchAll);

    const listAfterSearch = document.body.querySelector('[data-slot="command-list"]');
    expect(listAfterSearch).not.toBeNull();
    expect(listAfterSearch?.classList.contains("h-(--sz-300px)")).toBe(true);
    expect(listAfterSearch?.classList.contains("max-h-(--sz-60vh)")).toBe(true);
  });

  it("exposes all key workspace and settings pages as real links and navigates to them", async () => {
    client.setQueryData(queryKeys.health, { status: "ok", hiddenSettings: [] });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    const expectedPages: Array<[string, string]> = [
      ["Chat", "/chats"],
      ["Routines", "/routines"],
      ["Routines Directory", "/routines/directory"],
      ["Artifacts", "/artifacts"],
      ["Databases", "/databases"],
      ["Skills", "/skills"],
      ["Skill Sources", "/skills/sources"],
      ["My Skills", "/skills/studio"],
      ["Plugins", "/apps"],
      ["Approvals", "/approvals/pending"],
      ["Decisions", "/decisions"],
      ["Activity", "/activity"],
      ["Runs", "/activity/runs"],
      ["Commentary", "/activity/commentary"],
      ["Costs", "/activity/costs"],
      ["Budgets", "/activity/budgets"],
      ["Timeline", "/activity/timeline"],
      ["Search", "/search"],
      ["Companies", "/companies"],
      ["Settings", "/company/settings"],
      ["Profile", "/company/settings/instance/profile"],
      ["Members", "/company/settings/members"],
      ["Secrets", "/company/settings/secrets"],
      ["Environments", "/company/settings/instance/environments"],
      ["Connections", "/company/settings/connections"],
      ["Access", "/company/settings/instance/access"],
      ["Export", "/company/export"],
      ["Import", "/company/import"],
      ["Experimental", "/company/settings/instance/experimental"],
      ["System plugins", "/company/settings/instance/plugins"],
      ["Adapters", "/company/settings/instance/adapters"],
    ];

    for (const [label, expectedPath] of expectedPages) {
      mocks.navigate.mockClear();
      await openPalette();
      const item = findItemByExactLabel(label);
      expect(item, `expected Cmd+K page item "${label}"`).toBeDefined();
      const link = item!.querySelector<HTMLAnchorElement>("a[href]");
      expect(link, `expected anchor link inside "${label}"`).not.toBeNull();
      expect(link!.getAttribute("href")).toBe(expectedPath);
      await act(async () => {
        link!.click();
      });
      expect(mocks.navigate).toHaveBeenCalledWith(expectedPath);
    }
  });

  it("respects feature flags for Teams, Workspaces, Responsibilities, and combined Inbox", async () => {
    client.setQueryData(queryKeys.health, { status: "ok", hiddenSettings: [] });
    mocks.teamsEnabled = true;
    mocks.responsibilitiesEnabled = true;
    mocks.combinedInboxTasksEnabled = true;
    mocks.getExperimental.mockResolvedValue({
      enableIsolatedWorkspaces: true,
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPalette();
    await vi.waitFor(() => {
      expect(findItemByExactLabel("Databases")).toBeDefined();
    });

    const gatedPages: Array<[string, string]> = [
      ["Dashboard", "/responsibilities"],
      ["Inbox", "/decisions"],
      ["My work", "/issues?view=mine"],
      ["Teams", "/company/settings/teams"],
      ["Databases", "/databases"],
      ["Workspaces", "/workspaces"],
    ];

    for (const [label, expectedPath] of gatedPages) {
      mocks.navigate.mockClear();
      await openPalette();
      const item = findItemByExactLabel(label);
      expect(item, `expected feature-gated Cmd+K item "${label}"`).toBeDefined();
      const link = item!.querySelector<HTMLAnchorElement>("a[href]");
      expect(link?.getAttribute("href")).toBe(expectedPath);
      await act(async () => {
        link!.click();
      });
      expect(mocks.navigate).toHaveBeenCalledWith(expectedPath);
    }
  });

  it("withholds hideable settings until the health cache loads", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPalette();

    expect(findItemByExactLabel("Settings")).toBeDefined();
    expect(findItemByExactLabel("Connections")).toBeDefined();
    expect(findItemByExactLabel("Profile")).toBeUndefined();
    expect(findItemByExactLabel("Members")).toBeUndefined();
    expect(findItemByExactLabel("Secrets")).toBeUndefined();
    expect(findItemByExactLabel("System plugins")).toBeUndefined();
    expect(findItemByExactLabel("Adapters")).toBeUndefined();

    await act(async () => {
      client.setQueryData(queryKeys.health, {
        status: "ok",
        hiddenSettings: ["company.secrets", "instance.plugins", "instance.adapters"],
      });
    });

    await vi.waitFor(() => {
      expect(findItemByExactLabel("Profile")).toBeDefined();
    });
    expect(findItemByExactLabel("Members")).toBeDefined();
    expect(findItemByExactLabel("Secrets")).toBeUndefined();
    expect(findItemByExactLabel("System plugins")).toBeUndefined();
    expect(findItemByExactLabel("Adapters")).toBeUndefined();
  });

  it("hides feature-gated pages when disabled and omits operator-hidden settings pages", async () => {
    client.setQueryData(queryKeys.health, {
      status: "ok",
      hiddenSettings: ["company.secrets", "instance.plugins", "instance.adapters"],
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPalette();

    expect(findItemByExactLabel("Teams")).toBeUndefined();
    expect(findItemByExactLabel("Workspaces")).toBeUndefined();

    expect(findItemByExactLabel("Secrets")).toBeUndefined();
    expect(findItemByExactLabel("System plugins")).toBeUndefined();
    expect(findItemByExactLabel("Adapters")).toBeUndefined();
    expect(findItemByExactLabel("Members")).toBeDefined();
  });

  it("navigates to a matching page via keyboard Enter instead of hijacking to full search when no tasks match", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPalette();
    const input = await typeQuery("routines");

    const routinesItem = findItemByExactLabel("Routines");
    expect(routinesItem).toBeDefined();

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(mocks.navigate).toHaveBeenCalledWith("/routines");
  });

  it("opens full search via Enter when no pages or items match", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPalette();
    const emptyInput = await typeQuery("zzzznonexistentquery");
    await act(async () => {
      emptyInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(mocks.navigate).toHaveBeenCalledWith("/search?q=zzzznonexistentquery");
  });

  it("matches pages by common keywords like apps, audit, and records", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPalette();
    await vi.waitFor(() => {
      expect(findItemByExactLabel("Databases")).toBeDefined();
    });

    await typeQuery("apps");
    expect(findItemByExactLabel("Plugins")).toBeDefined();

    await typeQuery("audit");
    expect(findItemByExactLabel("Activity")).toBeDefined();

    await typeQuery("records");
    expect(findItemByExactLabel("Databases")).toBeDefined();
  });

  it("navigates directly to an agent chat via Cmd+K search and Enter, even beyond the first 10 agents", async () => {
    const agentRoster = Array.from({ length: 14 }, (_, idx) => ({
      id: `agent-${idx + 1}`,
      name: `Agent ${idx + 1}`,
      urlKey: `agent-${idx + 1}`,
      role: "engineer",
      title: `Engineer ${idx + 1}`,
      status: "idle",
    }));
    agentRoster.push({
      id: "agent-codie",
      name: "Codie",
      urlKey: "codie",
      role: "engineer",
      title: "Principal Engineer",
      status: "idle",
    });
    agentRoster.push({
      id: "agent-terminated",
      name: "Codie Legacy",
      urlKey: "codie-legacy",
      role: "engineer",
      title: "Retired Engineer",
      status: "terminated",
    });
    mocks.listAgents.mockResolvedValue(agentRoster);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPalette();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Agent 1");
    });

    const input = await typeQuery("Codie");
    const agentMatches = Array.from(
      document.body.querySelectorAll<HTMLElement>('[data-testid="command-agent-match"]'),
    );
    expect(agentMatches).toHaveLength(1);
    const codieItem = agentMatches[0]!;
    expect(codieItem.textContent).toContain("Codie");
    expect(codieItem.textContent).not.toContain("Codie Legacy");

    const codieLink = codieItem.querySelector<HTMLAnchorElement>("a[href]");
    expect(codieLink).not.toBeNull();
    expect(codieLink?.getAttribute("href")).toBe("/chats/codie");

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(mocks.navigate).toHaveBeenCalledWith("/chats/codie");
  });

  it("matches agents by title or role and links empty-query agents directly to their chat", async () => {
    mocks.listAgents.mockResolvedValue([
      {
        id: "agent-codie",
        name: "Codie",
        urlKey: "codie",
        role: "engineer",
        title: "Staff Architect",
        status: "idle",
      },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPalette();
    await vi.waitFor(() => {
      expect(document.body.querySelector('a[href="/chats/codie"]')).not.toBeNull();
    });

    const emptyQueryLink = document.body.querySelector<HTMLAnchorElement>('a[href="/chats/codie"]');
    await act(async () => {
      emptyQueryLink!.click();
    });
    expect(mocks.navigate).toHaveBeenCalledWith("/chats/codie");

    mocks.navigate.mockClear();
    await openPalette();
    await typeQuery("architect");
    const match = document.body.querySelector<HTMLElement>('[data-testid="command-agent-match"]');
    expect(match).not.toBeNull();
    expect(match?.querySelector<HTMLAnchorElement>("a[href]")?.getAttribute("href")).toBe("/chats/codie");
  });

  it("matches agents by partial urlKey substring", async () => {
    mocks.listAgents.mockResolvedValue([
      {
        id: "agent-mira",
        name: "Mira Vale",
        urlKey: "mira-vale-2",
        role: "engineer",
        title: "Staff Engineer",
        status: "idle",
      },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await openPalette();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Mira Vale");
    });

    const input = await typeQuery("vale-2");
    const match = document.body.querySelector<HTMLElement>('[data-testid="command-agent-match"]');
    expect(match).not.toBeNull();
    expect(match?.querySelector<HTMLAnchorElement>("a[href]")?.getAttribute("href")).toBe("/chats/mira-vale-2");

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(mocks.navigate).toHaveBeenCalledWith("/chats/mira-vale-2");
  });

  it("opens on Cmd+K / Ctrl+K dispatched from a focused contenteditable composer", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <div>
            <div data-testid="focused-composer" contentEditable suppressContentEditableWarning>
              Draft reply
            </div>
            <CommandPalette />
          </div>
        </QueryClientProvider>,
      );
    });

    const composer = container.querySelector<HTMLElement>('[data-testid="focused-composer"]');
    expect(composer).not.toBeNull();
    composer!.focus();

    await act(async () => {
      composer!.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
    });

    expect(document.body.querySelector('[data-slot="command-input"]')).not.toBeNull();
  });
});
