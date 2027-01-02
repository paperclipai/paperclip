// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AskAgentController } from "../review/types";
import { CommentComposer } from "./CommentComposer";

vi.mock("@/hooks/useComposerSubmitKey", () => ({
  useComposerSubmit: () => ({ onKeyDown: () => undefined, shortcutLabel: "Enter" }),
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent = (id: string, name: string) => ({ id, name, avatar: { id, name } });
const askAgent: AskAgentController = {
  agents: [agent("a1", "Writer"), agent("a2", "Editor")],
  defaultAgentId: "a2",
  address: (_agentId, body) => body,
  send: async () => undefined,
  unsentCommentIds: new Set(),
  chatHref: (agentId) => `/chats/${agentId}`,
};

describe("CommentComposer", () => {
  let container: HTMLElement;
  let root: Root;
  const onSubmit = vi.fn(async () => undefined);
  const render = (startsWithAgent: boolean, controller: AskAgentController | undefined = askAgent) => act(async () => {
    root.render(
      <CommentComposer key={String(startsWithAgent)} placeholder="Comment" submitLabel="Comment" askAgent={controller} startsWithAgent={startsWithAgent} onSubmit={onSubmit} />,
    );
  });
  const picker = () => container.querySelector('[data-testid="document-comment-recipient"]');
  const send = async (text: string) => {
    const input = container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Comment"]')!.click());
  };

  beforeEach(() => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    onSubmit.mockClear();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("starts a plain comment with no agent", async () => {
    await render(false);
    expect(picker()?.textContent).toBe("Only people");
    await send("Looks good");
    expect(onSubmit).toHaveBeenCalledWith({ body: "Looks good", agentId: null });
  });

  it("starts a question with the default agent", async () => {
    await render(true);
    expect(picker()?.textContent).toBe("To Editor");
    await send("Is this right?");
    expect(onSubmit).toHaveBeenCalledWith({ body: "Is this right?", agentId: "a2" });
  });

  it("asks an available agent when the task's agent can't take questions", async () => {
    await render(true, { ...askAgent, defaultAgentId: "gone" });
    expect(picker()?.textContent).toBe("To Writer");
  });

  it("hides the picker when there is no agent to ask", async () => {
    await render(false, { ...askAgent, agents: [] });
    expect(picker()).toBeNull();
  });
});
