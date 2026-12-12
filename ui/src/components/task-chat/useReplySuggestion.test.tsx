// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { useReplySuggestion } from "./useReplySuggestion";

it.each([false, true])("rechecks native reads, draft and account (touch: %s)", async (touch) => {
  const client = new QueryClient();
  const ref = "task";
  const reads = {
    companyId: "company", issueId: ref, interactionIssueRef: ref, detailKey: queryKeys.issues.detail(ref),
    commentKey: [...queryKeys.issues.comments(ref), "recent"],
    runsKey: [...queryKeys.issues.runs(ref), "recent-window"],
    liveKey: queryKeys.issues.liveRuns(ref),
  };
  const cardsKey = queryKeys.issues.interactions(ref);
  const markTime = (seconds: number) => new Date(seconds * 1000).toISOString();
  client.setQueryData(queryKeys.auth.session, { user: { id: "reader" } });
  client.setQueryData(queryKeys.instance.experimentalSettings, { enableReplySuggestions: true });
  client.setQueryData(reads.detailKey, { id: ref, companyId: "company", status: "done" });
  client.setQueryData(reads.liveKey, []);
  client.setQueryData(cardsKey, []);
  client.setQueryData(queryKeys.issues.queuedComments(ref), { entries: [] });
  client.setQueryData(reads.runsKey, { recentRuns: [{ runId: "run", status: "succeeded", agentId: "member",
    contextIssueId: ref, createdAt: markTime(1), startedAt: markTime(2), finishedAt: markTime(4) }] });
  client.setQueryData(reads.commentKey, { hasMore: false, comments: [{ id: "reply", issueId: ref, companyId: "company",
    authorType: "agent", authorAgentId: "member", createdByRunId: "run", body: "paperclip-reply-v1: Confirm the result.",
    createdAt: markTime(3) }] });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const fill = vi.fn();
  let hasDraft = false;
  let adopt: () => boolean;
  function Composer() {
    const hint = useReplySuggestion(reads, true, "reader", () => hasDraft, fill, touch);
    adopt = () => hint.apply("fill");
    return <section>
      <div tabIndex={0} contentEditable onFocus={event => hint.focus(event.target)}
        onBlur={event => hint.blur(event.target)} ref={node => {
          if (node) Object.defineProperty(node, "isContentEditable", { value: true, configurable: true });
        }} />
      {hint.suggestion && <button onClick={() => hint.apply("fill")}>{hint.suggestion.text}</button>}
    </section>;
  }
  try {
    await act(() => root.render(<QueryClientProvider client={client}><Composer /></QueryClientProvider>));
    const editor = container.querySelector<HTMLDivElement>("[contenteditable]")!;
    if (!touch) await act(() => editor.focus());
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe("Confirm the result.");
    await act(() => {
      client.getQueryCache().find({ queryKey: cardsKey })!.invalidate();
      button.click();
      expect(adopt()).toBe(false);
    });
    await act(() => { client.setQueryData(cardsKey, []); });
    const current = adopt!;
    hasDraft = true;
    expect(current()).toBe(false);
    hasDraft = false;
    await act(() => {
      client.setQueryData(queryKeys.auth.session, { user: { id: "reader" }, session: { userId: "different-reader" } });
      expect(current()).toBe(false);
      client.setQueryData(queryKeys.auth.session, { user: { id: "reader" } });
    });
    await act(() => {
      client.setQueryData(queryKeys.auth.session, { user: { id: "different-reader" } });
      client.setQueryData(queryKeys.auth.session, { user: { id: "reader" } });
      expect(current()).toBe(false);
    });
    expect(fill).not.toHaveBeenCalled();
    await act(() => { expect(adopt()).toBe(true); });
    expect(fill).toHaveBeenCalledExactlyOnceWith("Confirm the result.");
  } finally {
    await act(() => root.unmount());
    container.remove();
    client.clear();
  }
});
