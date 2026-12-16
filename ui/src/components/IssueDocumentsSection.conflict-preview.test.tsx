// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DocumentRevision, Issue, IssueDocument } from "@paperclipai/shared";
import { expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { queryKeys } from "../lib/queryKeys";
import { IssueDocumentsSection, type IssueDocumentEditorSurfaces } from "./IssueDocumentsSection";
import { TaskDocumentEditorEntry } from "./task-side-panel/TaskDocumentPanel";

const api = vi.hoisted(() => ({
  listDocuments: vi.fn(),
  listDocumentRevisions: vi.fn(),
  getDocument: vi.fn(),
  upsertDocument: vi.fn(),
}));

vi.mock("../api/issues", () => ({ issuesApi: api }));
vi.mock("../api/auth", () => ({
  authApi: { getSession: async () => ({ user: { id: "user-1" } }) },
}));
vi.mock("@/lib/router", () => ({ useLocation: () => ({ hash: "" }) }));
vi.mock("./DocumentMarkdownBody", () => ({
  DocumentMarkdownBody: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./MarkdownEditor", () => ({
  MarkdownEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea aria-label="Document body" value={value} onChange={event => onChange(event.target.value)} />
  ),
}));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => children,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => children,
  DropdownMenuItem: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>{children}</button>
  ),
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => children,
  DropdownMenuRadioGroup: ({ children }: { children: ReactNode }) => children,
  DropdownMenuRadioItem: ({ children, onSelect, value }: { children: ReactNode; onSelect: () => void; value: string }) => (
    <button type="button" value={value} onClick={onSelect}>{children}</button>
  ),
  DropdownMenuSeparator: () => null,
}));

function createIssueDocument(overrides: Partial<IssueDocument> = {}): IssueDocument {
  return {
    id: "document-1",
    companyId: "company-1",
    issueId: "issue-1",
    key: "plan",
    title: "Plan",
    format: "markdown",
    body: "",
    latestRevisionId: "revision-4",
    latestRevisionNumber: 4,
    createdByAgentId: null,
    createdByUserId: "user-1",
    updatedByAgentId: null,
    updatedByUserId: "user-1",
    lockedAt: null,
    lockedByAgentId: null,
    lockedByUserId: null,
    createdAt: new Date("2026-03-31T12:00:00.000Z"),
    updatedAt: new Date("2026-03-31T12:05:00.000Z"),
    ...overrides,
  };
}

function createIssue(): Issue {
  return {
    id: "issue-1",
    identifier: "TEST-1",
    companyId: "company-1",
    projectId: null,
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    title: "Document editing",
    description: null,
    status: "in_progress",
    workMode: "standard",
    priority: "medium",
    reviewPolicy: null,
    assigneeAgentId: null,
    assigneeUserId: null,
    responsibleUserId: null,
    createdByAgentId: null,
    createdByUserId: "user-1",
    issueNumber: 1,
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    labels: [],
    labelIds: [],
    planDocument: null,
    documentSummaries: [],
    legacyPlanDocument: null,
    createdAt: new Date("2026-03-31T12:00:00.000Z"),
    updatedAt: new Date("2026-03-31T12:05:00.000Z"),
  };
}

