// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import type { MarkdownEditorRef } from "@/components/MarkdownEditor";
import { loadMarkdownEditor } from "@/components/LazyMarkdownEditor";
import { saveDraft, clearDraft } from "@/lib/composer-draft";
import { CoordinatorPresentation } from "@/components/coordinator/CoordinatorPresentation";
import { TaskChatComposer } from "./TaskChatComposer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cloudInstanceMock = vi.hoisted(() => ({ value: false }));
const cloudHarnessAllowedMock = vi.hoisted(() => ({ value: true }));

vi.mock("@/hooks/useDeploymentHealth", () => ({
  useDeploymentHealth: () => (cloudInstanceMock.value ? { status: "ok", features: { managedRuntime: true } } : null),
}));

vi.mock("@/hooks/useHarnessPolicy", () => ({
  useHarnessPolicy: () => ({
    isCloudHarnessAllowed: () => cloudHarnessAllowedMock.value,
  }),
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
    const inputRef = useRef<HTMLTextAreaElement | null>(null);
    useImperativeHandle(ref, () => ({
      focus: () => inputRef.current?.focus(),
      insertMarkdown: (md: string) => onChange(`${value}${md}`),
      clear: () => onChange(""),
    }), [onChange, value]);
    return (
      <textarea
        ref={inputRef}
        data-testid="mock-compact-editor"
        value={value}
        placeholder={placeholder}
        readOnly={readOnly}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            onSubmit?.();
          }
        }}
      />
    );
  }),
}));

const agents = new Map<string, Agent>([
  ["agent-1", {
    id: "agent-1",
    companyId: "co-1",
    name: "Mayer",
    role: "engineer",
    adapterType: "claude_local",
    adapterConfig: { model: "claude-sonnet-4-6" },
    defaultEnvironmentId: null,
  } as unknown as Agent],
  ["agent-2", {
    id: "agent-2",
    companyId: "co-1",
    name: "Codie",
    role: "engineer",
    adapterType: "codex_local",
    adapterConfig: { model: "gpt-5.4" },
    defaultEnvironmentId: null,
  } as unknown as Agent],
]);

const reassignOptions = [
  { id: "agent:agent-1", label: "Mayer" },
  { id: "agent:agent-2", label: "Codie" },
];

