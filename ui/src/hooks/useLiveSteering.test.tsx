// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueComment, IssueQueuedCommentEntry, IssueQueuedCommentQueue } from "@paperclipai/shared";
import { ApiError } from "../api/client";
import { liveSteeringKey, TURN_ENDED_GRACE_MS, type LivePlacement } from "../lib/live-steering";
import { useLiveSteeringDelivery, useLiveSteeringState, useTurnHandover } from "./useLiveSteering";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const at = new Date("2026-01-01T12:00:00Z");
const entry = (id: string, position: number): IssueQueuedCommentEntry => ({ position, canEdit: true, canDiscard: true,
  comment: { id, companyId: "c", issueId: "i", authorType: "user", authorAgentId: null, authorUserId: "me", body: id,
    presentation: null, metadata: null, createdAt: at, updatedAt: at } as IssueComment });
const queueOf = (ids: string[], steeringDisposition: IssueQueuedCommentQueue["steeringDisposition"] = "available"): IssueQueuedCommentQueue =>
  ({ issueId: "i", queueId: "q", state: "deferred", targetRunId: "run", revision: ids.join(), protocol: "paperclip_runner_v1",
    steeringDisposition, entries: ids.map(entry) });

describe("useLiveSteering", () => {
  let root: Root;
  let container: HTMLDivElement;
  let state: ReturnType<typeof useLiveSteeringState>;
  const steer = vi.fn<(entry: IssueQueuedCommentEntry, queue: IssueQueuedCommentQueue) => Promise<void>>();

  function Harness({ queue, consumed = [] }: { queue: IssueQueuedCommentQueue; consumed?: string[] }) {
    state = useLiveSteeringState("i", queue, 5_000);
    useLiveSteeringDelivery({ enabled: true, queue, failedKeys: state.failedKeys, consumedIds: new Set(consumed),
      editingCommentId: null, steer, fail: state.fail });
    return null;
  }
  const render = (queue: IssueQueuedCommentQueue, consumed?: string[]) =>
    act(async () => root.render(<Harness queue={queue} consumed={consumed} />));

  beforeEach(() => {
    vi.useFakeTimers();
    steer.mockReset().mockResolvedValue(undefined);
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
  });

  it("sends rapid messages one at a time, in order", async () => {
    const finish: Array<() => void> = [];
    steer.mockImplementation(() => new Promise((resolve) => { finish.push(resolve); }));
    await render(queueOf(["a", "b"]));
    await render(queueOf(["a", "b"]), ["a"]);
    expect(steer.mock.calls.map(([sent]) => sent.comment.id)).toEqual(["a"]);
    await act(async () => finish[0]!());
    expect(steer.mock.calls.map(([sent]) => sent.comment.id)).toEqual(["a", "b"]);
  });

  it("retries an undelivered message a few times, then returns it to the queue", async () => {
    steer.mockRejectedValue(new ApiError("Stale", 409, { code: "steering_stale_turn" }));
    await render(queueOf(["a"]));
    for (let index = 0; index < 5; index++) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(steer).toHaveBeenCalledTimes(3);
    const key = new Set([liveSteeringKey(entry("a", 0).comment)]);
    expect(state.failedKeys).toEqual(key);
    expect(state.endedKeys).toEqual(key);
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_ENDED_GRACE_MS); });
    expect(state.endedKeys.size).toBe(0);
    expect(state.failedKeys).toEqual(key);
  });

  it("keeps a joining message in place while one turn hands over to the next", async () => {
    let shown: ReadonlyMap<string, LivePlacement> = new Map();
    const placement = (id: string): LivePlacement => ({ targetRunId: "run", anchorAt: at.toISOString(), sequence: 0, comment: entry(id, 0).comment });
    const none = new Set<string>();
    const live = new Set(["run"]);
    function Handover(props: { placements: ReadonlyMap<string, LivePlacement>; liveRunIds: ReadonlySet<string>; queue: IssueQueuedCommentQueue | null; discardedIds: ReadonlySet<string> }) {
      shown = useTurnHandover({ issueId: "i", ...props });
      return null;
    }
    const show = (ids: string[], liveRunIds: ReadonlySet<string>, queue: IssueQueuedCommentQueue | null, discardedIds = none) =>
      act(async () => root.render(<Handover placements={new Map(ids.map((id) => [id, placement(id)]))} liveRunIds={liveRunIds} queue={queue} discardedIds={discardedIds} />));
    await show(["a", "b"], live, queueOf(["a", "b"]));
    await show(["a"], live, queueOf(["a", "b"]));
    expect([...shown.keys()]).toEqual(["a"]);
    await show([], live, { ...queueOf(["a", "b"]), targetRunId: null });
    expect([...shown.keys()]).toEqual(["a"]);
    await show([], none, queueOf(["a", "b"]));
    expect([...shown.keys()]).toEqual(["a"]);
    await show([], none, null);
    expect([...shown.keys()]).toEqual(["a"]);
    await show([], none, null, new Set(["a"]));
    expect(shown.size).toBe(0);
    await show([], none, null);
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_ENDED_GRACE_MS); });
    expect(shown.size).toBe(0);
  });

  it("never repeats a delivery whose outcome is unknown", async () => {
    steer.mockRejectedValue(new Error("Network"));
    await render(queueOf(["a"]));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(steer).toHaveBeenCalledTimes(1);
    expect(state.failedKeys.size).toBe(1);
    expect(state.endedKeys.size).toBe(0);
  });

  it("gives a briefly unavailable turn a limited time", async () => {
    await render(queueOf(["a"], "temporarily_unavailable"));
    expect(state.graceExpired).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(state.graceExpired).toBe(true);
    expect(steer).not.toHaveBeenCalled();
    await render(queueOf(["a"]));
    expect(steer).toHaveBeenCalledTimes(1);
  });
});