it("keeps the fetched conflict revision until the document list has a newer revision", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const doc = createIssueDocument({ key: "report", title: "Report", body: "Original report" });
  api.listDocuments.mockResolvedValue([doc]);
  api.getDocument.mockResolvedValue({
    ...doc,
    body: "Agent update",
    latestRevisionId: "revision-5",
    latestRevisionNumber: 5,
  });
  api.upsertDocument.mockRejectedValue(new ApiError("Document changed", 409, null));

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const button = (label: string) => [...container.querySelectorAll("button")]
    .find(item => item.textContent?.trim() === label);
  const editor = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Document body"]')!;
  const typeBody = (body: string) => act(async () => {
    const input = editor();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, body);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <IssueDocumentsSection issue={createIssue()} canDeleteDocuments={false} generalDocumentsOnly />
      </QueryClientProvider>,
    ));
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(button("Edit document")).toBeDefined();
    });
    await act(async () => button("Edit document")!.click());
    await typeBody("My first edit");
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(button("Reload remote")).toBeDefined();
    }, { timeout: 3000 });
    expect(container.textContent).toContain("Remote revision 5");
    expect(container.textContent).toContain("Agent update");

    const latest = {
      ...doc,
      body: "Second agent update",
      latestRevisionId: "revision-6",
      latestRevisionNumber: 6,
    };
    await act(async () => client.setQueryData(queryKeys.issues.documents("issue-1"), [latest]));
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain("Remote revision 6");
    });
    await act(async () => button("Reload remote")!.click());
    expect(editor().value).toBe(latest.body);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    window.localStorage.clear();
    vi.unstubAllGlobals();
  }
});

it("projects one document editor without replacing its draft", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const report = createIssueDocument({ key: "report", title: "Report", body: "Original report" });
  const later = createIssueDocument({ id: "document-2", key: "follow-up", title: "Follow-up" });
  api.listDocuments.mockResolvedValue([report, later]);
  api.upsertDocument.mockReset().mockResolvedValue(report);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const picker = document.createElement("div");
  picker.dataset.documentTabPicker = "current-panel";
  const trigger = picker.appendChild(document.createElement("button"));
  const option = picker.appendChild(document.createElement("button"));
  const otherPicker = document.createElement("button");
  otherPicker.dataset.documentTabPicker = "other-panel";
  document.body.append(picker, otherPicker);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const issue = createIssue();
  let surfaces!: IssueDocumentEditorSurfaces;
  const locate = vi.fn();
  const render = (key?: string, task = issue, showLocate?: () => void) => act(async () => root.render(
    <QueryClientProvider client={client}>
      <IssueDocumentsSection issue={task} canDeleteDocuments={false} generalDocumentsOnly mobileTabPicker={key ? { scope: "current-panel", documentKey: key } : undefined} renderSurfaces={(next) => {
        surfaces = next;
        return key ? next.document(key) : next.list(showLocate);
      }} />
    </QueryClientProvider>,
  ));
  try {
    await render();
    await vi.waitFor(() => expect(container.querySelector("#document-report")).not.toBeNull());
    expect(surfaces.beginPanelEdit({ ...report, latestRevisionId: "older", latestRevisionNumber: report.latestRevisionNumber - 1 })).toBe(false);
    expect(surfaces.beginPanelEdit({ ...report, lockedAt: new Date() })).toBe(false);
    expect(surfaces.beginPanelEdit({ ...report, companyId: "different" })).toBe(false);
    await act(async () => {
      expect(surfaces.beginPanelEdit(report)).toBe(true);
      expect(surfaces.beginPanelEdit(later)).toBe(false);
      expect(surfaces.beginPanelEdit(report)).toBe(true);
    });
    const input = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Document body"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Local report draft");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(surfaces.beginPanelEdit(later)).toBe(false);
    expect(surfaces.beginPanelEdit(report)).toBe(true);
    await render(undefined, issue, locate);
    expect(surfaces.panelEditingDocument?.id).toBe(report.id);
    expect(container.querySelector('textarea[aria-label="Document body"]')).toBeNull();
    const locateButton = [...container.querySelectorAll("button")].find(button => button.textContent === "Locate editor");
    expect(locateButton).toBeDefined();
    await act(async () => locateButton!.click());
    expect(locate).toHaveBeenCalledOnce();
    await render("report");
    expect(container.querySelector("#document-follow-up")).toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Document body"]')?.value).toBe("Local report draft");
    expect(api.upsertDocument).not.toHaveBeenCalled();
    const projectedEditor = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Document body"]')!;
    await act(async () => {
      projectedEditor.focus();
      trigger.focus();
      option.focus();
    });
    expect(api.upsertDocument).not.toHaveBeenCalled();
    expect(projectedEditor.value).toBe("Local report draft");
    await act(async () => {
      projectedEditor.focus();
      otherPicker.focus();
    });
    expect(api.upsertDocument).toHaveBeenCalledOnce();
    const nextIssue = { ...issue, id: "issue-2" };
    const nextReport = { ...report, id: "next-document", issueId: nextIssue.id };
    api.listDocuments.mockResolvedValue([nextReport]);
    await render(undefined, nextIssue);
    await vi.waitFor(() => expect(container.querySelector("#document-report")).not.toBeNull());
    expect(surfaces.editingKey).toBeNull();
    await act(async () => { expect(surfaces.beginPanelEdit(nextReport)).toBe(true); });
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Document body"]')?.value).toBe("Original report");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    picker.remove();
    otherPicker.remove();
    window.localStorage.clear();
    vi.unstubAllGlobals();
  }
});

