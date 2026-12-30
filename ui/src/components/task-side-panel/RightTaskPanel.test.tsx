// @vitest-environment jsdom
import { act, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useFileViewer } from "@/context/FileViewerContext";
import { useTaskPanelPeek } from "@/context/TaskPanelPeekContext";
import type { EmbeddedTaskPanelHost, EmbeddedTaskSubPanelContext, RightTaskStackEntry } from "./right-task-types";
import { RightTaskPanel } from "./RightTaskPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/PAP/issues/PAP-301", search: "", hash: "", state: null }),
  useNavigate: () => vi.fn(),
  Link: ({ to, children, disableIssueQuicklook: _q, state: _s, ...props }: ComponentProps<"a"> & {
    to: string; children?: ReactNode; disableIssueQuicklook?: boolean; state?: unknown;
  }) => <a href={to} {...props}>{children}</a>,
}));

vi.mock("@/components/IssueProperties", () => ({
  IssueProperties: ({
    issue,
    onFocusExecutionDecision,
  }: {
    issue: Issue;
    onFocusExecutionDecision?: () => void;
  }) => (
    <div data-testid="mock-properties">
      Properties for {issue.identifier}
      <button type="button" onClick={onFocusExecutionDecision}>
        Record decision
      </button>
    </div>
  ),
}));
const childRouterLinkClickSpy = vi.fn();

function PlanStub({
  issue,
  isolateUrl,
  locationHash,
  annotationLinkPathname,
}: {
  issue: Issue;
  isolateUrl?: boolean;
  locationHash?: string;
  annotationLinkPathname?: string;
}) {
  const fileViewer = useFileViewer();
  return (
    <div
      data-testid="mock-plan"
      data-isolate-url={String(Boolean(isolateUrl))}
      data-location-hash={locationHash ?? ""}
      data-annotation-link-pathname={annotationLinkPathname ?? ""}
    >
      Plan for {issue.identifier}
      <a
        href="#document-spec"
        onClick={(event) => {
          // Simulates React Router <Link>'s bubble-phase click handler
          event.preventDefault();
          childRouterLinkClickSpy();
        }}
      >
        Nested spec link
      </a>
      <a
        href="#document-spec&thread=thread-42&comment=comment-7"
        onClick={(event) => {
          event.preventDefault();
          childRouterLinkClickSpy();
        }}
      >
        Nested spec annotation link
      </a>
      <button
        type="button"
        onClick={() => fileViewer?.open({ path: "src/retry.ts", line: null, column: null, projectId: null, workspaceId: null, workspace: "auto" })}
      >
        Open workspace file from plan
      </button>
    </div>
  );
}

