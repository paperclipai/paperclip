// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useScopedCallbackProps } from "./useScopedCallbackProps";

interface Props {
  title: string;
  onSend?: (text: string) => string;
}

it("keeps each scope's callbacks stable while they call that scope's latest handler", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  let seen!: Props;
  function Probe({ scope, ...props }: Props & { scope: string }) {
    seen = useScopedCallbackProps<Props>(props, scope);
    return null;
  }
  const show = (scope: string, title: string, onSend?: Props["onSend"]) => {
    act(() => root.render(<Probe scope={scope} title={title} onSend={onSend} />));
    return seen;
  };

  const first = show("chat-1", "One", (text) => `first ${text}`);
  const second = show("chat-1", "Two", (text) => `second ${text}`);
  expect(second.title).toBe("Two");
  expect(second.onSend).toBe(first.onSend);
  expect(first.onSend?.("hi")).toBe("second hi");

  const other = show("chat-2", "Three", (text) => `other ${text}`);
  expect(other.onSend).not.toBe(first.onSend);
  expect(other.onSend?.("hi")).toBe("other hi");
  expect(first.onSend?.("hi")).toBe("second hi");

  expect(show("chat-2", "Four").onSend).toBeUndefined();
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
