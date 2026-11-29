// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IssueApprovalsProperty } from "./IssueApprovalsProperty";
import type { Approval } from "@paperclipai/shared";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const api = vi.hoisted(() => ({ listApprovals: vi.fn() }));
vi.mock("../../api/issues", () => ({ issuesApi: api }));
vi.mock("@/lib/router", () => ({ Link: ({ to, children, ...props }: { to: string; children: ReactNode }) => <a href={to} {...props}>{children}</a> }));
function record(id: string, status: Approval["status"] = "approved", companyId = "company-1") {
  return { id, companyId, status, type: "request_board_approval", payload: { title: `Review ${id}` }, createdAt: "2026-11-01T00:00:00Z" };
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean(); vi.resetAllMocks(); });
async function mount(issueId = "issue-1") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = async (id: string) => { await act(async () => root.render(<QueryClientProvider client={client}><IssueApprovalsProperty issueId={id} companyId="company-1" companyPrefix="DEMO" /></QueryClientProvider>)); };
  cleanups.push(async () => { await act(async () => { root.unmount(); client.clear(); }); });
  await render(issueId);
  return { host, render };
}
async function settled(assertion: () => void) {
  await vi.waitFor(async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); assertion(); });
}
describe("IssueApprovalsProperty", () => {
  it("shows pending requests first, excludes other companies, and expands a bounded preview", async () => {
    api.listApprovals.mockResolvedValue([record("old-1"), record("old-2"), record("old-3"), record("old-4"), record("old-5"), record("pending", "pending"), record("private", "pending", "another-company")]);
    const { host } = await mount();
    await settled(() => expect(host.querySelectorAll("a")).toHaveLength(5));
    expect(host.querySelector("a")?.textContent).toContain("Review pending");
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/DEMO/approvals/pending");
    expect(host.textContent).not.toContain("Review private");
    expect(host.textContent).toContain("Show 1 more approval");
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelectorAll("a")).toHaveLength(6);
    expect(host.textContent).toContain("Show fewer approvals");
  });
  it("shows None only after an empty linked-approval read succeeds", async () => {
    api.listApprovals.mockResolvedValue([]);
    const { host } = await mount();
    await settled(() => expect(host.textContent).toContain("None"));
    expect(host.querySelectorAll("a")).toHaveLength(0);
  });
  it("explains a failed list read and lets the reader retry", async () => {
    api.listApprovals.mockRejectedValue(new Error("offline"));
    const { host } = await mount();
    await settled(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
    expect(host.textContent).not.toContain("None");
    api.listApprovals.mockResolvedValue([record("recovered")]);
    await act(async () => host.querySelector("button")!.click());
    await settled(() => expect(host.textContent).toContain("Review recovered"));
  });
  it("does not show the previous task's approvals after navigation", async () => {
    let resolveOld!: (value: unknown) => void;
    const old = new Promise((resolve) => { resolveOld = resolve; });
    api.listApprovals.mockImplementation((id: string) => id === "issue-1" ? old : Promise.resolve([record("current")]));
    const { host, render } = await mount();
    expect(host.textContent).toContain("Loading approvals");
    expect(host.textContent).not.toContain("None");
    await render("issue-2");
    await settled(() => expect(host.textContent).toContain("Review current"));
    await act(async () => resolveOld([record("previous")]));
    expect(host.textContent).not.toContain("Review previous");
  });
});
