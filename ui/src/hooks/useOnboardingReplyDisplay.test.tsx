// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { RunForIssue } from "@/api/activity";
import { captureProductAnalyticsEvent } from "@/lib/analytics/product-analytics";
import { useOnboardingReplyDisplay } from "./useOnboardingReplyDisplay";
import { transcriptToTaskChatItems, paperclipRunnerFinalResponse } from "@/components/task-chat/transcript-adapter";

vi.mock("@/lib/analytics/product-analytics", () => ({
  captureProductAnalyticsEvent: vi.fn(), hasCapturedProductEvent: () => false,
}));

it("attributes only provider final text to its run during streaming and replay", () => {
  const options = { runId: "turn", running: true };
  const entries = transcriptToTaskChatItems([
    { kind: "assistant", ts: "2026-12-01", channel: "progress", text: "Reading" },
    { kind: "assistant", ts: "2026-12-01", channel: "final", text: "Here" },
  ], options);
  expect(entries[0]).not.toHaveProperty("sourceRunId");
  expect(paperclipRunnerFinalResponse(entries)).toMatchObject({ sourceRunId: "turn", text: "Here", streaming: true });
  expect(paperclipRunnerFinalResponse([], { runId: "turn", fallbackSummary: "Run completed" })).not.toHaveProperty("sourceRunId");
});

it("waits for the owner's reply text to enter a visible, focused viewport", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const runs = [
    { runId: "welcome", triggeringChatInputId: null, firstTurnCommentIds: ["sent"], contextIssueId: "chat" },
    { runId: "foreign", triggeringChatInputId: "other-user", contextIssueId: "chat" },
    { runId: "wrong-chat", triggeringChatInputId: "sent", contextIssueId: "other" },
    { runId: "response", triggeringChatInputId: "sent", contextIssueId: "chat" },
  ] as RunForIssue[];
  const comments = ["sent", "other-user"].map(id => ({
    id, issueId: "chat", authorType: "user" as const, authorUserId: id === "sent" ? "owner" : "other",
    createdByRunId: null, deletedAt: null,
  }));
  function Thread({ text }: { text: string }) {
    const ref = useOnboardingReplyDisplay("owner", "chat", runs, comments);
    return <div ref={ref}><div className="task-chat-scroll-viewport">
      {runs.map(run => <div key={run.runId} data-reply-run={run.runId}><div className="paperclip-markdown">
        <p>{run.runId === "response" ? text : run.runId}</p>
      </div></div>)}
    </div></div>;
  }
  let nextFrame: FrameRequestCallback | undefined;
  let focused = true, visible = true, top = 200, covered = false;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { nextFrame = callback; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible ? "visible" : "hidden");
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 150, 100));
  const range = document.createRange();
  const textNode = () => host.querySelector('[data-reply-run=response] p');
  vi.spyOn(document, "createRange").mockReturnValue(Object.assign(range, {
    getClientRects: () => [new DOMRect(0, top, 100, 20), new DOMRect(0, top + 120, 100, 20)],
  }));
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => covered ? host : textNode() });
  const paint = () => { const cb = nextFrame; nextFrame = undefined; cb?.(0); };
  try {
    await act(async () => root.render(<Thread text="" />));
    paint();
    expect(captureProductAnalyticsEvent).not.toHaveBeenCalled();
    await act(async () => root.render(<Thread text="The first streamed words" />));
    paint();
    expect(captureProductAnalyticsEvent).not.toHaveBeenCalled();
    // Only the second line intersects. Neither the top nor the bottom of
    // the whole message needs to fit.
    top = -80;
    visible = false;
    window.dispatchEvent(new Event("scroll")); paint();
    visible = true; focused = false;
    document.dispatchEvent(new Event("visibilitychange")); paint();
    focused = true; covered = true;
    window.dispatchEvent(new Event("focus")); paint();
    expect(captureProductAnalyticsEvent).not.toHaveBeenCalled();
    covered = false;
    window.dispatchEvent(new Event("focus")); paint();
    expect(captureProductAnalyticsEvent).toHaveBeenCalledExactlyOnceWith("agent_chat_reply_displayed", {
      surface: "onboarding_chat", reply_kind: "response_to_user", chat_id: "chat", message_id: "sent",
    }, { userId: "owner", onceKey: "paperclip:first-chat-reply:owner:chat" });
    await act(async () => root.render(<Thread text="The first streamed words and the rest" />));
    paint();
    expect(captureProductAnalyticsEvent).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Reflect.deleteProperty(document, "elementFromPoint");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