vi.mock("@/components/issue-properties/IssuePropertiesPlansTab", () => ({
  IssuePropertiesPlansTab: (props: {
    issue: Issue;
    isolateUrl?: boolean;
    locationHash?: string;
    annotationLinkPathname?: string;
  }) => <PlanStub {...props} />,
}));
vi.mock("@/components/issue-properties/IssuePropertiesArtifactsTab", () => ({
  IssuePropertiesArtifactsTab: ({
    issue,
    onOpenDocument,
  }: {
    issue: Issue;
    onOpenDocument: (doc: { key: string; title: string | null }) => void;
  }) => (
    <div data-testid="mock-artifacts">
      <span>Artifacts for {issue.identifier}</span>
      <button type="button" onClick={() => onOpenDocument({ key: "spec", title: "Architecture spec" })}>
        Open spec
      </button>
    </div>
  ),
}));
vi.mock("./TaskDocumentPanel", () => ({
  TaskDocumentPanel: ({
    documentKey,
    issueId,
    isolateUrl,
    locationHash,
    annotationLinkPathname,
  }: {
    documentKey: string;
    issueId: string;
    isolateUrl?: boolean;
    locationHash?: string;
    annotationLinkPathname?: string;
  }) => {
    const peek = useTaskPanelPeek();
    return (
      <div
        data-testid="mock-document"
        data-isolate-url={String(Boolean(isolateUrl))}
        data-location-hash={locationHash ?? ""}
        data-annotation-link-pathname={annotationLinkPathname ?? ""}
      >
        Document {documentKey} on {issueId}
        <button type="button" onClick={() => peek?.open({ taskRef: "PAP-303", title: "Linked task" })}>
          Open linked task PAP-303
        </button>
        <button
          type="button"
          onClick={() => peek?.open({ taskRef: "PAP-302", title: "Root task", hash: "#document-spec" })}
        >
          Open linked doc PAP-302#document-spec
        </button>
      </div>
    );
  },
}));
vi.mock("./TaskAttachmentPanel", () => ({
  TaskAttachmentPanel: ({ attachmentId }: { attachmentId: string }) => {
    const peek = useTaskPanelPeek();
    return (
      <div data-testid="mock-attachment">
        Attachment {attachmentId}
        <button type="button" onClick={() => peek?.open({ taskRef: "PAP-303", title: "Linked task" })}>
          Open linked task PAP-303
        </button>
      </div>
    );
  },
}));
vi.mock("./TaskRecordPanel", () => ({
  TaskRecordPanel: ({ recordId }: { recordId: string }) => (
    <div data-testid="mock-record">Record {recordId}</div>
  ),
}));
vi.mock("./TaskSkillPanel", () => ({
  TaskSkillPanel: ({ skillId }: { skillId: string }) => (
    <div data-testid="mock-skill">Skill {skillId}</div>
  ),
}));
vi.mock("./TaskWorkspaceFilePanel", () => ({
  TaskWorkspaceFilePanel: ({ payload }: { payload: { path: string } }) => (
    <div data-testid="mock-workspace-file">File {payload.path}</div>
  ),
}));
vi.mock("@/hooks/useIssueArtifactUploads", () => ({
  useIssueArtifactUploads: () => ({ upload: vi.fn(), announcement: "" }),
}));

function SubtasksPeekStub({ targetRef, targetTitle }: { targetRef: string; targetTitle: string }) {
  const peek = useTaskPanelPeek();
  return (
    <div data-testid="mock-subtasks">
      <button type="button" onClick={() => peek?.open({ taskRef: targetRef, title: targetTitle })}>
        Peek {targetRef}
      </button>
    </div>
  );
}

const focusExecutionDecisionSpy = vi.fn();

