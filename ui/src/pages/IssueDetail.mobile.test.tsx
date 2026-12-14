// @vitest-environment jsdom
import { AGENT, BASE_ISSUE, CHAT_ISSUE, COMPANY_ID, setupMobileIssueDetailHarness } from "./IssueDetail.mobile.test-fixture";
import { act } from "react";
import type { Root } from "react-dom/client";
import { Route, Routes, useNavigate } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { BreadcrumbBar } from "../components/BreadcrumbBar";
import { useToastState } from "../context/ToastContext";
import { getRecentTasksStorageKey, readRecentTasks, recordRecentTask } from "../lib/recent-tasks";
import { IssueDetail, TaskDetailSurface } from "./IssueDetail";

describe("IssueDetail & AgentChat mobile parity", () => {
  const fixture = setupMobileIssueDetailHarness();
  const { Harness, flush, testState } = fixture;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    ({ container, root } = fixture);
  });

  it("exposes mobile Properties sheet trigger, BreadcrumbBar properties toggle, and More task actions menu on Streamlined IssueDetail", async () => {
    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794">
          <BreadcrumbBar showPropertiesToggle={false} />
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    const moreButton = container.querySelector<HTMLButtonElement>('button[aria-label="More task actions"]');
    expect(moreButton).not.toBeNull();
    expect(moreButton!.closest(".hidden")).toBeNull();

    await act(async () => {
      moreButton!.click();
    });
    await flush();
    expect(document.body.textContent).toContain("Add subtask");
    expect(document.body.textContent).toContain("Copy as markdown");
    expect(document.body.textContent).toContain("Hide this task");

    const mobilePropsBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Properties"]');
    expect(mobilePropsBtn).not.toBeNull();
    expect(document.querySelector('[data-testid="mobile-task-side-panel"]')).toBeNull();

    await act(async () => {
      mobilePropsBtn!.click();
    });
    await flush();
    expect(document.querySelector('[data-testid="mobile-task-side-panel"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="task-side-panel-sentinel"]')?.textContent).toContain("PAP-6794");

    const hideToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Hide properties"]');
    expect(hideToggle).not.toBeNull();
    await act(async () => {
      hideToggle!.click();
    });
    await flush();
    expect(document.querySelector('[data-testid="mobile-task-side-panel"]')).toBeNull();

    const showToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Show properties"]');
    expect(showToggle).not.toBeNull();
    await act(async () => {
      showToggle!.click();
    });
    await flush();
    expect(document.querySelector('[data-testid="mobile-task-side-panel"]')).not.toBeNull();
  });

  it("changes task status from the breadcrumb status glyph like the task header", async () => {
    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794">
          <div data-testid="breadcrumb-host">
            <BreadcrumbBar showPropertiesToggle={false} />
          </div>
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    const breadcrumbHost = container.querySelector('[data-testid="breadcrumb-host"]')!;
    const statusTrigger = breadcrumbHost.querySelector<HTMLButtonElement>('button[aria-label^="Change status"]');
    expect(statusTrigger).not.toBeNull();

    await act(async () => {
      statusTrigger!.click();
    });
    await flush();
    const doneOption = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.trim().endsWith("Done") && button.closest("[data-radix-popper-content-wrapper]"));
    expect(doneOption).toBeDefined();

    await act(async () => {
      doneOption!.click();
    });
    await flush();

    const patchCall = vi.mocked(globalThis.fetch).mock.calls.find(([input, init]) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return (init?.method ?? "GET").toUpperCase() === "PATCH"
        && new URL(rawUrl, "http://localhost").pathname.startsWith("/api/issues/");
    });
    expect(patchCall).toBeDefined();
    expect(JSON.parse(String(patchCall![1]!.body))).toMatchObject({ status: "done" });
  });

  it("returns to the inbox without a toast after archiving from task detail", async () => {
    function InboxAfterArchive() {
      const toasts = useToastState();
      return <div data-testid="archive-result">{JSON.stringify(toasts.map((toast) => toast.title))}</div>;
    }

    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794?from=inbox">
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
            <Route path="/inbox" element={<InboxAfterArchive />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    const moreButton = container.querySelector<HTMLButtonElement>('button[aria-label="More task actions"]');
    expect(moreButton).not.toBeNull();
    await act(async () => {
      moreButton!.click();
    });
    const archiveButton = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.trim() === "Archive from inbox");
    expect(archiveButton).toBeDefined();
    await act(async () => {
      archiveButton!.click();
    });
    await flush();

    expect(container.querySelector('[data-testid="archive-result"]')?.textContent).toBe("[]");
  });

  it("opens the mobile properties Sheet when clicking Show properties on mobile AgentChat", async () => {
    testState.issue = CHAT_ISSUE;

    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/chats/chief-of-staff">
          <BreadcrumbBar showPropertiesToggle />
          <TaskDetailSurface
            conversation={{
              agent: AGENT,
              issue: CHAT_ISSUE,
              ensureIssue: async () => CHAT_ISSUE,
            }}
          />
        </Harness>,
      );
    });
    await flush();

    const showToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Show properties"]');
    expect(showToggle).not.toBeNull();
    expect(document.querySelector('[data-testid="mobile-task-side-panel"]')).toBeNull();

    await act(async () => {
      showToggle!.click();
    });
    await flush();

    expect(document.querySelector('[data-testid="mobile-task-side-panel"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="task-side-panel-sentinel"]')?.textContent).toContain("PAP-9001");
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Hide properties"]')).not.toBeNull();
  });

  it("does not move an existing Recents task to the top when opened passively", async () => {
    const storageKey = getRecentTasksStorageKey(COMPANY_ID, "user-1");
    const newerIssue: Issue = {
      ...BASE_ISSUE,
      id: "33333333-3333-4333-8333-333333333333",
      identifier: "PAP-6795",
      title: "Newer active task",
      updatedAt: new Date("2026-08-02T12:00:00Z"),
    };
    recordRecentTask(BASE_ISSUE, "user-1", 1_000);
    recordRecentTask(newerIssue, "user-1", 2_000);

    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794">
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    const entries = readRecentTasks(storageKey, COMPANY_ID);
    expect(entries.map((entry) => entry.id)).toEqual([newerIssue.id, BASE_ISSUE.id]);
    expect(entries[1]?.recordedAt).toBe(1_000);
  });

  it("promotes a Recents task when the user posts a comment and preserves promotion across navigation", async () => {
    const storageKey = getRecentTasksStorageKey(COMPANY_ID, "user-1");
    const newerIssue: Issue = {
      ...BASE_ISSUE,
      id: "33333333-3333-4333-8333-333333333333",
      identifier: "PAP-6795",
      title: "Newer active task",
      updatedAt: new Date("2026-08-02T12:00:00Z"),
    };
    testState.issuesByRef = {
      "PAP-6794": BASE_ISSUE,
      [BASE_ISSUE.id]: BASE_ISSUE,
      "PAP-6795": newerIssue,
      [newerIssue.id]: newerIssue,
    };
    recordRecentTask(BASE_ISSUE, "user-1", 1_000);
    recordRecentTask(newerIssue, "user-1", 2_000);

    const commentCreatedAt = "2026-08-03T12:00:00.000Z";
    let resolveCommentPost: ((response: Response) => void) | null = null;
    testState.onPostComment = () =>
      new Promise<Response>((resolve) => {
        resolveCommentPost = resolve;
      });

    let navigateTo: ((to: string) => void) | null = null;
    function NavigationCapture() {
      navigateTo = useNavigate();
      return null;
    }

    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794">
          <NavigationCapture />
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    // Passive open kept the existing order intact.
    expect(readRecentTasks(storageKey, COMPANY_ID).map((entry) => entry.id)).toEqual([
      newerIssue.id,
      BASE_ISSUE.id,
    ]);

    const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="mock-markdown-editor"]');
    expect(editor).not.toBeNull();
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(editor, "Explicit follow-up comment");
      editor!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();

    const sendButton = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]');
    expect(sendButton).not.toBeNull();
    expect(sendButton!.disabled).toBe(false);

    await act(async () => {
      sendButton!.click();
    });
    await flush();
    expect(resolveCommentPost).not.toBeNull();

    // Navigate to another task before the comment POST resolves.
    await act(async () => {
      navigateTo!("/PAP/issues/PAP-6795");
    });
    await flush();

    await act(async () => {
      resolveCommentPost!(
        new Response(
          JSON.stringify({
            id: "44444444-4444-4444-8444-444444444444",
            companyId: COMPANY_ID,
            issueId: BASE_ISSUE.id,
            authorAgentId: null,
            authorUserId: "user-1",
            body: "Explicit follow-up comment",
            createdAt: commentCreatedAt,
            updatedAt: commentCreatedAt,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });
    await flush();

    const entries = readRecentTasks(storageKey, COMPANY_ID);
    expect(entries.map((entry) => entry.id)).toEqual([BASE_ISSUE.id, newerIssue.id]);
    expect(entries[0]?.recordedAt).toBe(new Date(commentCreatedAt).getTime());
  });

  it("renders the human approval decision card on an in-review issue and submits a fenced approval in one PATCH", async () => {
    const stageId = "77777777-7777-4777-8777-777777777777";
    const stageAttemptId = "99999999-9999-4999-8999-999999999999";
    const approvalIssue: Issue = {
      ...BASE_ISSUE,
      status: "in_review",
      assigneeAgentId: null,
      assigneeUserId: "user-1",
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageAttemptId: stageAttemptId,
        currentStageIndex: 0,
        currentStageType: "approval",
        currentParticipant: { type: "user", agentId: null, userId: "user-1" },
        returnAssignee: { type: "agent", agentId: AGENT.id, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    testState.issue = approvalIssue;
    testState.issuesByRef = {
      [approvalIssue.id]: approvalIssue,
      [approvalIssue.identifier!]: approvalIssue,
    };

    const patchPayloads: Array<Record<string, unknown>> = [];
    testState.onPatchIssue = (_pathname, init) => {
      const payload = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      patchPayloads.push(payload);
      const updatedIssue: Issue = {
        ...approvalIssue,
        status: "done",
        executionState: {
          ...approvalIssue.executionState!,
          status: "completed",
          currentStageAttemptId: null,
          completedStageIds: [stageId],
          lastDecisionOutcome: "approved",
        },
      };
      testState.issue = updatedIssue;
      testState.issuesByRef[approvalIssue.id] = updatedIssue;
      testState.issuesByRef[approvalIssue.identifier!] = updatedIssue;
      return new Response(
        JSON.stringify({
          ...updatedIssue,
          changes: { status: { from: "in_review", to: "done" } },
          comment: {
            id: "88888888-8888-4888-8888-888888888888",
            companyId: COMPANY_ID,
            issueId: approvalIssue.id,
            authorAgentId: null,
            authorUserId: "user-1",
            body: String(payload.comment ?? ""),
            createdAt: "2026-08-03T12:00:00.000Z",
            updatedAt: "2026-08-03T12:00:00.000Z",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794">
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    const card = container.querySelector('[data-testid="execution-stage-decision-card"]');
    const note = container.querySelector<HTMLTextAreaElement>('[data-testid="execution-stage-decision-note"]');
    const approveBtn = container.querySelector<HTMLButtonElement>('[data-testid="execution-stage-approve"]');
    expect(card).not.toBeNull();
    expect(note).not.toBeNull();
    expect(approveBtn?.disabled).toBe(true);

    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(note, "Approved for Cloud rollout.");
      note!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    expect(approveBtn?.disabled).toBe(false);

    await act(async () => {
      approveBtn!.click();
    });
    await flush();

    expect(patchPayloads).toEqual([
      {
        status: "done",
        comment: "Approved for Cloud rollout.",
        expectedExecutionStageId: stageId,
        expectedExecutionStageAttemptId: stageAttemptId,
      },
    ]);
    expect(container.querySelector('[data-testid="execution-stage-decision-card"]')).toBeNull();
    expect(container.textContent).toContain("Approved for Cloud rollout.");
  });

  it("redirects status-picker Done and In Progress selections and the side-panel jump action to the decision note without a comment-less PATCH", async () => {
    const stageId = "77777777-7777-4777-8777-777777777777";
    const stageAttemptId = "99999999-9999-4999-8999-999999999999";
    const approvalIssue: Issue = {
      ...BASE_ISSUE,
      status: "in_review",
      assigneeAgentId: null,
      assigneeUserId: "user-1",
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageAttemptId: stageAttemptId,
        currentStageIndex: 0,
        currentStageType: "approval",
        currentParticipant: { type: "user", agentId: null, userId: "user-1" },
        returnAssignee: { type: "agent", agentId: AGENT.id, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    testState.issue = approvalIssue;
    testState.issuesByRef = {
      [approvalIssue.id]: approvalIssue,
      [approvalIssue.identifier!]: approvalIssue,
    };

    const patchPayloads: Array<Record<string, unknown>> = [];
    testState.onPatchIssue = (_pathname, init) => {
      const payload = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      patchPayloads.push(payload);
      return new Response(
        JSON.stringify({ ...approvalIssue, ...payload, changes: {} }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794">
          <BreadcrumbBar showPropertiesToggle={false} />
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    const note = container.querySelector<HTMLTextAreaElement>('[data-testid="execution-stage-decision-note"]')!;
    const statusTrigger = container.querySelector<HTMLButtonElement>('button[aria-label^="Change status"]')!;
    expect(note).not.toBeNull();
    expect(statusTrigger).not.toBeNull();

    // Selecting Done in the status picker focuses the decision note without issuing a PATCH.
    await act(async () => {
      statusTrigger.click();
    });
    await flush();
    const doneOption = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim().endsWith("Done") && btn.closest("[data-radix-popper-content-wrapper]"),
    );
    expect(doneOption).toBeDefined();
    await act(async () => {
      doneOption!.click();
    });
    await flush();
    expect(patchPayloads).toEqual([]);
    expect(document.activeElement).toBe(note);

    // Selecting In Progress also routes to the decision note when changes can be requested.
    note.blur();
    await act(async () => {
      statusTrigger.click();
    });
    await flush();
    const inProgressOption = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim().endsWith("In Progress") && btn.closest("[data-radix-popper-content-wrapper]"),
    );
    expect(inProgressOption).toBeDefined();
    await act(async () => {
      inProgressOption!.click();
    });
    await flush();
    expect(patchPayloads).toEqual([]);
    expect(document.activeElement).toBe(note);

    // Opening Properties and triggering the wired jump action focuses the decision note.
    note.blur();
    const mobilePropsBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Properties"]')!;
    await act(async () => {
      mobilePropsBtn.click();
    });
    await flush();
    const jumpBtn = document.querySelector<HTMLButtonElement>('[data-testid="mock-side-panel-focus-decision"]')!;
    expect(jumpBtn).not.toBeNull();
    await act(async () => {
      jumpBtn.click();
    });
    await flush();
    expect(document.activeElement).toBe(note);
  });

  it("renders the external connection banner once inside the scrollable thread header on mobile and preserves unsent drafts across breakpoint changes", async () => {
    testState.chatBinding = {
      endpointId: "endpoint-gh",
      provider: "github",
      botLabel: "Paperclip",
      externalLabel: "paperclipai/paperclip",
      externalUrl: "https://github.com/paperclipai/paperclip/pull/24464",
      conversationId: "conv-gh",
      publicationState: null,
      assignedAgentLocked: true,
    };

    const renderPage = () => (
      <Harness initialEntry="/PAP/issues/PAP-6794">
        <BreadcrumbBar showPropertiesToggle={false} />
        <Routes>
          <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
        </Routes>
      </Harness>
    );

    await act(async () => {
      root.render(renderPage());
    });
    await flush();

    const mobileBanners = container.querySelectorAll('section[aria-label="External conversation"]');
    const threadHeader = container.querySelector('[data-testid="task-chat-thread-header"]');
    expect(mobileBanners).toHaveLength(1);
    expect(threadHeader).not.toBeNull();
    expect(threadHeader?.contains(mobileBanners[0] ?? null)).toBe(true);

    // Open the composer and type an unsent draft on mobile.
    const sendButton = Array.from(mobileBanners[0]!.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Send to channel",
    )!;
    await act(async () => {
      sendButton.click();
    });
    await flush();

    const mobileTextarea = container.querySelector<HTMLTextAreaElement>("#external-board-update");
    expect(mobileTextarea).not.toBeNull();
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setNativeValue?.call(mobileTextarea, "Draft update before rotation");
      mobileTextarea!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    expect(mobileTextarea?.value).toBe("Draft update before rotation");

    // Crossing the 768px breakpoint moves the banner out of the thread header without losing the draft.
    testState.isMobile = false;
    await act(async () => {
      root.render(renderPage());
    });
    await flush();

    const desktopBanners = container.querySelectorAll('section[aria-label="External conversation"]');
    const desktopThreadHeader = container.querySelector('[data-testid="task-chat-thread-header"]');
    expect(desktopBanners).toHaveLength(1);
    expect(desktopThreadHeader).not.toBeNull();
    expect(desktopThreadHeader?.contains(desktopBanners[0] ?? null)).toBe(false);
    const desktopTextarea = container.querySelector<HTMLTextAreaElement>("#external-board-update");
    expect(desktopTextarea).not.toBeNull();
    expect(desktopTextarea?.value).toBe("Draft update before rotation");
  });
});
