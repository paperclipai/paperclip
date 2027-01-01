// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, createRef, useEffect, useImperativeHandle } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MarkdownEditorRef } from "@/components/MarkdownEditor";
import {
  LazyMarkdownEditor,
  __resetLazyMarkdownEditorForTest,
  loadMarkdownEditor,
} from "@/components/LazyMarkdownEditor";
import { ThemeProvider } from "@/context/ThemeContext";
import { markAgentChatPainted, resetAgentChatPaintedForTest } from "@/hooks/useChatInitialLoadSettled";
import { TaskChatComposer } from "./TaskChatComposer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockControl = vi.hoisted(() => ({
  mounts: 0,
  focusCalls: 0,
  inputDelayMs: 0,
}));

vi.mock("@/components/MarkdownEditor", async () => {
  const React = await import("react");
  const MarkdownEditor = React.forwardRef<
    MarkdownEditorRef,
    {
      value: string;
      onChange: (value: string) => void;
      placeholder?: string;
      readOnly?: boolean;
      onSubmit?: () => void;
    }
  >(function MockLazyMarkdownEditor({ value, onChange, placeholder, readOnly, onSubmit }, ref) {
    const inputRef = React.useRef<HTMLTextAreaElement>(null);
    const [hasInput, setHasInput] = React.useState(mockControl.inputDelayMs === 0);
    useEffect(() => {
      mockControl.mounts += 1;
      if (hasInput) return;
      const timer = setTimeout(() => setHasInput(true), mockControl.inputDelayMs);
      return () => clearTimeout(timer);
    }, [hasInput]);
    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          mockControl.focusCalls += 1;
          inputRef.current?.focus();
        },
        insertMarkdown: (md: string) => {
          onChange(`${value}${md}`);
        },
        clear: () => {
          onChange("");
        },
      }),
      [onChange, value],
    );
    if (!hasInput) return null;
    return (
      <textarea
        ref={inputRef}
        data-testid="upgraded-markdown-editor"
        value={value}
        placeholder={placeholder}
        readOnly={readOnly}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            onSubmit?.();
          }
        }}
      />
    );
  });
  return { MarkdownEditor };
});

