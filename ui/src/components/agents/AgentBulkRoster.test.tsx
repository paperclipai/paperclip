// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import * as companyMembers from "@/lib/company-members";
import { AgentBulkRoster } from "./AgentBulkRoster";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const listAiConnections = vi.fn();
const listUserDirectory = vi.fn();

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    list: (...args: unknown[]) => listAiConnections(...args),
  },
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: (...args: unknown[]) => listUserDirectory(...args),
  },
}));

vi.mock("@/hooks/useCloudHarnessPolicy", async () => {
  const { unrestrictedCloudHarnessPolicy } = await import("@/lib/cloud-harness-policy");
  return { useCloudHarnessPolicy: () => unrestrictedCloudHarnessPolicy };
});

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: overrides.id ?? "agent-1",
    companyId: overrides.companyId ?? "company-1",
    name: overrides.name ?? "Alpha",
    urlKey: overrides.urlKey ?? "alpha",
    role: overrides.role ?? "engineer",
    title: overrides.title ?? "Engineer",
    icon: null,
    status: overrides.status ?? "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: overrides.adapterType ?? "claude_local",
    adapterConfig: overrides.adapterConfig ?? { model: "claude-sonnet-4-6" },
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    permissions: { canCreateAgents: false },
    lastHeartbeatAt: null,
    metadata: null,
    createdByUserId: overrides.createdByUserId !== undefined ? overrides.createdByUserId : "user-alice",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

