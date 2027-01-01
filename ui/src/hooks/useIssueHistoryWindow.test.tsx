// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import type { IssueComment } from "@paperclipai/shared";
import { useIssueHistoryWindow, useWindowSessionBoundary } from "./useIssueHistoryWindow";
import { queryKeys } from "@/lib/queryKeys";
import { createConnectivityStore } from "@/lib/connectivity";
import { createAppQueryClient } from "@/lib/query-client";
import { chatCommentPositions } from "@/lib/chat-session-order";
const api = vi.hoisted(() => ({ recentComments: vi.fn(), listComments: vi.fn(), getComment: vi.fn() }));
vi.mock("@/api/issues", () => ({ issuesApi: api }));

it.each([16, 19, 36, 39])("restores an excluded session divider after reload with %i queued inputs", async count => {
  const connectivity = createConnectivityStore({ browserOnline: true });
  const client = createAppQueryClient({ connectivity });
  const root = createRoot(document.createElement("div"));
  const message = (id: string, ms: number) => ({
    id, companyId: "company", issueId: "chat", authorType: "user" as const, authorUserId: "user", authorAgentId: null,
    body: id, presentation: null, metadata: null, createdAt: new Date(ms), updatedAt: new Date(ms),
  });
  const reset = { ...message("reset", 1), conversationSessionGeneration: 1, conversationSessionStartedAt: new Date(60) };
  const reply = { ...message("answer", 50), authorType: "agent" as const, authorUserId: null, authorAgentId: "agent",
    replyToCommentId: count < 20 ? null : "prior" };
  const recent = [reply, ...Array.from({ length: count }, (_, i) => message("q" + i, i + 5)).reverse()];
  const next = { ...message("reset2", 3), conversationSessionGeneration: 2, conversationSessionStartedAt: new Date(80) };
  const second = { ...reply, id: "answer2", createdAt: new Date(70), replyToCommentId: "b" };
  api.listComments.mockReset().mockImplementation(async (_id, options) => options.view === "session_starts"
    ? [reset]
    : Array.from({ length: 50 }, (_, i) => message("older" + i, 1)));
  api.getComment.mockReset().mockResolvedValueOnce(reset).mockResolvedValueOnce({
    ...reset, id: "older", conversationSessionStartedAt: new Date(1),
  });
  let rows: IssueComment[] = [];
  function Probe({ boundary, comments }: { boundary: string; comments: IssueComment[] }) {
    rows = useWindowSessionBoundary(comments, boundary).comments;
    return null;
  }
  const render = (boundary: string, comments: IssueComment[]) => act(async () => {
    root.render(<QueryClientProvider client={client}><Probe boundary={boundary} comments={comments} /></QueryClientProvider>);
  });
  try {
    if (count === 16 || count === 36) {
      if (count === 16) {
        api.getComment.mockReset().mockResolvedValueOnce({ ...next, conversationSessionStartedAt: null }).mockResolvedValue(next);
        await render(next.id, [second, ...recent, message("b", 2)]);
        await vi.waitFor(() => expect(api.getComment).toHaveBeenCalledTimes(1));
        await act(async () => client.invalidateQueries({ queryKey: queryKeys.issues.comments("chat") }));
        await vi.waitFor(() => expect(rows.map(row => row.id)).toContain("reset"));
        expect(api.getComment).toHaveBeenCalledTimes(2);
        return;
      }
      await render(next.id, [second, ...recent, { ...next, conversationSessionStartedAt: null }, message("b", 2)]);
      await vi.waitFor(() => expect(client.isFetching()).toBe(0));
      expect(api.listComments).not.toHaveBeenCalled();
      await render(next.id, [second, ...recent, next, message("b", 2)]);
      await vi.waitFor(() => expect(rows.map(row => row.id)).toContain("reset"));
      expect(rows).toHaveLength(count + 5);
      for (const view of ["conversation", "minichat"] as const) {
        const times = chatCommentPositions(rows, view);
        const order = [...times].sort(([, a], [, b]) => a.ms - b.ms || a.order - b.order);
        expect(order.slice(0, 6).map(([id]) => id)).toEqual(["answer", "reset", "b", "answer2", "reset2", "q0"]);
      }
      expect(api.listComments).toHaveBeenCalledTimes(1);
      expect(api.listComments).toHaveBeenCalledWith("chat", {
        view: "session_starts", order: "desc", after: next.id, limit: 1,
      }, expect.objectContaining({ fresh: true }));
      await render(next.id, [second, ...recent, next, message("b", 2), message("prior", 0)]);
      expect(rows.filter(row => row.id === "reset")).toHaveLength(1);
      expect(api.listComments).toHaveBeenCalledTimes(1);
      expect(api.getComment).not.toHaveBeenCalled();
      return;
    }
    await render("reset", recent);
    await vi.waitFor(() => expect(rows.map(row => row.id)).toContain("reset"));
    expect(recent).toHaveLength(count + 1);
    await render("reset", [...recent, message("prior", 0)]);
    expect(rows.filter(row => row.id === "reset")).toHaveLength(1);
    await render("reset", [...recent, reset]);
    expect(rows.filter(row => row.id === "reset")).toHaveLength(1);
    await render("older", [{ ...reply, replyToCommentId: "prior" }, message("prior", 2)]);
    expect(api.getComment).toHaveBeenCalledTimes(1);
    await render("older", recent);
    await vi.waitFor(() => expect(api.getComment).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    expect(rows).toEqual(recent);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    connectivity.dispose();
    api.getComment.mockReset();
    api.listComments.mockReset();
  }
});

it.each([true, false])("retains a burst larger than the preview window (initially empty: %s)", async (empty) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  const root = createRoot(container);
  const comment = (n: number) => ({ id: `comment-${n}`, createdAt: new Date(n * 1000), body: `Message ${n}` } as IssueComment);
  let current: ReturnType<typeof useIssueHistoryWindow>;
  function Probe() { current = useIssueHistoryWindow("one", false); return <span>{current.recent.data?.comments.length}</span>; }
  api.recentComments.mockResolvedValue({ comments: empty ? [] : [comment(0)], latestCommentId: empty ? null : "comment-0", hasMore: !empty });
  api.listComments.mockReset();
  const wait = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  try {
    await act(async () => { root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>); });
    for (let i = 0; i < 20 && !current!.recent.isSuccess; i++) await wait();
    expect(current!.recent.isSuccess).toBe(true);
    api.recentComments.mockResolvedValue({ comments: [comment(58),comment(59),comment(60)], latestCommentId: "comment-60", hasMore: true });
    api.listComments.mockResolvedValueOnce(Array.from({length:50},(_,i)=>comment(i+1))).mockResolvedValueOnce(Array.from({length:10},(_,i)=>comment(i+51)));
    await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.issues.comments("one") }); });
    for (let i = 0; i < 20 && current!.recent.data?.latestCommentId !== "comment-60"; i++) await wait();
    expect(current!.recent.error).toBeNull();
    expect(current!.recent.data?.comments).toHaveLength(empty ? 60 : 61);
    expect(current!.recent.data?.hasMore).toBe(!empty);
    expect(api.listComments).toHaveBeenCalledTimes(2);
    expect(new Set(current!.recent.data?.comments.map(c=>c.id)).size).toBe(empty ? 60 : 61);
  } finally { await act(async () => root.unmount()); client.clear(); }
});

