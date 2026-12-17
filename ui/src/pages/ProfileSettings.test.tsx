// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProfileSettings } from "./ProfileSettings";

const mockAuthApi = vi.hoisted(() => ({
  getSession: vi.fn(),
  signInEmail: vi.fn(),
  signUpEmail: vi.fn(),
  getProfile: vi.fn(),
  updateProfile: vi.fn(),
  signOut: vi.fn(),
}));

const mockAssetsApi = vi.hoisted(() => ({
  uploadImage: vi.fn(),
  uploadCompanyLogo: vi.fn(),
}));

const mockSetBreadcrumbs = vi.hoisted(() => vi.fn());
const mockHealthGet = vi.hoisted(() => vi.fn());

vi.mock("@/api/auth", () => ({
  authApi: mockAuthApi,
}));

vi.mock("@/api/assets", () => ({
  assetsApi: mockAssetsApi,
}));

vi.mock("@/api/health", () => ({
  healthApi: { get: () => mockHealthGet() },
}));

vi.mock("@/components/auth/AccountSecuritySettings", () => ({
  AccountSecuritySettings: () => <div data-testid="account-security">Sign-in security</div>,
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({
    setBreadcrumbs: mockSetBreadcrumbs,
  }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP" },
  }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

describe("ProfileSettings", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);

    mockAuthApi.getSession.mockResolvedValue({
      session: { id: "session-1", userId: "user-1" },
      user: {
        id: "user-1",
        name: "Jane Example",
        email: "jane@example.com",
        image: "https://example.com/jane.png",
      },
    });
    mockHealthGet.mockResolvedValue({ status: "ok", deploymentMode: "local_trusted" });
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  it.each([
    ["authenticated self-hosted", { status: "ok", deploymentMode: "authenticated" }, true],
    ["local trusted", { status: "ok", deploymentMode: "local_trusted" }, false],
    [
      "Cloud-managed",
      {
        status: "ok",
        deploymentMode: "authenticated",
        cloud: { managed: true, managedBy: "paperclip-cloud", cloudBaseUrl: "https://my.paperclip.app", stackSlug: "team" },
      },
      false,
    ],
  ])("shows sign-in security settings only where the instance owns sign-in (%s)", async (_label, health, expected) => {
    mockHealthGet.mockResolvedValue(health);
    const root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><ProfileSettings /></QueryClientProvider>);
    });
    await flushReact();
    await flushReact();
    expect(container.querySelector('[data-testid="account-security"]') !== null).toBe(expected);
    await act(async () => root.unmount());
  });

  it("shows an error with retry when health fails to load sign-in security", async () => {
    mockHealthGet
      .mockRejectedValueOnce(new Error("Health unavailable"))
      .mockResolvedValueOnce({ status: "ok", deploymentMode: "authenticated" });
    const root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><ProfileSettings /></QueryClientProvider>);
    });
    await flushReact();
    await flushReact();

    const findSecurityError = () =>
      Array.from(container.querySelectorAll('[data-query-view="error"]')).find((el) =>
        el.textContent?.includes("load sign-in security settings"),
      );
    const securityError = findSecurityError();
    expect(securityError).toBeDefined();
    const retryButton = Array.from(securityError!.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("Retry"),
    );
    expect(retryButton).toBeDefined();

    await act(async () => {
      retryButton?.click();
    });
    await flushReact();
    await flushReact();

    expect(findSecurityError()).toBeUndefined();
    expect(container.querySelector('[data-testid="account-security"]')).not.toBeNull();
    await act(async () => root.unmount());
  });
});