describe("AgentBulkRoster column picker and Created by column", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    localStorage.clear();
    listAiConnections.mockResolvedValue({ connections: [], pools: [] });
    listUserDirectory.mockResolvedValue({
      users: [
        {
          principalId: "user-alice",
          status: "active",
          membershipRole: "owner",
          user: {
            id: "user-alice",
            name: "Alice Lovelace",
            email: "alice@example.com",
            image: "/api/assets/avatar-alice/content",
          },
        },
        {
          principalId: "user-bob",
          status: "active",
          membershipRole: "member",
          user: {
            id: "user-bob",
            name: null,
            email: "bob@example.com",
            image: null,
          },
        },
      ],
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.render(null);
    });
    container.remove();
    localStorage.clear();
    vi.clearAllMocks();
  });

  async function renderRoster(agents: Agent[], companyId = "company-1") {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AgentBulkRoster
            companyId={companyId}
            agents={agents}
            visibleAgents={agents}
            renderAgent={(agent) => <span>{agent.name}</span>}
          />
        </QueryClientProvider>,
      );
    });
    // Flush user directory + ai connections query promises.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return queryClient;
  }

  function columnHeaders() {
    return [...container.querySelectorAll("thead th[scope='col']")]
      .map((th) => th.textContent?.trim() ?? "")
      .filter(Boolean);
  }

  it("renders default columns without Status or Last run, including Environment and Created by", async () => {
    await renderRoster([
      makeAgent({ id: "agent-1", name: "Alpha", createdByUserId: "user-alice" }),
      makeAgent({ id: "agent-2", name: "Beta", createdByUserId: "user-bob" }),
      makeAgent({ id: "agent-3", name: "Gamma", createdByUserId: "user-removed" }),
      makeAgent({ id: "agent-4", name: "Delta", createdByUserId: null }),
    ]);

    expect(columnHeaders()).toEqual([
      "4 agents",
      "Harness",
      "Default model",
      "Connection",
      "Environment",
      "Created by",
    ]);

    const rows = [...container.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(4);
    expect(rows[0].textContent).toContain("Alice Lovelace");
    expect(rows[0].querySelector("[data-slot='avatar']")).not.toBeNull();
    expect(rows[1].textContent).toContain("bob@example.com");
    expect(rows[1].querySelector("[data-slot='avatar-fallback']")?.textContent).toBe("BO");
    expect(rows[2].textContent).toContain("Former member");
    expect(rows[3].textContent).toContain("—");

    // Checkboxes are hidden at rest until hover/focus/selection.
    const rowCheckboxWrapper = rows[0].querySelector("td span")!;
    expect(rowCheckboxWrapper.className).toContain("opacity-0");
    expect(rowCheckboxWrapper.className).toContain("group-hover/agent-row:opacity-100");
  });

  it("toggles columns via the column picker, persists per company, and resets defaults", async () => {
    const agents = [makeAgent({ id: "agent-1", name: "Alpha", createdByUserId: "user-alice" })];
    await renderRoster(agents, "company-1");

    const trigger = container.querySelector<HTMLButtonElement>("button[aria-label='Columns']");
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("title")).toBe("Columns");

    // Open the Radix dropdown menu via pointerdown + click.
    await act(async () => {
      trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
      trigger!.click();
    });

    const menuItems = [...document.body.querySelectorAll<HTMLElement>("[role='menuitemcheckbox']")];
    expect(menuItems.map((el) => el.textContent?.trim())).toEqual([
      "Status",
      "Harness",
      "Default model",
      "Connection",
      "Environment",
      "Last run",
      "Created by",
    ]);
    expect(
      menuItems.map((el) => [el.textContent?.trim(), el.getAttribute("aria-checked")]),
    ).toEqual([
      ["Status", "false"],
      ["Harness", "true"],
      ["Default model", "true"],
      ["Connection", "true"],
      ["Environment", "true"],
      ["Last run", "false"],
      ["Created by", "true"],
    ]);

    // Enable "Status" and "Last run", and hide "Harness" and "Created by".
    const statusItem = menuItems.find((el) => el.textContent?.trim() === "Status")!;
    const lastRunItem = menuItems.find((el) => el.textContent?.trim() === "Last run")!;
    const harnessItem = menuItems.find((el) => el.textContent?.trim() === "Harness")!;
    const createdByItem = menuItems.find((el) => el.textContent?.trim() === "Created by")!;
    await act(async () => {
      statusItem.click();
    });
    await act(async () => {
      lastRunItem.click();
    });
    await act(async () => {
      harnessItem.click();
    });
    await act(async () => {
      createdByItem.click();
    });

    expect(columnHeaders()).toEqual([
      "1 agent",
      "Status",
      "Default model",
      "Connection",
      "Environment",
      "Last run",
    ]);

    // Remount same company: preference persists.
    await act(async () => {
      root.render(null);
    });
    await renderRoster(agents, "company-1");
    expect(columnHeaders()).toEqual([
      "1 agent",
      "Status",
      "Default model",
      "Connection",
      "Environment",
      "Last run",
    ]);

    // Different company still has default columns.
    await renderRoster(agents, "company-2");
    expect(columnHeaders()).toEqual([
      "1 agent",
      "Harness",
      "Default model",
      "Connection",
      "Environment",
      "Created by",
    ]);

    // Return to company-1 and reset defaults.
    await renderRoster(agents, "company-1");
    const triggerAgain = container.querySelector<HTMLButtonElement>("button[aria-label='Columns']")!;
    await act(async () => {
      triggerAgain.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
      triggerAgain.click();
    });
    const resetItem = [...document.body.querySelectorAll<HTMLElement>("[role='menuitem']")]
      .find((el) => el.textContent?.trim() === "Reset defaults")!;
    await act(async () => {
      resetItem.click();
    });

    expect(columnHeaders()).toEqual([
      "1 agent",
      "Harness",
      "Default model",
      "Connection",
      "Environment",
      "Created by",
    ]);
  });

  it("surfaces user-directory load failures with retry while keeping the roster usable", async () => {
    listUserDirectory.mockRejectedValueOnce(new Error("Directory offline"));
    const agents = [
      makeAgent({ id: "agent-1", name: "Alpha", createdByUserId: "user-alice" }),
      makeAgent({ id: "agent-2", name: "Beta", createdByUserId: null }),
    ];

    await renderRoster(agents);

    const alert = container.querySelector("[role='alert']");
    expect(alert?.textContent).toContain("Directory offline");
    const rows = [...container.querySelectorAll("tbody tr")];
    expect(rows[0].textContent).toContain("Could not load");
    expect(rows[1].textContent).toContain("—");

    const retryButton = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Retry",
    )!;
    expect(retryButton).toBeDefined();

    await act(async () => {
      retryButton.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector("[role='alert']")).toBeNull();
    expect(container.querySelectorAll("tbody tr")[0].textContent).toContain("Alice Lovelace");
  });

  it("keeps creator lookup work bounded across a large roster", async () => {
    const directoryUsers = Array.from({ length: 100 }, (_, index) => ({
      principalId: `user-${index}`,
      status: "active" as const,
      membershipRole: "member",
      user: {
        id: `user-${index}`,
        name: `Member ${index}`,
        email: `member-${index}@example.com`,
        image: null,
      },
    }));
    listUserDirectory.mockResolvedValue({ users: directoryUsers });

    const largeRoster = Array.from({ length: 250 }, (_, index) =>
      makeAgent({
        id: `agent-${index}`,
        name: `Agent ${index}`,
        createdByUserId: `user-${index % directoryUsers.length}`,
      }),
    );

    const mapBuildSpy = vi.spyOn(companyMembers, "buildCompanyUserProfileMap");
    await renderRoster(largeRoster);

    // Memoized on directory data: built once before load (empty) and once after load, never per row.
    expect(mapBuildSpy.mock.calls.length).toBeLessThanOrEqual(2);
    const rows = [...container.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(250);
    expect(rows[0].textContent).toContain("Member 0");
    expect(rows[249].textContent).toContain("Member 49");
  });
});
