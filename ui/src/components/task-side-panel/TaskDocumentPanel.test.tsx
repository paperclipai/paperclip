// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { DocumentRevision, ExactDocumentRevision, IssueDocument } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import type { IssueDocumentEditorProps } from "@/components/IssueDocumentEditor";
import { TaskDocumentPanel } from "./TaskDocumentPanel";

const mockIssuesApi = vi.hoisted(() => ({
  getDocument: vi.fn(),
  getDocumentRevision: vi.fn(),
  listDocumentRevisions: vi.fn(),
  restoreDocumentRevision: vi.fn(),
  upsertDocument: vi.fn(),
}));

vi.mock("@/api/issues", () => ({
  issuesApi: mockIssuesApi,
}));

vi.mock("@/hooks/useDraftOwner", () => ({ useDraftOwner: () => "user-1" }));

vi.mock("@/components/IssueDocumentAnnotations", () => ({
  IssueDocumentAnnotations: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/DocumentMarkdownBody", () => ({
  DocumentMarkdownBody: ({ children }: { children: string }) => <div data-testid="doc-body">{children}</div>,
}));

vi.mock("@/components/IssueDocumentEditor", () => ({
  IssueDocumentEditor: ({ value, onChange, mode, readOnly, chrome, acceptSuggestions }: IssueDocumentEditorProps) => (
    <div>
      <span data-testid="doc-mode" data-mode={mode}>{chrome?.editDisabledReason}</span>
      {chrome?.status}
      {(["editing", "suggesting", "viewing"] as const).map((option) => (
        <button key={option} type="button" data-testid={`to-${option}`} onClick={() => chrome?.onModeChange(option)} />
      ))}
      {chrome?.tabs?.map((tab) => (
        <button key={tab.key} type="button" data-testid={`tab-${tab.key}`} onClick={() => chrome.onSelectTab?.(tab.key)}>{tab.title}</button>
      ))}
      {chrome?.onCreateTab ? <button type="button" data-testid="new-tab" onClick={() => void chrome.onCreateTab?.("Launch Notes!")} /> : null}
      <button type="button" data-testid="accept" onClick={() => void acceptSuggestions?.([{ id: "thread-1", original: "old", replacement: "new", start: 0 }], "Accepted text")} />
      <button type="button" data-testid="late-edit" onClick={() => onChange("Typed on the old text", "Text before the update")} />
      <textarea data-testid="doc-editor" readOnly={readOnly} value={value} onChange={(event) => onChange(event.target.value)} />
    </div>
  ),
}));

vi.mock("@/context/ToastContext", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/context/ToastContext")>(),
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/components/DocumentDiffModal", () => ({
  DocumentDiffModal: ({ open }: { open: boolean }) => (open ? <div data-testid="doc-diff-modal">Diff Modal</div> : null),
}));

const rev1: DocumentRevision = {
  id: "rev-1",
  companyId: "company-1",
  documentId: "doc-1",
  issueId: "issue-1",
  key: "teams-design-v1",
  revisionNumber: 1,
  title: "Teams Feature — Design Spec (v1)",
  format: "markdown",
  body: "Original v1 content",
  changeSummary: "Initial design draft",
  createdByAgentId: "agent-1",
  createdByUserId: null,
  createdAt: new Date("2026-12-23T16:09:03.000Z"),
};

const rev2: DocumentRevision = {
  id: "rev-2",
  companyId: "company-1",
  documentId: "doc-1",
  issueId: "issue-1",
  key: "teams-design-v1",
  revisionNumber: 2,
  title: "Teams Feature — Design Spec (v2)",
  format: "markdown",
  body: "Overwritten v2 content",
  changeSummary: "Aligned architecture",
  createdByAgentId: "agent-1",
  createdByUserId: null,
  createdAt: new Date("2026-12-23T16:43:52.000Z"),
};

const currentDoc: IssueDocument = {
  id: "doc-1",
  companyId: "company-1",
  issueId: "issue-1",
  key: "teams-design-v1",
  title: rev2.title,
  format: "markdown",
  body: rev2.body,
  latestRevisionId: rev2.id,
  latestRevisionNumber: 2,
  createdByAgentId: "agent-1",
  createdByUserId: null,
  updatedByAgentId: "agent-1",
  updatedByUserId: null,
  lockedAt: null,
  lockedByAgentId: null,
  lockedByUserId: null,
  sourceTrust: null,
  createdAt: rev1.createdAt,
  updatedAt: rev2.createdAt,
};

