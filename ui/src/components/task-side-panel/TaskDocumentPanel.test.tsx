// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { DocumentRevision, ExactDocumentRevision, IssueDocument } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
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

vi.mock("@/components/IssueDocumentAnnotations", () => ({
  DocumentAnnotationsCountChip: () => <span data-testid="annotations-chip" />,
  IssueDocumentAnnotations: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/DocumentMarkdownBody", () => ({
  DocumentMarkdownBody: ({ children }: { children: string }) => <div data-testid="doc-body">{children}</div>,
}));

vi.mock("@/components/LazyMarkdownEditor", () => ({
  loadMarkdownEditor: vi.fn(() => Promise.resolve(() => null)),
  LazyMarkdownEditor: ({
    value,
    onChange,
    ariaLabel,
    bordered,
    className,
    contentClassName,
  }: {
    value: string;
    onChange: (value: string) => void;
    ariaLabel?: string;
    bordered?: boolean;
    className?: string;
    contentClassName?: string;
  }) => (
    <textarea
      data-testid="doc-editor"
      data-bordered={String(Boolean(bordered))}
      data-class-name={className ?? ""}
      data-content-class-name={contentClassName ?? ""}
      aria-label={ariaLabel}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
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
    const queryClient = new QueryClient({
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
    expect(container.querySelector('[data-testid="doc-body"]')?.textContent).toBe("Overwritten v2 content");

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
    expect(container.querySelector('[data-testid="doc-body"]')?.textContent).toBe("Overwritten v2 content");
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

  async function openModeMenu() {
    const modeTrigger = container.querySelector('[data-testid="document-mode-trigger"]') as HTMLButtonElement;
    expect(modeTrigger).toBeTruthy();
    await act(async () => {
      modeTrigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      modeTrigger.click();
    });
    await flushTicks();
    return modeTrigger;
  }

  it("defaults to Viewing mode and lets users switch to Editing, save a new revision, and return to Viewing", async () => {
    renderPanel();
    await flushTicks();

    const modeTrigger = container.querySelector('[data-testid="document-mode-trigger"]') as HTMLButtonElement;
    expect(modeTrigger).toBeTruthy();
    expect(modeTrigger.getAttribute("data-mode")).toBe("viewing");
    expect(modeTrigger.textContent).toContain("Viewing");
    expect(container.querySelector('[data-testid="doc-body"]')?.textContent).toBe("Overwritten v2 content");
    expect(container.querySelector('[data-testid="doc-editor"]')).toBeNull();

    // Open mode dropdown and switch to Editing
    await openModeMenu();
    const editingOption = document.body.querySelector('[data-testid="document-mode-option-editing"]') as HTMLElement;
    const viewingOption = document.body.querySelector('[data-testid="document-mode-option-viewing"]') as HTMLElement;
    expect(editingOption?.textContent).toContain("Change the text directly");
    expect(viewingOption?.textContent).toContain("Read without editing");
    expect(viewingOption?.getAttribute("data-state")).toBe("checked");

    await act(async () => {
      editingOption.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushTicks();

    expect(modeTrigger.getAttribute("data-mode")).toBe("editing");
    expect(modeTrigger.textContent).toContain("Editing");
    const editor = container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement;
    expect(editor).toBeTruthy();
    expect(editor.value).toBe("Overwritten v2 content");
    expect(editor.getAttribute("data-bordered")).toBe("false");
    expect(editor.getAttribute("data-class-name")).toContain("paperclip-document-editor");
    expect(editor.getAttribute("data-content-class-name")).toContain("paperclip-document-editor-content");

    // Edit the document body
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(editor, "Edited v3 content");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushTicks();

    // Save button appears in the header bar
    const saveBtn = container.querySelector('[data-testid="document-save-button"]') as HTMLButtonElement;
    expect(saveBtn).toBeTruthy();
    await act(async () => {
      saveBtn.click();
    });
    await flushTicks();

    expect(mockIssuesApi.upsertDocument).toHaveBeenCalledWith("issue-1", "teams-design-v1", {
      title: rev2.title,
      format: "markdown",
      body: "Edited v3 content",
      baseRevisionId: "rev-2",
    });
    expect(container.querySelector('[data-testid="document-save-status"]')?.textContent).toBe("Saved");
    expect(container.querySelector('[data-testid="document-revision-trigger"]')?.textContent).toContain("Revision 3");

    // Switch back to Viewing
    await openModeMenu();
    const viewingOptionAfter = document.body.querySelector('[data-testid="document-mode-option-viewing"]') as HTMLElement;
    await act(async () => {
      viewingOptionAfter.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushTicks();

    expect(modeTrigger.getAttribute("data-mode")).toBe("viewing");
    expect(container.querySelector('[data-testid="doc-body"]')?.textContent).toBe("Edited v3 content");
  });

  it("flushes unsaved edits when switching from Editing back to Viewing", async () => {
    renderPanel();
    await flushTicks();

    await openModeMenu();
    const editingOption = document.body.querySelector('[data-testid="document-mode-option-editing"]') as HTMLElement;
    await act(async () => {
      editingOption.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushTicks();

    const editor = container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(editor, "Unsaved flush content");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushTicks();

    await openModeMenu();
    const viewingOption = document.body.querySelector('[data-testid="document-mode-option-viewing"]') as HTMLElement;
    await act(async () => {
      viewingOption.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushTicks();

    expect(mockIssuesApi.upsertDocument).toHaveBeenCalledWith("issue-1", "teams-design-v1", {
      title: rev2.title,
      format: "markdown",
      body: "Unsaved flush content",
      baseRevisionId: "rev-2",
    });
    expect(container.querySelector('[data-testid="doc-body"]')?.textContent).toBe("Unsaved flush content");
  });

  it("handles 409 optimistic revision conflicts with Reload latest and Overwrite options", async () => {
    const remoteDoc: IssueDocument = {
      ...currentDoc,
      body: "Remote v3 content",
      latestRevisionId: "rev-remote-3",
      latestRevisionNumber: 3,
    };
    mockIssuesApi.upsertDocument
      .mockRejectedValueOnce(new ApiError("Document changed", 409, null))
      .mockResolvedValueOnce({
        ...remoteDoc,
        body: "Local conflicted content",
        latestRevisionId: "rev-4",
        latestRevisionNumber: 4,
      });
    mockIssuesApi.getDocument
      .mockResolvedValueOnce(currentDoc)
      .mockResolvedValueOnce(remoteDoc);

    renderPanel();
    await flushTicks();

    await openModeMenu();
    const editingOption = document.body.querySelector('[data-testid="document-mode-option-editing"]') as HTMLElement;
    await act(async () => {
      editingOption.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushTicks();

    const editor = container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(editor, "Local conflicted content");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushTicks();

    const saveBtn = container.querySelector('[data-testid="document-save-button"]') as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    await flushTicks();

    const conflictBanner = container.querySelector('[data-testid="document-edit-conflict-banner"]');
    expect(conflictBanner).toBeTruthy();
    expect(conflictBanner?.textContent).toContain("Document changed elsewhere");

    // Click Overwrite to save against remoteDoc.latestRevisionId
    const overwriteBtn = Array.from(conflictBanner!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Overwrite"),
    );
    expect(overwriteBtn).toBeTruthy();
    await act(async () => {
      overwriteBtn!.click();
    });
    await flushTicks();

    expect(mockIssuesApi.upsertDocument).toHaveBeenLastCalledWith("issue-1", "teams-design-v1", {
      title: rev2.title,
      format: "markdown",
      body: "Local conflicted content",
      baseRevisionId: "rev-remote-3",
    });
    expect(container.querySelector('[data-testid="document-edit-conflict-banner"]')).toBeNull();
  });

  it("disables Editing in the mode dropdown when viewing a historical revision or locked document", async () => {
    renderPanel({ revisionNumber: 1 });
    await flushTicks();

    await openModeMenu();
    const editingOption = document.body.querySelector('[data-testid="document-mode-option-editing"]') as HTMLElement;
    expect(editingOption?.getAttribute("aria-disabled")).toBe("true");
    expect(editingOption?.textContent).toContain("Return to latest revision to edit");
  });

  it("preserves scroll position of the side-panel viewport when toggling between Viewing and Editing", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <div data-side-panel-content-viewport="true" style={{ overflowY: "auto", height: 200 }}>
              <TaskDocumentPanel companyId="company-1" issueId="issue-1" documentKey="teams-design-v1" />
            </div>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushTicks();

    const viewport = container.querySelector('[data-side-panel-content-viewport="true"]') as HTMLDivElement;
    viewport.scrollTop = 140;

    await openModeMenu();
    const editingOption = document.body.querySelector('[data-testid="document-mode-option-editing"]') as HTMLElement;
    await act(async () => {
      editingOption.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushTicks();

    expect(viewport.scrollTop).toBe(140);
  });

  it("persists dirty edits on unmount and restores them if the background save failed", async () => {
    mockIssuesApi.upsertDocument.mockRejectedValueOnce(new Error("Offline"));
    renderPanel();
    await flushTicks();

    await openModeMenu();
    const editingOption = document.body.querySelector('[data-testid="document-mode-option-editing"]') as HTMLElement;
    await act(async () => {
      editingOption.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushTicks();

    const editor = container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(editor, "Draft before tab switch");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushTicks();

    // Unmount immediately (simulating switching away from the document tab before 1.2s debounce)
    await act(async () => {
      root.unmount();
    });
    await flushTicks();

    expect(mockIssuesApi.upsertDocument).toHaveBeenCalledWith("issue-1", "teams-design-v1", {
      title: rev2.title,
      format: "markdown",
      body: "Draft before tab switch",
      baseRevisionId: "rev-2",
    });

    // Remount and enter Editing: draft is recovered from localStorage
    root = createRoot(container);
    renderPanel();
    await flushTicks();

    await openModeMenu();
    const editingAgain = document.body.querySelector('[data-testid="document-mode-option-editing"]') as HTMLElement;
    await act(async () => {
      editingAgain.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushTicks();

    const recoveredEditor = container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement;
    expect(recoveredEditor.value).toBe("Draft before tab switch");
  });

  it("keeps the user in Editing mode when switching to Viewing with an unresolved conflict", async () => {
    const remoteDoc: IssueDocument = {
      ...currentDoc,
      body: "Remote v3 content",
      latestRevisionId: "rev-remote-3",
      latestRevisionNumber: 3,
    };
    mockIssuesApi.upsertDocument.mockRejectedValueOnce(new ApiError("Document changed", 409, null));
    mockIssuesApi.getDocument.mockResolvedValueOnce(currentDoc).mockResolvedValueOnce(remoteDoc);

    renderPanel();
    await flushTicks();

    await openModeMenu();
    await act(async () => {
      (document.body.querySelector('[data-testid="document-mode-option-editing"]') as HTMLElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    await flushTicks();

    const editor = container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(editor, "Conflicted draft");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushTicks();

    await act(async () => {
      (container.querySelector('[data-testid="document-save-button"]') as HTMLButtonElement).click();
    });
    await flushTicks();

    expect(container.querySelector('[data-testid="document-edit-conflict-banner"]')).toBeTruthy();

    // Attempting to switch to Viewing must not discard the conflicted draft
    await openModeMenu();
    await act(async () => {
      (document.body.querySelector('[data-testid="document-mode-option-viewing"]') as HTMLElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    await flushTicks();

    expect(container.querySelector('[data-testid="document-mode-trigger"]')?.getAttribute("data-mode")).toBe("editing");
    expect((container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement)?.value).toBe("Conflicted draft");
    expect(container.querySelector('[data-testid="document-edit-conflict-banner"]')).toBeTruthy();
  });

  it("shows lock error without offering Overwrite when a 409 save encounters a locked document", async () => {
    const lockedDoc: IssueDocument = {
      ...currentDoc,
      lockedAt: new Date("2026-12-23T17:10:00.000Z"),
    };
    mockIssuesApi.upsertDocument.mockRejectedValueOnce(new ApiError("Document is locked", 409, null));
    mockIssuesApi.getDocument.mockResolvedValueOnce(currentDoc).mockResolvedValueOnce(lockedDoc);

    renderPanel();
    await flushTicks();

    await openModeMenu();
    await act(async () => {
      (document.body.querySelector('[data-testid="document-mode-option-editing"]') as HTMLElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    await flushTicks();

    const editor = container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(editor, "Draft while locked");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushTicks();

    await act(async () => {
      (container.querySelector('[data-testid="document-save-button"]') as HTMLButtonElement).click();
    });
    await flushTicks();

    expect(container.querySelector('[data-testid="document-edit-conflict-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="document-edit-error-banner"]')?.textContent).toContain(
      "Document is locked",
    );
    expect((container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement)?.value).toBe(
      "Draft while locked",
    );
  });

  it("does not let an old in-flight save from an unmounted tab erase or overwrite a newer backup draft", async () => {
    let resolveFirstSave!: (doc: IssueDocument) => void;
    const firstSavePromise = new Promise<IssueDocument>((resolve) => {
      resolveFirstSave = resolve;
    });
    mockIssuesApi.upsertDocument.mockImplementationOnce(() => firstSavePromise);

    renderPanel();
    await flushTicks();

    // Instance 1: enter Editing, type "First draft", and start saving.
    await openModeMenu();
    await act(async () => {
      (document.body.querySelector('[data-testid="document-mode-option-editing"]') as HTMLElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    await flushTicks();

    const editor1 = container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(editor1, "First draft");
      editor1.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushTicks();

    await act(async () => {
      (container.querySelector('[data-testid="document-save-button"]') as HTMLButtonElement).click();
    });

    // Switch tabs (unmount instance 1) while the first save is still in flight.
    await act(async () => {
      root.unmount();
    });
    await flushTicks();

    // Return to the document tab (mount instance 2), enter Editing, and type newer text.
    root = createRoot(container);
    renderPanel();
    await flushTicks();

    await openModeMenu();
    await act(async () => {
      (document.body.querySelector('[data-testid="document-mode-option-editing"]') as HTMLElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    await flushTicks();

    const editor2 = container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement;
    expect(editor2.value).toBe("First draft");

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(editor2, "Second newer draft");
      editor2.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushTicks();

    // Now the old save from instance 1 finishes.
    const savedV3: IssueDocument = {
      ...currentDoc,
      body: "First draft",
      latestRevisionId: "rev-3",
      latestRevisionNumber: 3,
    };
    serverDoc = savedV3;
    await act(async () => {
      resolveFirstSave(savedV3);
    });
    await flushTicks();

    // The newer backup in localStorage must remain intact.
    const rawStored = window.localStorage.getItem("paperclip:doc-tab-draft:issue-1:teams-design-v1");
    expect(rawStored).toBeTruthy();
    expect(JSON.parse(rawStored!).body).toBe("Second newer draft");
  });

  it("does not let an old in-flight save with stale local edits overwrite a newer tab's backup draft", async () => {
    let resolveFirstSave!: (doc: IssueDocument) => void;
    const firstSavePromise = new Promise<IssueDocument>((resolve) => {
      resolveFirstSave = resolve;
    });
    mockIssuesApi.upsertDocument.mockImplementationOnce(() => firstSavePromise);

    renderPanel();
    await flushTicks();

    // Instance 1: enter Editing, type "First draft", start saving, then type stale extra text before unmounting.
    await openModeMenu();
    await act(async () => {
      (document.body.querySelector('[data-testid="document-mode-option-editing"]') as HTMLElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    await flushTicks();

    const editor1 = container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(editor1, "First draft");
      editor1.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushTicks();

    await act(async () => {
      (container.querySelector('[data-testid="document-save-button"]') as HTMLButtonElement).click();
    });

    await act(async () => {
      setter?.call(editor1, "Stale extra from unmounted tab");
      editor1.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushTicks();

    await act(async () => {
      root.unmount();
    });
    await flushTicks();

    // Instance 2: remount, enter Editing, and type newer text.
    root = createRoot(container);
    renderPanel();
    await flushTicks();

    await openModeMenu();
    await act(async () => {
      (document.body.querySelector('[data-testid="document-mode-option-editing"]') as HTMLElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    await flushTicks();

    const editor2 = container.querySelector('[data-testid="doc-editor"]') as HTMLTextAreaElement;
    await act(async () => {
      setter?.call(editor2, "Newest draft in active tab");
      editor2.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushTicks();

    // Instance 1's old save finishes; it must not overwrite localStorage with "Stale extra from unmounted tab".
    const savedV3: IssueDocument = {
      ...currentDoc,
      body: "First draft",
      latestRevisionId: "rev-3",
      latestRevisionNumber: 3,
    };
    serverDoc = savedV3;
    await act(async () => {
      resolveFirstSave(savedV3);
    });
    await flushTicks();

    const rawStored = window.localStorage.getItem("paperclip:doc-tab-draft:issue-1:teams-design-v1");
    expect(rawStored).toBeTruthy();
    expect(JSON.parse(rawStored!).body).toBe("Newest draft in active tab");
  });
});
