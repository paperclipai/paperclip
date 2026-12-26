import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/api-error";
import { isRunUndone, runBeforeUndo, transcriptBeforeUndo, undoableMessageId, undoMessage, type UndoCandidateComment } from "./undo-message";

const api = vi.hoisted(() => ({ undo: vi.fn(), cancel: vi.fn(), wait: vi.fn() }));
vi.mock("@/api/issues", () => ({ issuesApi: { undoMessage: api.undo } }));
vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: { cancel: api.cancel } }));
vi.mock("./wait-for-stopped-runs", () => ({ waitForStoppedRuns: api.wait }));

const at = (minute: number) => new Date(Date.UTC(2020, 0, 1, 0, minute)).toISOString();
const mine = (id: string, minute: number, extra: Partial<UndoCandidateComment> = {}): UndoCandidateComment =>
  ({ id, body: "Hi", createdAt: at(minute), authorUserId: "me", ...extra });
const reply = (id: string, minute: number): UndoCandidateComment =>
  ({ id, body: "Hello", createdAt: at(minute), authorAgentId: "agent", createdByRunId: "run" });

describe("undoableMessageId", () => {
  it("offers only the person's last message, also after a reply", () => {
    expect(undoableMessageId([mine("a", 1), reply("r", 2), mine("b", 3), reply("s", 4)], [], "me")).toBe("b");
    expect(undoableMessageId([mine("a", 1), mine("b", 3, { deletedAt: at(4) })], [], "me")).toBe("a");
  });

  it.each([
    ["someone else wrote last", [mine("a", 1), mine("b", 2, { authorUserId: "other" })]],
    ["it is still sending", [mine("a", 1, { clientStatus: "pending" })]],
    ["it waits in the queue", [mine("a", 1, { queueState: "queued" })]],
    ["it started a new session", [mine("a", 1, { body: "/new" })]],
    ["it came from a chat channel", [mine("a", 1, { metadata: { sourceChannel: {} } })]],
  ])("offers nothing when %s", (_name, comments) => {
    expect(undoableMessageId(comments, [], "me")).toBeNull();
  });

  it("offers nothing once the person has answered a question that came after it", () => {
    const answer = { status: "answered", resolvedByUserId: "me" };
    expect(undoableMessageId([mine("a", 2)], [{ ...answer, resolvedAt: at(3) }], "me")).toBeNull();
    expect(undoableMessageId([mine("a", 2)], [{ ...answer, resolvedAt: at(1) }], "me")).toBe("a");
  });
});

describe("undoMessage", () => {
  const working = (...runIds: string[]) => new ApiError("Stop first", 409, { details: { code: "undo_run_active", runIds } });
  beforeEach(() => {
    vi.resetAllMocks();
    api.cancel.mockImplementation(async (id: string) => ({ id, status: "cancelled" }));
  });

  it("stops the working runs, waits for them, and tries again", async () => {
    api.undo.mockRejectedValueOnce(working("one", "two")).mockRejectedValueOnce(working("three")).mockResolvedValue({ commentId: "a" });
    await expect(undoMessage("issue", "a")).resolves.toEqual({ commentId: "a" });
    expect(api.cancel.mock.calls.map(([id]) => id)).toEqual(["one", "two", "three"]);
    expect(api.wait).toHaveBeenCalledTimes(2);
  });

  it("gives up when runs keep starting, and stops nothing for other refusals", async () => {
    api.undo.mockRejectedValue(working("again"));
    await expect(undoMessage("issue", "a")).rejects.toThrow("Stop first");
    expect(api.cancel).toHaveBeenCalledTimes(3);
    api.cancel.mockClear();
    api.undo.mockRejectedValue(new ApiError("Not last", 409, { details: { code: "not_last_message" } }));
    await expect(undoMessage("issue", "a")).rejects.toThrow("Not last");
    expect(api.cancel).not.toHaveBeenCalled();
  });
});

describe("undone runs", () => {
  it("hides a run that answered the message and clips one the message joined", () => {
    expect(isRunUndone({ createdAt: at(2), undoneFrom: at(1) })).toBe(true);
    expect(isRunUndone({ createdAt: at(1), undoneFrom: at(2) })).toBe(false);
    expect(isRunUndone({ createdAt: at(1), undoneFrom: null })).toBe(false);
    const entries = [{ ts: at(1) }, { ts: at(3) }];
    expect(transcriptBeforeUndo(entries, at(2))).toEqual([{ ts: at(1) }]);
    expect(transcriptBeforeUndo(entries, null)).toBe(entries);
  });

  it("drops a joined run's closing response but keeps how the run ended", () => {
    const resultJson = { nativeResult: { summary: "Later reply" }, presentationDecision: { commentId: "c" }, stopReason: "cancelled" };
    expect(runBeforeUndo({ undoneFrom: at(2), resultJson }).resultJson).toEqual({ stopReason: "cancelled" });
    const untouched = { undoneFrom: null, resultJson };
    expect(runBeforeUndo(untouched)).toBe(untouched);
  });
});
