// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADAPTERS_LIST_STALE_TIME_MS } from "./adapters-query";
import { queryKeys } from "@/lib/queryKeys";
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
    focusManager.setFocused(undefined);
    queryClient.unmount();
    queryClient.clear();
    container.remove();
    vi.restoreAllMocks();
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

  it("shares a single unscoped adaptersApi.list call across capabilities, disabled sync, and registry loaded without window-focus refetch even once stale", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const controlFetch = vi.fn().mockResolvedValue("ok");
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
      useQuery({
        queryKey: ["adapters-focus-control"],
        queryFn: controlFetch,
        staleTime: ADAPTERS_LIST_STALE_TIME_MS,
      });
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
      expect(queryClient.getQueryData(queryKeys.adapters.all)).toBeDefined();
      expect(queryClient.getQueryData(["adapters-focus-control"])).toBe("ok");
    });
    expect(mockAdaptersApi.list).toHaveBeenCalledTimes(1);
    expect(mockAdaptersApi.list).toHaveBeenCalledWith();
    expect(controlFetch).toHaveBeenCalledTimes(1);

    now += ADAPTERS_LIST_STALE_TIME_MS + 1_000;
    focusManager.setFocused(false);
    focusManager.setFocused(true);

    await vi.waitFor(() => {
      expect(controlFetch).toHaveBeenCalledTimes(2);
    });
    expect(mockAdaptersApi.list).toHaveBeenCalledTimes(1);
  });

  it("defaults shipped outbound adapters to needsNoManagedSandbox and respects live server override capabilities", async () => {
    let resolveList!: (value: unknown[]) => void;
    mockAdaptersApi.list.mockReturnValue(
      new Promise((resolve) => {
        resolveList = resolve;
      }),
    );

    const observed: { hermes?: boolean; http?: boolean; codex?: boolean } = {};

    function CapabilitiesProbe() {
      const getCaps = useAdapterCapabilities();
      observed.hermes = getCaps("hermes_gateway").needsNoManagedSandbox;
      observed.http = getCaps("http").needsNoManagedSandbox;
      observed.codex = getCaps("codex_local").needsNoManagedSandbox;
      return null;
    }

    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CapabilitiesProbe />
        </QueryClientProvider>,
      );
    });

    expect(observed).toEqual({ hermes: true, http: true, codex: false });

    resolveList([
      {
        type: "hermes_gateway",
        label: "hermes_gateway",
        source: "builtin",
        modelsCount: 0,
        loaded: true,
        disabled: false,
        capabilities: {
          supportsInstructionsBundle: false,
          supportsSkills: false,
          supportsLocalAgentJwt: false,
          requiresMaterializedRuntimeSkills: false,
          supportsAcp: false,
          needsNoManagedSandbox: true,
        },
      },
      {
        type: "http",
        label: "http",
        source: "external",
        overriddenBuiltin: true,
        modelsCount: 0,
        loaded: true,
        disabled: false,
        capabilities: {
          supportsInstructionsBundle: false,
          supportsSkills: false,
          supportsLocalAgentJwt: false,
          requiresMaterializedRuntimeSkills: false,
          supportsAcp: false,
          needsNoManagedSandbox: false,
        },
      },
    ]);

    await vi.waitFor(() => {
      expect(observed.http).toBe(false);
    });
    expect(observed.hermes).toBe(true);
    expect(observed.codex).toBe(false);
  });
});
