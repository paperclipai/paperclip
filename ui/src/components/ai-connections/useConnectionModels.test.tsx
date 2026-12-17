// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiConnectionBinding } from "@paperclipai/shared";
import { useConnectionModels } from "./useConnectionModels";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  listConnections: vi.fn(),
  adapterModels: vi.fn(),
}));

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    list: (...args: unknown[]) => mocks.listConnections(...args),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    adapterModels: (...args: unknown[]) => mocks.adapterModels(...args),
  },
}));

describe("useConnectionModels OpenRouter refresh", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    mocks.listConnections.mockReset().mockResolvedValue({
      currentUserId: "user-1",
      connections: [
        {
          id: "conn-1",
          grantId: "grant-1",
          provider: "openrouter",
          ownership: "shared",
          isDefault: false,
          ownerUserId: null,
          routing: { kind: "openrouter", protocol: "chat", auth: "bearer", models: [] },
        },
      ],
    });
    mocks.adapterModels
      .mockReset()
      .mockResolvedValueOnce([{ id: "openrouter/org/model-v1", label: "Model V1" }])
      .mockResolvedValueOnce([{ id: "openrouter/org/model-v2", label: "Model V2" }]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("sends refresh: true when explicitly refreshing discovered OpenRouter models", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const binding: AiConnectionBinding = {
      mode: "shared",
      method: "api_key",
      provider: "openrouter",
      connectionId: "conn-1",
      grantId: "grant-1",
    };
    let latest: ReturnType<typeof useConnectionModels> | undefined;

    function Probe() {
      latest = useConnectionModels("company-1", binding, "codex_local");
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(latest?.models).toEqual([{ id: "org/model-v1", label: "Model V1" }]);
    });
    expect(mocks.adapterModels).toHaveBeenNthCalledWith(1, "company-1", "opencode_local", {
      provider: "openrouter",
    });

    await act(async () => {
      await latest?.refreshModels?.();
    });

    expect(mocks.adapterModels).toHaveBeenNthCalledWith(2, "company-1", "opencode_local", {
      provider: "openrouter",
      refresh: true,
    });
    await vi.waitFor(() => {
      expect(latest?.models).toEqual([{ id: "org/model-v2", label: "Model V2" }]);
    });
  });

  it("keeps refresh: true across retries when a manual refresh fails transiently", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: 2, retryDelay: 0 } },
    });
    mocks.adapterModels
      .mockReset()
      .mockResolvedValueOnce([{ id: "openrouter/org/model-v1", label: "Model V1" }])
      .mockRejectedValueOnce(new Error("temporary 503"))
      .mockResolvedValueOnce([{ id: "openrouter/org/model-v2", label: "Model V2" }])
      .mockResolvedValueOnce([{ id: "openrouter/org/model-v3", label: "Model V3" }]);

    const binding: AiConnectionBinding = {
      mode: "shared",
      method: "api_key",
      provider: "openrouter",
      connectionId: "conn-1",
      grantId: "grant-1",
    };
    let latest: ReturnType<typeof useConnectionModels> | undefined;

    function Probe() {
      latest = useConnectionModels("company-1", binding, "codex_local");
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(latest?.models).toEqual([{ id: "org/model-v1", label: "Model V1" }]);
    });

    await act(async () => {
      await latest?.refreshModels?.();
    });

    expect(mocks.adapterModels).toHaveBeenCalledTimes(3);
    expect(mocks.adapterModels).toHaveBeenNthCalledWith(2, "company-1", "opencode_local", {
      provider: "openrouter",
      refresh: true,
    });
    expect(mocks.adapterModels).toHaveBeenNthCalledWith(3, "company-1", "opencode_local", {
      provider: "openrouter",
      refresh: true,
    });
    await vi.waitFor(() => {
      expect(latest?.models).toEqual([{ id: "org/model-v2", label: "Model V2" }]);
    });

    // After manual refresh settles, ordinary query invalidation should not force refresh.
    await act(async () => {
      await client.invalidateQueries();
    });
    expect(mocks.adapterModels).toHaveBeenNthCalledWith(4, "company-1", "opencode_local", {
      provider: "openrouter",
    });
  });
});