describe("TaskChatComposer compact single-line empty mode", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    await loadMarkdownEditor();
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    clearDraft("compact-test-draft");
    vi.unstubAllGlobals();
  });

  function renderCompact(overrides: Partial<React.ComponentProps<typeof TaskChatComposer>> = {}) {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TaskChatComposer
            onAdd={vi.fn().mockResolvedValue(undefined)}
            workMode="standard"
            onWorkModeChange={vi.fn()}
            onAttachImage={vi.fn()}
            enableReassign
            reassignOptions={reassignOptions}
            agentMap={agents}
            modelAgents={agents}
            companyId="co-1"
            currentAssigneeValue="agent:agent-1"
            compactWhenEmpty
            {...overrides}
          />
        </QueryClientProvider>,
      );
    });
  }

  it("renders a single-line compact bar when empty with plus, 'Send a message', and only the agent avatar", () => {
    renderCompact();

    const surface = container.querySelector('[data-composer-compact="true"]');
    expect(surface).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-add"]')).not.toBeNull();
    const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="mock-compact-editor"]');
    expect(editor?.placeholder).toBe("Send a message");
    expect(container.querySelector('[data-testid="task-chat-composer-assignee"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-assignee-label"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-model-label"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-send"]')).toBeNull();
  });

  it("expands into the full composer when the text area is clicked or focused, and collapses back on Escape when empty", () => {
    renderCompact();

    const inputWrap = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-input"]')!;
    const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="mock-compact-editor"]')!;

    act(() => {
      inputWrap.click();
      editor.focus();
    });

    expect(container.querySelector('[data-composer-compact="true"]')).toBeNull();
    expect(editor.placeholder).toBe("Work with Mayer");
    expect(container.querySelector('[data-testid="task-chat-composer-assignee-label"]')?.textContent).toBe("Mayer");
    expect(container.querySelector('[data-testid="task-chat-composer-send"]')).not.toBeNull();

    act(() => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(container.querySelector('[data-composer-compact="true"]')).not.toBeNull();
    expect(editor.placeholder).toBe("Send a message");
    expect(container.querySelector('[data-testid="task-chat-composer-send"]')).toBeNull();
  });

  it("stays expanded immediately when a saved draft already has text", () => {
    saveDraft("compact-test-draft", "Already started typing");
    renderCompact({ draftKey: "compact-test-draft" });

    expect(container.querySelector('[data-composer-compact="true"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-send"]')).not.toBeNull();
  });

  it("lets the user tap the agent avatar to change assignee while staying compact", () => {
    renderCompact({ mobile: true });

    const avatarTrigger = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-assignee"]')!;
    act(() => {
      avatarTrigger.click();
    });

    const dialog = document.body.querySelector('[data-testid="composer-mobile-dialog"]');
    expect(dialog).not.toBeNull();

    const codieOption = Array.from(dialog!.querySelectorAll<HTMLButtonElement>('[role="option"]'))
      .find((option) => option.textContent?.includes("Codie"));
    expect(codieOption).toBeTruthy();

    act(() => {
      codieOption!.click();
    });

    expect(container.querySelector('[data-composer-compact="true"]')).not.toBeNull();
    expect(container.querySelector('[data-assignee-identity="agent:agent-2"]')).not.toBeNull();
  });

  it("lets the user tap the plus button while compact and expands when a mode is selected", () => {
    renderCompact({ mobile: true });

    const addTrigger = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-add"]')!;
    act(() => {
      addTrigger.click();
    });

    const addMenu = document.body.querySelector('[data-testid="task-chat-composer-add-menu"]');
    expect(addMenu).not.toBeNull();

    const planAction = addMenu!.querySelector<HTMLButtonElement>('[data-testid="composer-add-plan"]');
    expect(planAction).not.toBeNull();

    act(() => {
      planAction!.click();
    });

    expect(container.querySelector('[data-composer-compact="true"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-mode"]')).not.toBeNull();
  });

  it("renders a single-line compact bar in chat conversationMode and expands/collapses cleanly", () => {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CoordinatorPresentation.Provider value={true}>
            <TaskChatComposer
              onAdd={vi.fn().mockResolvedValue(undefined)}
              workMode="standard"
              onAttachImage={vi.fn()}
              conversationMode
              enableReassign={false}
              agentMap={agents}
              modelAgents={agents}
              companyId="co-1"
              currentAssigneeValue="agent:agent-1"
              compactWhenEmpty
              mobile
            />
          </CoordinatorPresentation.Provider>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-composer-compact="true"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-add"]')).not.toBeNull();
    const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="mock-compact-editor"]')!;
    expect(editor.placeholder).toBe("Send a message");
    expect(container.querySelector('[data-assignee-identity="agent:agent-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-model-label"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-send"]')).toBeNull();

    const modelAvatarTrigger = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-model"]')!;
    expect(modelAvatarTrigger).not.toBeNull();
    act(() => {
      modelAvatarTrigger.click();
    });

    expect(document.body.querySelector('[role="listbox"][aria-label="Models"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="composer-run-settings-view"]')).toBeNull();
    expect(document.body.querySelector('[role="listbox"][aria-label="Assignees"]')).toBeNull();
    expect(container.querySelector('[data-composer-compact="true"]')).not.toBeNull();

    const backButton = document.body.querySelector<HTMLButtonElement>('[aria-label="Back to selection"]')!;
    act(() => {
      backButton.click();
    });
    expect(document.body.querySelector('[data-testid="composer-run-settings-view"]')).not.toBeNull();

    const closePicker = document.body.querySelector<HTMLButtonElement>('[aria-label="Close picker"]')!;
    act(() => {
      closePicker.click();
    });

    const inputWrap = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-input"]')!;
    act(() => {
      inputWrap.click();
      editor.focus();
    });

    expect(container.querySelector('[data-composer-compact="true"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-send"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-model-label"]')).not.toBeNull();

    act(() => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(container.querySelector('[data-composer-compact="true"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-send"]')).toBeNull();
  });

  it("shows the agent avatar in compact chat conversationMode even when model selection is unsupported", () => {
    const httpAgents = new Map<string, Agent>([
      ["http-1", {
        id: "http-1",
        companyId: "co-1",
        name: "Webhook Bot",
        role: "general",
        adapterType: "http",
        adapterConfig: {},
        defaultEnvironmentId: null,
      } as unknown as Agent],
    ]);

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CoordinatorPresentation.Provider value={true}>
            <TaskChatComposer
              onAdd={vi.fn().mockResolvedValue(undefined)}
              workMode="standard"
              onAttachImage={vi.fn()}
              conversationMode
              enableReassign={false}
              agentMap={httpAgents}
              modelAgents={httpAgents}
              companyId="co-1"
              currentAssigneeValue="agent:http-1"
              compactWhenEmpty
            />
          </CoordinatorPresentation.Provider>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-composer-compact="true"]')).not.toBeNull();
    expect(container.querySelector('[data-assignee-identity="agent:http-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-send"]')).toBeNull();
  });

  it("shows a non-clickable agent avatar in compact chat when cloud harness policy blocks model overrides", () => {
    cloudInstanceMock.value = true;
    cloudHarnessAllowedMock.value = false;
    try {
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <CoordinatorPresentation.Provider value={true}>
              <TaskChatComposer
                onAdd={vi.fn().mockResolvedValue(undefined)}
                workMode="standard"
                onAttachImage={vi.fn()}
                conversationMode
                enableReassign={false}
                agentMap={agents}
                modelAgents={agents}
                companyId="co-1"
                currentAssigneeValue="agent:agent-1"
                compactWhenEmpty
              />
            </CoordinatorPresentation.Provider>
          </QueryClientProvider>,
        );
      });

      expect(container.querySelector('[data-composer-compact="true"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="task-chat-composer-model"]')).toBeNull();
      const avatarContainer = container.querySelector('[data-testid="task-chat-composer-assignee"]');
      expect(avatarContainer).not.toBeNull();
      expect(avatarContainer?.tagName).toBe("SPAN");
      expect(container.querySelector('[data-assignee-identity="agent:agent-1"]')).not.toBeNull();
    } finally {
      cloudInstanceMock.value = false;
      cloudHarnessAllowedMock.value = true;
    }
  });

  it("expands while dictating so the live preview has room, and collapses when it stops", () => {
    class FakeRecognition {
      static instances: FakeRecognition[] = [];
      lang = "";
      continuous = false;
      interimResults = false;
      onresult: ((event: unknown) => void) | null = null;
      onerror: ((event: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      start = vi.fn();
      stop = vi.fn(() => this.onend?.());
      abort = vi.fn();
      constructor() { FakeRecognition.instances.push(this); }
    }
    vi.stubGlobal("webkitSpeechRecognition", FakeRecognition);
    renderCompact();
    expect(container.querySelector('[data-composer-compact="true"]')).not.toBeNull();
    const dictate = () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-dictate"]')!;

    act(() => dictate().click());
    expect(dictate().getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[data-composer-compact="true"]')).toBeNull();

    act(() => dictate().click());
    expect(dictate().getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector('[data-composer-compact="true"]')).not.toBeNull();

    act(() => dictate().click());
    act(() => FakeRecognition.instances[1]!.onerror?.({ error: "not-allowed" }));
    expect(container.querySelector('[data-testid="task-chat-composer-dictation-error"]')).not.toBeNull();
    expect(container.querySelector('[data-composer-compact="true"]')).toBeNull();
  });

  it("stays expanded in chat conversationMode when the conversation is paused", () => {
    renderCompact({
      conversationMode: true,
      enableReassign: false,
      pause: { scope: "leaf" },
    });

    expect(container.querySelector('[data-composer-compact="true"]')).toBeNull();
    expect(container.textContent).toContain("Send /new to start a fresh session");
  });

  it("keeps the expanded assignee trigger mounted and opens the picker when clicking assignee blurs the editor with null relatedTarget", async () => {
    renderCompact({ currentAssigneeValue: "" });

    const inputWrap = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-input"]')!;
    const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="mock-compact-editor"]')!;

    act(() => {
      inputWrap.click();
      editor.focus();
    });

    expect(container.querySelector('[data-composer-compact="true"]')).toBeNull();
    const assigneeTrigger = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-assignee"]')!;
    expect(assigneeTrigger).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-assignee-label"]')?.textContent).toBe("No assignee");

    // Simulate Safari / Firefox on macOS where pressing a button blurs the
    // focused editor with relatedTarget === null before mouseup/click fires.
    act(() => {
      assigneeTrigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      editor.dispatchEvent(new FocusEvent("blur", { bubbles: false, relatedTarget: null }));
      editor.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    });

    expect(container.querySelector('[data-composer-compact="true"]')).toBeNull();
    expect(assigneeTrigger.isConnected).toBe(true);
    expect(container.querySelector('[data-testid="task-chat-composer-assignee-label"]')?.textContent).toBe("No assignee");

    act(() => {
      assigneeTrigger.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
      assigneeTrigger.click();
    });

    const popover = document.body.querySelector('[data-testid="composer-model-popover"]');
    expect(popover).not.toBeNull();

    const mayerOption = Array.from(popover!.querySelectorAll<HTMLButtonElement>('[role="option"]'))
      .find((option) => option.textContent?.includes("Mayer"));
    expect(mayerOption).toBeTruthy();

    act(() => {
      mayerOption!.click();
    });

    expect(container.querySelector('[data-composer-compact="true"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-assignee-label"]')?.textContent).toBe("Mayer");

    // Wait for the pointer-inside reset timer after mouseup, then verify
    // keyboard focus leaving the composer collapses it via onBlurCapture.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const outsideButton = document.createElement("button");
    document.body.appendChild(outsideButton);
    try {
      act(() => {
        editor.focus();
        editor.dispatchEvent(new FocusEvent("blur", { bubbles: false, relatedTarget: outsideButton }));
        editor.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: outsideButton }));
      });
      expect(container.querySelector('[data-composer-compact="true"]')).not.toBeNull();

      // Re-expand and verify clicking outside also collapses the empty composer.
      act(() => {
        inputWrap.click();
        editor.focus();
      });
      expect(container.querySelector('[data-composer-compact="true"]')).toBeNull();

      act(() => {
        document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('[data-composer-compact="true"]')).not.toBeNull();
    } finally {
      outsideButton.remove();
    }
  });

  it("renders a visible unassigned icon inside the compact assignee trigger when the task has no assignee", () => {
    renderCompact({ currentAssigneeValue: "" });

    const assigneeTrigger = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-assignee"]');
    expect(assigneeTrigger).not.toBeNull();
    expect(assigneeTrigger?.querySelector("svg")).not.toBeNull();
  });
});
