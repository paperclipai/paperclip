// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { ThemeProvider } from "../context/ThemeContext";
import { MarkdownBody } from "./MarkdownBody";

const mockIssuesApi = vi.hoisted(() => ({ get: vi.fn(), summaries: vi.fn() }));

vi.mock("@/lib/router", async () => {
  const React = await import("react");
  return {
    Link: React.forwardRef<HTMLAnchorElement, { children: ReactNode; to: string }>(
      ({ children, to, ...props }, ref) => <a ref={ref} href={to} {...props}>{children}</a>,
    ),
    useLocation: () => ({ pathname: "/PAP/issues/PAP-1", search: "", hash: "", state: null }),
  };
});
vi.mock("../api/issues", () => ({ issuesApi: mockIssuesApi }));
vi.mock("../api/companies-query", () => ({ useAccountIdentity: () => ({ userId: "user-1" }) }));
vi.mock("../context/CompanyContext", () => ({
  useOptionalCompany: () => ({ companies: [{ id: "company-1", issuePrefix: "PAP" }, { id: "company-2", issuePrefix: "BBB" }], selectedCompanyId: "company-1" }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("loads the status of mentions that near the viewport in one batched request, without hover (#15547)", async () => {
  const observed = new Map<Element, IntersectionObserverCallback>();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(node: Element) { observed.set(node, this.callback); }
    disconnect() {}
  });
  mockIssuesApi.summaries.mockResolvedValue([{ id: "id-2", identifier: "PAP-2", title: "Child", status: "done" }]);

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ThemeProvider>
          <MarkdownBody>{"See PAP-2, PAP-3 and PAP-4, and [other](/BBB/issues/11111111-1111-4111-8111-111111111111)."}</MarkdownBody>
        </ThemeProvider>
      </QueryClientProvider>,
    );
  });
  expect(mockIssuesApi.summaries).not.toHaveBeenCalled();

  await act(async () => {
    for (const [link, callback] of observed) {
      if (link.textContent !== "PAP-4") callback([{ isIntersecting: true, target: link } as IntersectionObserverEntry], {} as IntersectionObserver);
    }
  });

  await vi.waitFor(() => expect(container.innerHTML).toContain("var(--status-task-icon-done)"));
  expect(mockIssuesApi.summaries).toHaveBeenCalledTimes(2);
  expect(mockIssuesApi.summaries).toHaveBeenCalledWith("company-1", ["pap-2", "pap-3"], expect.anything());
  expect(mockIssuesApi.summaries).toHaveBeenCalledWith("company-2", ["11111111-1111-4111-8111-111111111111"], expect.anything());
  expect(mockIssuesApi.get).not.toHaveBeenCalled();
  const mention = (identifier: string) => [...container.querySelectorAll("a, span")].find((node) => node.textContent === identifier || node.getAttribute("aria-label")?.includes(identifier));
  expect(mention("PAP-3")?.tagName).toBe("SPAN");
  expect(mention("PAP-4")?.getAttribute("data-mention-pending")).toBe("true");
  act(() => root.unmount());
});
