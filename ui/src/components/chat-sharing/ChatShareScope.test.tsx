// @vitest-environment jsdom
import { act, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskChatItem } from "../task-chat/task-chat-model";
import { ChatShareScope } from "./ChatShareThread";
import { useChatShareSelection } from "./selection";

const setting = vi.hoisted(() => ({ enabled: false }));
vi.mock("@/hooks/useChatSharingEnabled", () => ({ useChatSharingEnabled: () => setting.enabled }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ITEMS: TaskChatItem[] = [
  { id: "11111111-1111-4111-8111-111111111111", kind: "message", author: "agent", authorName: "Agent", text: "Message" },
];

let mounts = 0;

/** Stands for the thread's composer: it holds work that only lives in component state. */
function Composer() {
  const [uploading, setUploading] = useState(false);
  const selection = useChatShareSelection();
  useEffect(() => {
    mounts += 1;
  }, []);
  return (
    <div>
      <button type="button" data-testid="upload" onClick={() => setUploading(true)}>
        Upload
      </button>
      <button type="button" data-testid="select" onClick={() => selection?.begin()}>
        Select
      </button>
      <p data-testid="state">{uploading ? "uploading" : "idle"}</p>
      <p data-testid="sharing">{selection ? selection.stage : "off"}</p>
    </div>
  );
}

describe("chat share scope", () => {
  let container: HTMLDivElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;
  const render = (unsupported = false) =>
    act(() =>
      root!.render(
        <ChatShareScope items={ITEMS} unsupported={unsupported}>
          <Composer />
        </ChatShareScope>,
      ),
    );
  const mount = () => {
    mounts = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    render();
    return container;
  };
  const text = (testId: string) => container!.querySelector(`[data-testid="${testId}"]`)!.textContent;
  const click = (testId: string) =>
    act(() => {
      container!.querySelector(`[data-testid="${testId}"]`)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    container = root = null;
    setting.enabled = false;
  });

  it("keeps the thread mounted when the setting arrives, so an upload in progress is not lost", () => {
    mount();
    expect(text("sharing")).toBe("off");
    click("upload");
    expect(text("state")).toBe("uploading");

    setting.enabled = true;
    render();

    expect(text("sharing")).toBe("rest");
    expect(mounts).toBe(1);
    expect(text("state")).toBe("uploading");
  });

  it("keeps the thread mounted when the setting goes away, and closes the selection", () => {
    setting.enabled = true;
    mount();
    click("upload");
    click("select");
    expect(text("sharing")).toBe("selecting");

    setting.enabled = false;
    render();

    expect(text("sharing")).toBe("off");
    expect(mounts).toBe(1);
    expect(text("state")).toBe("uploading");

    setting.enabled = true;
    render();
    expect(text("sharing")).toBe("rest");
  });

  it("keeps the thread mounted when the thread stops supporting sharing", () => {
    setting.enabled = true;
    mount();
    click("upload");

    render(true);

    expect(text("sharing")).toBe("off");
    expect(mounts).toBe(1);
    expect(text("state")).toBe("uploading");
  });
});
