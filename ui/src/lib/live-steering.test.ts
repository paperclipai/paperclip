import { describe, expect, it } from "vitest";
import type { IssueComment, IssueQueuedCommentEntry, IssueQueuedCommentQueue } from "@paperclipai/shared";
import { ApiError } from "../api/client";
import {
  agentUsuallySteers,
  liveSteeringKey,
  liveSteeringPlacements,
  messageCanJoinLiveTurn,
  nextLiveSteeringEntry,
  steeredMessageAnchorAt,
  steeringErrorIsRetryable,
} from "./live-steering";

const RUN = "run-1";
function comment(id: string, minute: number, overrides: Partial<IssueComment> = {}): IssueComment {
  const at = new Date(Date.UTC(2026, 0, 1, 12, minute));
  return { id, companyId: "company", issueId: "issue", authorType: "user", authorAgentId: null, authorUserId: "me",
    body: `Message ${id}`, presentation: null, metadata: null, createdAt: at, updatedAt: at, ...overrides } as IssueComment;
}
function queueOf(comments: IssueComment[], overrides: Partial<IssueQueuedCommentQueue> = {},
  entry: Partial<IssueQueuedCommentEntry> = {}): IssueQueuedCommentQueue {
  return { issueId: "issue", queueId: "queue", state: "deferred", targetRunId: RUN, revision: "r1",
    protocol: "paperclip_runner_v1", steeringDisposition: "available",
    entries: comments.map((value, position) => ({ comment: value, position, canEdit: true, canDiscard: true, ...entry })),
    ...overrides };
}
const none = new Set<string>();
const next = (queue: IssueQueuedCommentQueue, overrides: Partial<Parameters<typeof nextLiveSteeringEntry>[0]> = {}) =>
  nextLiveSteeringEntry({ queue, failedKeys: none, consumedIds: none, editingCommentId: null, ...overrides })?.comment.id ?? null;
const placed = (overrides: Partial<Parameters<typeof liveSteeringPlacements>[0]>) => [...liveSteeringPlacements({
  comments: [], queue: null, locallyQueuedRunIds: new Map(), activeRun: null, currentUserId: "me", liveRunIds: new Set([RUN]), expectsSteering: () => true,
  failedKeys: none, endedKeys: none, editingCommentId: null, graceExpired: false, ...overrides,
}).keys()];

