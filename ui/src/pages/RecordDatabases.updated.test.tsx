// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

describe("RecordDatabases updated column", () => {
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
          <MemoryRouter initialEntries={["/records"]}>
            <RecordDatabases />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    return queryClient;
  }

  it("shows the later of the database update and the latest record update", async () => {
    const ago = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    const make = (name: string, updatedAt: string, lastRecordAt?: string | null) => ({
      id: name,
      companyId: COMPANY_ID,
      path: name.toLowerCase(),
      name,
      description: null,
      accessMode: "company_open",
      createdAt: updatedAt,
      updatedAt,
      recordCount: lastRecordAt ? 1 : 0,
      ...(lastRecordAt !== undefined ? { lastRecordAt } : {}),
    });
    mocks.listDatabases.mockResolvedValue({
      databases: [
        make("RecordsChanged", ago(48), ago(2)),
        make("SettingsChanged", ago(3), ago(5)),
        make("Empty", ago(4), null),
        make("Legacy", ago(6)),
      ],
      folders: [],
    });

    renderPage();
    await flush();

    const updated = (name: string) => {
      const row = Array.from(container.querySelectorAll("tbody tr")).find(
        (tr) => tr.querySelector("a")?.textContent === name,
      );
      return row?.querySelectorAll("td")[2]?.textContent;
    };
    expect(updated("RecordsChanged")).toBe("2h ago");
    expect(updated("SettingsChanged")).toBe("3h ago");
    expect(updated("Empty")).toBe("4h ago");
    expect(updated("Legacy")).toBe("6h ago");
  });
});
