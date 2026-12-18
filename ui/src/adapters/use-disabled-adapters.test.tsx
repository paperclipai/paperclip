// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAdapterCapabilities } from "./use-adapter-capabilities";
import { useAdapterRegistryLoaded, useDisabledAdaptersSync } from "./use-disabled-adapters";

const mockAdaptersApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

vi.mock("@/api/adapters", () => ({
  adaptersApi: mockAdaptersApi,
}));

function Probe({ enabled }: { enabled: boolean }) {
  useDisabledAdaptersSync({ enabled });
  return null;
}

describe("useDisabledAdaptersSync", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
    queryClient.mount();
  });

  afterEach(() => {
    flushSync(() => {
      root.unmount();
    });
    queryClient.unmount();
    queryClient.clear();
    container.remove();
    vi.clearAllMocks();
  });

  it("does not fetch adapters when disabled", () => {
    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe enabled={false} />
        </QueryClientProvider>,
      );
    });

    expect(mockAdaptersApi.list).not.toHaveBeenCalled();
  });

  it("shares a single unscoped adaptersApi.list call across capabilities, disabled sync, and registry loaded without window-focus refetch", async () => {
    mockAdaptersApi.list.mockResolvedValue([
      {
        type: "claude_local",
        label: "claude_local",
        source: "builtin",
        modelsCount: 1,
        loaded: true,
        disabled: false,
        capabilities: {
          supportsInstructionsBundle: true,
          supportsSkills: true,
          supportsLocalAgentJwt: true,
          requiresMaterializedRuntimeSkills: false,
          supportsAcp: true,
        },
      },
    ]);

    function CombinedProbe() {
      useDisabledAdaptersSync();
      useAdapterRegistryLoaded();
      useAdapterCapabilities();
      return null;
    }

    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CombinedProbe />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(mockAdaptersApi.list).toHaveBeenCalledTimes(1);
    });
    expect(mockAdaptersApi.list).toHaveBeenCalledWith();

    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await Promise.resolve();
    expect(mockAdaptersApi.list).toHaveBeenCalledTimes(1);
  });
});
