// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { act, forwardRef } from "react";
import { loadMarkdownEditor } from "@/components/LazyMarkdownEditor";
import type { ActionCommandOption } from "@/context/EditorAutocompleteContext";
import { TaskChatComposer } from "./TaskChatComposer";

const capturedProps = vi.hoisted(() => ({
  render: vi.fn(),
  change: (_value: string) => {},
  placeholders: [] as Array<string | undefined>,
  actionCommands: [] as Array<ActionCommandOption[] | undefined>,
}));

vi.mock("@/hooks/useComposerSubmitKey", () => ({
  useComposerSubmitKey: () => {
    capturedProps.render();
    return "enter";
  },
}));

vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: forwardRef(function MockMarkdownEditor(
    props: {
      onChange: (value: string) => void;
      placeholder?: string;
      actionCommands?: ActionCommandOption[];
    },
    _ref,
  ) {
    capturedProps.change = props.onChange;
    capturedProps.placeholders.push(props.placeholder);
    capturedProps.actionCommands.push(props.actionCommands);
    return (
      <div
        role="textbox"
        contentEditable
        suppressContentEditableWarning
        aria-label="editable markdown"
        data-placeholder={props.placeholder ?? ""}
      >
        {props.placeholder}
      </div>
    );
  }),
}));

describe("TaskChatComposer immediate conversation placeholder and editor prop stability", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) {
      flushSync(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    capturedProps.placeholders = [];
    capturedProps.actionCommands = [];
  });

  it("renders the agent name in the placeholder immediately from agentMap before reassignOptions loads and keeps actionCommands referentially stable", async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const agentMap = new Map([
      ["agent-1", { id: "agent-1", name: "Helper", icon: "bot" }],
    ]);

    const renderComposer = (placeholderOverride?: string) => {
      flushSync(() => {
        root!.render(
          <TaskChatComposer
            onAdd={vi.fn()}
            workMode="standard"
            conversationMode
            currentAssigneeValue="agent:agent-1"
            reassignOptions={[]}
            agentMap={agentMap}
            placeholder={placeholderOverride}
          />,
        );
      });
    };

    // Frame 0: instant interactive textarea shell shows the agent name immediately.
    renderComposer();
    const fallback = container.querySelector<HTMLTextAreaElement>('[data-testid="lazy-markdown-editor-fallback"]');
    expect(fallback?.placeholder).toBe("Work with Helper");

    // Once MarkdownEditor loads, it preserves the placeholder and keeps actionCommands referentially stable.
    await act(async () => {
      await loadMarkdownEditor();
    });
    renderComposer();

    const editor = container.querySelector('[role="textbox"][aria-label="editable markdown"]');
    expect(editor?.getAttribute("data-placeholder")).toBe("Work with Helper");
    expect(capturedProps.placeholders[0]).toBe("Work with Helper");

    // Re-render with identical conversation props: actionCommands reference stays stable.
    renderComposer();
    expect(capturedProps.actionCommands.length).toBeGreaterThanOrEqual(2);
    expect(capturedProps.actionCommands[1]).toBe(capturedProps.actionCommands[0]);
  });

  it("keeps ordinary edits local while saving the last letter on unmount", async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { await loadMarkdownEditor(); });
    flushSync(() => root!.render(<TaskChatComposer workMode="standard" draftKey="perf-test" onAdd={vi.fn()} />));
    capturedProps.render.mockClear();
    flushSync(() => capturedProps.change("hello"));
    expect(capturedProps.render).toHaveBeenCalled();
    capturedProps.render.mockClear();
    flushSync(() => capturedProps.change("hello!"));
    expect(capturedProps.render).not.toHaveBeenCalled();
    flushSync(() => root!.unmount());
    root = null;
    expect(localStorage.getItem("perf-test")).toBe("hello!");
    localStorage.removeItem("perf-test");
  });
});
