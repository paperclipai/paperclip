// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Company } from "@paperclipai/shared";
import { queryKeys } from "../lib/queryKeys";
import { CompanyProvider, useCompany } from "./CompanyContext";

const mockCompaniesApi = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  detachInflightList: vi.fn(),
}));

vi.mock("../api/companies", () => ({
  companiesApi: mockCompaniesApi,
}));

const mockAuthApi = vi.hoisted(() => ({
  getSession: vi.fn(),
}));

vi.mock("../api/auth", () => ({
  authApi: mockAuthApi,
}));

function makeCompany(id: string): Company {
  return {
    id,
    name: "Paperclip",
    description: null,
    status: "active",
    pauseReason: null,
    pausedAt: null,
    issuePrefix: "PAP",
    issueCounter: 1,
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    defaultResponsibleUserId: null,
    defaultDecisionOwnerUserId: null,
    budgetOwnerUserId: null,
    requireBoardApprovalForNewAgents: false,
    interactionResolverGovernance: {},
    feedbackDataSharingEnabled: false,
    feedbackDataSharingConsentAt: null,
    feedbackDataSharingConsentByUserId: null,
    feedbackDataSharingTermsVersion: null,
    logoAssetId: null,
    logoUrl: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

let captured: ReturnType<typeof useCompany> | null = null;

function Probe() {
  captured = useCompany();
  return null;
}

function deniedStorage() {
  const deny = () => {
    throw new DOMException("denied", "SecurityError");
  };
  return { getItem: deny, setItem: deny, removeItem: deny };
}

// Safari can report `window.localStorage` as `null` (storage blocked, or the
// document is no longer active), and other browsers throw a SecurityError when
// storage is denied. The remembered company is a convenience: boot and
// selection must keep working without it.
describe.each([
  ["is null", () => null],
  ["throws on every access", deniedStorage],
])("CompanyProvider when browser storage %s", (_label, makeStorage) => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;
  let uncaught: unknown[];
  const onError = (event: ErrorEvent) => uncaught.push(event.error);

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    captured = null;
    uncaught = [];
    window.addEventListener("error", onError);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
    // Signed out, and known to be: the list is keyed by account, so seeding
    // the session lets the seeded list below answer without a request.
    queryClient.setQueryData(queryKeys.auth.session, null);
    mockAuthApi.getSession.mockResolvedValue(null);
    mockCompaniesApi.list.mockImplementation(() => new Promise(() => {}));
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    window.removeEventListener("error", onError);
    vi.unstubAllGlobals();
    queryClient.clear();
    container.remove();
    vi.clearAllMocks();
  });

  async function renderProvider() {
    vi.stubGlobal("localStorage", makeStorage());
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CompanyProvider>
            <Probe />
          </CompanyProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
  }

  it("selects a company on boot and on request without throwing", async () => {
    queryClient.setQueryData(queryKeys.companies.list(null), {
      companies: [makeCompany("company-1"), makeCompany("company-2")],
      unauthorized: false,
    });

    await renderProvider();
    expect(captured?.selectedCompanyId).toBe("company-1");

    act(() => {
      captured?.setSelectedCompanyId("company-2");
    });
    expect(captured?.selectedCompanyId).toBe("company-2");
    expect(uncaught).toEqual([]);
  });

  it("leaves the selection empty when an authorized list is empty", async () => {
    queryClient.setQueryData(queryKeys.companies.list(null), { companies: [], unauthorized: false });

    await renderProvider();

    expect(uncaught).toEqual([]);
    expect(captured?.selectedCompanyId).toBeNull();
  });
});