it.each([true, false])("catches up after canceled input and a reply burst (earlier anchor survives: %s)", async (earlierAnchorSurvives) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(document.createElement("div"));
  const comment = (n: number) => ({ id: `comment-${n}`, createdAt: new Date(n * 1000), body: `Message ${n}` } as IssueComment);
  let current: ReturnType<typeof useIssueHistoryWindow>;
  function Probe() {
    current = useIssueHistoryWindow("one", false);
    return <span>{current.recent.data?.comments.length}</span>;
  }
  api.recentComments.mockResolvedValue({ comments: [comment(0), comment(1)], latestCommentId: "comment-1", hasMore: true });
  api.listComments.mockReset();
  const wait = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>));
    for (let i = 0; i < 20 && !current!.recent.isSuccess; i++) await wait();
    expect(current!.recent.isSuccess).toBe(true);
    await act(async () => current!.retainComment(comment(61)));
    api.recentComments.mockResolvedValue({ comments: [58, 59, 60, 61].map(comment), latestCommentId: "comment-61", hasMore: true });
    api.listComments.mockImplementation(async (_issue, options) => {
      if (options.after === "comment-1") return []; // Canceled queued input.
      if (options.after === "comment-0" && !earlierAnchorSurvives) return [];
      const start = options.after === "comment-51" ? 52 : 2;
      return Array.from({ length: Math.min(50, 62 - start) }, (_, i) => comment(start + i));
    });
    await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.issues.comments("one") }); });
    for (let i = 0; i < 20 && current!.recent.data?.latestCommentId !== "comment-61"; i++) await wait();
    expect(current!.recent.error).toBeNull();
    expect(current!.recent.data?.comments.filter(c => Number(c.id.split("-")[1]) >= 2).map(c => c.id))
      .toEqual(Array.from({ length: 60 }, (_, i) => `comment-${i + 2}`));
    expect(current!.recent.data?.latestCommentId).toBe("comment-61");
    expect(api.listComments).toHaveBeenCalledTimes(earlierAnchorSurvives ? 3 : 4);
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});

