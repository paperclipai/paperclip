// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessApi, type CompanyUserDirectoryResponse } from "@/api/access";
import { aiConnectionsApi } from "@/api/ai-connections";
import {
  countActiveAgentRosterFilters,
  emptyAgentRosterFilters,
  type AgentRosterFilterField,
  type AgentRosterFilters as FilterState,
  type AgentRosterOption,
} from "@/lib/agent-roster-filters";
import { AgentRosterFilters, useAgentRosterFilters } from "./AgentRosterFilters";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const sampleOptions: Record<AgentRosterFilterField, AgentRosterOption[]> = {
  model: [
    { value: "model:claude-sonnet-4-6", label: "claude-sonnet-4-6" },
    { value: "model:gpt-5.3-codex", label: "gpt-5.3-codex" },
  ],
  status: [
    { value: "idle", label: "Idle" },
    { value: "paused", label: "Paused" },
  ],
  harness: [
    { value: "claude_local", label: "Claude Code" },
    { value: "codex_local", label: "Codex" },
  ],
  connection: [
    { value: "connection:1", label: "OpenAI · Engineering" },
    { value: "local", label: "Local credentials" },
  ],
  createdBy: [
    {
      value: "user:alice",
      label: "Alice Lovelace",
      avatarUrl: "https://example.com/alice.png",
      searchText: "Alice Lovelace alice@paperclip.ai",
    },
    {
      value: "user:bob",
      label: "Bob Hopper",
      avatarUrl: null,
      searchText: "Bob Hopper bob@paperclip.ai",
    },
  ],
};