async function flushTicks() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("TaskDocumentPanel", () => {
  let queryClient: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  let serverDoc: IssueDocument;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    serverDoc = { ...currentDoc };
    mockIssuesApi.getDocument.mockImplementation(async () => serverDoc);
    mockIssuesApi.listDocumentRevisions.mockResolvedValue([rev2, rev1]);
    mockIssuesApi.getDocumentRevision.mockResolvedValue({
      ...rev1,
      documentId: "doc-1",
      latestRevisionId: rev2.id,
      latestRevisionNumber: 2,
      isLatest: false,
    } satisfies ExactDocumentRevision);
    mockIssuesApi.restoreDocumentRevision.mockResolvedValue({
      ...currentDoc,
      title: rev1.title,
      body: rev1.body,
      latestRevisionId: "rev-3",
      latestRevisionNumber: 3,
    });
    mockIssuesApi.upsertDocument.mockImplementation(async (_issueId, _key, data) => {
      serverDoc = {
        ...serverDoc,
        title: data.title ?? serverDoc.title,
        body: data.body,
        latestRevisionId: `rev-${serverDoc.latestRevisionNumber + 1}`,
        latestRevisionNumber: serverDoc.latestRevisionNumber + 1,
        updatedAt: new Date("2026-12-23T17:00:00.000Z"),
      };
      return serverDoc;
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  function renderPanel(props: Partial<React.ComponentProps<typeof TaskDocumentPanel>> = {}) {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <TaskDocumentPanel
              companyId="company-1"
              issueId="issue-1"
              documentKey="teams-design-v1"
              {...props}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  it("renders a clickable revision trigger in the header and lets users inspect, return to latest, or restore an older revision", async () => {
    renderPanel();
    await flushTicks();

    const trigger = container.querySelector('[data-testid="document-revision-trigger"]') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    expect(trigger.textContent).toContain("Revision 2");
    expect(editorValue()).toBe("Overwritten v2 content");

    // Open the dropdown menu
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      trigger.click();
    });
    await flushTicks();

    expect(mockIssuesApi.listDocumentRevisions).toHaveBeenCalledWith("issue-1", "teams-design-v1");

    // Select Revision 1 from the Radix dropdown portal
    const items = Array.from(document.body.querySelectorAll('[role="menuitemradio"]'));
    const rev1Item = items.find((el) => el.textContent?.includes("Revision 1"));
    expect(rev1Item).toBeTruthy();

    await act(async () => {
      rev1Item!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushTicks();

    // Historical preview banner and Revision 1 body are shown
    expect(container.querySelector('[data-testid="document-historical-preview-banner"]')?.textContent).toContain(
      "Viewing revision 1",
    );
    expect(container.querySelector('[data-testid="doc-body"]')?.textContent).toBe("Original v1 content");
    expect(container.querySelector('[data-testid="document-revision-trigger"]')?.textContent).toContain("Revision 1");

    // Click "Return to latest"
    const returnBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Return to latest"),
    );
    expect(returnBtn).toBeTruthy();
    await act(async () => {
      returnBtn!.click();
    });
    await flushTicks();

    expect(container.querySelector('[data-testid="document-historical-preview-banner"]')).toBeNull();
    expect(editorValue()).toBe("Overwritten v2 content");
  });

  it("opens directly to an earlier revision when given revisionNumber (legacy chat thread card)", async () => {
    renderPanel({ revisionNumber: 1 });
    await flushTicks();

    expect(mockIssuesApi.listDocumentRevisions).toHaveBeenCalledWith("issue-1", "teams-design-v1");
    expect(container.querySelector('[data-testid="document-historical-preview-banner"]')?.textContent).toContain(
      "Viewing revision 1",
    );
    expect(container.querySelector('[data-testid="doc-body"]')?.textContent).toBe("Original v1 content");

    // Restore this revision
    const restoreBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Restore this revision"),
    );
    expect(restoreBtn).toBeTruthy();
    await act(async () => {
      restoreBtn!.click();
    });
    await flushTicks();

    expect(mockIssuesApi.restoreDocumentRevision).toHaveBeenCalledWith("issue-1", "teams-design-v1", "rev-1");
  });

  it("stays on the live document when a link names the latest revision and a newer one is saved", async () => {
    renderPanel({ revisionId: currentDoc.latestRevisionId! });
    await flushTicks();
    await type("Newer text");
    await save();
    expect(serverDoc.latestRevisionId).not.toBe(currentDoc.latestRevisionId);
    expect(container.querySelector('[data-testid="document-historical-preview-banner"]')).toBeNull();
    expect(editorValue()).toBe("Newer text");
  });

  it("shows the linked revision when the cached document is older than the saved one", async () => {
    mockIssuesApi.getDocumentRevision.mockResolvedValue(rev2);
    serverDoc = { ...currentDoc, body: "Remote v3 content", latestRevisionId: "rev-remote-3", latestRevisionNumber: 3 };
    renderPanel({ revisionId: currentDoc.latestRevisionId!, initialDocument: currentDoc });
    await flushTicks();
    expect(container.querySelector('[data-testid="document-historical-preview-banner"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Remote v3 content");
  });

  it("stays fail-closed when a pinned revisionId returns 404", async () => {
    mockIssuesApi.getDocumentRevision.mockRejectedValue(new ApiError("Not found", 404, null));
    renderPanel({ revisionId: "missing-rev" });
    await flushTicks();

    expect(container.textContent).toContain("Reviewed revision unavailable");
    expect(container.querySelector('[data-testid="doc-body"]')).toBeNull();
  });

  it("shows an inline error and retry button in the revision menu when loading revision history fails", async () => {
    mockIssuesApi.listDocumentRevisions.mockRejectedValueOnce(new Error("Network error"));
    renderPanel();
    await flushTicks();

    const trigger = container.querySelector('[data-testid="document-revision-trigger"]') as HTMLButtonElement;
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      trigger.click();
    });
    await flushTicks();

    expect(document.body.textContent).toContain("Retry");
    mockIssuesApi.listDocumentRevisions.mockResolvedValueOnce([rev2, rev1]);
    const retryBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Retry"),
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });
    await flushTicks();

    expect(document.body.textContent).toContain("Revision 1");
  });

  const editorElement = () => container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement;
  function editorValue() {
    return editorElement()?.value;
  }
  const currentMode = () => container.querySelector('[data-testid="doc-mode"]')?.getAttribute("data-mode");
  const storedDraft = () => {
    const stored = window.localStorage.getItem("paperclip:doc-tab-draft:v2:user-1:issue-1:teams-design-v1");
    return stored ? JSON.parse(stored) as { body: string } : null;
  };

  async function type(text: string) {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(editorElement(), text);
      editorElement().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function click(testId: string) {
    await act(async () => {
      (container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement).click();
    });
    await flushTicks();
  }
  async function save() {
    await act(async () => {
      editorElement().dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true }));
    });
    await flushTicks();
  }
  async function remount() {
    await act(async () => root.unmount());
    await flushTicks();
    root = createRoot(container);
    renderPanel();
    await flushTicks();
  }
  const savedCall = (body: string, baseRevisionId: string) => ["issue-1", "teams-design-v1", {
    title: rev2.title,
    format: "markdown",
    body,
    baseRevisionId,
  }];
  const remoteDoc: IssueDocument = {
    ...currentDoc,
    body: "Remote v3 content",
    latestRevisionId: "rev-remote-3",
    latestRevisionNumber: 3,
  };

  it("opens ready to edit and saves a new revision", async () => {
    renderPanel();
    await flushTicks();
    expect(currentMode()).toBe("editing");

    await type("Edited v3 content");
    expect(container.querySelector('[data-testid="document-save-status"]')?.textContent).toBe("Saving…");
    await save();

    expect(mockIssuesApi.upsertDocument).toHaveBeenCalledWith(...savedCall("Edited v3 content", "rev-2"));
    expect(container.querySelector('[data-testid="document-save-status"]')?.textContent).toBe("Saved");
    expect(container.querySelector('[data-testid="document-revision-trigger"]')?.textContent).toContain("Revision 3");
  });

  it("saves edits before it changes to Suggesting or Viewing", async () => {
    renderPanel();
    await flushTicks();
    await type("Edited before suggesting");
    await click("to-suggesting");
    expect(mockIssuesApi.upsertDocument).toHaveBeenCalledWith(...savedCall("Edited before suggesting", "rev-2"));
    expect(currentMode()).toBe("suggesting");
    await click("to-viewing");
    expect(mockIssuesApi.upsertDocument).toHaveBeenCalledTimes(1);
    expect(currentMode()).toBe("viewing");
    expect(editorValue()).toBe("Edited before suggesting");
  });

  it("starts in the mode that the host asks for", async () => {
    renderPanel({ defaultMode: "suggesting" });
    await flushTicks();
    expect(currentMode()).toBe("suggesting");
  });

  it("merges edits to different lines and saves again without asking", async () => {
    serverDoc = { ...currentDoc, body: "First line\n\nSecond line\n\nThird line" };
    renderPanel();
    await flushTicks();
    await type("First line, mine\n\nSecond line\n\nThird line");
    serverDoc = { ...serverDoc, body: "First line\n\nSecond line\n\nThird line, theirs", latestRevisionId: "rev-remote-3", latestRevisionNumber: 3 };
    mockIssuesApi.upsertDocument.mockRejectedValueOnce(new ApiError("Document changed", 409, null));
    await save();

    const merged = "First line, mine\n\nSecond line\n\nThird line, theirs";
    expect(mockIssuesApi.upsertDocument).toHaveBeenLastCalledWith(...savedCall(merged, "rev-remote-3"));
    expect(editorValue()).toBe(merged);
    expect(container.querySelector('[data-testid="document-edit-conflict-banner"]')).toBeNull();
  });

  it("offers Reload latest and Overwrite when both changed the same text, and keeps the mode until then", async () => {
    mockIssuesApi.upsertDocument.mockRejectedValueOnce(new ApiError("Document changed", 409, null));
    renderPanel();
    await flushTicks();
    await type("Local conflicted content");
    serverDoc = remoteDoc;
    await save();

    const banner = container.querySelector('[data-testid="document-edit-conflict-banner"]');
    expect(banner?.textContent).toContain("Document changed elsewhere");
    await click("to-viewing");
    expect(currentMode()).toBe("editing");
    expect(editorValue()).toBe("Local conflicted content");

    const overwrite = Array.from(banner!.querySelectorAll("button")).find((button) => button.textContent?.includes("Overwrite"));
    await act(async () => overwrite!.click());
    await flushTicks();
    expect(mockIssuesApi.upsertDocument).toHaveBeenLastCalledWith(...savedCall("Local conflicted content", "rev-remote-3"));
    expect(container.querySelector('[data-testid="document-edit-conflict-banner"]')).toBeNull();
  });

  it("asks before an edit that was typed on older text replaces a remote change", async () => {
    renderPanel();
    await flushTicks();
    serverDoc = remoteDoc;
    await act(async () => queryClient.invalidateQueries());
    await flushTicks();
    expect(editorValue()).toBe("Remote v3 content");
    await click("late-edit");
    mockIssuesApi.upsertDocument.mockRejectedValueOnce(new ApiError("Document changed", 409, null));
    await save();
    expect(mockIssuesApi.upsertDocument).toHaveBeenLastCalledWith(...savedCall("Typed on the old text", "rev-2"));
    expect(editorValue()).toBe("Typed on the old text");
    const banner = container.querySelector('[data-testid="document-edit-conflict-banner"]');
    const overwrite = Array.from(banner!.querySelectorAll("button")).find((button) => button.textContent?.includes("Overwrite"));
    await act(async () => overwrite!.click());
    await flushTicks();
    expect(mockIssuesApi.upsertDocument).toHaveBeenLastCalledWith(...savedCall("Typed on the old text", "rev-remote-3"));
  });

  it("accepts suggestions with the save that applies them", async () => {
    renderPanel();
    await flushTicks();
    await click("accept");
    expect(mockIssuesApi.upsertDocument).toHaveBeenCalledWith("issue-1", "teams-design-v1", {
      title: rev2.title,
      format: "markdown",
      body: "Accepted text",
      baseRevisionId: "rev-2",
      acceptedSuggestions: [{ id: "thread-1", original: "old", replacement: "new", start: 0 }],
    });
    expect(editorValue()).toBe("Accepted text");
  });

  it("keeps an accepted change when someone types on the same line during the save", async () => {
    let finish = (_saved: IssueDocument) => {};
    mockIssuesApi.upsertDocument.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderPanel();
    await flushTicks();
    await click("accept");
    await type("Typed during the save");
    serverDoc = { ...remoteDoc, body: "Accepted text" };
    await act(async () => finish(serverDoc));
    await flushTicks();
    const hasBanner = () => container.querySelector('[data-testid="document-edit-conflict-banner"]') !== null;
    expect(hasBanner()).toBe(true);

    mockIssuesApi.upsertDocument.mockRejectedValueOnce(new ApiError("Document changed", 409, null));
    await save();
    expect(mockIssuesApi.upsertDocument).toHaveBeenLastCalledWith(...savedCall("Typed during the save", "rev-2"));
    expect(hasBanner()).toBe(true);
    expect(editorValue()).toBe("Typed during the save");
  });

  it("never applies accepted suggestions over a newer revision", async () => {
    mockIssuesApi.upsertDocument.mockRejectedValueOnce(new ApiError("Document changed", 409, null));
    renderPanel();
    await flushTicks();
    serverDoc = remoteDoc;
    await click("accept");
    expect(mockIssuesApi.upsertDocument).toHaveBeenCalledTimes(1);
    expect(editorValue()).toBe("Remote v3 content");
  });

  it("opens the task's other documents as tabs and creates a new one", async () => {
    mockIssuesApi.getDocument.mockImplementation(async (_issueId, key) => {
      if (key === "launch-notes") throw new ApiError("Not found", 404, null);
      return serverDoc;
    });
    const onOpenDocument = vi.fn();
    renderPanel({
      documents: [currentDoc, { key: "notes", title: "Notes" }, { key: "continuation-summary", title: null }],
      onOpenDocument,
    });
    await flushTicks();
    expect(container.querySelector('[data-testid="tab-continuation-summary"]')).toBeNull();
    await click("tab-notes");
    expect(onOpenDocument).toHaveBeenCalledWith({ key: "notes", title: "Notes" });
    await click("new-tab");
    expect(mockIssuesApi.upsertDocument).toHaveBeenCalledWith("issue-1", "launch-notes", {
      title: "Launch Notes!",
      format: "markdown",
      body: "",
      baseRevisionId: null,
    });
    expect(onOpenDocument).toHaveBeenCalledTimes(2);
  });

  it("shows a locked document without letting anyone type", async () => {
    serverDoc = { ...currentDoc, lockedAt: new Date("2026-12-23T17:10:00.000Z") };
    renderPanel();
    await flushTicks();
    expect(currentMode()).toBe("viewing");
    expect(editorElement().readOnly).toBe(true);
    expect(container.querySelector('[data-testid="doc-mode"]')?.textContent).toBe("Document is locked");
  });

  it("shows the lock error without offering Overwrite when a save meets a locked document", async () => {
    mockIssuesApi.upsertDocument.mockRejectedValueOnce(new ApiError("Document is locked", 409, null));
    renderPanel();
    await flushTicks();
    await type("Draft while locked");
    serverDoc = { ...currentDoc, lockedAt: new Date("2026-12-23T17:10:00.000Z") };
    await save();

    expect(container.querySelector('[data-testid="document-edit-conflict-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="document-edit-error-banner"]')?.textContent).toContain("Document is locked");
    expect(editorValue()).toBe("Draft while locked");

    serverDoc = { ...serverDoc, lockedAt: null };
    await act(async () => queryClient.invalidateQueries());
    await flushTicks();
    expect(container.querySelector('[data-testid="document-edit-error-banner"]')).toBeNull();
    await expect.poll(() => serverDoc.body, { timeout: 4_000 }).toBe("Draft while locked");
  });

  it("saves again by itself when the connection comes back", async () => {
    mockIssuesApi.upsertDocument.mockRejectedValueOnce(new Error("Offline"));
    renderPanel();
    await flushTicks();
    await type("Typed offline");
    await save();
    expect(container.querySelector('[data-testid="document-edit-error-banner"]')).not.toBeNull();
    await act(async () => window.dispatchEvent(new Event("online")));
    await flushTicks();
    expect(mockIssuesApi.upsertDocument).toHaveBeenCalledTimes(2);
    expect(serverDoc.body).toBe("Typed offline");
    expect(container.querySelector('[data-testid="document-edit-error-banner"]')).toBeNull();
  });

  it("keeps edits when the tab closes and brings them back if the save failed", async () => {
    mockIssuesApi.upsertDocument.mockRejectedValueOnce(new Error("Offline"));
    renderPanel();
    await flushTicks();
    await type("Draft before tab switch");
    await remount();
    expect(mockIssuesApi.upsertDocument).toHaveBeenCalledWith(...savedCall("Draft before tab switch", "rev-2"));
    expect(editorValue()).toBe("Draft before tab switch");
  });

  it.each([null, "Stale extra from unmounted tab"])(
    "does not let an old save from a closed tab replace a newer backup (later text: %s)",
    async (laterText) => {
      let resolveFirstSave!: (doc: IssueDocument) => void;
      mockIssuesApi.upsertDocument.mockImplementationOnce(() => new Promise<IssueDocument>((resolve) => {
        resolveFirstSave = resolve;
      }));
      renderPanel();
      await flushTicks();
      await type("First draft");
      await save();
      if (laterText) await type(laterText);
      await remount();
      expect(editorValue()).toBe(laterText ?? "First draft");
      await type("Newest draft in active tab");

      serverDoc = { ...currentDoc, body: "First draft", latestRevisionId: "rev-3", latestRevisionNumber: 3 };
      await act(async () => resolveFirstSave(serverDoc));
      await flushTicks();
      expect(storedDraft()?.body).toBe("Newest draft in active tab");
    },
  );
});
