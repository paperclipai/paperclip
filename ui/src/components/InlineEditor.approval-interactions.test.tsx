// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { InlineEditor } from "./InlineEditor";
vi.mock("../hooks/useDraftOwner", () => ({ useDraftOwner: () => "user-1", useDraftOwnerReader: () => () => "user-1" }));
vi.mock("./MarkdownBody", () => ({ MarkdownBody: () => <div><a href="/approvals/example">View details</a><button>Retry approval</button></div> }));
vi.mock("./MarkdownEditor", () => ({ MarkdownEditor: forwardRef<{ focus: () => void }, { value: string }>(function Editor({ value }, ref) {
  useImperativeHandle(ref, () => ({ focus() {} }));
  return <textarea defaultValue={value} />;
}) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
describe("InlineEditor approval interactions", () => {
  it.each([["a", "Enter"], ["button", " "]])("keeps keyboard activation of %s inside the preview out of edit mode", (selector, key) => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const onEditingChange = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      act(() => root.render(<QueryClientProvider client={client}><InlineEditor value="Approval decision" multiline onSave={vi.fn()} onEditingChange={onEditingChange} /></QueryClientProvider>));
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      act(() => host.querySelector(selector)!.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      expect(host.querySelector("textarea")).toBeNull();
      expect(onEditingChange).not.toHaveBeenCalled();
    } finally { act(() => { root.unmount(); client.clear(); }); }
  });
});
