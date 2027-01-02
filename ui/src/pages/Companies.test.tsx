// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { companyLifecycleAccess, useCompanyLifecycleAccess } from "@/hooks/useCompanyLifecycleAccess";
import { Companies } from "./Companies";

const getCurrentBoardAccess = vi.hoisted(() => vi.fn());
const remove = vi.hoisted(() => vi.fn());
const company = vi.hoisted(() => ({
  id: "company-1", name: "Acme", description: null, status: "archived", issuePrefix: "ACM",
  budgetMonthlyCents: 0, spentMonthlyCents: 0, createdAt: new Date("2026-01-01T00:00:00Z"),
}));

vi.mock("@/api/access", () => ({ accessApi: { getCurrentBoardAccess } }));
vi.mock("../api/companies", () => ({ companiesApi: { stats: async () => ({}), update: vi.fn(), remove } }));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ companies: [company], selectedCompanyId: null, setSelectedCompanyId: vi.fn(), loading: false, error: null, retryCompanies: vi.fn() }),
}));
vi.mock("../context/DialogContext", () => ({ useDialogActions: () => ({ openOnboarding: vi.fn() }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("../hooks/useDeploymentHealth", () => ({ useDeploymentHealth: () => null }));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) =>
    <button type="button" onClick={onClick}>{children}</button>,
  DropdownMenuSeparator: () => <hr />,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function access(membershipRole: string | null, overrides: Record<string, unknown> = {}) {
  return {
    source: "session", isInstanceAdmin: false, companyIds: ["company-1"],
    memberships: [{ companyId: "company-1", membershipRole, status: "active" }], ...overrides,
  } as never;
}

describe("Companies lifecycle actions", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    remove.mockReset();
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function settle() {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  }
  async function render(role: string) {
    getCurrentBoardAccess.mockResolvedValue(access(role));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    act(() => root.render(<QueryClientProvider client={client}><Companies /></QueryClientProvider>));
    await settle();
  }
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);

  it.each([["owner", true, true], ["admin", true, false], ["member", false, false]])(
    "%s sees unarchive=%s and delete=%s", async (role, unarchive, del) => {
      await render(role);
      expect(Boolean(button("Rename"))).toBe(true);
      expect(Boolean(button("Unarchive"))).toBe(unarchive);
      expect(Boolean(button("Delete Organization"))).toBe(del);
    });

  it("shows the server's reason when deletion is refused", async () => {
    remove.mockRejectedValue(new ApiError("Only an organization owner can delete this organization.", 403,
      { error: "Only an organization owner can delete this organization." }));
    await render("owner");
    act(() => button("Delete Organization")!.click());
    act(() => button("Delete")!.click());
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Only an organization owner can delete this organization.");
  });

  it("allows the local board and instance admins, and nobody before access is known", () => {
    const all = { canArchive: true, canDelete: true };
    expect(companyLifecycleAccess(access(null, { source: "local_implicit", memberships: [] }))("company-1")).toEqual(all);
    expect(companyLifecycleAccess(access("member", { isInstanceAdmin: true }))("company-1")).toEqual(all);
    expect(companyLifecycleAccess(undefined)("company-1")).toEqual({ canArchive: false, canDelete: false });
  });

  it("indexes hundreds of memberships once, across every lookup and unchanged rerender", async () => {
    const size = 500;
    let reads = 0;
    // One index build reads each membership's company once. A scan per lookup would read far more.
    const memberships = Array.from({ length: size }, (_, index) => ({
      get companyId() {
        if (++reads > size) throw new Error("The membership index was rebuilt or scanned per company");
        return `company-${index}`;
      },
      membershipRole: index % 2 ? "owner" : "member", status: "active",
    }));
    const data = access(null, { memberships });
    getCurrentBoardAccess.mockResolvedValue(data);
    // Structural sharing copies query data, which would read the counter outside the hook.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, structuralSharing: false } } });
    let deletable = 0;
    function Probe() {
      const { accessFor } = useCompanyLifecycleAccess();
      deletable = Array.from({ length: size }, (_, index) => accessFor(`company-${index}`)).filter((item) => item.canDelete).length;
      return null;
    }
    const draw = () => act(() => root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>));
    draw();
    await settle();
    draw();
    draw();
    expect(deletable).toBe(size / 2);
    expect(reads).toBe(size);
  });
});