function setTextareaValue(textarea: HTMLTextAreaElement, nextValue: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, nextValue);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("TaskChatComposer lazy MarkdownEditor shell", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    __resetLazyMarkdownEditorForTest();
    resetAgentChatPaintedForTest();
    window.history.replaceState({}, "", "/");
    mockControl.mounts = 0;
    mockControl.focusCalls = 0;
    mockControl.inputDelayMs = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    __resetLazyMarkdownEditorForTest();
    resetAgentChatPaintedForTest();
    window.history.replaceState({}, "", "/");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders an interactive composer immediately before MarkdownEditor loads, preserves typed draft across upgrade, and transfers focus", async () => {
    const onAdd = vi.fn();
    const agentMap = new Map([["agent-1", { id: "agent-1", name: "Helper", icon: "bot" }]]);

    await act(async () => {
      root.render(
        <ThemeProvider>
          <TaskChatComposer
            onAdd={onAdd}
            workMode="standard"
            conversationMode
            currentAssigneeValue="agent:agent-1"
            reassignOptions={[]}
            agentMap={agentMap}
          />
        </ThemeProvider>,
      );
    });

    // Before idle timer or focus fires, the instant interactive textarea is rendered and MarkdownEditor is not mounted.
    const fallback = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="lazy-markdown-editor-fallback"]',
    );
    expect(fallback).not.toBeNull();
    expect(fallback?.placeholder).toBe("Work with Helper");
    expect(mockControl.mounts).toBe(0);
    expect(container.querySelector('[data-testid="upgraded-markdown-editor"]')).toBeNull();

    // User focuses and types while the rich editor chunk is still loading.
    await act(async () => {
      fallback!.focus();
      setTextareaValue(fallback!, "Ship the bundle split");
    });

    // After the lazy import resolves, the upgraded MarkdownEditor mounts with the exact typed draft and receives focus.
    const upgraded = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="upgraded-markdown-editor"]',
    );
    expect(upgraded).not.toBeNull();
    expect(upgraded?.value).toBe("Ship the bundle split");
    expect(upgraded?.placeholder).toBe("Work with Helper");
    expect(mockControl.mounts).toBe(1);
    expect(mockControl.focusCalls).toBeGreaterThanOrEqual(1);
  });

  it.each([false, true])("keeps the focused textarea until the rich editor can take input (module already loaded: %s)", async (isLoaded) => {
    mockControl.inputDelayMs = 200;
    if (isLoaded) await loadMarkdownEditor();
    const onAdd = vi.fn();
    await act(async () => {
      root.render(<ThemeProvider><TaskChatComposer onAdd={onAdd} workMode="standard" /></ThemeProvider>);
    });
    const fallback = container.querySelector<HTMLTextAreaElement>('[data-testid="lazy-markdown-editor-fallback"]')!;
    await act(async () => { fallback.focus(); });
    await act(async () => { await loadMarkdownEditor(); });
    expect(mockControl.mounts).toBe(1);
    expect(container.querySelector('[data-testid="upgraded-markdown-editor"]')).toBeNull();
    expect(document.activeElement).toBe(fallback);
    await act(async () => { setTextareaValue(fallback, "Typed while the editor starts"); });
    expect(document.activeElement).toBe(fallback);

    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="upgraded-markdown-editor"]')!;
    expect(editor.value).toBe("Typed while the editor starts");
    expect(document.activeElement).toBe(editor);
    expect(container.querySelector('[data-testid="lazy-markdown-editor-fallback"]')).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.disabled).toBe(false);
  });

  it("submits via Enter directly from the fallback textarea before the rich editor chunk resolves", async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    const agentMap = new Map([["agent-1", { id: "agent-1", name: "Helper", icon: "bot" }]]);

    await act(async () => {
      root.render(
        <ThemeProvider>
          <TaskChatComposer
            onAdd={onAdd}
            workMode="standard"
            conversationMode
            currentAssigneeValue="agent:agent-1"
            reassignOptions={[]}
            agentMap={agentMap}
          />
        </ThemeProvider>,
      );
    });

    const fallback = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="lazy-markdown-editor-fallback"]',
    )!;
    expect(fallback).not.toBeNull();

    // Type and submit synchronously inside a single act before the microtask resolves.
    await act(async () => {
      setTextareaValue(fallback, "Quick send");
      fallback.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });

    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd.mock.calls[0]?.[0]).toBe("Quick send");
  });

  it("upgrades automatically after post-paint idle even without focus", async () => {
    await act(async () => {
      root.render(
        <ThemeProvider>
          <TaskChatComposer onAdd={vi.fn()} workMode="standard" />
        </ThemeProvider>,
      );
    });

    expect(container.querySelector('[data-testid="lazy-markdown-editor-fallback"]')).not.toBeNull();
    expect(mockControl.mounts).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(mockControl.mounts).toBe(1);
    expect(container.querySelector('[data-testid="upgraded-markdown-editor"]')).not.toBeNull();
  });

  it("defers upgrade during active IME composition, blocks keyCode 229 / readOnly submit, and upgrades on compositionend", async () => {
    const onSubmit = vi.fn();

    await act(async () => {
      root.render(
        <LazyMarkdownEditor
          deferLoad="idle-or-focus"
          value="nihon"
          onChange={vi.fn()}
          onSubmit={onSubmit}
          submitKey="enter"
        />,
      );
    });

    const fallback = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="lazy-markdown-editor-fallback"]',
    )!;
    expect(fallback).not.toBeNull();

    // Start IME composition and press Enter with keyCode 229 — must not submit or swap textarea.
    await act(async () => {
      fallback.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      const imeEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      Object.defineProperty(imeEnter, "keyCode", { value: 229 });
      fallback.dispatchEvent(imeEnter);
      await loadMarkdownEditor();
    });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(mockControl.mounts).toBe(0);
    expect(container.querySelector('[data-testid="lazy-markdown-editor-fallback"]')).not.toBeNull();

    // Ending composition immediately completes the deferred upgrade.
    await act(async () => {
      fallback.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    expect(mockControl.mounts).toBe(1);
    expect(container.querySelector('[data-testid="upgraded-markdown-editor"]')).not.toBeNull();
  });

  it("does not steal focus on upgrade after the user blurs the fallback textarea", async () => {
    const editorRef = createRef<MarkdownEditorRef>();

    await act(async () => {
      root.render(
        <LazyMarkdownEditor
          ref={editorRef}
          deferLoad="idle-or-focus"
          value=""
          onChange={vi.fn()}
        />,
      );
    });

    const fallback = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="lazy-markdown-editor-fallback"]',
    )!;

    // Call ref.focus() (which starts loading the chunk) and blur before the
    // dynamic import microtask resolves.
    await act(async () => {
      editorRef.current?.focus();
      fallback.blur();
    });

    expect(mockControl.mounts).toBe(1);
    expect(mockControl.focusCalls).toBe(0);
  });

  it("surfaces image upload errors visibly when dropping an image onto the fallback", async () => {
    const imageUploadHandler = vi.fn().mockRejectedValue(new Error("Upload rejected"));

    await act(async () => {
      root.render(
        <LazyMarkdownEditor
          deferLoad="idle-or-focus"
          value=""
          onChange={vi.fn()}
          imageUploadHandler={imageUploadHandler}
        />,
      );
    });

    const fallback = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="lazy-markdown-editor-fallback"]',
    )!;
    const file = new File(["img"], "shot.png", { type: "image/png" });
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: { files: [file] },
      configurable: true,
    });

    await act(async () => {
      fallback.dispatchEvent(dropEvent);
      await Promise.resolve();
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Upload rejected");
  });

  it("defers idle MarkdownEditor load on /chats/:agentRef until Conversation messages paints, while still upgrading immediately on focus", async () => {
    window.history.replaceState({}, "", "/ACME/chats/helper");

    await act(async () => {
      root.render(
        <ThemeProvider>
          <TaskChatComposer onAdd={vi.fn()} workMode="standard" />
        </ThemeProvider>,
      );
    });

    // Even after 1s of timers before Conversation messages paints, MarkdownEditor must NOT mount.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(mockControl.mounts).toBe(0);
    expect(container.querySelector('[data-testid="lazy-markdown-editor-fallback"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="upgraded-markdown-editor"]')).toBeNull();

    // Once Conversation messages paints and passes its rAF -> rAF boundary, the
    // lightweight textarea shell stays mounted through the post-paint settle
    // window (no immediate same-tick / sub-400ms MarkdownEditor upgrade).
    await act(async () => {
      markAgentChatPainted();
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(mockControl.mounts).toBe(0);
    expect(container.querySelector('[data-testid="lazy-markdown-editor-fallback"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="upgraded-markdown-editor"]')).toBeNull();

    // After the clean post-paint idle delay elapses, it upgrades automatically.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(mockControl.mounts).toBe(1);
    expect(container.querySelector('[data-testid="upgraded-markdown-editor"]')).not.toBeNull();
  });

  it("keeps the lightweight textarea shell on /chats/:agentRef frame 0 even when agent chat paint already latched earlier", async () => {
    window.history.replaceState({}, "", "/ACME/chats/helper");
    await act(async () => {
      markAgentChatPainted();
      await vi.advanceTimersByTimeAsync(50);
    });

    await act(async () => {
      root.render(
        <ThemeProvider>
          <TaskChatComposer onAdd={vi.fn()} workMode="standard" />
        </ThemeProvider>,
      );
    });

    // Even 250ms after mount, the textarea shell remains without eager upgrade.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(mockControl.mounts).toBe(0);
    expect(container.querySelector('[data-testid="lazy-markdown-editor-fallback"]')).not.toBeNull();

    // After the post-paint idle window elapses, it upgrades cleanly.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(mockControl.mounts).toBe(1);
    expect(container.querySelector('[data-testid="upgraded-markdown-editor"]')).not.toBeNull();
  });

  it("upgrades immediately on user focus on /chats/:agentRef even before Conversation messages paints", async () => {
    window.history.replaceState({}, "", "/ACME/chats/helper");

    await act(async () => {
      root.render(
        <ThemeProvider>
          <TaskChatComposer onAdd={vi.fn()} workMode="standard" />
        </ThemeProvider>,
      );
    });

    const fallback = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="lazy-markdown-editor-fallback"]',
    )!;
    expect(fallback).not.toBeNull();
    expect(mockControl.mounts).toBe(0);

    await act(async () => {
      fallback.focus();
    });

    expect(mockControl.mounts).toBe(1);
    expect(container.querySelector('[data-testid="upgraded-markdown-editor"]')).not.toBeNull();
  });
});

