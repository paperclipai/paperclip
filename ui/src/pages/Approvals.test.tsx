// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { Approvals } from "./Approvals";

const scope = vi.hoisted(() => ({ companyId: "company-a" }));
const noop = vi.hoisted(() => vi.fn());

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: scope.companyId }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: noop }),
}));
vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ sidebarOpen: true, setSidebarOpen: noop, toggleSidebar: noop, isMobile: false }),
}));

const approval = (n: number) => ({
  id: `approval-${n}`, companyId: "company-a", type: "request_board_approval",
  status: "pending", payload: { title: `Approval ${n}` }, decisionNote: null,
  requestedByAgentId: null, createdAt: `2026-05-0${n}T00:00:00.000Z`,
  updatedAt: `2026-05-0${n}T00:00:00.000Z`,
});

it("shows a failed decision beside its card, focuses it, and clears it on retry", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const approvals = [approval(1), approval(2), approval(3)];
  const seen: string[] = [];
  let approveReply: (res: Response) => void = () => {};
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    seen.push(`${method} ${url}`);
    if (url.includes("/approvals/approval-3/approve")) {
      return new Promise<Response>((resolve) => { approveReply = resolve; });
    }
    if (method === "POST") {
      return Response.json({ error: "Only pending or revision requested approvals can be approved" }, { status: 422 });
    }
    if (url.includes("/api/auth/get-session")) {
      return Response.json({ user: { id: "user-a" } });
    }
    if (url.includes("/companies/company-a/approvals")) {
      return Response.json(approvals);
    }
    return Response.json([]);
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/approvals/pending"]}>
            <Approvals />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Approval 3"));
    const card = (title: string) => {
      const heading = [...container.querySelectorAll("h3")].find((el) => el.textContent === title)!;
      let el = heading.parentElement;
      while (el && !el.textContent?.includes("Approve")) el = el.parentElement;
      return el!;
    };
    const cardButton = (card: HTMLElement, label: string) =>
      [...card.querySelectorAll("button")].find((el) => el.textContent === label)!;

    await act(async () => cardButton(card("Approval 3"), "Reject").click());
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());

    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("Only pending or revision requested approvals can be approved");
    expect(card("Approval 3").contains(alert)).toBe(true);
    expect(card("Approval 1").contains(alert)).toBe(false);
    expect(document.activeElement).toBe(alert);

    await act(async () => cardButton(card("Approval 3"), "Approve").click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(seen.some((entry) => entry.startsWith("POST /api/approvals/approval-3/approve"))).toBe(true);
  } finally {
    approveReply(Response.json(approval(3)));
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
