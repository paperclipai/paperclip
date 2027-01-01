// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import type { Editor } from "@tiptap/core";
import { expect, it, vi } from "vitest";
import { NOT_LIVE, type LiveContentHost, type LiveDocumentBinding, type LiveDocumentSession } from "./live-document-session";
import { useLiveDocument } from "./use-live-document";

function fakeSession() {
  let isBound = false;
  return {
    get isLive() {
      return isBound;
    },
    bind: () => void (isBound = true),
    observe: vi.fn(),
    unbind: () => void (isBound = false),
    setOwner: vi.fn(),
    setMode: vi.fn(),
    subscribe: () => () => undefined,
    getSnapshot: () => NOT_LIVE,
  };
}

it("keeps the live text readable while the page closes, and leaves it before suggestions show", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const session = fakeSession();
  const seen: [string, boolean][] = [];
  const binding = { attach: () => null } as unknown as LiveDocumentBinding;
  const [editor, host] = [{} as Editor, {} as LiveContentHost];
  const Child = ({ mode }: { mode: "editing" | "suggesting" }) => {
    useEffect(() => void seen.push([mode, session.isLive]), [mode]);
    useLiveDocument({ session: session as unknown as LiveDocumentSession, binding, editor, host, mode });
    return null;
  };
  const Page = ({ mode }: { mode: "editing" | "suggesting" }) => {
    useEffect(() => () => void seen.push(["closing", session.isLive]), []);
    return <Child mode={mode} />;
  };
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Page mode="editing" />));
  await act(async () => root.render(<Page mode="suggesting" />));
  await act(async () => root.render(<Page mode="editing" />));
  await act(async () => root.unmount());
  expect(seen).toEqual([["editing", false], ["suggesting", false], ["editing", false], ["closing", true]]);
  vi.unstubAllGlobals();
});