describe("AgentRosterFilters", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.render(null);
    });
    container.remove();
    vi.clearAllMocks();
  });

  async function renderFilters(
    filters: FilterState = emptyAgentRosterFilters,
    onChange = vi.fn(),
    extra: Partial<Parameters<typeof AgentRosterFilters>[0]> = {},
  ) {
    await act(async () => {
      root.render(
        <AgentRosterFilters
          filters={filters}
          options={sampleOptions}
          onChange={onChange}
          activeCount={countActiveAgentRosterFilters(filters)}
          count={6}
          retryConnections={vi.fn()}
          retryCreators={vi.fn()}
          {...extra}
        />,
      );
    });
    return { onChange };
  }

  it("opens a searchable multiselect popover with checkboxes and creator avatars", async () => {
    const onChange = vi.fn();
    await renderFilters(emptyAgentRosterFilters, onChange);

    const trigger = container.querySelector('button[aria-label="Filter agents"]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger.click();
    });

    const dialog = document.body.querySelector('[role="dialog"][aria-label="Agent filter choices"]');
    expect(dialog).not.toBeNull();

    // All 5 filter groups render search inputs
    for (const label of ["Search models", "Search statuses", "Search harnesses", "Search connections", "Search creators"]) {
      expect(dialog?.querySelector(`input[aria-label="${label}"]`)).not.toBeNull();
    }

    // Created by section renders avatars (image or initials fallback)
    const createdBySection = dialog?.querySelector('[data-filter-options="createdBy"]');
    expect(createdBySection?.querySelectorAll('[data-slot="avatar"]').length).toBe(2);
    expect(createdBySection?.textContent).toContain("Alice Lovelace");
    expect(createdBySection?.textContent).toContain("Bob Hopper");
    expect(createdBySection?.textContent).toContain("BH");

    // Search creators by email narrows the list
    const creatorSearch = dialog?.querySelector('input[aria-label="Search creators"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(creatorSearch, "alice@paperclip.ai");
      creatorSearch.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(createdBySection?.textContent).toContain("Alice Lovelace");
    expect(createdBySection?.textContent).not.toContain("Bob Hopper");

    // Clicking a checkbox calls onChange with multiselect array
    const aliceCheckbox = createdBySection?.querySelector('button[role="checkbox"][aria-label="Alice Lovelace"]') as HTMLButtonElement;
    await act(async () => {
      aliceCheckbox.click();
    });
    expect(onChange).toHaveBeenCalledWith({
      ...emptyAgentRosterFilters,
      createdBy: ["user:alice"],
    });
  });

  it("supports selecting multiple values in a field and clearing all filters", async () => {
    const onChange = vi.fn();
    await renderFilters(
      { ...emptyAgentRosterFilters, status: ["idle"], createdBy: ["user:alice"] },
      onChange,
    );

    const trigger = container.querySelector('button[aria-label="Filter agents"]') as HTMLButtonElement;
    expect(trigger.textContent).toContain("2");
    await act(async () => {
      trigger.click();
    });

    const dialog = document.body.querySelector('[role="dialog"][aria-label="Agent filter choices"]')!;
    const pausedCheckbox = dialog.querySelector('button[role="checkbox"][aria-label="Paused"]') as HTMLButtonElement;
    await act(async () => {
      pausedCheckbox.click();
    });
    expect(onChange).toHaveBeenCalledWith({
      ...emptyAgentRosterFilters,
      status: ["idle", "paused"],
      createdBy: ["user:alice"],
    });

    const clearBtn = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent === "Clear filters") as HTMLButtonElement;
    expect(clearBtn).toBeDefined();
    await act(async () => {
      clearBtn.click();
    });
    expect(onChange).toHaveBeenCalledWith(emptyAgentRosterFilters);
  });

  it("preserves creator selection and matching rows when user directory resolves and groups a creator as a former member", async () => {
    let resolveDirectory!: (value: CompanyUserDirectoryResponse) => void;
    const directoryPromise = new Promise<CompanyUserDirectoryResponse>((resolve) => {
      resolveDirectory = resolve;
    });
    const listConnectionsSpy = vi.spyOn(aiConnectionsApi, "list").mockResolvedValue({
      currentUserId: "user-alice",
      canManageConnections: true,
      connections: [],
      pools: [],
    });
    const listDirectorySpy = vi.spyOn(accessApi, "listUserDirectory").mockReturnValue(directoryPromise);

    const agents = [
      {
        id: "agent-former",
        name: "Former Agent",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        createdByUserId: "user-removed",
      },
      {
        id: "agent-active",
        name: "Active Agent",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        createdByUserId: "user-alice",
      },
    ] as Agent[];

    function Harness() {
      const rosterFilters = useAgentRosterFilters("company-1", agents);
      const visible = agents.filter(rosterFilters.matches);
      return (
        <div>
          <AgentRosterFilters {...rosterFilters} count={visible.length} />
          <ul data-testid="visible-agents">
            {visible.map((a) => (
              <li key={a.id}>{a.name}</li>
            ))}
          </ul>
        </div>
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <Harness />
          </QueryClientProvider>,
        );
      });

      // Open popover while user directory is still loading
      const trigger = container.querySelector('button[aria-label="Filter agents"]') as HTMLButtonElement;
      await act(async () => {
        trigger.click();
      });

      const dialog = document.body.querySelector('[role="dialog"][aria-label="Agent filter choices"]')!;
      const loadingCreatorCheckbox = dialog.querySelector(
        'button[role="checkbox"][aria-label="user-rem"]',
      ) as HTMLButtonElement;
      expect(loadingCreatorCheckbox).not.toBeNull();

      await act(async () => {
        loadingCreatorCheckbox.click();
      });

      // Only the agent created by user-removed matches while loading
      const list = container.querySelector('[data-testid="visible-agents"]')!;
      expect(list.textContent).toContain("Former Agent");
      expect(list.textContent).not.toContain("Active Agent");

      // Finish loading user directory where user-removed is absent (former member)
      await act(async () => {
        resolveDirectory({
          users: [
            {
              principalId: "user-alice",
              status: "active",
              membershipRole: "owner",
              user: { id: "user-alice", name: "Alice Lovelace", email: "alice@paperclip.ai", image: null },
            },
          ],
        });
        await directoryPromise;
      });

      const formerCheckbox = await vi.waitFor(async () => {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
        const checkbox = dialog.querySelector<HTMLButtonElement>(
          'button[role="checkbox"][aria-label="Former member"]',
        );
        expect(checkbox).not.toBeNull();
        return checkbox!;
      });

      // Selection and matching row remain preserved; Former member is checked without a fallback phantom option
      expect(list.textContent).toContain("Former Agent");
      expect(list.textContent).not.toContain("Active Agent");
      expect(dialog.textContent).not.toContain("Previously selected created by");
      expect(formerCheckbox.getAttribute("aria-checked")).toBe("true");

      // Unchecking Former member cleanly clears the selection
      await act(async () => {
        formerCheckbox.click();
      });
      expect(list.textContent).toContain("Former Agent");
      expect(list.textContent).toContain("Active Agent");
      expect(formerCheckbox.getAttribute("aria-checked")).toBe("false");
    } finally {
      listConnectionsSpy.mockRestore();
      listDirectorySpy.mockRestore();
      queryClient.clear();
    }
  });
});
