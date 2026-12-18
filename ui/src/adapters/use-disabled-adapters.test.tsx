// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adaptersListQueryOptions } from "./adapters-query";
import { useAdapterCapabilities } from "./use-adapter-capabilities";
import { useAdapterRegistryLoaded, useDisabledAdaptersSync } from "./use-disabled-adapters";

const mockAdaptersApi = vi.hoisted(() => ({
  list: vi.fn(),
}));
const mockCompanyState = vi.hoisted(() => ({
  selectedCompanyId: null as string | null,
}));

vi.mock("@/api/adapters", () => ({
  adaptersApi: mockAdaptersApi,
}));

vi.mock("@/context/CompanyContext", () => ({
  useOptionalCompany: () => ({ selectedCompanyId: mockCompanyState.selectedCompanyId }),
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
  });

  afterEach(() => {
    flushSync(() => {
      root.unmount();
    });
    queryClient.clear();
    container.remove();
    mockCompanyState.selectedCompanyId = null;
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

  it("deduplicates adaptersApi.list across capabilities, disabled sync, registry loaded, and company-scoped discovery", async () => {
    mockCompanyState.selectedCompanyId = "company-1";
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
      useQuery(adaptersListQueryOptions({ companyId: "company-1", environmentId: null }));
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
    expect(mockAdaptersApi.list).toHaveBeenCalledWith({ companyId: "company-1", environmentId: null });
  });
});
