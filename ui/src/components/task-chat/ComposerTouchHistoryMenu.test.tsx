// @vitest-environment jsdom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import type { MarkdownEditorRef } from "../MarkdownEditor";
import { ComposerTouchHistoryMenu, useTouchHistoryPanel } from "./ComposerTouchHistoryMenu";
import type { useTaskChatInputHistory } from "./useTaskChatInputHistory";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  document.body.innerHTML = "";
});

describe("ComposerTouchHistoryMenu", () => {
  it("masks saved comment text in the History dialog for session replay", () => {
    const body = "Private note about the customer contract.";
    const inputHistory = {
      list: [{ id: "sent", body }],
      listLoading: false,
      listError: null,
      listStarted: true,
      hasOlder: false,
      loadListPage: vi.fn(),
      cancel: vi.fn(),
    } as unknown as ReturnType<typeof useTaskChatInputHistory>;
    function Harness() {
      const panel = useTouchHistoryPanel("task");
      return <ComposerTouchHistoryMenu historyKey="task" panel={panel} inputHistory={inputHistory}
        editorRef={createRef<MarkdownEditorRef>()} />;
    }
    act(() => root.render(<Harness />));
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="History"]')!.click());

    const entry = Array.from(document.body.querySelectorAll("span")).find(node => node.textContent === body);
    expect(entry).toBeDefined();
    const masked = ANALYTICS_MASK_CLASS.split(" ").map(name => `.${name}`).join("");
    expect(entry!.closest(masked)).not.toBeNull();
  });
});
