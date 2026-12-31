// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { ApiError } from "./api/client";
import { CompanyProvider } from "./context/CompanyContext";
import { DialogProvider } from "./context/DialogContext";
import { queryKeys } from "./lib/queryKeys";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  listCompanies: vi.fn(),
  getSession: vi.fn(),
  getHealth: vi.fn(),
  getBoardAccess: vi.fn(),
}));

vi.mock("./api/companies", () => ({
  companiesApi: { list: api.listCompanies, detachInflightList: vi.fn() },
}));
vi.mock("./api/auth", () => ({ authApi: { getSession: api.getSession } }));
vi.mock("./api/health", () => ({ healthApi: { get: api.getHealth } }));
vi.mock("./api/access", () => ({ accessApi: { getCurrentBoardAccess: api.getBoardAccess } }));
vi.mock("./api/instanceSettings", () => ({
  instanceSettingsApi: { get: async () => ({}), getExperimental: async () => ({}) },
}));
vi.mock("./components/Layout", async () => {
  const { Outlet } = await import("react-router-dom");
  return { Layout: () => <Outlet /> };
});
vi.mock("./components/OnboardingWizardVariant", () => ({ OnboardingWizardVariant: () => null }));
vi.mock("./components/PluginAppShellOverlays", () => ({ PluginAppShellOverlays: () => null }));
vi.mock("./pages/Dashboard", () => ({ Dashboard: () => <div>DASHBOARD_PAGE</div> }));
vi.mock("./pages/Issues", () => ({ Issues: () => <div>TASKS_PAGE</div> }));
vi.mock("./pages/Auth", () => ({ AuthPage: () => <div>AUTH_PAGE</div> }));

const COMPANY = { id: "company-1", name: "Paperclip", issuePrefix: "PAP", status: "active" };
const LOCAL_SESSION = { session: { id: "s1", userId: "local-board" }, user: { id: "local-board", name: "Local user" } };
const NO_COMPANIES_COPY = "Create your first organization";

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

describe("App when the company list request is refused", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    window.localStorage.clear();
    api.getSession.mockReset().mockResolvedValue(LOCAL_SESSION);
    api.getHealth.mockReset().mockResolvedValue({ status: "ok", deploymentMode: "local_trusted" });
    api.getBoardAccess.mockReset().mockResolvedValue({ userId: "user-1", isInstanceAdmin: false, companyIds: ["company-1"] });
    api.listCompanies.mockReset();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.useRealTimers();
  });

  async function openAt(path: string) {
    client.setQueryData(queryKeys.instance.experimentalSettings, {});
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[path]}>
            <CompanyProvider>
              <DialogProvider>
                <LocationProbe />
                <App />
              </DialogProvider>
            </CompanyProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  const location = () => container.querySelector('[data-testid="location"]')?.textContent;
  const retryButton = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry");
  // Each poll gets its own `act`, so React commits between attempts.
  const waitFor = (check: () => void) => vi.waitFor(async () => {
    await act(async () => { await Promise.resolve(); });
    check();
  }, { timeout: 2_000 });

  it.each([
    [401, "/", "/PAP/dashboard"],
    [403, "/", "/PAP/dashboard"],
    [403, "/issues", "/PAP/issues"],
    [403, "/instance/settings", null],
    [403, "/onboarding", null],
  ])("shows a retry state for a %s at %s, never onboarding", async (status, path, recoveredPath) => {
    api.listCompanies.mockRejectedValue(new ApiError("User access required", status, null));
    await openAt(path);

    await waitFor(() => expect(retryButton()).toBeDefined());
    expect(location()).toBe(path);
    expect(container.textContent).not.toContain(NO_COMPANIES_COPY);

    api.listCompanies.mockResolvedValue([COMPANY]);
    await act(async () => retryButton()!.click());
    await waitFor(() => expect(retryButton()).toBeUndefined());
    if (recoveredPath) await waitFor(() => expect(location()).toBe(recoveredPath));
  });

  it("shows a retry state when the list fails outright", async () => {
    api.listCompanies.mockRejectedValue(new ApiError("Internal server error", 500, null));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openAt("/");
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });

    expect(location()).toBe("/");
    expect(retryButton()).toBeDefined();
  });

  it("recovers by itself once the server answers again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The same refusal reaches the session read, which reports it as signed out.
    api.getSession.mockResolvedValue(null);
    api.listCompanies.mockRejectedValue(new ApiError("User access required", 403, null));
    await openAt("/");
    await waitFor(() => expect(retryButton()).toBeDefined());

    api.getSession.mockResolvedValue(LOCAL_SESSION);
    api.listCompanies.mockResolvedValue([COMPANY]);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });

    await waitFor(() => expect(location()).toBe("/PAP/dashboard"));
    expect(client.getQueryData(queryKeys.auth.session)).toEqual(LOCAL_SESSION);
  });

  it("still sends an account with a genuinely empty list to onboarding", async () => {
    api.listCompanies.mockResolvedValue([]);
    await openAt("/");
    await waitFor(() => expect(location()).toBe("/onboarding"));
  });

  it("sends a signed-out visitor to sign in", async () => {
    api.getHealth.mockResolvedValue({ status: "ok", deploymentMode: "authenticated", bootstrapStatus: "ready" });
    api.getSession.mockResolvedValue(null);
    api.listCompanies.mockRejectedValue(new ApiError("Unauthorized", 401, null));
    await openAt("/");
    await waitFor(() => expect(location()).toBe("/auth?next=%2F"));
    expect(container.textContent).toContain("AUTH_PAGE");
  });

  it("sends an account whose session ended to sign in instead of leaving it on the retry state", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.getHealth.mockResolvedValue({ status: "ok", deploymentMode: "authenticated", bootstrapStatus: "ready" });
    api.getSession.mockResolvedValue({ session: { id: "s2", userId: "user-1" }, user: { id: "user-1", name: "Example" } });
    api.listCompanies.mockRejectedValue(new ApiError("Unauthorized", 401, null));
    await openAt("/");
    await waitFor(() => expect(retryButton()).toBeDefined());

    api.getSession.mockResolvedValue(null);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    await waitFor(() => expect(location()).toBe("/auth?next=%2F"));
  });
});
