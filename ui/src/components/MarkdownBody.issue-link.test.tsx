// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { ThemeProvider } from "../context/ThemeContext";
import { MarkdownBody } from "./MarkdownBody";

const mockIssuesApi = vi.hoisted(() => ({ get: vi.fn() }));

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

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("fetches an issue mention's status once it nears the viewport, without hover (#15547)", async () => {
  const observed = new Map<Element, IntersectionObserverCallback>();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(node: Element) { observed.set(node, this.callback); }
    disconnect() {}
  });
  mockIssuesApi.get.mockResolvedValue({ id: "PAP-2", identifier: "PAP-2", title: "Child", status: "done" });

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ThemeProvider>
          <MarkdownBody>{"See PAP-2 and PAP-3."}</MarkdownBody>
        </ThemeProvider>
      </QueryClientProvider>,
    );
  });
  expect(mockIssuesApi.get).not.toHaveBeenCalled();

  const [link, callback] = [...observed].find(([node]) => node.textContent === "PAP-2")!;
  await act(async () => {
    callback([{ isIntersecting: true, target: link } as IntersectionObserverEntry], {} as IntersectionObserver);
  });

  expect(mockIssuesApi.get).toHaveBeenCalledTimes(1);
  expect(mockIssuesApi.get).toHaveBeenCalledWith("PAP-2", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  await vi.waitFor(() => expect(container.innerHTML).toContain("var(--status-task-icon-done)"));
  act(() => root.unmount());
});