it("keeps the opened document when an older list request finishes later", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const report = createIssueDocument({ key: "report", title: "Report", body: "Original report" });
  const fresh = { ...report, body: "Fresh report", latestRevisionId: "revision-5", latestRevisionNumber: 5 };
  api.listDocuments.mockReset().mockResolvedValue([report]);
  api.upsertDocument.mockReset().mockResolvedValue(fresh);
  const container = document.body.appendChild(document.createElement("div"));
  const other = document.body.appendChild(document.createElement("button"));
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let surfaces!: IssueDocumentEditorSurfaces;
  const render = (key?: string) => act(async () => root.render(
    <QueryClientProvider client={client}>
      <IssueDocumentsSection issue={createIssue()} canDeleteDocuments={false} generalDocumentsOnly renderSurfaces={(next) => {
        surfaces = next;
        return key ? next.document(key) : next.list();
      }} />
    </QueryClientProvider>,
  ));
  try {
    await render();
    await vi.waitFor(() => expect(container.querySelector("#document-report")).not.toBeNull());
    let finishOlderList!: (documents: IssueDocument[]) => void;
    api.listDocuments.mockImplementationOnce(() => new Promise<IssueDocument[]>((resolve) => { finishOlderList = resolve; }));
    await act(async () => { void client.refetchQueries({ queryKey: queryKeys.issues.documents("issue-1") }); });
    expect(api.listDocuments).toHaveBeenCalledTimes(2);
    await act(async () => { expect(surfaces.beginPanelEdit(fresh)).toBe(true); });
    await act(async () => { finishOlderList([report]); });
    await render("report");
    const editor = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Document body"]')!;
    expect(editor.value).toBe("Fresh report");
    expect(client.getQueryData<IssueDocument[]>(queryKeys.issues.documents("issue-1"))?.[0]?.body).toBe("Fresh report");
    await act(async () => {
      editor.focus();
      other.focus();
    });
    expect(api.upsertDocument).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    other.remove();
    window.localStorage.clear();
    vi.unstubAllGlobals();
  }
});

it("unfolds a folded document when its editor is located", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const report = createIssueDocument({ key: "report", title: "Report", body: "Original report" });
  api.listDocuments.mockReset().mockResolvedValue([report]);
  api.upsertDocument.mockReset().mockResolvedValue(report);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const locate = vi.fn();
  let surfaces!: IssueDocumentEditorSurfaces;
  const render = (key?: string) => act(async () => root.render(
    <QueryClientProvider client={client}>
      <IssueDocumentsSection issue={createIssue()} canDeleteDocuments={false} generalDocumentsOnly renderSurfaces={(next) => {
        surfaces = next;
        return key ? next.document(key) : next.list(locate);
      }} />
    </QueryClientProvider>,
  ));
  const button = (label: string) => [...container.querySelectorAll("button")]
    .find(item => item.textContent?.trim() === label || item.getAttribute("aria-label") === label);
  try {
    await render();
    await vi.waitFor(() => expect(container.querySelector("#document-report")).not.toBeNull());
    await act(async () => { expect(surfaces.beginPanelEdit(report)).toBe(true); });
    await render();
    await act(async () => button("Collapse report document")!.click());
    expect(button("Expand report document")).toBeDefined();
    await act(async () => button("Locate editor")!.click());
    expect(locate).toHaveBeenCalledOnce();
    await render("report");
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Document body"]')?.value).toBe("Original report");
    expect(api.upsertDocument).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    window.localStorage.clear();
    vi.unstubAllGlobals();
  }
});

