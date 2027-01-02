// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { ToastProvider } from "../context/ToastContext";
import { Companies } from "./Companies";

const mockCompaniesApi = vi.hoisted(() => ({
  stats: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
}));
const mockSetSelectedCompanyId = vi.hoisted(() => vi.fn());
const mockOpenOnboarding = vi.hoisted(() => vi.fn());
const mockCompanyStatus = vi.hoisted(() => ({ value: "active" as "active" | "archived" }));
const mockPushToast = vi.hoisted(() => vi.fn());

vi.mock("../hooks/useCompanyLifecycleAccess", () => ({
  useCompanyLifecycleAccess: () => ({ accessFor: () => ({ canArchive: true, canDelete: true }) }),
}));

vi.mock("../api/companies", () => ({
  companiesApi: mockCompaniesApi,
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [
      {
        id: "company-1",
        issuePrefix: "PAP",
        name: "Acme Labs",
        status: mockCompanyStatus.value,
        budgetMonthlyCents: 0,
        spentMonthlyCents: 0,
      },
    ],
    selectedCompanyId: "company-1",
    setSelectedCompanyId: mockSetSelectedCompanyId,
    loading: false,
    error: null,
  }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openOnboarding: mockOpenOnboarding }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../context/ToastContext", () => ({
  ToastProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useToastActions: () => ({ pushToast: mockPushToast }),
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({
    children,
    disabled,
    onClick,
  }: {
    children: ReactNode;
    disabled?: boolean;
    onClick?: () => void;
  }) => <button disabled={disabled} onClick={onClick}>{children}</button>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function act(callback: () => void) {
  flushSync(callback);
}

async function flushReact() {
  await Promise.resolve();
  await new Promise((resolve) => window.setTimeout(resolve, 0));
}

const CLOUD_HEALTH = {
  status: "ok" as const,
  features: { companyCreation: { mode: "external" } },
  cloud: {
    managed: true as const,
    managedBy: "paperclip-cloud" as const,
    stackSlug: "acme-labs",
    cloudBaseUrl: "https://cloud.example.test",
  },
};

describe("Companies page", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    mockCompaniesApi.stats.mockResolvedValue({});
    mockCompanyStatus.value = "active";
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  async function renderPage({ cloud, status }: { cloud?: boolean; status?: "active" | "archived" } = {}) {
    if (status) mockCompanyStatus.value = status;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    if (cloud) queryClient.setQueryData(queryKeys.health, CLOUD_HEALTH);
    const root = createRoot(container);
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <Companies />
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    await flushReact();
    return root;
  }

  it("offers the company wizard when self-hosted", async () => {
    const root = await renderPage();

    expect(container.textContent).toContain("New Organization");

    act(() => {
      root.unmount();
    });
  });

  it("hides the company wizard on a cloud-managed instance", async () => {
    const root = await renderPage({ cloud: true });

    // Cloud stacks hold exactly one company and POST /companies is a 403 floor,
    // so the entry point must not be offered at all.
    expect(container.textContent).not.toContain("New Organization");
    expect(container.textContent).toContain("Acme Labs");
    expect(mockOpenOnboarding).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
  });

  it("lets Space activate the cleanup checkbox without selecting the organization", async () => {
    const root = await renderPage({ status: "archived" });
    try {
      const deleteButton = [...container.querySelectorAll("button")].find((button) =>
        button.textContent?.trim() === "Delete Organization",
      );
      act(() => deleteButton!.click());
      const checkbox = container.querySelector<HTMLButtonElement>('[role="checkbox"]')!;
      checkbox.focus();
      const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
      act(() => {
        // jsdom does not synthesize a button click from Space.
        if (checkbox.dispatchEvent(space)) checkbox.click();
      });
      expect(checkbox.getAttribute("aria-checked")).toBe("true");
      expect(mockSetSelectedCompanyId).not.toHaveBeenCalled();

      const card = checkbox.closest('[role="button"]')!;
      act(() => card.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })));
      expect(mockSetSelectedCompanyId).toHaveBeenCalledWith("company-1");
    } finally {
      act(() => root.unmount());
    }
  });

  it("shows the server's deletion error and keeps confirmation available", async () => {
    mockCompaniesApi.remove.mockRejectedValue(new Error("Wait for company runs to finish before deleting managed files"));
    const root = await renderPage({ status: "archived" });
    const deleteButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.trim() === "Delete Organization",
    );
    expect(deleteButton).toBeDefined();
    act(() => deleteButton?.click());
    await flushReact();
    const confirmButton = [...container.querySelectorAll("button")].findLast((button) =>
      button.textContent?.trim() === "Delete",
    );
    expect(confirmButton).toBeDefined();
    act(() => confirmButton?.click());
    await flushReact();
    await flushReact();

    expect(mockPushToast).toHaveBeenCalledWith({
      tone: "error",
      title: "Could not delete organization",
      body: "Wait for company runs to finish before deleting managed files",
    });
    expect(container.textContent).toContain("Delete this organization and all its data?");
    act(() => root.unmount());
  });

  it("reports an unarchive failure", async () => {
    mockCompaniesApi.update.mockRejectedValue(new Error("Network unavailable"));
    const root = await renderPage({ status: "archived" });
    const unarchiveButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Unarchive"),
    );

    expect(unarchiveButton).toBeDefined();
    act(() => unarchiveButton?.click());
    await flushReact();
    await flushReact();

    expect(mockPushToast).toHaveBeenCalledWith({
      tone: "error",
      title: "Could not unarchive organization",
      body: "Network unavailable",
    });

    act(() => {
      root.unmount();
    });
  });
});