describe("AgentChat / IssueDetail static import graph excludes @mdxeditor/editor", () => {
  const uiSrcDir = path.resolve(__dirname, "../..");
  const criticalFiles = [
    "pages/AgentChat.tsx",
    "pages/IssueDetail.tsx",
    "components/task-chat/TaskChatComposer.tsx",
    "components/task-chat/TaskChatRichInput.tsx",
    "components/InlineEditor.tsx",
    "components/IssueDocumentsSection.tsx",
    "components/IssueChatThread.tsx",
  ];

  // Match runtime (non-type) static imports of MarkdownEditor, list-editing, or @mdxeditor/editor.
  const forbiddenRuntimeImport =
    /^\s*import\s+(?!type\b)(?:[^;"']*?\s+from\s+)?["'](?:@\/components\/MarkdownEditor|\.\.?\/(?:components\/)?MarkdownEditor|@\/lib\/list-editing|\.\.?\/lib\/list-editing|@mdxeditor\/editor)["']/m;

  for (const relPath of criticalFiles) {
    it(`${relPath} has no static runtime import of MarkdownEditor, list-editing, or @mdxeditor/editor`, () => {
      const source = readFileSync(path.join(uiSrcDir, relPath), "utf8");
      expect(source).not.toMatch(forbiddenRuntimeImport);
    });
  }

  it("TaskChatThread.tsx and IssueDetail.tsx have no static runtime imports of heavy non-first-frame interaction/recovery/queue modules", () => {
    const heavyDeferredImport =
      /^\s*import\s+(?!type\b)(?:[^;"']*?\s+from\s+)?["'][^"']*(?:TaskChatInteractionCard|IssueThreadInteractionCard|ConnectionSetupFlow|AgentConfigForm|TaskChatQueuedMessages|WorkspaceExportRecovery)["']/m;
    for (const relPath of ["components/TaskChatThread.tsx", "pages/IssueDetail.tsx"]) {
      const source = readFileSync(path.join(uiSrcDir, relPath), "utf8");
      expect(source, `${relPath} should lazy-load heavy deferred modules`).not.toMatch(heavyDeferredImport);
    }
  });
});