it.each(["rich text", "raw source"])("focuses the located %s editor and stops on leaving the tab", async (editorKind) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const other = document.body.appendChild(document.createElement("button"));
  const root = createRoot(container);
  const onLocated = vi.fn();
  const render = (editing: boolean, ready: boolean) => act(async () => {
    const surfaces: IssueDocumentEditorSurfaces = {
      list: () => null,
      panelEditingDocument: undefined,
      document: () => <div>{ready && (editorKind === "rich text"
        ? <div contentEditable suppressContentEditableWarning />
        : <textarea aria-label="Raw document source" />)}</div>,
      editingKey: editing ? "report" : null,
      loaded: true,
      beginPanelEdit: () => false,
    };
    root.render(<TaskDocumentEditorEntry companyId="company-1" issueId="issue-1" documentKey="report"
      surfaces={surfaces} reader={null} onLocated={onLocated} />);
  });
  try {
    await render(true, false);
    other.focus();
    expect(onLocated).not.toHaveBeenCalled();
    await render(true, true);
    expect(document.activeElement).toBe(container.querySelector('[contenteditable="true"], textarea'));
    expect(onLocated).toHaveBeenCalledOnce();
    await render(false, false);
    other.focus();
    await render(false, true);
    expect(document.activeElement).toBe(other);
    expect(onLocated).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    other.remove();
    vi.unstubAllGlobals();
  }
});


it("opens the latest editor from an Artifacts revision preview without exposing document creation in the tab", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.upsertDocument.mockReset();
  const report = createIssueDocument({ key: "report", title: "Report", body: "Current report" });
  const history: DocumentRevision = {
    id: "revision-3", companyId: report.companyId, documentId: report.id, issueId: report.issueId,
    key: report.key, revisionNumber: 3, title: "Report", format: "markdown", body: "Historical report",
    changeSummary: null, createdByAgentId: null, createdByUserId: "user-1", createdAt: report.createdAt,
  };
  api.listDocuments.mockResolvedValue([report]);
  api.listDocumentRevisions.mockResolvedValue([history]);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.issues.documentRevisions("issue-1", report.key), [history]);
  let surfaces!: IssueDocumentEditorSurfaces;
  const render = (documentTab: boolean) => act(async () => root.render(
    <QueryClientProvider client={client}>
      <IssueDocumentsSection issue={createIssue()} canDeleteDocuments={false} generalDocumentsOnly renderSurfaces={(next) => {
        surfaces = next;
        return documentTab ? next.document(report.key) : next.list();
      }} />
    </QueryClientProvider>,
  ));
  try {
    await render(false);
    const olderRevision = await vi.waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>('button[value="revision-3"]');
      expect(button).not.toBeNull();
      return button!;
    });
    expect(container.textContent).toContain("New document");
    await act(async () => olderRevision.click());
    expect(container.textContent).toContain("Historical report");
    expect(surfaces.editingKey).toBeNull();

    await act(async () => { expect(surfaces.beginPanelEdit(report)).toBe(true); });
    await render(true);
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Document body"]')?.value).toBe(report.body);
    expect(container.textContent).not.toContain("New document");
    expect(api.upsertDocument).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
