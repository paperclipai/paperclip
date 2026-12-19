// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, useEffect, useImperativeHandle } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MarkdownEditorRef } from "@/components/MarkdownEditor";
import { __resetLazyMarkdownEditorForTest } from "@/components/LazyMarkdownEditor";
import { ThemeProvider } from "@/context/ThemeContext";
import { TaskChatComposer } from "./TaskChatComposer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockControl = vi.hoisted(() => ({
  mounts: 0,
  focusCalls: 0,
  gate: null as Promise<void> | null,
  release: null as (() => void) | null,
}));

vi.mock("@/components/MarkdownEditor", async () => {
  if (mockControl.gate) {
    await mockControl.gate;
  }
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
    useEffect(() => {
      mockControl.mounts += 1;
    }, []);
    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          mockControl.focusCalls += 1;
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
    return (
      <textarea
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
    mockControl.mounts = 0;
    mockControl.focusCalls = 0;
    mockControl.gate = null;
    mockControl.release = null;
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
});
