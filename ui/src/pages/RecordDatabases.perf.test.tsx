// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { RecordDatabases } from "./RecordDatabases";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";

const mocks = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  listDatabases: vi.fn(),
  pageContentReadyCalls: [] as Array<{ ready: boolean; enabled: boolean | undefined }>,
  connectivityStatus: "online" as "online" | "offline",
}));

vi.mock("@/api/records", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/records")>();
  return {
    ...actual,
    recordsApi: {
      ...actual.recordsApi,
      listDatabases: mocks.listDatabases,
    },
  };
});

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: mocks.selectedCompanyId }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
  useOptionalToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/lib/router", async () => await import("react-router-dom"));

vi.mock("@/hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, _paintedAt?: number | null, options?: { enabled?: boolean }) => {
    mocks.pageContentReadyCalls.push({ ready, enabled: options?.enabled });
  },
}));

vi.mock("@/lib/connectivity", () => ({
  useConnectivity: () => ({ status: mocks.connectivityStatus }),
  useConnectivityStore: () => ({
    getSnapshot: () => ({ status: mocks.connectivityStatus }),
    probeNow: vi.fn(),
  }),
}));

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("RecordDatabases page content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.selectedCompanyId = COMPANY_ID;
    mocks.connectivityStatus = "online";
    mocks.pageContentReadyCalls.length = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  function renderPage() {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/databases"]}>
            <RecordDatabases />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    return queryClient;
  }

  it("reports unready while loading and ready as soon as listDatabases resolves", async () => {
    let resolveList!: (value: { databases: []; folders: [] }) => void;
    mocks.listDatabases.mockReturnValue(
      new Promise<{ databases: []; folders: [] }>((resolve) => {
        resolveList = resolve;
      }),
    );

    renderPage();
    await flush();

    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: false, enabled: true });

    await act(async () => {
      resolveList({ databases: [], folders: [] });
    });
    await flush();

    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: true, enabled: true });
    expect(container.textContent).toContain("No databases yet");
  });

  it("stays unready while offline reconnecting without cached data", async () => {
    mocks.connectivityStatus = "offline";
    mocks.listDatabases.mockRejectedValue(new ApiError("Gateway timeout", 503, null));

    renderPage();
    await flush();

    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: false, enabled: true });
  });

  it("reports ready when listDatabases settles in a final error", async () => {
    mocks.listDatabases.mockRejectedValue(new ApiError("Forbidden", 403, null));

    renderPage();
    await flush();

    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: true, enabled: true });
  });

  it("disables the page content gate when no company is selected", async () => {
    mocks.selectedCompanyId = null;

    renderPage();
    await flush();

    expect(mocks.pageContentReadyCalls.at(-1)?.enabled).toBe(false);
  });
});
