// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InlineEditor } from "./InlineEditor";

vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea aria-label="Mock markdown editor" value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}));

const globalWithAct = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let onWindowError: ((event: ErrorEvent) => void) | null = null;

beforeEach(() => {
  globalWithAct.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  globalWithAct.IS_REACT_ACT_ENVIRONMENT = true;
  if (onWindowError) window.removeEventListener("error", onWindowError);
  onWindowError = null;
  if (root) act(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
  document.body.innerHTML = "";
});

async function waitForEditor() {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const editor = container!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Mock markdown editor"]');
    if (editor) return editor;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error("markdown editor did not mount");
}

async function renderMultilineEditor(value: string) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={queryClient}>
        <InlineEditor value={value} onSave={async () => {}} nullable multiline placeholder="Add a description..." />
      </QueryClientProvider>,
    );
  });
  const editor = await waitForEditor();
  await act(async () => {
    editor.focus();
  });
  return editor;
}

function typeEachCharacter(editor: HTMLTextAreaElement, from: string, to: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  for (let length = from.length + 1; length <= to.length; length += 1) {
    setValue.call(editor, to.slice(0, length));
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

function captureWindowErrors() {
  globalWithAct.IS_REACT_ACT_ENVIRONMENT = false;
  const reported: unknown[] = [];
  onWindowError = (event: ErrorEvent) => {
    reported.push(event.error);
    event.preventDefault();
  };
  window.addEventListener("error", onWindowError);
  return reported;
}

describe("InlineEditor multiline typing", () => {
  it("accepts a long burst of markdown editor changes without exceeding React's update depth", async () => {
    const editor = await renderMultilineEditor("");

    const reported = captureWindowErrors();
    const typed = "".padEnd(120, "x");
    typeEachCharacter(editor, "", typed);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(reported.map(String)).toEqual([]);
    expect(container!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Mock markdown editor"]')?.value).toBe(typed);
  }, 20_000);
});
