// @vitest-environment jsdom
import { act, forwardRef, useEffect, useImperativeHandle, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem, IssueThreadInteraction } from "@paperclipai/shared";
import type { MarkdownEditorRef } from "@/components/MarkdownEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const editorSpy = vi.hoisted(() => ({
  mounts: 0,
  focusCalls: 0,
  respondToInteraction: vi.fn(),
}));

vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: forwardRef<
    MarkdownEditorRef,
    {
      value: string;
      onChange: (value: string) => void;
      placeholder?: string;
      readOnly?: boolean;
      onSubmit?: () => void;
    }
  >(function MockMarkdownEditor({ value, onChange, placeholder, readOnly, onSubmit }, ref) {
    useEffect(() => {
      editorSpy.mounts += 1;
    }, []);
    useImperativeHandle(ref, () => ({
      focus: () => {
        editorSpy.focusCalls += 1;
      },
      insertMarkdown: (md: string) => {
        onChange(`${value}${md}`);
      },
      clear: () => {
        onChange("");
      },
    }), [onChange, value]);
    return (
      <textarea
        data-testid="mock-markdown-editor"
        value={value}
        placeholder={placeholder}
        readOnly={readOnly}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            onSubmit?.();
          }
        }}
      />
    );
  }),
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: true, userId: "user-1" }),
}));

vi.mock("@/components/AttentionCloseMenu", () => ({
  useAttentionActionConfirmation: () => async () => {},
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, className }: { to: string; children: React.ReactNode; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listInteractions: vi.fn().mockResolvedValue([]),
    acceptInteraction: vi.fn(),
    rejectInteraction: vi.fn(),
    respondToInteraction: (...args: unknown[]) => editorSpy.respondToInteraction(...args),
    submitInteractionVerdicts: vi.fn(),
    submitInteractionDecision: vi.fn(),
    cancelInteraction: vi.fn(),
    uploadAttachment: vi.fn(),
  },
}));

// Load the card resolver before timing editor activation on a cold module cache.
import "@/components/AttentionInteractionResolver";
import { CoordinatorChatPendingQuestion } from "@/components/coordinator/CoordinatorChatPendingQuestions";
import { ThemeProvider } from "@/context/ThemeContext";
import { queryKeys } from "@/lib/queryKeys";
import { TaskChatRichInput } from "./TaskChatRichInput";

function makePendingTextQuestionItem(index: number): AttentionItem {
  const issueId = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const interactionId = `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`;
  const interaction: IssueThreadInteraction = {
    id: interactionId,
    companyId: "22222222-2222-4222-8222-222222222222",
    issueId,
    kind: "ask_user_questions",
    status: "pending",
    title: `Clarify step ${index}`,
    summary: null,
    continuationPolicy: "wake_assignee",
    requestedResolverPolicy: "human_only",
    effectiveResolverPolicy: "human_only",
    resolverPolicy: "human_only",
    legacyResolverPolicyAliases: { requested: null, effective: null },
    resolverPolicyProvenance: "explicit",
    effectiveResolverPolicySource: "requested",
    addresseeAgentId: null,
    addresseeUserId: "user-1",
    createdByAgentId: null,
    createdByUserId: null,
    sourceRunId: null,
    sourceCommentId: null,
    resolvedByAgentId: null,
    resolvedByUserId: null,
    resolvedAt: null,
    dismissedAt: null,
    dismissedByUserId: null,
    payload: {
      version: 1,
      questions: [
        {
          id: `q-${index}`,
          prompt: `What should happen for task ${index}?`,
          selectionMode: "single",
          options: [{ id: "free", label: "Answer", freeText: true }],
        },
      ],
      questionSet: {
        schema: "paperclip.question_set.v1",
        title: `Clarify step ${index}`,
        questions: [
          {
            id: `q-${index}`,
            prompt: `What should happen for task ${index}?`,
            required: true,
            answerMode: "text",
          },
        ],
      },
    },
    result: null,
    createdAt: new Date("2026-12-04T15:00:00Z"),
    updatedAt: new Date("2026-12-04T15:00:00Z"),
  };

  return {
    id: `attention-${index}`,
    kind: "interaction",
    category: "question",
    priority: "normal",
    status: "open",
    title: `Clarify step ${index}`,
    summary: null,
    originAgentName: "Agent",
    createdAt: "2026-12-04T15:00:00Z",
    updatedAt: "2026-12-04T15:00:00Z",
    subject: { kind: "interaction", id: interactionId },
    relatedIssue: {
      id: issueId,
      companyId: "22222222-2222-4222-8222-222222222222",
      identifier: `ACME-${100 + index}`,
      title: `Task ${index}`,
      href: `/ACME/issues/ACME-${100 + index}`,
    },
    interaction,
  } as unknown as AttentionItem;
}

