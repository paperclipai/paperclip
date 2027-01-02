import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { authorizeFailedChatRunRetryWake, FailedChatRunRetryAuthorizationError } from "../durable-chat-wakeup.js";
import { freshSessionRetryContext } from "./fresh-session-retry-context.js";

const consumed = {
  wakeCommentId: "c2", wakeCommentIds: ["c1", "c2"], commentId: "c2", commentIds: ["c1", "c2"], latestCommentId: "c2",
  explicitUserContinuation: true, resumeIntent: true, followUpRequested: true, paperclipWake: {}, paperclipWakeComment: {},
  paperclipTaskMarkdown: "task", paperclipGrokChatOfferMarkdown: "consumed offer", paperclipTurnContext: {},
};

describe("freshSessionRetryContext", () => {
  it("does not pass the user retry selector to a new system wake", async () => {
    const original = {
      chatFailedRunRetry: { version: 1, actionId: "action", failedRunId: "failed" },
      taskRetryRequestId: "request", source: "chat:github", chatConversationId: "conversation", ...consumed,
    };
    const next = freshSessionRetryContext(original);
    expect(next).not.toHaveProperty("chatFailedRunRetry");
    expect(next).toMatchObject({ taskRetryRequestId: "request", wakeCommentIds: ["c1", "c2"] });
    const db = {} as Db;
    const wake = { phase: "execution", companyId: "company", agentId: "agent", issueId: "issue", wakeupRequestId: null } as const;
    await expect(authorizeFailedChatRunRetryWake(db, db, { ...wake, contextSnapshot: next })).resolves.toBe(false);
    await expect(authorizeFailedChatRunRetryWake(db, db, { ...wake, contextSnapshot: original }))
      .rejects.toBeInstanceOf(FailedChatRunRetryAuthorizationError);
  });

  it("drops consumed wake input from an ordinary task run", () => {
    const context = freshSessionRetryContext({ issueId: "issue", source: "issue.comment", paperclipHarnessCheckedOut: true, ...consumed });
    expect(context).toEqual({ issueId: "issue", source: "issue.comment", paperclipHarnessCheckedOut: true });
  });

  it.each(["chat:github", "chat:slack:recovery"])("keeps the admitted %s message batch without the failed run's proofs", (source) => {
    const context = freshSessionRetryContext({
      issueId: "issue", source, chatConversationId: "conversation", paperclipHarnessCheckedOut: false,
      paperclipExternalChatExecutionBound: true, ...consumed,
    });
    expect(context).toEqual({
      issueId: "issue", source, chatConversationId: "conversation",
      wakeCommentIds: ["c1", "c2"], wakeCommentId: "c2", commentId: "c2",
    });
  });

  it("does not invent a batch or keep one for sources outside the run-bound chat boundary", () => {
    expect(freshSessionRetryContext({ source: "chat:github", wakeCommentId: "c1" })).toEqual({ source: "chat:github" });
    expect(freshSessionRetryContext({ source: "chat:agentmail", wakeCommentIds: ["c1"] })).toEqual({ source: "chat:agentmail" });
    expect(freshSessionRetryContext(null)).toEqual({});
  });
});
