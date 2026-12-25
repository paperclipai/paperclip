// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "@/lib/router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/api-error";
import { agentsApi, type AgentKey } from "../../api/agents";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const pushToastMock = vi.fn();

vi.mock("../../context/ToastContext", () => ({
  useToastActions: () => ({
    pushToast: pushToastMock,
    dismissToast: vi.fn(),
  }),
  useToast: () => ({
    toasts: [],
    pushToast: pushToastMock,
    dismissToast: vi.fn(),
  }),
}));

vi.mock("../../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: null,
    companies: [],
  }),
}));

import type { Agent } from "@paperclipai/shared";
import { KeysTab, type KeysTabProps } from "./KeysTab";
import { keyCreationBlockReasonFor, useAgentLifecycleStatus } from "../../components/AgentLifecycleStatus";

async function waitForCondition(assertion: () => void, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
    }
  }
  throw lastError;
}

describe("KeysTab", () => {
  let listKeysSpy: ReturnType<typeof vi.spyOn>;
  let createKeySpy: ReturnType<typeof vi.spyOn>;
  let revokeKeySpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    pushToastMock.mockReset();
    listKeysSpy = vi.spyOn(agentsApi, "listKeys").mockResolvedValue([]);
    createKeySpy = vi.spyOn(agentsApi, "createKey");
    revokeKeySpy = vi.spyOn(agentsApi, "revokeKey");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  function mountKeysTab(initialProps: KeysTabProps) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const render = async (props: KeysTabProps = initialProps) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <KeysTab {...props} />
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
    };

    const cleanup = () => {
      act(() => root.unmount());
      queryClient.clear();
    };

    return { container, queryClient, render, cleanup };
  }

  it("surfaces createKey API errors inline and via toast instead of failing silently", async () => {
    createKeySpy.mockRejectedValue(
      new ApiError("Finish agent setup before creating keys", 409, {
        error: "Finish agent setup before creating keys",
      }),
    );

    const { container, render, cleanup } = mountKeysTab({
      agentId: "agent-1",
      companyId: "company-1",
    });

    try {
      await render();

      const createButton = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Create",
      );
      expect(createButton).toBeTruthy();

      await act(async () => {
        createButton!.click();
      });

      await waitForCondition(() => {
        const alert = container.querySelector('[role="alert"]');
        expect(alert).not.toBeNull();
        expect(alert!.textContent).toContain("Finish agent setup before creating keys");
      });

      expect(pushToastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't create an API key",
          body: "Finish agent setup before creating keys",
          tone: "error",
        }),
      );
    } finally {
      cleanup();
    }
  });

  it("uses shared describeError copy for transient network errors instead of raw browser strings", async () => {
    createKeySpy.mockRejectedValue(new TypeError("Failed to fetch"));

    const { container, render, cleanup } = mountKeysTab({
      agentId: "agent-1",
      companyId: "company-1",
    });

    try {
      await render();

      const createButton = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Create",
      );
      expect(createButton).toBeTruthy();

      await act(async () => {
        createButton!.click();
      });

      await waitForCondition(() => {
        const alert = container.querySelector('[role="alert"]');
        expect(alert).not.toBeNull();
        expect(alert!.textContent).not.toContain("Failed to fetch");
        expect(alert!.textContent).toContain("temporarily unavailable");
      });
    } finally {
      cleanup();
    }
  });

  it("surfaces revokeKey API errors inline and via toast", async () => {
    const activeKey: AgentKey = {
      id: "key-1",
      name: "Production",
      scope: { kind: "standard" },
      createdAt: new Date("2026-12-18T12:00:00.000Z"),
      revokedAt: null,
    };
    listKeysSpy.mockResolvedValue([activeKey]);
    revokeKeySpy.mockRejectedValue(
      new ApiError("Failed to revoke key", 500, { error: "Failed to revoke key" }),
    );

    const { container, render, cleanup } = mountKeysTab({
      agentId: "agent-1",
      companyId: "company-1",
    });

    try {
      await render();

      await waitForCondition(() => {
        expect(container.textContent).toContain("Production");
      });

      const revokeButton = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Revoke",
      );
      expect(revokeButton).toBeTruthy();

      await act(async () => {
        revokeButton!.click();
      });

      await waitForCondition(() => {
        const alert = container.querySelector('[role="alert"]');
        expect(alert).not.toBeNull();
        expect(alert!.textContent).toContain("Failed to revoke key");
      });

      expect(pushToastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't revoke the API key",
          body: "Failed to revoke key",
          tone: "error",
        }),
      );
    } finally {
      cleanup();
    }
  });

  it("clears previous errors and one-time token banner when switching to another agent", async () => {
    createKeySpy
      .mockResolvedValueOnce({
        id: "key-created",
        name: "Default",
        token: "pcp_secret_agent_1_token",
        createdAt: new Date("2026-12-18T12:00:00.000Z"),
      })
      .mockRejectedValueOnce(
        new ApiError("Finish agent setup before creating keys", 409, {
          error: "Finish agent setup before creating keys",
        }),
      );

    const { container, render, cleanup } = mountKeysTab({
      agentId: "agent-1",
      companyId: "company-1",
    });

    try {
      await render();

      const getCreateButton = () =>
        Array.from(container.querySelectorAll("button")).find(
          (button) => button.textContent?.trim() === "Create",
        );

      // 1. Create a key on agent-1 so the one-time token banner is visible
      await act(async () => {
        getCreateButton()!.click();
      });

      await waitForCondition(() => {
        expect(container.textContent).toContain("pcp_secret_agent_1_token");
      });

      // 2. Trigger a failure on agent-1 so an inline error alert is also visible
      await act(async () => {
        getCreateButton()!.click();
      });

      await waitForCondition(() => {
        const alert = container.querySelector('[role="alert"]');
        expect(alert).not.toBeNull();
        expect(alert!.textContent).toContain("Finish agent setup before creating keys");
      });

      // 3. Switch to agent-2 (same mounted KeysTab instance)
      await render({
        agentId: "agent-2",
        companyId: "company-1",
      });

      await waitForCondition(() => {
        expect(container.querySelector('[role="alert"]')).toBeNull();
        expect(container.textContent).not.toContain("pcp_secret_agent_1_token");
      });
    } finally {
      cleanup();
    }
  });

  it("does not leak an in-flight createKey token or error onto another agent after switching", async () => {
    let resolveInFlight!: (value: { id: string; name: string; token: string; createdAt: Date }) => void;
    let rejectInFlight!: (reason?: unknown) => void;

    createKeySpy
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInFlight = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectInFlight = reject;
          }),
      );

    const { container, queryClient, render, cleanup } = mountKeysTab({
      agentId: "agent-1",
      companyId: "company-1",
    });

    try {
      await render();

      const getCreateButton = () =>
        Array.from(container.querySelectorAll("button")).find(
          (button) => button.textContent?.trim() === "Create",
        );

      // Start createKey on agent-1 and switch to agent-2 before it resolves
      await act(async () => {
        getCreateButton()!.click();
      });
      await render({ agentId: "agent-2", companyId: "company-1" });

      await act(async () => {
        resolveInFlight({
          id: "key-in-flight",
          name: "Default",
          token: "pcp_secret_inflight_agent_1",
          createdAt: new Date("2026-12-18T12:00:00.000Z"),
        });
      });

      await waitForCondition(() => {
        const mutations = queryClient.getMutationCache().getAll();
        expect(mutations).toHaveLength(1);
        expect(mutations[0].state.status).toBe("success");
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(container.textContent).not.toContain("pcp_secret_inflight_agent_1");
      expect(container.querySelector('[role="alert"]')).toBeNull();

      // Start createKey on agent-2 and switch to agent-3 before it rejects
      await act(async () => {
        getCreateButton()!.click();
      });
      await render({ agentId: "agent-3", companyId: "company-1" });

      await act(async () => {
        rejectInFlight(
          new ApiError("Finish agent setup before creating keys", 409, {
            error: "Finish agent setup before creating keys",
          }),
        );
      });

      await waitForCondition(() => {
        const mutations = queryClient.getMutationCache().getAll();
        expect(mutations).toHaveLength(2);
        expect(mutations[1].state.status).toBe("error");
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(pushToastMock).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("refreshes lifecycleHolds in useAgentLifecycleStatus so cleared setup holds unblock key creation", async () => {
    const cachedAgent = {
      id: "agent-setup-1",
      companyId: "company-1",
      name: "Setup Agent",
      urlKey: "setup-agent",
      status: "paused",
      pauseReason: "setup",
      pausedAt: new Date("2026-12-18T12:00:00.000Z"),
      lifecycleState: "paused",
      lifecycleHolds: ["setup"],
      lifecycleVersion: 1,
      lifecycleError: null,
    } as Agent;

    const refreshedAgent = {
      ...cachedAgent,
      status: "idle",
      pauseReason: null,
      pausedAt: null,
      lifecycleState: "ready",
      lifecycleHolds: [],
      lifecycleVersion: 2,
    } as Agent;

    const getSpy = vi.spyOn(agentsApi, "get").mockResolvedValue(refreshedAgent as never);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    function LifecycleProbe() {
      const lifecycle = useAgentLifecycleStatus(cachedAgent);
      const currentAgent =
        lifecycle.data && (lifecycle.data.lifecycleVersion ?? 0) >= (cachedAgent.lifecycleVersion ?? 0)
          ? { ...cachedAgent, ...lifecycle.data }
          : cachedAgent;
      return (
        <div
          data-reason={keyCreationBlockReasonFor(currentAgent) ?? "none"}
          data-holds={(currentAgent.lifecycleHolds ?? []).join(",")}
        />
      );
    }

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <LifecycleProbe />
          </QueryClientProvider>,
        );
      });

      await waitForCondition(() => {
        expect(getSpy).toHaveBeenCalledTimes(1);
        const probe = container.querySelector("div");
        expect(probe?.getAttribute("data-holds")).toBe("");
        expect(probe?.getAttribute("data-reason")).toBe("none");
      });
    } finally {
      act(() => root.unmount());
      queryClient.clear();
    }
  });

  it("derives keyCreationBlockReason consistently from agent lifecycle state", () => {
    expect(keyCreationBlockReasonFor({ status: "paused", pauseReason: "setup" })).toBe("setup");
    expect(keyCreationBlockReasonFor({ status: "paused", lifecycleHolds: ["setup"] })).toBe("setup");
    expect(keyCreationBlockReasonFor({ status: "pending_approval" })).toBe("pending_approval");
    expect(keyCreationBlockReasonFor({ status: "terminated", pauseReason: "setup" })).toBe("terminated");
    expect(
      keyCreationBlockReasonFor({
        status: "paused",
        pauseReason: "setup",
        lifecycleState: "terminating",
      }),
    ).toBeNull();
    expect(keyCreationBlockReasonFor({ status: "idle", pauseReason: null })).toBeNull();
  });

  it("shows setup-hold guidance and disables key creation when agent setup is unfinished", async () => {
    const { container, render, cleanup } = mountKeysTab({
      agentId: "agent-1",
      companyId: "company-1",
      keyCreationBlockReason: "setup",
      setupHref: "/agents/agent-1/runtime",
    });

    try {
      await render();

      expect(container.textContent).toContain("Finish agent setup before creating keys");
      const setupLink = container.querySelector('a[href="/agents/agent-1/runtime"]');
      expect(setupLink).not.toBeNull();

      const input = container.querySelector("input");
      expect(input?.disabled).toBe(true);

      const createButton = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Create",
      );
      expect(createButton?.disabled).toBe(true);

      await act(async () => {
        createButton?.click();
      });
      expect(createKeySpy).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("disables key creation with guidance when agent is pending approval or terminated", async () => {
    const pendingMount = mountKeysTab({
      agentId: "agent-1",
      companyId: "company-1",
      keyCreationBlockReason: "pending_approval",
    });

    try {
      await pendingMount.render();
      expect(pendingMount.container.textContent).toContain("awaiting approval");
      const createButton = Array.from(pendingMount.container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Create",
      );
      expect(createButton?.disabled).toBe(true);
    } finally {
      pendingMount.cleanup();
    }

    const terminatedMount = mountKeysTab({
      agentId: "agent-1",
      companyId: "company-1",
      keyCreationBlockReason: "terminated",
    });

    try {
      await terminatedMount.render();
      expect(terminatedMount.container.textContent).toContain("terminated");
      const createButton = Array.from(terminatedMount.container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Create",
      );
      expect(createButton?.disabled).toBe(true);
    } finally {
      terminatedMount.cleanup();
    }
  });
});
