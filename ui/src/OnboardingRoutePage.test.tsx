// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthStatus } from "./api/health";
import { queryKeys } from "./lib/queryKeys";
import { OnboardingRoutePage } from "./App";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = vi.hoisted(() => ({
  companies: [] as Array<{ id: string; name: string; issuePrefix: string }>,
  companiesLoading: false,
  onboardingOpen: false,
  onboardingRouteDismissed: false,
  openOnboarding: vi.fn(),
  navigateTopLevel: vi.fn(),
}));

vi.mock("./context/CompanyContext", () => ({
  useCompany: () => ({
    companies: mockState.companies,
    selectedCompany: mockState.companies[0] ?? null,
    selectedCompanyId: mockState.companies[0]?.id ?? null,
    loading: mockState.companiesLoading,
  }),
}));

vi.mock("./context/DialogContext", () => ({
  useDialogActions: () => ({
    openOnboarding: mockState.openOnboarding,
  }),
  useDialogState: () => ({
    onboardingOpen: mockState.onboardingOpen,
    onboardingRouteDismissed: mockState.onboardingRouteDismissed,
  }),
}));

vi.mock("@/lib/browserNavigation", () => ({
  navigateTopLevel: (url: string) => mockState.navigateTopLevel(url),
}));

describe("OnboardingRoutePage", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockState.companies = [];
    mockState.companiesLoading = false;
    mockState.onboardingOpen = false;
    mockState.onboardingRouteDismissed = false;
    mockState.openOnboarding.mockReset();
    mockState.navigateTopLevel.mockReset();
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    queryClient.clear();
    container.remove();
  });

  async function renderOnboardingRoute(health: HealthStatus, initialPath = "/onboarding") {
    queryClient.setQueryData(queryKeys.health, health);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialPath]}>
            <Routes>
              <Route path="/onboarding" element={<OnboardingRoutePage />} />
              <Route path="/:companyPrefix/onboarding" element={<OnboardingRoutePage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  it("renders external company creation immediately on /onboarding when 0 organizations exist", async () => {
    await renderOnboardingRoute({
      status: "ok",
      features: {
        companyCreation: {
          mode: "external",
          externalUrl: "https://portal.acme.example/orgs/new",
        },
      },
    });

    expect(container.textContent).toContain("Create your first organization");
    const button = container.querySelector("button");
    expect(button?.textContent).toBe("Start Onboarding");

    await act(async () => {
      button?.click();
    });
    expect(mockState.navigateTopLevel).toHaveBeenCalledWith("https://portal.acme.example/orgs/new");
    expect(mockState.openOnboarding).not.toHaveBeenCalled();
  });

  it("renders the unavailable message immediately on /onboarding when 0 organizations exist and mode is unavailable", async () => {
    await renderOnboardingRoute({
      status: "ok",
      features: {
        companyCreation: {
          mode: "unavailable",
          externalUrl: null,
          unavailableMessage: "Organizations are created in Acme Portal.",
        },
      },
    });

    expect(container.textContent).toContain("Create your first organization");
    expect(container.textContent).toContain("Organizations are created in Acme Portal.");
    expect(container.querySelector("button")).toBeNull();
  });

  it("stays hidden behind the auto-opened wizard on self-hosted /onboarding until dismissed", async () => {
    await renderOnboardingRoute({ status: "ok" });
    expect(container.textContent).toBe("");
  });

  it("stays hidden behind the auto-opened wizard on an external-creation host when 1 organization exists", async () => {
    mockState.companies = [{ id: "company-1", name: "Acme", issuePrefix: "ACM" }];
    await renderOnboardingRoute({
      status: "ok",
      features: {
        companyCreation: {
          mode: "external",
          externalUrl: "https://portal.acme.example/orgs/new",
        },
      },
    });
    expect(container.textContent).toBe("");
  });

  it("stays hidden while companies are loading on a prefixed self-hosted /:companyPrefix/onboarding route", async () => {
    mockState.companiesLoading = true;
    await renderOnboardingRoute({ status: "ok" }, "/ACM/onboarding");
    expect(container.textContent).toBe("");
    expect(container.querySelector("button")).toBeNull();
  });
});
