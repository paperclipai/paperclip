// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, ModelUpgradeRecommendation } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { queryKeys } from "@/lib/queryKeys";
import { AgentModelUpgradeButton } from "./AgentModelUpgradeButton";
import { AgentModelUpgradeBanner } from "./AgentModelUpgradeBanner";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-atlas",
    companyId: "company-1",
    name: "Atlas",
    urlKey: "atlas",
    role: "engineer",
    title: "Engineering lead",
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: "codex_local",
    adapterConfig: { model: "gpt-6.1-sol" },
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    permissions: { canCreateAgents: false },
    lastHeartbeatAt: null,
    metadata: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as Agent;
}

const upgrade: ModelUpgradeRecommendation = {
  currentModel: "gpt-6.1-sol",
  recommendedModel: "gpt-6.2-sol",
  recommendedLabel: "gpt-6.2-sol",
  familyKey: "openai:gpt-sol",
  reason: "newer_version",
};

describe("AgentModelUpgradeButton and AgentModelUpgradeBanner", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    container.remove();
    vi.restoreAllMocks();
  });

  it("opens confirmation popover and upgrades the agent on click", async () => {
    const agent = makeAgent();
    const upgradedAgent = makeAgent({ adapterConfig: { model: "gpt-6.2-sol" } });
    const updateSpy = vi.spyOn(agentsApi, "updateRuntimeSettings").mockResolvedValue(upgradedAgent);
    const onUpgraded = vi.fn();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <AgentModelUpgradeButton
            companyId="company-1"
            agent={agent}
            upgrade={upgrade}
            onUpgraded={onUpgraded}
          />
        </QueryClientProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Upgrade Atlas to gpt-6.2-sol"]',
    );
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger!.click();
    });

    expect(document.body.textContent).toContain("gpt-6.2-sol is available. Do you want to upgrade Atlas?");

    const confirmBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Upgrade agent",
    );
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn!.click();
    });

    expect(updateSpy).toHaveBeenCalledWith(
      "agent-atlas",
      {
        harness: "codex_local",
        model: "gpt-6.2-sol",
        expected: { model: "gpt-6.1-sol", aiConnection: null },
      },
      "company-1",
    );
    expect(onUpgraded).toHaveBeenCalledWith(upgradedAgent);
  });

  it("ignores late upgrade responses after switching accounts", async () => {
    const agent = makeAgent();
    const upgradedAgent = makeAgent({ adapterConfig: { model: "gpt-6.2-sol", secret: "privileged" } });
    let resolvePatch!: (value: Agent) => void;
    vi.spyOn(agentsApi, "updateRuntimeSettings").mockImplementation(
      () => new Promise<Agent>((resolve) => { resolvePatch = resolve; }),
    );
    const onUpgraded = vi.fn();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    const otherUserRow = makeAgent({ adapterConfig: { model: "gpt-6.1-sol" } });
    queryClient.setQueryData(queryKeys.agents.list("company-1"), [otherUserRow]);

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <AgentModelUpgradeButton
            companyId="company-1"
            agent={agent}
            upgrade={upgrade}
            onUpgraded={onUpgraded}
            defaultOpen
          />
        </QueryClientProvider>,
      );
    });

    const confirmBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Upgrade agent",
    );
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn!.click();
    });

    // Another user signs in before the PATCH resolves.
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-2" } });

    await act(async () => {
      resolvePatch(upgradedAgent);
      await Promise.resolve();
    });

    expect(onUpgraded).not.toHaveBeenCalled();
    expect(queryClient.getQueryData<Agent[]>(queryKeys.agents.list("company-1"))).toEqual([otherUserRow]);
  });

  it("renders AgentModelUpgradeBanner and invokes onUpgrade", async () => {
    const onUpgrade = vi.fn();
    root = createRoot(container);
    await act(async () => {
      root!.render(<AgentModelUpgradeBanner upgrade={upgrade} onUpgrade={onUpgrade} />);
    });

    expect(container.textContent).toContain("gpt-6.2-sol is available");
    const button = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Upgrade to gpt-6.2-sol",
    );
    expect(button).toBeDefined();

    await act(async () => {
      button!.click();
    });
    expect(onUpgrade).toHaveBeenCalledWith("gpt-6.2-sol");
  });
});
