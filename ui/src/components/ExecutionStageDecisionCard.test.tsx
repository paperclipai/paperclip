// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionStageDecisionCard } from "./ExecutionStageDecisionCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STAGE_1_ID = "11111111-1111-4111-8111-111111111111";
const STAGE_2_ID = "22222222-2222-4222-8222-222222222222";
const ATTEMPT_1_ID = "44444444-4444-4444-8444-444444444444";
const ATTEMPT_2_ID = "55555555-5555-4555-8555-555555555555";
const AGENT_ID = "33333333-3333-4333-8333-333333333333";

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    companyId: "company-1",
    identifier: "TASK-1",
    title: "Review task updates",
    status: "in_review",
    priority: "medium",
    assigneeAgentId: null,
    assigneeUserId: "approver-1",
    executionState: {
      status: "pending",
      currentStageId: STAGE_1_ID,
      currentStageAttemptId: ATTEMPT_1_ID,
      currentStageIndex: 0,
      currentStageType: "approval",
      currentParticipant: { type: "user", agentId: null, userId: "approver-1" },
      returnAssignee: { type: "agent", agentId: AGENT_ID, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    },
    ...overrides,
  } as Issue;
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("ExecutionStageDecisionCard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("renders nothing when the signed-in user is not the pending stage participant", () => {
    const onSubmit = vi.fn(async () => true);
    act(() => {
      root.render(
        <ExecutionStageDecisionCard
          issue={makeIssue()}
          currentUserId="someone-else"
          onSubmit={onSubmit}
        />,
      );
    });
    expect(container.textContent).toBe("");
  });

  it("requires a non-blank note and submits a fenced approval once even on double click", async () => {
    let resolveSubmit!: (ok: boolean) => void;
    const onSubmit = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveSubmit = resolve;
    }));

    act(() => {
      root.render(
        <ExecutionStageDecisionCard
          issue={makeIssue()}
          currentUserId="approver-1"
          onSubmit={onSubmit}
        />,
      );
    });

    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="execution-stage-decision-note"]');
    const approveBtn = container.querySelector<HTMLButtonElement>('[data-testid="execution-stage-approve"]');
    const requestChangesBtn = container.querySelector<HTMLButtonElement>('[data-testid="execution-stage-request-changes"]');

    expect(container.textContent).toContain("Approval required");
    expect(textarea).not.toBeNull();
    expect(approveBtn?.disabled).toBe(true);
    expect(requestChangesBtn?.disabled).toBe(true);

    act(() => setTextareaValue(textarea!, "   "));
    expect(approveBtn?.disabled).toBe(true);

    act(() => setTextareaValue(textarea!, "  Approved for launch.  "));
    expect(approveBtn?.disabled).toBe(false);
    expect(requestChangesBtn?.disabled).toBe(false);

    await act(async () => {
      approveBtn!.click();
      approveBtn!.click();
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({
      status: "done",
      comment: "Approved for launch.",
      expectedExecutionStageId: STAGE_1_ID,
      expectedExecutionStageAttemptId: ATTEMPT_1_ID,
    });
    expect(approveBtn?.disabled).toBe(true);
    expect(requestChangesBtn?.disabled).toBe(true);

    await act(async () => {
      resolveSubmit(true);
    });
    // Stays disabled until stage actually advances from props to prevent duplicate submits on the same stage.
    expect(approveBtn?.disabled).toBe(true);
  });

  it("re-enables and preserves the decision note when submission fails", async () => {
    const onSubmit = vi.fn(async () => false);

    act(() => {
      root.render(
        <ExecutionStageDecisionCard
          issue={makeIssue()}
          currentUserId="approver-1"
          onSubmit={onSubmit}
        />,
      );
    });

    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="execution-stage-decision-note"]')!;
    const approveBtn = container.querySelector<HTMLButtonElement>('[data-testid="execution-stage-approve"]')!;

    act(() => setTextareaValue(textarea, "Keep this note on failure"));
    await act(async () => {
      approveBtn.click();
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe("Keep this note on failure");
    expect(approveBtn.disabled).toBe(false);
  });

  it("sends status in_progress with trimmed comment when requesting changes", async () => {
    const onSubmit = vi.fn(async () => true);

    act(() => {
      root.render(
        <ExecutionStageDecisionCard
          issue={makeIssue({
            executionState: {
              ...makeIssue().executionState!,
              currentStageType: "review",
            },
          })}
          currentUserId="approver-1"
          onSubmit={onSubmit}
        />,
      );
    });

    expect(container.textContent).toContain("Review required");
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="execution-stage-decision-note"]')!;
    const requestChangesBtn = container.querySelector<HTMLButtonElement>('[data-testid="execution-stage-request-changes"]')!;

    act(() => setTextareaValue(textarea, "  Please tighten spacing.  "));
    await act(async () => {
      requestChangesBtn.click();
    });

    expect(onSubmit).toHaveBeenCalledWith({
      status: "in_progress",
      comment: "Please tighten spacing.",
      expectedExecutionStageId: STAGE_1_ID,
      expectedExecutionStageAttemptId: ATTEMPT_1_ID,
    });
  });

  it("hides Request changes when the stage has no return assignee", () => {
    const onSubmit = vi.fn(async () => true);

    act(() => {
      root.render(
        <ExecutionStageDecisionCard
          issue={makeIssue({
            executionState: {
              ...makeIssue().executionState!,
              returnAssignee: null,
            },
          })}
          currentUserId="approver-1"
          onSubmit={onSubmit}
        />,
      );
    });

    expect(container.querySelector('[data-testid="execution-stage-approve"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="execution-stage-request-changes"]')).toBeNull();
  });

  it("clears the note and unlocks actions when a new stage becomes pending", async () => {
    const onSubmit = vi.fn(async () => true);

    act(() => {
      root.render(
        <ExecutionStageDecisionCard
          issue={makeIssue()}
          currentUserId="approver-1"
          onSubmit={onSubmit}
        />,
      );
    });

    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="execution-stage-decision-note"]')!;
    act(() => setTextareaValue(textarea, "Stage 1 approved"));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="execution-stage-approve"]')!.click();
    });

    act(() => {
      root.render(
        <ExecutionStageDecisionCard
          issue={makeIssue({
            executionState: {
              ...makeIssue().executionState!,
              currentStageId: STAGE_2_ID,
              currentStageIndex: 1,
            },
          })}
          currentUserId="approver-1"
          onSubmit={onSubmit}
        />,
      );
    });

    const nextTextarea = container.querySelector<HTMLTextAreaElement>('[data-testid="execution-stage-decision-note"]')!;
    expect(nextTextarea.value).toBe("");
    act(() => setTextareaValue(nextTextarea, "Stage 2 approved"));
    expect(container.querySelector<HTMLButtonElement>('[data-testid="execution-stage-approve"]')!.disabled).toBe(false);
  });

  it("clears the note and unlocks actions when the same stage enters a new pending attempt", async () => {
    const onSubmit = vi.fn(async () => true);

    act(() => {
      root.render(
        <ExecutionStageDecisionCard
          issue={makeIssue()}
          currentUserId="approver-1"
          onSubmit={onSubmit}
        />,
      );
    });

    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="execution-stage-decision-note"]')!;
    act(() => setTextareaValue(textarea, "Round 1 changes requested"));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="execution-stage-request-changes"]')!.click();
    });
    expect(container.querySelector<HTMLButtonElement>('[data-testid="execution-stage-approve"]')!.disabled).toBe(true);

    act(() => {
      root.render(
        <ExecutionStageDecisionCard
          issue={makeIssue({
            executionState: {
              ...makeIssue().executionState!,
              currentStageAttemptId: ATTEMPT_2_ID,
            },
          })}
          currentUserId="approver-1"
          onSubmit={onSubmit}
        />,
      );
    });

    const nextTextarea = container.querySelector<HTMLTextAreaElement>('[data-testid="execution-stage-decision-note"]')!;
    expect(nextTextarea.value).toBe("");
    act(() => setTextareaValue(nextTextarea, "Round 2 approved"));
    expect(container.querySelector<HTMLButtonElement>('[data-testid="execution-stage-approve"]')!.disabled).toBe(false);
  });
});