vi.mock("@/pages/IssueDetail", () => ({
  TaskDetailSurface: ({ embeddedPanel }: { embeddedPanel?: EmbeddedTaskPanelHost }) => {
    const [draft, setDraft] = useState("");
    const taskRef = embeddedPanel?.taskRef ?? "UNKNOWN";
    useEffect(() => {
      if (!embeddedPanel?.onSubPanelContextChange) return;
      const issue = {
        id: `id-${taskRef}`,
        companyId: "company-1",
        identifier: taskRef,
        title: `Task ${taskRef}`,
        status: "in_progress",
        priority: "medium",
      } as Issue;
      const ctx: EmbeddedTaskSubPanelContext = {
        taskRef,
        issue,
        childIssues: [],
        onAddSubIssue: vi.fn(),
        onUpdate: vi.fn(),
        onFocusExecutionDecision: focusExecutionDecisionSpy,
        hasActiveRun: false,
        documentEditor: {},
        documents: [],
        planDocument: {
          id: `plan-${taskRef}`,
          companyId: "company-1",
          issueId: issue.id,
          key: "plan",
          title: "Plan",
          format: "markdown",
          body: "# Plan",
          latestRevisionId: "rev-1",
          latestRevisionNumber: 1,
          createdByAgentId: null,
          createdByUserId: null,
          updatedByAgentId: null,
          updatedByUserId: null,
          lockedAt: null,
          lockedByAgentId: null,
          lockedByUserId: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        pluginPanels: [],
        browsers: [],
        browsersError: false,
        tasksTab: {
          count: 1,
          content: <SubtasksPeekStub targetRef="PAP-303" targetTitle="Child task" />,
        },
        onCheckMonitorNow: vi.fn(),
        checkingMonitorNow: false,
        fileTabsEnabled: true,
        openIssueGallery: () => false,
      };
      embeddedPanel.onSubPanelContextChange(ctx);
      return () => embeddedPanel.onSubPanelContextChange?.(null);
    }, [embeddedPanel, taskRef]);

    const handledDocumentRef = useRef<string | null>(null);
    useEffect(() => {
      const hash = embeddedPanel?.targetHash ?? null;
      if (!embeddedPanel || !hash) {
        handledDocumentRef.current = null;
        return;
      }
      if (!hash.startsWith("#document-") || embeddedPanel.documentHashHandled) return;
      const key = `${taskRef}:${embeddedPanel.targetHashKey ?? 0}:${hash}`;
      if (handledDocumentRef.current === key) return;
      handledDocumentRef.current = key;
      const documentKey = hash.slice("#document-".length).split("&")[0]!;
      embeddedPanel.onDocumentHashHandled?.(embeddedPanel.targetHashKey ?? 0);
      embeddedPanel.onOpenPanelView({
        kind: "issue-document",
        documentKey,
        label: documentKey === "plan" ? "Plan" : documentKey,
      });
    }, [
      embeddedPanel,
      embeddedPanel?.documentHashHandled,
      embeddedPanel?.targetHash,
      embeddedPanel?.targetHashKey,
      taskRef,
    ]);

    const handledAttachmentRef = useRef<string | null>(null);
    useEffect(() => {
      const hash = embeddedPanel?.targetHash ?? null;
      if (!embeddedPanel || !hash) {
        handledAttachmentRef.current = null;
        return;
      }
      const params = new URLSearchParams(hash.split("&").slice(1).join("&"));
      const attachmentId = params.get("attachment");
      if (!attachmentId) {
        handledAttachmentRef.current = null;
        return;
      }
      if (embeddedPanel.attachmentHashHandled) return;
      const key = `${taskRef}:${embeddedPanel.targetHashKey ?? 0}:${attachmentId}`;
      if (handledAttachmentRef.current === key) return;
      handledAttachmentRef.current = key;
      embeddedPanel.onAttachmentHashHandled?.(embeddedPanel.targetHashKey ?? 0);
      embeddedPanel.onOpenPanelView({
        kind: "attachment",
        attachmentId,
        label: `Attachment ${attachmentId}`,
      });
    }, [
      embeddedPanel,
      embeddedPanel?.attachmentHashHandled,
      embeddedPanel?.targetHash,
      embeddedPanel?.targetHashKey,
      taskRef,
    ]);

    return (
      <div
        data-testid={`embedded-task-${taskRef}`}
        data-target-hash={embeddedPanel?.targetHash ?? ""}
        data-target-hash-key={String(embeddedPanel?.targetHashKey ?? 0)}
        data-document-hash-handled={String(Boolean(embeddedPanel?.documentHashHandled))}
      >
        <h2>Task {taskRef}</h2>
        <button
          type="button"
          onClick={() => embeddedPanel?.onOpenPanelView({ kind: "issue-document", documentKey: "plan", label: "Plan" })}
        >
          Click plan card
        </button>
        <button
          type="button"
          onClick={() =>
            embeddedPanel?.onOpenPanelView({
              kind: "issue-document",
              documentKey: "plan",
              label: "Plan",
              threadId: "thread-plan",
              commentId: "comment-plan",
            })
          }
        >
          Click plan annotation card
        </button>
        <button
          type="button"
          onClick={() =>
            embeddedPanel?.onOpenPanelView({
              kind: "issue-document",
              documentKey: "spec",
              label: "External spec",
              documentIssueId: "PAP-999",
            })
          }
        >
          Click cross-task doc card
        </button>
        <button
          type="button"
          onClick={() => embeddedPanel?.onOpenPanelView({ kind: "record", recordId: "rec-1", label: "Acme Corp" })}
        >
          Click record card
        </button>
        <button
          type="button"
          onClick={() => embeddedPanel?.onTaskHidden?.()}
        >
          Hide {taskRef}
        </button>
        <textarea
          aria-label={`Composer for ${taskRef}`}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
      </div>
    );
  },
}));

describe("RightTaskPanel", () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
  });

  async function renderPanel(overrides?: Partial<ComponentProps<typeof RightTaskPanel>>) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <RightTaskPanel taskRef="PAP-302" initialTitle="Fix webhook retry" {...overrides} />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
  }

  it("renders the embedded task view with an Open task link up top and drills into sub-views with breadcrumbs while preserving composer state", async () => {
    await renderPanel();

    const openLink = container.querySelector<HTMLAnchorElement>('[data-testid="right-task-open-full"]');
    expect(openLink?.getAttribute("href")).toBe("/issues/PAP-302");
    expect(openLink?.textContent).toContain("Open task");

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Composer for PAP-302"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "Check retry jitter");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(textarea.value).toBe("Check retry jitter");

    // Drill into Plan from the thread
    const planBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Click plan card")!;
    await act(async () => planBtn.click());

    const breadcrumb = container.querySelector('[data-testid="right-task-breadcrumb"]');
    expect(breadcrumb?.textContent).toContain("PAP-302");
    expect(breadcrumb?.textContent).toContain("Plan");
    expect(container.querySelector('[data-testid="mock-plan"]')?.textContent).toContain("Plan for PAP-302");

    // Go back via breadcrumb and confirm the composer draft survived
    const rootCrumb = [...breadcrumb!.querySelectorAll("button")].find((b) => b.textContent === "PAP-302")!;
    await act(async () => rootCrumb.click());
    expect(container.querySelector('[data-testid="right-task-breadcrumb"]')).toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Composer for PAP-302"]')?.value).toBe(
      "Check retry jitter",
    );
  });

  it("supports multi-level drill-down into Tasks -> nested task -> sub-view and updates Open task target", async () => {
    await renderPanel();

    const tasksBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Tasks"))!;
    await act(async () => tasksBtn.click());
    expect(container.querySelector('[data-testid="right-task-breadcrumb"]')?.textContent).toContain("Tasks");

    const peekBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Peek PAP-303")!;
    await act(async () => peekBtn.click());
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }

    const breadcrumb = container.querySelector('[data-testid="right-task-breadcrumb"]');
    expect(breadcrumb?.textContent).toContain("PAP-302");
    expect(breadcrumb?.textContent).toContain("Tasks");
    expect(breadcrumb?.textContent).toContain("PAP-303");

    // Open task now targets the nested active task PAP-303
    const openLink = container.querySelector<HTMLAnchorElement>('[data-testid="right-task-open-full"]');
    expect(openLink?.getAttribute("href")).toBe("/issues/PAP-303");

    // Drill from PAP-303 into its Record
    const recBtn = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="embedded-task-PAP-303"] button')].find(
      (b) => b.textContent === "Click record card",
    )!;
    await act(async () => recBtn.click());
    expect(container.querySelector('[data-testid="mock-record"]')?.textContent).toBe("Record rec-1");
    expect(container.querySelector('[data-testid="right-task-breadcrumb"]')?.textContent).toContain("Acme Corp");

    // Jump all the way back to PAP-302 in one click
    const rootCrumb = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="right-task-breadcrumb"] button')].find(
      (b) => b.textContent === "PAP-302",
    )!;
    await act(async () => rootCrumb.click());
    expect(container.querySelector('[data-testid="right-task-open-full"]')?.getAttribute("href")).toBe("/issues/PAP-302");
  });

  it("combines the back arrow and parent label into a single button across flat and nested breadcrumbs", async () => {
    const onSelect = vi.fn();
    await renderPanel({ parentCrumb: { label: "Tasks", onSelect } });
    const topbar = () => container.querySelector('[data-testid="right-task-topbar"]')!;
    const breadcrumb = () => container.querySelector('[data-testid="right-task-breadcrumb"]')!;
    const back = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Back to"]')!;
    expect(breadcrumb().textContent).toBe("TasksPAP-302");

    const trailContainer = breadcrumb().parentElement!;
    const singleStepButtons = [...trailContainer.querySelectorAll<HTMLButtonElement>("button")];
    expect(singleStepButtons).toHaveLength(1);
    expect(singleStepButtons[0]).toBe(back());
    expect(singleStepButtons[0]!.getAttribute("aria-label")).toBe("Back to Tasks");
    expect(singleStepButtons[0]!.getAttribute("title")).toBe("Back to Tasks");
    expect(singleStepButtons[0]!.textContent).toBe("Tasks");
    expect(singleStepButtons[0]!.querySelector("svg")).not.toBeNull();
    expect(topbar().querySelectorAll('button[aria-label="Back to Tasks"]')).toHaveLength(1);

    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Artifacts"]')!.click());
    expect(breadcrumb().textContent).toBe("TasksPAP-302Artifacts");
    const twoLevelButtons = [...trailContainer.querySelectorAll<HTMLButtonElement>("button")];
    expect(twoLevelButtons).toHaveLength(2);
    expect(twoLevelButtons[0]).toBe(back());
    expect(twoLevelButtons[0]!.getAttribute("aria-label")).toBe("Back to Tasks");
    expect(twoLevelButtons[0]!.textContent).toBe("Tasks");
    expect(twoLevelButtons[0]!.querySelector("svg")).not.toBeNull();
    expect(twoLevelButtons[1]!.textContent).toBe("PAP-302");
    expect(twoLevelButtons[1]!.querySelector("svg")).toBeNull();
    expect(topbar().querySelectorAll('button[aria-label^="Back to"]')).toHaveLength(1);

    const specBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Open spec")!;
    await act(async () => specBtn.click());
    expect(breadcrumb().textContent).toBe("TasksPAP-302ArtifactsArchitecture spec");
    const threeLevelButtons = [...trailContainer.querySelectorAll<HTMLButtonElement>("button")];
    expect(threeLevelButtons).toHaveLength(3);
    expect(threeLevelButtons[0]).toBe(back());
    expect(threeLevelButtons[0]!.getAttribute("aria-label")).toBe("Back to Tasks");
    expect(threeLevelButtons[0]!.textContent).toBe("Tasks");
    expect(threeLevelButtons[0]!.querySelector("svg")).not.toBeNull();
    expect(threeLevelButtons[1]!.textContent).toBe("PAP-302");
    expect(threeLevelButtons[2]!.textContent).toBe("Artifacts");

    await act(async () => threeLevelButtons[1]!.click());
    expect(onSelect).not.toHaveBeenCalled();
    expect(trailContainer.querySelectorAll("button")).toHaveLength(1);
    expect(back().getAttribute("aria-label")).toBe("Back to Tasks");
    expect(back().textContent).toBe("Tasks");

    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Artifacts"]')!.click());
    await act(async () => back().click());
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("combines the back arrow and root task crumb into one button across flat and nested trails without a parent crumb", async () => {
    await renderPanel();

    const artifactsBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Artifacts")!;
    await act(async () => artifactsBtn.click());

    const breadcrumb = () => container.querySelector('[data-testid="right-task-breadcrumb"]')!;
    const trailContainer = breadcrumb().parentElement!;
    const oneLevelButtons = [...trailContainer.querySelectorAll<HTMLButtonElement>("button")];
    expect(oneLevelButtons).toHaveLength(1);
    expect(oneLevelButtons[0]!.getAttribute("aria-label")).toBe("Back to PAP-302");
    expect(oneLevelButtons[0]!.textContent).toBe("PAP-302");
    expect(oneLevelButtons[0]!.querySelector("svg")).not.toBeNull();

    const specBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Open spec")!;
    await act(async () => specBtn.click());
    const twoLevelButtons = [...trailContainer.querySelectorAll<HTMLButtonElement>("button")];
    expect(twoLevelButtons).toHaveLength(2);
    expect(twoLevelButtons[0]!.getAttribute("aria-label")).toBe("Back to PAP-302");
    expect(twoLevelButtons[0]!.textContent).toBe("PAP-302");
    expect(twoLevelButtons[0]!.querySelector("svg")).not.toBeNull();
    expect(twoLevelButtons[1]!.textContent).toBe("Artifacts");
    expect(twoLevelButtons[1]!.querySelector("svg")).toBeNull();

    await act(async () => twoLevelButtons[0]!.click());
    expect(container.querySelector('[data-testid="right-task-breadcrumb"]')).toBeNull();
  });

  it("drills from Artifacts into a document with a 3-level breadcrumb", async () => {
    await renderPanel();

    const artifactsBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Artifacts")!;
    await act(async () => artifactsBtn.click());
    expect(container.querySelector('[data-testid="mock-artifacts"]')).toBeTruthy();

    const specBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Open spec")!;
    await act(async () => specBtn.click());
    const docEl = container.querySelector('[data-testid="mock-document"]');
    expect(docEl?.textContent).toContain("Document spec");
    expect(docEl?.getAttribute("data-isolate-url")).toBe("true");
    const breadcrumb = container.querySelector('[data-testid="right-task-breadcrumb"]')!;
    expect(breadcrumb.textContent).toContain("PAP-302");
    expect(breadcrumb.textContent).toContain("Artifacts");
    expect(breadcrumb.textContent).toContain("Architecture spec");
  });

  it("intercepts nested document links and workspace-file links inside drilled sub-views", async () => {
    await renderPanel();

    const planBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Plan")!;
    await act(async () => planBtn.click());
    const planEl = container.querySelector('[data-testid="mock-plan"]');
    expect(planEl?.getAttribute("data-isolate-url")).toBe("true");

    // Clicking a nested #document-spec link inside Plan pushes it onto the right-panel stack
    // in the capture phase before any child React Router <Link> onClick can navigate the center page.
    childRouterLinkClickSpy.mockClear();
    const nestedLink = container.querySelector<HTMLAnchorElement>('[data-testid="mock-plan"] a[href="#document-spec"]')!;
    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => {
      nestedLink.dispatchEvent(clickEvent);
    });
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(childRouterLinkClickSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mock-document"]')?.textContent).toContain("Document spec");
    expect(container.querySelector('[data-testid="right-task-breadcrumb"]')?.textContent).toContain("spec");

    // Go back to Plan and trigger a workspace-file open via FileViewerContext
    const planCrumb = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="right-task-breadcrumb"] button')].find(
      (b) => b.textContent === "Plan",
    )!;
    await act(async () => planCrumb.click());
    const openFileBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Open workspace file from plan",
    )!;
    await act(async () => openFileBtn.click());
    expect(container.querySelector('[data-testid="mock-workspace-file"]')?.textContent).toBe("File src/retry.ts");
    expect(container.querySelector('[data-testid="right-task-breadcrumb"]')?.textContent).toContain("retry.ts");
  });

  it("returns to the owning task before focusing the execution decision form and closes/pops on task hide", async () => {
    focusExecutionDecisionSpy.mockClear();
    const onClose = vi.fn();
    await renderPanel({ onClose });

    const propsBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Properties")!;
    await act(async () => propsBtn.click());
    expect(container.querySelector('[data-testid="mock-properties"]')).toBeTruthy();

    const recordDecisionBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Record decision",
    )!;
    await act(async () => {
      recordDecisionBtn.click();
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
    expect(container.querySelector('[data-testid="right-task-breadcrumb"]')).toBeNull();
    expect(container.querySelector('[data-right-task-surface="PAP-302"]')?.hasAttribute("hidden")).toBe(false);
    expect(focusExecutionDecisionSpy).toHaveBeenCalledTimes(1);

    // Hiding a nested task pops back to parent without calling onClose
    const tasksBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Tasks"))!;
    await act(async () => tasksBtn.click());
    const peekChild = [...container.querySelectorAll("button")].find((b) => b.textContent === "Peek PAP-303")!;
    await act(async () => peekChild.click());
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    const hideNestedBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Hide PAP-303")!;
    await act(async () => hideNestedBtn.click());
    expect(onClose).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="right-task-open-full"]')?.getAttribute("href")).toBe("/issues/PAP-302");

    // Return to root and hide root task -> invokes onClose instead of navigating center page
    const rootCrumb = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="right-task-breadcrumb"] button')].find(
      (b) => b.textContent === "PAP-302",
    )!;
    await act(async () => rootCrumb.click());
    const hideRootBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Hide PAP-302")!;
    await act(async () => hideRootBtn.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("carries linked discussion thread/comment targets and passes the document's owning task pathname for copied annotation links", async () => {
    await renderPanel();

    // Opening Plan with a thread/comment target forwards the local annotation hash and the right-panel task route
    const planAnnotationBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Click plan annotation card",
    )!;
    await act(async () => planAnnotationBtn.click());
    const planEl = container.querySelector('[data-testid="mock-plan"]');
    expect(planEl?.getAttribute("data-isolate-url")).toBe("true");
    expect(planEl?.getAttribute("data-location-hash")).toBe("#document-plan&thread=thread-plan&comment=comment-plan");
    expect(planEl?.getAttribute("data-annotation-link-pathname")).toBe("/PAP/issues/PAP-302");

    // Clicking a nested annotation link inside Plan carries threadId + commentId into TaskDocumentPanel
    childRouterLinkClickSpy.mockClear();
    const nestedAnnotationLink = container.querySelector<HTMLAnchorElement>(
      '[data-testid="mock-plan"] a[href="#document-spec&thread=thread-42&comment=comment-7"]',
    )!;
    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => {
      nestedAnnotationLink.dispatchEvent(clickEvent);
    });
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(childRouterLinkClickSpy).not.toHaveBeenCalled();
    const docEl = container.querySelector('[data-testid="mock-document"]');
    expect(docEl?.getAttribute("data-location-hash")).toBe("#document-spec&thread=thread-42&comment=comment-7");
    expect(docEl?.getAttribute("data-annotation-link-pathname")).toBe("/PAP/issues/PAP-302");
    expect(window.location.hash).toBe("");

    // Opening a document owned by another task passes that owning task's route to the annotation link helper
    const rootCrumb = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="right-task-breadcrumb"] button')].find(
      (b) => b.textContent === "PAP-302",
    )!;
    await act(async () => rootCrumb.click());
    const crossTaskDocBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Click cross-task doc card",
    )!;
    await act(async () => crossTaskDocBtn.click());
    expect(container.querySelector('[data-testid="mock-document"]')?.getAttribute("data-annotation-link-pathname")).toBe(
      "/PAP/issues/PAP-999",
    );
  });

  it("forwards target hash destinations to the embedded task surface and preserves them on Open task", async () => {
    await renderPanel({
      initialHash: "#interaction-dec-9",
      initialHashKey: 1,
    });

    const surface = container.querySelector('[data-testid="embedded-task-PAP-302"]')!;
    expect(surface.getAttribute("data-target-hash")).toBe("#interaction-dec-9");
    expect(surface.getAttribute("data-target-hash-key")).toBe("1");
    expect(container.querySelector('[data-testid="right-task-open-full"]')?.getAttribute("href")).toBe(
      "/issues/PAP-302#interaction-dec-9",
    );

    // Navigating to a new hash on the same mounted task updates targetHash and key
    await renderPanel({
      initialHash: "#comment-42",
      initialHashKey: 2,
    });
    expect(surface.getAttribute("data-target-hash")).toBe("#comment-42");
    expect(surface.getAttribute("data-target-hash-key")).toBe("2");
    expect(container.querySelector('[data-testid="right-task-open-full"]')?.getAttribute("href")).toBe(
      "/issues/PAP-302#comment-42",
    );
  });

  it("does not replay an already-handled document hash when remounting with a restored stack", async () => {
    let savedStack: RightTaskStackEntry[] | undefined;
    await renderPanel({
      initialHash: "#document-spec",
      initialHashKey: 1,
      onStackChange: (next) => {
        savedStack = next;
      },
    });

    // Opening task A via #document-spec opens the document subview and marks the hash handled.
    expect(container.querySelector('[data-testid="mock-document"]')?.textContent).toContain("Document spec on id-PAP-302");
    expect(savedStack?.[0]?.view.kind).toBe("task");
    if (savedStack?.[0]?.view.kind === "task") {
      expect(savedStack[0].view.handledDocumentHashKey).toBe(1);
    }

    // Follow a link from the document to task B (PAP-303).
    const openLinkedTaskBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Open linked task PAP-303",
    )!;
    await act(async () => openLinkedTaskBtn.click());
    expect(container.querySelector('[data-right-task-surface="PAP-303"]')?.hasAttribute("hidden")).toBe(false);
    expect(savedStack?.map((entry) => entry.id)).toEqual([
      "task:PAP-302",
      "PAP-302:document:spec",
      "task:PAP-303",
    ]);

    // Simulate switching tabs in TaskSidePanel (unmount) and switching back (remount with savedStack).
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await renderPanel({
      initialHash: "#document-spec",
      initialHashKey: 1,
      initialStack: savedStack,
      onStackChange: (next) => {
        savedStack = next;
      },
    });

    // Task B must remain the active top view; task A must not replay #document-spec.
    expect(container.querySelector('[data-right-task-surface="PAP-303"]')?.hasAttribute("hidden")).toBe(false);
    expect(container.querySelector('[data-testid="mock-document"]')).toBeNull();
    expect(savedStack?.map((entry) => entry.id)).toEqual([
      "task:PAP-302",
      "PAP-302:document:spec",
      "task:PAP-303",
    ]);

    // A new explicit document hash request (incremented initialHashKey) still opens that document.
    await renderPanel({
      initialHash: "#document-plan",
      initialHashKey: 2,
      initialStack: savedStack,
      onStackChange: (next) => {
        savedStack = next;
      },
    });
    expect(container.querySelector('[data-testid="mock-plan"]')?.textContent).toContain("Plan for PAP-302");
  });

  it("does not replay an already-handled attachment decision hash when remounting with a restored stack", async () => {
    let savedStack: RightTaskStackEntry[] | undefined;
    await renderPanel({
      initialHash: "#interaction-dec-1&attachment=att-1",
      initialHashKey: 1,
      onStackChange: (next) => {
        savedStack = next;
      },
    });

    // Opening task A via an attachment decision hash opens the attachment subview and marks it handled.
    expect(container.querySelector('[data-testid="mock-attachment"]')?.textContent).toContain("Attachment att-1");
    expect(savedStack?.[0]?.view.kind).toBe("task");
    if (savedStack?.[0]?.view.kind === "task") {
      expect(savedStack[0].view.handledAttachmentHashKey).toBe(1);
    }

    // Follow a link from the attachment to task B (PAP-303).
    const openLinkedTaskBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Open linked task PAP-303",
    )!;
    await act(async () => openLinkedTaskBtn.click());
    expect(container.querySelector('[data-right-task-surface="PAP-303"]')?.hasAttribute("hidden")).toBe(false);
    expect(savedStack?.map((entry) => entry.id)).toEqual([
      "task:PAP-302",
      "PAP-302:attachment:att-1",
      "task:PAP-303",
    ]);

    // Simulate switching tabs in TaskSidePanel (unmount) and switching back (remount with savedStack).
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await renderPanel({
      initialHash: "#interaction-dec-1&attachment=att-1",
      initialHashKey: 1,
      initialStack: savedStack,
      onStackChange: (next) => {
        savedStack = next;
      },
    });

    // Task B must remain the active top view; task A must not replay att-1.
    expect(container.querySelector('[data-right-task-surface="PAP-303"]')?.hasAttribute("hidden")).toBe(false);
    expect(container.querySelector('[data-testid="mock-attachment"]')).toBeNull();
    expect(savedStack?.map((entry) => entry.id)).toEqual([
      "task:PAP-302",
      "PAP-302:attachment:att-1",
      "task:PAP-303",
    ]);

    // A new explicit attachment hash request (incremented initialHashKey) still opens that attachment.
    await renderPanel({
      initialHash: "#interaction-dec-2&attachment=att-2",
      initialHashKey: 2,
      initialStack: savedStack,
      onStackChange: (next) => {
        savedStack = next;
      },
    });
    expect(container.querySelector('[data-testid="mock-attachment"]')?.textContent).toContain("Attachment att-2");
  });

  it("reopens a root task's same document when linked back from a nested task's document without hash-key collision", async () => {
    await renderPanel({
      initialHash: "#document-spec",
      initialHashKey: 1,
    });

    // Task A opens its document with root hash key 1.
    expect(container.querySelector('[data-testid="mock-document"]')?.textContent).toContain("Document spec on id-PAP-302");

    // Follow a hashless link from task A's document to task B (PAP-303).
    const openTaskB = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Open linked task PAP-303",
    )!;
    await act(async () => openTaskB.click());
    expect(container.querySelector('[data-right-task-surface="PAP-303"]')?.hasAttribute("hidden")).toBe(false);

    // Open task B's document via Artifacts -> Open spec.
    const artifactsBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Artifacts"]')!;
    await act(async () => artifactsBtn.click());
    const openSpecBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Open spec")!;
    await act(async () => openSpecBtn.click());
    expect(container.querySelector('[data-testid="mock-document"]')?.textContent).toContain("Document spec on id-PAP-303");

    // Follow a hash-bearing link from task B's document back to task A's same document (#document-spec).
    const returnToTaskADoc = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Open linked doc PAP-302#document-spec",
    )!;
    await act(async () => returnToTaskADoc.click());

    // Task A stayed mounted, so its subview hash key must not collide with root key 1; document spec must reopen.
    expect(container.querySelector('[data-testid="mock-document"]')?.textContent).toContain("Document spec on id-PAP-302");
  });
});