it("keeps a continuous chat compact even after its task view expanded history", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["issues", "history-expanded", "chat"], true);
  const root = createRoot(document.createElement("div"));
  api.recentComments.mockResolvedValue({ comments: [], latestCommentId: null, oldestCommentId: null, hasMore: false });
  let current: ReturnType<typeof useIssueHistoryWindow>;
  function Probe() { current = useIssueHistoryWindow("chat", false, undefined, true); return null; }
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>));
    await vi.waitFor(() => expect(current!.recent.isSuccess).toBe(true));
    expect(current!.historyExpanded).toBe(false);
  } finally { await act(async () => root.unmount()); client.clear(); }
});

it("retains an acknowledged reply without skipping unseen messages in catch-up", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(document.createElement("div"));
  const comment = (n: number) => ({ id: `comment-${n}`, issueId: "chat", createdAt: new Date(n * 1000), body: `Message ${n}` } as IssueComment);
  api.recentComments.mockResolvedValue({ comments: [comment(0)], latestCommentId: "comment-0", oldestCommentId: "comment-0", hasMore: true });
  api.listComments.mockReset().mockResolvedValueOnce(Array.from({ length: 50 }, (_, i) => comment(i + 1))).mockResolvedValueOnce(Array.from({ length: 10 }, (_, i) => comment(i + 51)));
  let current: ReturnType<typeof useIssueHistoryWindow>;
  function Probe() { current = useIssueHistoryWindow("chat", false, undefined, true); return null; }
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>));
    await vi.waitFor(() => expect(current!.recent.isSuccess).toBe(true));
    await act(async () => current!.retainComment(comment(60)));
    await vi.waitFor(() => expect(current!.acknowledgedComments.map(row => row.id)).toEqual(["comment-60"]));
    expect(current!.recent.data?.comments.map(row => row.id)).toEqual(["comment-0"]);
    expect(current!.recent.data?.latestCommentId).toBe("comment-0");
    api.recentComments.mockResolvedValue({ comments: [comment(60)], latestCommentId: "comment-60", oldestCommentId: "comment-60", hasMore: true });
    await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.issues.comments("chat") }); });
    await vi.waitFor(() => expect(current!.recent.data?.comments).toHaveLength(61));
    expect(current!.recent.data?.oldestCommentId).toBe("comment-0");
    expect(current!.recent.data?.latestCommentId).toBe("comment-60");
    expect(api.listComments).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(current!.acknowledgedComments).toHaveLength(0));
  } finally { await act(async () => root.unmount()); client.clear(); }
});
