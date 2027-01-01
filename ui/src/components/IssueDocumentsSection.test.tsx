// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue, IssueDocument } from "@paperclipai/shared";
import { expect, it, vi } from "vitest";
import { moveOlderTabDraft } from "./task-side-panel/useDocumentTabEditor";
import { ApiError } from "../api/client";
import { IssueDocumentsSection } from "./IssueDocumentsSection";

const api = vi.hoisted(() => ({
  listDocuments: vi.fn(),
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
vi.mock("./IssueDocumentEditor", () => ({
  IssueDocumentEditor: ({ value, onChange, chrome }: { value: string; onChange: (value: string) => void; chrome: { status: ReactNode } }) => (
    <>
      {chrome.status}
      <textarea aria-label="Document body" value={value} onChange={event => onChange(event.target.value)} />
    </>
  ),
}));
vi.mock("./document-editor/LazyDocumentEditor", () => ({
  LazyDocumentEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea aria-label="New document body" value={value} onChange={event => onChange(event.target.value)} />
  ),
}));
vi.mock("./IssueDocumentAnnotations", () => ({
  IssueDocumentAnnotations: ({ children }: { children: ReactNode }) => children,
  DocumentAnnotationsCountChip: () => null,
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
  DropdownMenuRadioItem: ({ children }: { children: ReactNode }) => children,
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

async function openSection(documents: IssueDocument[]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.listDocuments.mockResolvedValue(documents);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <IssueDocumentsSection issue={createIssue()} canDeleteDocuments={false} generalDocumentsOnly />
    </QueryClientProvider>,
  ));
  const findButton = (label: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent?.trim().startsWith(label));
  const until = (check: () => void) => vi.waitFor(async () => {
    await act(async () => {});
    check();
  }, { timeout: 5_000 });
  return {
    container,
    until,
    click: async (label: string) => {
      await until(() => expect(findButton(label)).toBeDefined());
      await act(async () => findButton(label)!.click());
    },
    field: (selector: string) => container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector),
    type: (selector: string, text: string) => act(async () => {
      const input = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }),
    close: async () => {
      await act(async () => root.unmount());
      client.clear();
      container.remove();
      window.localStorage.clear();
      vi.unstubAllGlobals();
      vi.clearAllMocks();
    },
  };
}

const BODY = 'textarea[aria-label="Document body"]';
const NEW_BODY = 'textarea[aria-label="New document body"]';
const OLDER_KEY = "paperclip:document-draft:v2:user-1:issue-1:report";

it("edits a document in place, keeps both people's changes and closes with everything saved", async () => {
  const doc = createIssueDocument({ key: "report", title: "Report", body: "First line\n\nLast line" });
  const changed = { ...doc, body: "First line\n\nLast line\n\nAgent update", latestRevisionId: "revision-5", latestRevisionNumber: 5 };
  const section = await openSection([doc]);
  try {
    api.getDocument.mockResolvedValue(changed);
    api.upsertDocument
      .mockRejectedValueOnce(new ApiError("Document changed", 409, null))
      .mockImplementation(async (_issueId: string, _key: string, { body }: { body: string }) => {
        const saved = { ...changed, body, latestRevisionId: "revision-6", latestRevisionNumber: 6 };
        api.listDocuments.mockResolvedValue([saved]);
        return saved;
      });
    await section.click("Edit document");
    await section.type(BODY, "My first line\n\nLast line");
    await section.click("Done");
    await section.until(() => expect(section.field(BODY)).toBeNull());
    expect(api.upsertDocument).toHaveBeenLastCalledWith("issue-1", "report", expect.objectContaining({
      title: "Report",
      body: "My first line\n\nLast line\n\nAgent update",
      baseRevisionId: "revision-5",
    }));
    expect(section.container.textContent).toContain("Agent update");
  } finally {
    await section.close();
  }
});

it("does not replace an existing document when a new one gets the same key", async () => {
  const doc = createIssueDocument({ key: "report", title: "Report", body: "Their report" });
  const section = await openSection([]);
  try {
    api.getDocument.mockResolvedValue(doc);
    api.upsertDocument.mockRejectedValueOnce(new ApiError("Document changed", 409, null));
    await section.click("New document");
    await section.type('input[placeholder="Document key"]', "report");
    await section.type(NEW_BODY, "My report");
    await section.click("Create document");
    await section.until(() => expect(section.container.textContent).toContain("A document with this key already exists"));
    expect(section.field(NEW_BODY)!.value).toBe("My report");

    api.upsertDocument.mockImplementation(async (_issueId: string, key: string, { body }: { body: string }) => ({ ...doc, id: "document-2", key, body, latestRevisionNumber: 1 }));
    await section.type('input[placeholder="Document key"]', "my-report");
    await section.click("Create document");
    await section.until(() => expect(section.field(NEW_BODY)).toBeNull());
    expect(api.upsertDocument).toHaveBeenLastCalledWith("issue-1", "my-report", expect.objectContaining({ body: "My report", baseRevisionId: null }));
  } finally {
    await section.close();
  }
});

it.each([
  ["saves a title typed while the document is created", true],
  ["says so when a title typed while the document is created cannot be saved", false],
])("%s", async (_name, isSaved) => {
  const section = await openSection([]);
  const titleField = 'input[placeholder="Optional title"]';
  try {
    let create = () => {};
    api.upsertDocument.mockImplementationOnce((_issueId: string, key: string, { title, body }: { title: string; body: string }) =>
      new Promise((resolve) => { create = () => resolve(createIssueDocument({ key, title, body, latestRevisionId: "revision-1" })); }));
    if (isSaved) api.upsertDocument.mockImplementationOnce(async (_issueId: string, key: string, { title, body }: { title: string; body: string }) => createIssueDocument({ key, title, body }));
    else api.upsertDocument.mockRejectedValueOnce(new ApiError("Document changed", 409, null));
    await section.click("New document");
    await section.type('input[placeholder="Document key"]', "first");
    await section.type(titleField, "Early");
    await section.type(NEW_BODY, "First text");
    await section.click("Create document");
    await section.type(titleField, "Later title");
    await act(async () => create());
    await section.until(() => expect(section.field(NEW_BODY)).toBeNull());
    expect(api.upsertDocument).toHaveBeenLastCalledWith("issue-1", "first", expect.objectContaining({
      title: "Later title", body: "First text", baseRevisionId: "revision-1",
    }));
    const warning = "its new title could not be saved";
    if (isSaved) expect(section.container.textContent).not.toContain(warning);
    else expect(section.container.textContent).toContain(warning);
  } finally {
    await section.close();
  }
});

it("keeps the editor open until a new title is saved", async () => {
  const doc = createIssueDocument({ key: "report", title: "Report", body: "Text" });
  const section = await openSection([doc]);
  try {
    api.upsertDocument
      .mockRejectedValueOnce(new ApiError("Title refused", 400, null))
      .mockImplementation(async (_issueId: string, _key: string, { title }: { title: string }) => {
        const saved = { ...doc, title };
        api.listDocuments.mockResolvedValue([saved]);
        return saved;
      });
    await section.click("Edit document");
    await section.type('input[aria-label="Document title"]', "Final report");
    await section.click("Done");
    await section.until(() => expect(section.container.querySelector('[data-testid="document-edit-error-banner"]')).not.toBeNull());
    expect(section.field(BODY)).not.toBeNull();
    await section.click("Retry");
    await section.until(() => expect(api.upsertDocument).toHaveBeenCalledTimes(2));
    expect(api.upsertDocument).toHaveBeenLastCalledWith("issue-1", "report", expect.objectContaining({ title: "Final report", body: "Text" }));
    await section.click("Done");
    await section.until(() => expect(section.field(BODY)).toBeNull());
    expect(api.upsertDocument).toHaveBeenCalledTimes(2);
  } finally {
    await section.close();
  }
});

it("keeps the next new document when an older one is created", async () => {
  const section = await openSection([]);
  try {
    let create = () => {};
    api.upsertDocument.mockImplementationOnce((_issueId: string, key: string, { body }: { body: string }) =>
      new Promise((resolve) => { create = () => resolve(createIssueDocument({ key, body })); }));
    await section.click("New document");
    await section.type('input[placeholder="Document key"]', "first");
    await section.type(NEW_BODY, "First text");
    await section.click("Create document");
    await section.type('input[placeholder="Document key"]', "second");
    await section.type(NEW_BODY, "Second text");
    await act(async () => create());
    await section.until(() => expect(api.listDocuments.mock.calls.length).toBeGreaterThan(1));
    expect(section.field(NEW_BODY)!.value).toBe("Second text");
    expect(Object.values(window.localStorage).join()).toContain("Second text");
  } finally {
    await section.close();
  }
});

it("opens unsaved text that an older version of the page stored", async () => {
  const doc = createIssueDocument({ key: "report", title: "Report", body: "Saved text" });
  api.upsertDocument.mockImplementation(async (_issueId: string, _key: string, { body }: { body: string }) => ({ ...doc, body, latestRevisionId: "revision-5", latestRevisionNumber: 5 }));
  window.localStorage.setItem(OLDER_KEY, JSON.stringify({
    key: "report", title: "Report", body: "Unsaved text", baseRevisionId: doc.latestRevisionId, isNew: false,
  }));
  const section = await openSection([doc]);
  try {
    await section.until(() => expect(section.field(BODY)?.value).toBe("Unsaved text"));
    expect(window.localStorage.getItem(OLDER_KEY)).toBeNull();
  } finally {
    await section.close();
  }
});

it("recovers text of the older side panel only where the browser has one local person", () => {
  const olderKey = "paperclip:doc-tab-draft:issue-1:report";
  const stored = JSON.stringify({ body: "Unsaved text", baseRevisionId: null });
  window.localStorage.setItem(olderKey, stored);
  moveOlderTabDraft("user-1", "issue-1", "report");
  expect(window.localStorage.getItem(olderKey)).toBe(stored);
  moveOlderTabDraft("local-board", "issue-1", "report");
  expect(window.localStorage.getItem(olderKey)).toBeNull();
  expect(JSON.parse(window.localStorage.getItem("paperclip:doc-tab-draft:v2:local-board:issue-1:report")!)).toMatchObject({ body: "Unsaved text" });
});
