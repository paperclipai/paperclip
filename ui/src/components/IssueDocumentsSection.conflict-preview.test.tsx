// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue, IssueDocument } from "@paperclipai/shared";
import { expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { queryKeys } from "../lib/queryKeys";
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

const notes = createIssueDocument({ key: "notes", title: "Notes", body: "Original" });
const other = createIssueDocument({
  id: "document-2", key: "other", title: "Other", body: "Other original", latestRevisionId: "other-revision",
});
const storedNotes = () => JSON.parse(localStorage.getItem("paperclip:document-draft:v2:user-1:issue-1:notes") ?? "null");
const waitForRender = (assertion: () => void) => vi.waitFor(async () => {
  await act(async () => {});
  assertion();
}, { timeout: 2500 });

async function withDocumentEditor(run: (fixture: {
  container: HTMLDivElement;
  client: QueryClient;
  open: (key: string) => Promise<void>;
  action: (label: string) => HTMLButtonElement;
  clickAction: (label: string) => Promise<void>;
  editor: (key?: string) => HTMLTextAreaElement | null;
  typeBody: (body: string) => Promise<void>;
}) => Promise<void>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  api.listDocuments.mockReset().mockResolvedValue([notes, other]);
  api.getDocument.mockReset();
  api.upsertDocument.mockReset();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const editor = (key?: string) => container.querySelector<HTMLTextAreaElement>(
    `${key ? `#document-${key} ` : ""}textarea[aria-label="Document body"]`,
  );
  const action = (label: string) => {
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Document editing actions"] button'))
      .find(item => (item.getAttribute("aria-label") ?? item.textContent?.trim()) === label);
    expect(button).toBeDefined();
    return button!;
  };
  const clickAction = async (label: string) => {
    expect(action(label).disabled).toBe(false);
    await act(async () => { action(label).click(); });
  };
  const open = async (key: string) => {
    const edit = () => Array.from(container.querySelectorAll<HTMLButtonElement>(`#document-${key} button`))
      .find(item => item.textContent?.trim() === "Edit document");
    await waitForRender(() => expect(edit()).toBeDefined());
    await act(async () => { edit()!.click(); });
    expect(editor(key)).not.toBeNull();
  };
  const typeBody = async (body: string) => act(async () => {
    const input = editor()!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, body);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <IssueDocumentsSection issue={createIssue()} canDeleteDocuments={false} generalDocumentsOnly />
      </QueryClientProvider>,
    ));
    await open("notes");
    await run({ container, client, open, action, clickAction, editor, typeBody });
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
}

it("saves the latest draft against the revision confirmed by the in-flight autosave", async () => {
  await withDocumentEditor(async ({ typeBody, clickAction, action, editor }) => {
    const first = deferred<IssueDocument>();
    const second = deferred<IssueDocument>();
    api.upsertDocument.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await typeBody("First");
    await waitForRender(() => expect(api.upsertDocument).toHaveBeenCalledExactlyOnceWith(
      "issue-1", "notes", { title: "Notes", format: "markdown", body: "First", baseRevisionId: "revision-4" },
    ));
    await typeBody("Latest");
    await clickAction("Save");
    expect(action("Save").disabled).toBe(true);
    expect(api.upsertDocument).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve({ ...notes, body: "First", latestRevisionId: "revision-5" }));
    await waitForRender(() => expect(api.upsertDocument).toHaveBeenNthCalledWith(
      2, "issue-1", "notes", { title: "Notes", format: "markdown", body: "Latest", baseRevisionId: "revision-5" },
    ));
    expect(editor("notes")?.value).toBe("Latest");
    expect(action("Save").disabled).toBe(true);
    api.listDocuments.mockResolvedValue([{ ...notes, body: "Latest", latestRevisionId: "revision-6" }, other]);
    await act(async () => second.resolve({ ...notes, body: "Latest", latestRevisionId: "revision-6" }));
    await waitForRender(() => expect(action("Save").disabled).toBe(false));
    expect(api.upsertDocument).toHaveBeenCalledTimes(2);
    expect(editor("notes")?.value).toBe("Latest");
    expect(storedNotes()).toBeNull();
  });
});

it("keeps the draft on this device and cancels the queued Save after confirming preview", async () => {
  await withDocumentEditor(async ({ typeBody, clickAction, editor }) => {
    const first = deferred<IssueDocument>();
    api.upsertDocument.mockReturnValueOnce(first.promise);
    await typeBody("First");
    await waitForRender(() => expect(api.upsertDocument).toHaveBeenCalledExactlyOnceWith(
      "issue-1", "notes", { title: "Notes", format: "markdown", body: "First", baseRevisionId: "revision-4" },
    ));
    await typeBody("Keep locally");
    await clickAction("Save");
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    await clickAction("Return to preview");
    expect(editor("notes")?.value).toBe("Keep locally");
    await clickAction("Return to preview");
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(editor("notes")).toBeNull();
    expect(storedNotes()).toMatchObject({ key: "notes", body: "Keep locally", baseRevisionId: "revision-4" });
    api.listDocuments.mockResolvedValue([{ ...notes, body: "First", latestRevisionId: "revision-5" }, other]);
    await act(async () => first.resolve({ ...notes, body: "First", latestRevisionId: "revision-5" }));
    await waitForRender(() => expect(storedNotes()).toMatchObject({ key: "notes", body: "Keep locally", baseRevisionId: "revision-5" }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 950)); });
    expect(api.upsertDocument).toHaveBeenCalledTimes(1);
    expect(editor("notes")).toBeNull();
  });
});