function setTextareaValue(textarea: HTMLTextAreaElement, nextValue: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, nextValue);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("TaskChatRichInput lazy MarkdownEditor mounting", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    editorSpy.mounts = 0;
    editorSpy.focusCalls = 0;
    editorSpy.respondToInteraction.mockReset();
    editorSpy.respondToInteraction.mockImplementation(async (_issueId: string, interactionId: string) => ({
      id: interactionId,
      status: "answered",
    }));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it("mounts zero MarkdownEditor instances for 8 pending-question cards initially and mounts only the focused card on interaction", async () => {
    const items = Array.from({ length: 8 }, (_, idx) => makePendingTextQuestionItem(idx + 1));

    await act(async () => {
      root.render(
        <ThemeProvider>
          <QueryClientProvider client={queryClient}>
            <div>
              {items.map((item) => (
                <CoordinatorChatPendingQuestion key={item.id} item={item} />
              ))}
            </div>
          </QueryClientProvider>
        </ThemeProvider>,
      );
    });

    const cards = container.querySelectorAll('[data-testid="coordinator-chat-pending-question"]');
    expect(cards.length).toBe(8);
    expect(editorSpy.mounts).toBe(0);
    expect(container.querySelectorAll('[data-testid="mock-markdown-editor"]').length).toBe(0);

    // Focus card #3's lightweight placeholder.
    const thirdCard = cards[2]!;
    const placeholderTextarea = thirdCard.querySelector<HTMLTextAreaElement>(
      '[data-testid="question-text-answer-composer"] textarea',
    );
    expect(placeholderTextarea).not.toBeNull();
    expect(placeholderTextarea?.placeholder).toBe("Add context for the agent…");

    await act(async () => {
      placeholderTextarea!.focus();
    });

    // Only card #3 mounts MarkdownEditor and receives focus.
    expect(editorSpy.mounts).toBe(1);
    expect(editorSpy.focusCalls).toBeGreaterThanOrEqual(1);
    expect(container.querySelectorAll('[data-testid="mock-markdown-editor"]').length).toBe(1);
    expect(thirdCard.querySelector('[data-testid="mock-markdown-editor"]')).not.toBeNull();

    // Type an answer into the mounted MarkdownEditor and submit.
    const mountedEditor = thirdCard.querySelector<HTMLTextAreaElement>('[data-testid="mock-markdown-editor"]')!;
    await act(async () => {
      setTextareaValue(mountedEditor, "Ship with canary first.");
    });

    const submitButton = Array.from(thirdCard.querySelectorAll("button")).find((button) =>
      /submit|send/i.test(button.textContent ?? ""),
    );
    expect(submitButton).toBeDefined();

    await act(async () => {
      submitButton!.click();
    });

    expect(editorSpy.respondToInteraction).toHaveBeenCalledTimes(1);
    expect(editorSpy.respondToInteraction).toHaveBeenCalledWith(
      items[2]!.relatedIssue!.id,
      items[2]!.subject.id,
      {
        answers: [
          {
            questionId: "q-3",
            optionIds: [],
            otherText: "Ship with canary first.",
          },
        ],
      },
    );
  });

  it("preserves typed input in a controlled wrapper when activating the lazy editor, and mounts saved drafts eagerly", async () => {
    const onChange = vi.fn();

    function ControlledInput({ initial = "" }: { initial?: string }) {
      const [val, setVal] = useState(initial);
      return (
        <TaskChatRichInput
          questionAnswer
          value={val}
          onChange={(next) => {
            onChange(next);
            setVal(next);
          }}
          placeholder="Add context for the agent…"
        />
      );
    }

    await act(async () => {
      root.render(<ControlledInput />);
    });

    expect(editorSpy.mounts).toBe(0);
    const placeholder = container.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(placeholder.value).toBe("");

    await act(async () => {
      setTextareaValue(placeholder, "Typed before focus");
    });

    expect(onChange).toHaveBeenCalledWith("Typed before focus");
    expect(editorSpy.mounts).toBe(1);
    const mountedEditor = container.querySelector<HTMLTextAreaElement>('[data-testid="mock-markdown-editor"]');
    expect(mountedEditor).not.toBeNull();
    expect(mountedEditor?.value).toBe("Typed before focus");

    // Pre-existing saved drafts mount MarkdownEditor eagerly so clicking preserves caret position.
    editorSpy.mounts = 0;
    await act(async () => {
      root.render(<ControlledInput key="saved" initial="Saved draft" />);
    });
    expect(editorSpy.mounts).toBe(1);
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="mock-markdown-editor"]')?.value).toBe("Saved draft");
  });

  it("mounts MarkdownEditor immediately when autoFocus is true and stays unmounted when disabled", async () => {
    await act(async () => {
      root.render(
        <TaskChatRichInput
          questionAnswer
          autoFocus
          value=""
          onChange={() => {}}
          placeholder="Write your answer"
        />,
      );
    });
    expect(editorSpy.mounts).toBe(1);
    expect(editorSpy.focusCalls).toBeGreaterThanOrEqual(1);

    editorSpy.mounts = 0;
    await act(async () => {
      root.render(
        <TaskChatRichInput
          key="disabled"
          questionAnswer
          disabled
          value=""
          onChange={() => {}}
          placeholder="Add context for the agent…"
        />,
      );
    });
    expect(editorSpy.mounts).toBe(0);

    const disabledPlaceholder = container.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      disabledPlaceholder.click();
      disabledPlaceholder.focus();
    });
    expect(editorSpy.mounts).toBe(0);
  });

  it("uploads, focuses, and appends markdown when attaching or dropping an image before focusing the lazy editor", async () => {
    const onChange = vi.fn();
    const imageUploadHandler = vi.fn().mockResolvedValue("/uploads/pic.png");

    function ControlledWithUpload() {
      const [val, setVal] = useState("");
      return (
        <TaskChatRichInput
          questionAnswer
          value={val}
          onChange={(next) => {
            onChange(next);
            setVal(next);
          }}
          imageUploadHandler={imageUploadHandler}
          placeholder="Add context for the agent…"
        />
      );
    }

    await act(async () => {
      root.render(<ControlledWithUpload />);
    });

    expect(editorSpy.mounts).toBe(0);

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["img"], "shot.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });

    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(imageUploadHandler).toHaveBeenCalledWith(file);
    expect(onChange).toHaveBeenCalledWith("\n\n![shot.png](/uploads/pic.png)\n\n");
    expect(editorSpy.mounts).toBe(1);
    expect(editorSpy.focusCalls).toBeGreaterThanOrEqual(1);
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="mock-markdown-editor"]')?.value).toBe(
      "\n\n![shot.png](/uploads/pic.png)\n\n",
    );

    // Dropping an image file onto an untouched lazy textarea also uploads, mounts, and focuses.
    editorSpy.mounts = 0;
    editorSpy.focusCalls = 0;
    imageUploadHandler.mockClear();
    onChange.mockClear();

    await act(async () => {
      root.render(<ControlledWithUpload key="drop-test" />);
    });
    expect(editorSpy.mounts).toBe(0);

    const dropTarget = container.querySelector<HTMLTextAreaElement>("textarea")!;
    const droppedFile = new File(["img2"], "dropped.png", { type: "image/png" });
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: { files: [droppedFile] },
      configurable: true,
    });

    await act(async () => {
      dropTarget.dispatchEvent(dropEvent);
    });

    expect(dropEvent.defaultPrevented).toBe(true);
    expect(imageUploadHandler).toHaveBeenCalledWith(droppedFile);
    expect(onChange).toHaveBeenCalledWith("\n\n![dropped.png](/uploads/pic.png)\n\n");
    expect(editorSpy.mounts).toBe(1);
    expect(editorSpy.focusCalls).toBeGreaterThanOrEqual(1);
  });
});