describe("live steering", () => {
  it.each([
    [{ adapterType: "paperclip_runner", adapterConfig: {} }, true],
    [{ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx" } }, true],
    [{ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "pi" } }, true],
    [{ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "cursor" } }, false],
    [{ adapterType: "paperclip_runner", adapterConfig: { provider: "opencode" } }, true],
    [{ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "antigravity" } }, true],
    [{ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "grok" } }, true],
    [{ adapterType: "claude_local", adapterConfig: {} }, false],
    [null, false],
  ])("knows which harnesses take messages mid-turn: %j", (agent, expected) => {
    expect(agentUsuallySteers(agent as Parameters<typeof agentUsuallySteers>[0])).toBe(expected);
  });

  it.each([
    ["Also check the tests", true], ["/new", false], ["/swarm fix it", false], ["/swarmed", true],
    ["Look ![shot](/api/attachments/abc/content)", false], ["Look ![shot](/api/assets/abc/content)", false],
  ])("decides whether %j can join the running turn", (body, expected) => {
    expect(messageCanJoinLiveTurn(body)).toBe(expected);
  });

  it("keeps a message that missed the end of the turn, and those after it, out of the queue", () => {
    const first = comment("a", 1);
    const queue = queueOf([first, comment("b", 2)]);
    const keys = new Set([liveSteeringKey(first)]);
    expect(placed({ queue, failedKeys: keys })).toEqual([]);
    expect(placed({ queue, failedKeys: keys, endedKeys: keys })).toEqual(["a", "b"]);
    expect(placed({ queue, failedKeys: keys, endedKeys: keys, liveRunIds: none })).toEqual(["a", "b"]);
    expect(next(queue, { failedKeys: keys })).toBeNull();
  });

  it("delivers in the order sent, and never past a message that has to wait", () => {
    const first = comment("a", 1);
    const second = comment("b", 2);
    const queue = queueOf([first, second]);
    expect(next(queue)).toBe("a");
    expect(next(queue, { consumedIds: new Set(["a"]) })).toBe("b");
    expect(next(queue, { editingCommentId: "a" })).toBeNull();
    expect(next(queue, { failedKeys: new Set([liveSteeringKey(first)]) })).toBeNull();
    expect(next(queueOf([comment("a", 1, { body: "/new" }), second]))).toBeNull();
  });

  it.each([
    { protocol: "legacy" }, { steeringDisposition: "unsupported" }, { steeringDisposition: "temporarily_unavailable" },
    { targetRunId: null },
  ] as Partial<IssueQueuedCommentQueue>[])("leaves the queue alone for %j", (overrides) => {
    expect(next(queueOf([comment("a", 1)], overrides))).toBeNull();
  });

  it("never sends another person's or an agent's message", () => {
    expect(next(queueOf([comment("a", 1)], {}, { canEdit: false }))).toBeNull();
    expect(next(queueOf([comment("a", 1, { authorAgentId: "agent" })]))).toBeNull();
  });

  it("shows a message in the conversation as soon as it is sent to a steerable run", () => {
    const optimistic = { ...comment("local", 3), clientStatus: "queued", queueTargetRunId: RUN };
    expect(placed({ comments: [optimistic] })).toEqual(["local"]);
    expect(placed({ comments: [optimistic], expectsSteering: () => false })).toEqual([]);
    expect(placed({ comments: [optimistic], liveRunIds: new Set() })).toEqual([]);
  });

  it("keeps a message in place when the run it was sent into only shows up afterwards", () => {
    const activeRun = { id: RUN, startedAt: comment("run", 2).createdAt, contextCommentId: "first" };
    const first = comment("first", 2);
    const pending = { ...comment("local", 3), clientStatus: "pending", queueTargetRunId: null };
    const saved = comment("saved", 3);
    expect(placed({ comments: [comment("before", 1), first, pending], activeRun })).toEqual(["local"]);
    expect(placed({ comments: [first, saved], activeRun })).toEqual(["saved"]);
    expect(placed({ comments: [first, saved], activeRun, expectsSteering: () => false })).toEqual([]);
    expect(placed({ comments: [first, saved], activeRun, currentUserId: "someone-else" })).toEqual([]);
    expect(placed({ comments: [{ ...saved, clientStatus: "queued", queueTargetRunId: "ended-run" }], activeRun })).toEqual([]);
  });

  it("trusts the server's disposition over the expectation", () => {
    const queue = (steeringDisposition: IssueQueuedCommentQueue["steeringDisposition"]) =>
      queueOf([comment("a", 1)], { steeringDisposition });
    expect(placed({ queue: queue("available"), expectsSteering: () => false })).toEqual(["a"]);
    expect(placed({ queue: queue("unsupported") })).toEqual([]);
    expect(placed({ queue: queue("temporarily_unavailable") })).toEqual(["a"]);
    expect(placed({ queue: queue("temporarily_unavailable"), graceExpired: true })).toEqual([]);
  });

  it("keeps a message in place when the server queue names its run before the run lists do", () => {
    const missing = { liveRunIds: none };
    const waiting = queueOf([comment("a", 1)], { steeringDisposition: "temporarily_unavailable" });
    expect(placed({ queue: queueOf([comment("a", 1)]), ...missing })).toEqual(["a"]);
    expect(placed({ queue: waiting, ...missing })).toEqual(["a"]);
    expect(placed({ queue: waiting, ...missing, expectsSteering: () => false })).toEqual([]);
    expect(placed({ queue: waiting, ...missing, graceExpired: true })).toEqual([]);
  });

  it("queues everything sent after a message that has to wait", () => {
    const later = comment("c", 3);
    const input = { queue: queueOf([comment("a", 1), comment("b", 2, { body: "/new" })]), comments: [later],
      locallyQueuedRunIds: new Map([["c", RUN]]) };
    expect(placed(input)).toEqual(["a"]);
  });

  it("keeps a live message where it was sent, and a queued one where the agent took it", () => {
    const sent = "2026-01-01T12:00:00.000Z";
    expect(steeredMessageAnchorAt("2026-01-01T12:00:08.000Z", sent)).toBe(sent);
    expect(steeredMessageAnchorAt("2026-01-01T12:05:00.000Z", new Date(sent))).toBe("2026-01-01T12:05:00.000Z");
    expect(steeredMessageAnchorAt("2026-01-01T12:05:00.000Z", null)).toBe("2026-01-01T12:05:00.000Z");
  });

  it("retries only errors that prove the message was not delivered", () => {
    const error = (code: string) => new ApiError("Failed", 409, { error: "Failed", code, details: { code } });
    expect(steeringErrorIsRetryable(error("queued_comment_revision_conflict"))).toBe(true);
    expect(steeringErrorIsRetryable(error("steering_unsupported"))).toBe(false);
    expect(steeringErrorIsRetryable(new Error("Network"))).toBe(false);
  });
});