it("keeps the reopened draft and advances its base when its earlier autosave finishes", async () => {
  await withDocumentEditor(async ({ typeBody, clickAction, editor, open }) => {
    const first = deferred<IssueDocument>();
    const second = deferred<IssueDocument>();
    api.upsertDocument.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await typeBody("First edit");
    await waitForRender(() => expect(api.upsertDocument).toHaveBeenCalledExactlyOnceWith(
      "issue-1", "notes", { title: "Notes", format: "markdown", body: "First edit", baseRevisionId: "revision-4" },
    ));
    await typeBody("Retained after preview");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await clickAction("Return to preview");
    expect(editor("notes")).toBeNull();
    await open("notes");
    expect(editor("notes")?.value).toBe("Retained after preview");
    const saved = { ...notes, body: "First edit", latestRevisionId: "revision-5", latestRevisionNumber: 5 };
    api.listDocuments.mockResolvedValue([saved, other]);
    await act(async () => first.resolve(saved));
    expect(editor("notes")?.value).toBe("Retained after preview");
    await clickAction("Save");
    await waitForRender(() => expect(api.upsertDocument).toHaveBeenNthCalledWith(
      2, "issue-1", "notes", { title: "Notes", format: "markdown", body: "Retained after preview", baseRevisionId: "revision-5" },
    ));
    const final = { ...saved, body: "Retained after preview", latestRevisionId: "revision-6", latestRevisionNumber: 6 };
    api.listDocuments.mockResolvedValue([final, other]);
    await act(async () => second.resolve(final));
    expect(editor("notes")?.value).toBe(final.body);
    expect(storedNotes()).toBeNull();
  });
});

it("does not let a late Save for one document send or close the next document", async () => {
  await withDocumentEditor(async ({ typeBody, clickAction, editor, open }) => {
    const first = deferred<IssueDocument>();
    api.upsertDocument.mockReturnValueOnce(first.promise);
    await typeBody("First A");
    await waitForRender(() => expect(api.upsertDocument).toHaveBeenCalledExactlyOnceWith(
      "issue-1", "notes", { title: "Notes", format: "markdown", body: "First A", baseRevisionId: "revision-4" },
    ));
    await typeBody("Latest A");
    await clickAction("Save");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await clickAction("Return to preview");
    await open("other");
    await typeBody("Draft B");
    const saved = { ...notes, body: "First A", latestRevisionId: "revision-5" };
    api.listDocuments.mockResolvedValue([saved, other]);
    await act(async () => first.resolve(saved));
    await waitForRender(() => expect(storedNotes()).toMatchObject({ key: "notes", body: "Latest A", baseRevisionId: "revision-5" }));
    expect(api.upsertDocument).toHaveBeenCalledTimes(1);
    expect(editor("other")?.value).toBe("Draft B");
    expect(JSON.parse(localStorage.getItem("paperclip:document-draft:v2:user-1:issue-1:other")!))
      .toMatchObject({ key: "other", body: "Draft B", baseRevisionId: "other-revision" });
  });
});

it("keeps the local draft and conflict controls when the explicit Save returns 409", async () => {
  await withDocumentEditor(async ({ typeBody, clickAction, action, editor, container }) => {
    api.upsertDocument.mockRejectedValueOnce(new ApiError("Document changed", 409, null));
    api.getDocument.mockResolvedValue({ ...notes, body: "Remote notes", latestRevisionId: "revision-5", latestRevisionNumber: 5 });
    await typeBody("My local notes");
    await clickAction("Save");
    await waitForRender(() => expect(container.querySelector('[aria-label="Document editing actions"] [role="status"]')?.textContent)
      .toBe("Out of date"));
    expect(container.textContent).toContain("Reload remote");
    expect(container.textContent).toContain("Remote notes");
    expect(action("Save").disabled).toBe(true);
    expect(editor("notes")?.value).toBe("My local notes");
    expect(storedNotes()).toMatchObject({ key: "notes", body: "My local notes", baseRevisionId: "revision-4" });
    expect(api.upsertDocument).toHaveBeenCalledExactlyOnceWith(
      "issue-1", "notes", { title: "Notes", format: "markdown", body: "My local notes", baseRevisionId: "revision-4" },
    );
  });
});

it("consumes the actual autosave promise that rejects with 503 and retains its draft on exit", async () => {
  await withDocumentEditor(async ({ typeBody, client, clickAction, editor }) => {
    let target: ReturnType<typeof deferred<IssueDocument>> | undefined;
    api.upsertDocument.mockImplementationOnce(() => {
      target = deferred<IssueDocument>();
      return target.promise;
    });
    await typeBody("Keep after outage");
    await waitForRender(() => expect(api.upsertDocument).toHaveBeenCalledExactlyOnceWith(
      "issue-1", "notes", { title: "Notes", format: "markdown", body: "Keep after outage", baseRevisionId: "revision-4" },
    ));
    expect(target).toBeDefined();
    expect(api.upsertDocument.mock.results[0]?.value).toBe(target!.promise);
    const [mutation] = client.getMutationCache().getAll();
    expect(mutation?.state.status).toBe("pending");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await clickAction("Return to preview");
    const error = new ApiError("Unavailable", 503, null);
    await act(async () => target!.reject(error));
    await waitForRender(() => expect(mutation?.state).toMatchObject({ status: "error", error }));
    expect(api.upsertDocument).toHaveBeenCalledTimes(1);
    expect(editor("notes")).toBeNull();
    expect(storedNotes()).toMatchObject({ key: "notes", body: "Keep after outage", baseRevisionId: "revision-4" });
  });
});
