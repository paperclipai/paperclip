// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ExactDocumentRevision, IssueDocument } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { TaskDocumentPanel } from "./TaskDocumentPanel";

const getDocument = vi.hoisted(() => vi.fn());
const getDocumentRevision = vi.hoisted(() => vi.fn());

vi.mock("@/api/issues", () => ({ issuesApi: { getDocument, getDocumentRevision } }));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/task", search: "", hash: "", state: null }),
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/components/IssueDocumentAnnotations", () => ({
  DocumentAnnotationsCountChip: () => <span data-testid="annotations-chip">0 comments</span>,
  IssueDocumentAnnotations: ({ historicalPreview, children }: { historicalPreview: boolean; children: ReactNode }) => (
    <div data-testid="annotations" data-historical={String(historicalPreview)}>{children}</div>
  ),
}));
vi.mock("@/components/DocumentMarkdownBody", () => ({
  DocumentMarkdownBody: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const current = {
  id: "doc-1", issueId: "task", companyId: "company", key: "plan", title: "Plan", format: "markdown", body: "Current body",
  latestRevisionId: "rev-2", latestRevisionNumber: 2, updatedAt: "2026-12-17T20:00:00.000Z",
} as unknown as IssueDocument;
const older = {
  id: "rev-1", documentId: "doc-1", issueId: "task", companyId: "company", key: "plan", revisionNumber: 1, title: "Plan",
  format: "markdown", body: "Older body", createdAt: "2026-12-16T20:00:00.000Z", latestRevisionId: "rev-2",
} as unknown as ExactDocumentRevision;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

async function render(revisionId?: string) {
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <TaskDocumentPanel companyId="company" issueId="task" documentKey="plan" revisionId={revisionId} />
    </QueryClientProvider>,
  ));
  for (let attempt = 0; attempt < 20 && !container.querySelector("article"); attempt += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  if (!container.querySelector("article")) throw new Error(`Document did not render: ${container.textContent}`);
}

function historical() {
  return container.querySelector("[data-testid=annotations]")?.getAttribute("data-historical");
}

beforeEach(() => {
  getDocument.mockReset().mockResolvedValue(current);
  getDocumentRevision.mockReset().mockResolvedValue(older);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
});

it("keeps annotations on when the pinned revision is the current revision", async () => {
  await render("rev-2");
  expect(getDocumentRevision).not.toHaveBeenCalled();
  expect(historical()).toBe("false");
  expect(container.querySelector("[data-testid=annotations-chip]")).not.toBeNull();
  expect(container.textContent).not.toContain("Reviewed version");
  expect(container.textContent).toContain("Revision 2");
  expect(container.textContent).toContain("Current body");
});

it("shows an older pinned revision as a read-only reviewed version", async () => {
  await render("rev-1");
  expect(getDocumentRevision).toHaveBeenCalledExactlyOnceWith("task", "plan", "rev-1");
  expect(historical()).toBe("true");
  expect(container.querySelector("[data-testid=annotations-chip]")).toBeNull();
  expect(container.textContent).toContain("Reviewed version");
  expect(container.textContent).toContain("Revision 1");
  expect(container.textContent).toContain("Older body");
});

it("shows the current document with annotations when no revision is pinned", async () => {
  await render();
  expect(getDocumentRevision).not.toHaveBeenCalled();
  expect(historical()).toBe("false");
  expect(container.querySelector("[data-testid=annotations-chip]")).not.toBeNull();
  expect(container.textContent).toContain("Current body");
});

it("leaves the shared plan document cache untouched when the plan cache is already populated", async () => {
  const planKey = [...queryKeys.issues.documents("task"), "plan"];
  const cachedPlan = { ...current, body: "Cached plan body" } as IssueDocument;
  client.setQueryData(planKey, cachedPlan);
  await render();
  expect(container.textContent).toContain("Current body");
  expect(container.textContent).not.toContain("Document no longer available");
  expect(client.getQueryData(planKey)).toBe(cachedPlan);
  expect(client.getQueryCache().findAll({ queryKey: queryKeys.issues.documents("task") })).toHaveLength(2);
});
