// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnboardingWizard } from "./OnboardingWizard";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ACME = { id: "company-1", name: "Acme", issuePrefix: "ACM", status: "active" };

const company = vi.hoisted(() => ({
  state: { companies: [] as object[], loading: false, companyListUnavailable: false },
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ ...company.state, setSelectedCompanyId: vi.fn() }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialog: () => ({
    onboardingOpen: false,
    onboardingOptions: {},
    closeOnboarding: vi.fn(),
    onboardingRouteDismissed: false,
    setOnboardingRouteDismissed: vi.fn(),
  }),
}));

vi.mock("./onboarding/OnboardingCharacter", () => ({ OnboardingCharacter: () => null }));

const ANSWERED_EMPTY = { companies: [], loading: false, companyListUnavailable: false };
const LOADING = { companies: [], loading: true, companyListUnavailable: false };
const REFUSED = { companies: [], loading: false, companyListUnavailable: true };

describe("OnboardingWizard on an onboarding route when the company list is not known", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    })));
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  async function show(state: typeof company.state, path = "/onboarding") {
    company.state = state;
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[path]}>
            <OnboardingWizard />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  const wizard = () => document.querySelector('[data-testid="onboarding-wizard"]');

  it.each(["/onboarding", "/ACM/onboarding"])("does not open at %s until the list is answered", async (path) => {
    await show(LOADING, path);
    expect(wizard()).toBeNull();
    await show(REFUSED, path);
    expect(wizard()).toBeNull();
    await show(ANSWERED_EMPTY, path);
    expect(wizard()).not.toBeNull();
  });

  it("stays open when a later list refresh is refused", async () => {
    await show(ANSWERED_EMPTY);
    expect(wizard()).not.toBeNull();
    await show(REFUSED);
    expect(wizard()).not.toBeNull();
  });

  it("keeps an existing company's run when a later list refresh is refused", async () => {
    await show({ ...ANSWERED_EMPTY, companies: [ACME] }, "/ACM/onboarding");
    const before = wizard()?.textContent;
    expect(document.querySelector("#onboarding-agent-name")).not.toBeNull();
    await show(REFUSED, "/ACM/onboarding");
    expect(document.querySelector("#onboarding-agent-name")).not.toBeNull();
    expect(wizard()?.textContent).toBe(before);
  });
});
