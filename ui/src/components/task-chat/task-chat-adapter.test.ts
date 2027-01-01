import { describe, expect, it } from "vitest";
import type { IssueChatComment } from "@/lib/issue-chat-messages";
import { chatCommentPositions } from "@/lib/chat-session-order";
import {
  commentsToTaskChatItems,
  formatTaskChatTimestamp,
  groupFastReplies,
  replyCopyText,
} from "./task-chat-adapter";

describe("commentsToTaskChatItems", () => {
  it("preserves explicit batch order ahead of a correction that waited for the same pickup", () => {
    const input = { companyId: "company", issueId: "chat", authorType: "user" as const, authorUserId: "board",
      authorAgentId: null, metadata: null, presentation: null, updatedAt: new Date(1), body: "Question" };
    const batch = { ...input, consumedByRunId: "run", conversationAnchorAt: new Date(4) };
    const positions = chatCommentPositions([
      { ...batch, id: "a", createdAt: new Date(1), conversationAnchorSequence: 1 },
      { ...batch, id: "b", createdAt: new Date(2), conversationAnchorSequence: 0 },
      { ...input, id: "c", createdAt: new Date(3) },
    ], "conversation");
    expect(positions.get("c")?.ms).toBe(4);
    expect(positions.get("b")!.order).toBeLessThan(positions.get("a")!.order);
    expect(positions.get("a")!.order).toBeLessThan(positions.get("c")!.order);
  });

  it("orders queued session inputs and receipts across pages with one timestamp read per message", () => {
    let reads = 0;
    const comments = Array.from({ length: 600 }, (_, i): IssueChatComment => ({
      id: String(i).padStart(3, "0"), companyId: "company", issueId: "chat", body: "Question",
      authorType: "user", authorUserId: "board", authorAgentId: null, metadata: null, presentation: null,
      get createdAt() {
        if (++reads > 600) throw new Error("Repeated timestamp conversion");
        return new Date(i);
      },
      updatedAt: new Date(i),
      ...(i % 300 === 0 ? { conversationSessionGeneration: i / 300 + 1, conversationSessionStartedAt: new Date(i + 200) } : {}),
      ...(i === 302 ? { origin: "fast_response", fastResponseSourceCommentId: "301", conversationSessionGeneration: 2 } : {}),
    })).reverse();
    const positions = chatCommentPositions(comments, "conversation");
    expect(positions.get("001")?.ms).toBe(200);
    expect(positions.get("299")?.ms).toBe(299);
    expect(positions.get("303")?.ms).toBe(500);
    const order = ["300", "301", "302", "303"].map(id => positions.get(id)!.order);
    expect(order).toEqual([...new Set(order)].sort((a, b) => a - b));
    expect(comments[0]?.id).toBe("599");
  });

  it("preserves distinct human IDs, photos and viewer ownership, including after a profile refresh", () => {
    const comments = ["alex", "sam"].map(authorUserId => ({
      id: `comment-${authorUserId}`, authorType: "user", authorUserId,
      authorAgentId: null, body: "A human message", createdAt: "2026-10-09T20:42:00Z",
    } as unknown as IssueChatComment));
    const userProfileMap = new Map([
      ["alex", { label: "Alex Morgan", image: "/alex.png" }],
      ["sam", { label: "Sam Rivera", image: "/sam.png" }],
    ]);
    expect(commentsToTaskChatItems(comments, { currentUserId: "alex", userProfileMap })).toMatchObject([
      { authorUserId: "alex", authorName: "Alex Morgan", authorAvatarUrl: "/alex.png", isCurrentUser: true },
      { authorUserId: "sam", authorName: "Sam Rivera", authorAvatarUrl: "/sam.png", isCurrentUser: false },
    ]);
    expect(commentsToTaskChatItems(comments, { currentUserId: "sam", userProfileMap })).toMatchObject([
      { authorUserId: "alex", isCurrentUser: false },
      { authorUserId: "sam", isCurrentUser: true },
    ]);
    expect(commentsToTaskChatItems(comments, { currentUserId: "alex" })).toMatchObject([
      { authorName: "You", isCurrentUser: true, authorAvatarUrl: null },
      { authorName: "User", isCurrentUser: false, authorAvatarUrl: null },
    ]);
    // Directory hydration changes presentation without changing canonical message IDs.
    expect(commentsToTaskChatItems(comments, { currentUserId: "alex", userProfileMap })[1]).toMatchObject({
      id: "comment-sam", authorName: "Sam Rivera", authorAvatarUrl: "/sam.png",
    });
  });

  it("does not infer ownership from matching names or an unresolved viewer", () => {
    const comment = { id: "other", authorType: "user", authorUserId: "other", body: "Hello" } as IssueChatComment;
    expect(commentsToTaskChatItems([comment], {
      currentUserId: "me", userLabelMap: new Map([["me", "Alex"], ["other", "Alex"]]),
    })[0]).toMatchObject({ authorName: "Alex", isCurrentUser: false });
    expect(commentsToTaskChatItems([comment])[0]).toMatchObject({ authorName: "User", isCurrentUser: false });
  });
  it("carries inbound channel attribution into the human bubble", () => {
    expect(commentsToTaskChatItems([{
      id: "photon-comment",
      body: "From my phone",
      authorType: "user",
      authorUserId: "local-board",
      metadata: { version: 1, sourceChannel: "imessage-photon", sections: [] },
      createdAt: "2026-09-12T12:00:00Z",
    } as unknown as IssueChatComment])).toMatchObject([{
      author: "human", sourceChannel: "imessage-photon", text: "From my phone",
    }]);
  });
  it("classifies a recovered local-board comment as an agent bubble", () => {
    const items = commentsToTaskChatItems([{
      id: "c-recovered",
      body: "Recovered agent reply.",
      authorType: "user",
      authorUserId: "local-board",
      authorAgentId: null,
      derivedAuthorAgentId: "agent-1",
      createdAt: "2026-08-07T09:00:00.000Z",
    } as unknown as IssueChatComment]);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "message", author: "agent" });
  });

  it("never tags posted comments interstitial — the run's final reply keeps its bubble", () => {
    const comments = [
      {
        id: "c1",
        body: "Here is the finished work.",
        authorType: "agent",
        authorAgentId: "agent-1",
        runId: "run-1",
        createdAt: "2026-07-31T12:00:10.000Z",
      } as unknown as IssueChatComment,
    ];
    const items = commentsToTaskChatItems(comments);
    expect(items).toHaveLength(1);
    const item = items[0];
    expect(item.kind).toBe("message");
    if (item.kind !== "message") return;
    expect(item.author).toBe("agent");
    expect(item.interstitial).toBeUndefined();
  });

  it("classifies system comments as system even with a derivable run→agent linkage (PAP-443)", () => {
    const comments = [
      {
        id: "c-sys",
        body: "Paperclip automatically retried dispatch, but it still has no live execution path.",
        authorType: "system",
        authorAgentId: null,
        derivedAuthorAgentId: "agent-1",
        createdAt: "2026-08-07T09:00:00.000Z",
      } as unknown as IssueChatComment,
    ];
    const items = commentsToTaskChatItems(comments);
    expect(items).toHaveLength(1);
    const item = items[0];
    if (item.kind !== "message") throw new Error("expected message item");
    expect(item.author).toBe("system");
  });

  it("attaches verification caveats using durable comment run provenance", () => {
    const verificationCaveats = [{
      commandOrCheck: "external-validator",
      reasonCode: "tool_unavailable",
      detail: "The optional validator is unavailable.",
    }];
    const comments = [{
      id: "c-final",
      body: "Implemented and locally verified.",
      authorType: "agent",
      authorAgentId: "agent-1",
      createdByRunId: "run-1",
      createdAt: "2026-08-22T09:00:00.000Z",
    } as unknown as IssueChatComment];

    const items = commentsToTaskChatItems(comments, {
      verificationCaveatsByRunId: new Map([["run-1", verificationCaveats]]),
    });

    expect(items).toEqual([expect.objectContaining({
      kind: "message",
      verificationCaveats,
    })]);
  });

  it("carries presentation, metadata, and the raw timestamp for system comments", () => {
    const presentation = {
      kind: "system_notice",
      tone: "warning",
      title: "Run recovery",
      detailsDefaultOpen: true,
    };
    const metadata = {
      version: 1,
      sections: [{ rows: [{ type: "text", label: "Reason", text: "quota" }] }],
    };
    const comments = [
      {
        id: "c-sys",
        body: "Recovery notice.",
        authorType: "system",
        presentation,
        metadata,
        runAgentId: "agent-1",
        createdAt: new Date("2026-08-07T09:00:00.000Z"),
      } as unknown as IssueChatComment,
      {
        id: "c-agent",
        body: "Agent reply.",
        authorType: "agent",
        authorAgentId: "agent-1",
        presentation: null,
        metadata,
        createdAt: "2026-08-07T09:01:00.000Z",
      } as unknown as IssueChatComment,
    ];
    const items = commentsToTaskChatItems(comments);
    const [sys, agent] = items;
    if (sys.kind !== "message" || agent.kind !== "message") throw new Error("expected messages");
    expect(sys.presentation).toEqual(presentation);
    expect(sys.metadata).toEqual(metadata);
    expect(sys.runAgentId).toBe("agent-1");
    expect(sys.createdAtIso).toBe("2026-08-07T09:00:00.000Z");
    // Non-system authors keep the item lean — no structured notice fields.
    expect(agent.presentation).toBeUndefined();
    expect(agent.metadata).toBeUndefined();
    expect(agent.runAgentId).toBeUndefined();
    // All durable messages retain their source time for the Coordinator
    // relative footer; the classic preformatted timestamp remains unchanged.
    expect(agent.createdAtIso).toBe("2026-08-07T09:01:00.000Z");
  });

  it("keeps the regular comment time for a causally repositioned steered follow-up", () => {
    const createdAt = "2026-09-04T14:09:33.000Z";
    const conversationAnchorAt = "2026-09-04T14:10:14.000Z";
    const [item] = commentsToTaskChatItems([
      {
        id: "c-steered",
        body: "Use three seconds instead.",
        authorType: "user",
        authorUserId: "user-1",
        authorAgentId: null,
        followUpRequested: true,
        consumedByRunId: "run-1",
        steeredIntoRunId: "run-1",
        conversationAnchorAt,
        createdAt,
      } as unknown as IssueChatComment,
    ]);

    expect(item).toMatchObject({
      kind: "message",
      timestamp: formatTaskChatTimestamp(createdAt),
    });
  });

  it("preserves human identity for steered and ordinary messages", () => {
    const comment = {
      id: "steered-by-colleague", body: "Check the latest result.",
      authorType: "user", authorUserId: "colleague", steeredIntoRunId: "run-1",
      createdAt: "2026-09-04T14:09:33.000Z",
    } as unknown as IssueChatComment;
    const ctx = {
      currentUserId: "viewer",
      userProfileMap: new Map([["colleague", { label: "Sam Rivera", image: "/api/assets/sam/content" }]]),
    };
    for (const steeredIntoRunId of ["run-1", null]) {
      expect(commentsToTaskChatItems([{ ...comment, steeredIntoRunId }], ctx)[0]).toMatchObject({
        authorName: "Sam Rivera", authorAvatarUrl: "/api/assets/sam/content", isCurrentUser: false,
      });
    }
    expect(commentsToTaskChatItems([{ ...comment, authorUserId: "viewer" }], ctx)[0]).toMatchObject({
      isCurrentUser: true,
    });
  });

  it("keeps the regular comment time for a successor-run follow-up", () => {
    const createdAt = "2026-09-04T14:09:33.000Z";
    const conversationAnchorAt = "2026-09-04T14:10:35.000Z";
    const [item] = commentsToTaskChatItems([
      {
        id: "c-delivered",
        body: "Use three seconds instead.",
      authorType: "user",
      authorUserId: "user-1",
      authorAgentId: null,
      followUpRequested: true,
      consumedByRunId: "run-2",
      conversationAnchorAt,
      createdAt,
      } as unknown as IssueChatComment,
    ]);

    expect(item).toMatchObject({
      kind: "message",
      timestamp: formatTaskChatTimestamp(createdAt),
    });
  });

  it("keeps an ordinary first message on the compact timestamp", () => {
    const createdAt = "2026-09-04T14:09:33.000Z";
    const [item] = commentsToTaskChatItems([
      {
        id: "c-initial",
        body: "Start the task.",
        authorType: "user",
        authorUserId: "user-1",
        authorAgentId: null,
        consumedByRunId: "run-1",
        conversationAnchorAt: "2026-09-04T14:10:35.000Z",
        createdAt,
      } as unknown as IssueChatComment,
    ]);

    expect(item).toMatchObject({
      kind: "message",
      timestamp: formatTaskChatTimestamp(createdAt),
    });
  });

  it("routes an agent-authored workspace-ready notice through the system renderer", () => {
    const presentation = {
      kind: "system_notice",
      tone: "info",
      title: "Workspace ready · fix/workspace-ready-notice",
      detailsDefaultOpen: false,
      density: "compact",
    } as const;
    const metadata = {
      version: 1,
      sections: [
        {
          title: "Workspace",
          rows: [
            { type: "key_value", label: "Strategy", value: "git_worktree" },
            {
              type: "key_value",
              label: "Branch",
              value: "fix/workspace-ready-notice",
            },
            { type: "key_value", label: "CWD", value: "/worktrees/workspace-ready-notice" },
          ],
        },
      ],
    } as const;
    const items = commentsToTaskChatItems([
      {
        id: "workspace-ready",
        body: "## Workspace Ready\n\n- Strategy: `git_worktree`",
        authorType: "agent",
        authorAgentId: "agent-1",
        createdByRunId: "run-1",
        presentation,
        metadata,
        createdAt: "2026-09-02T12:59:03.318Z",
      } as unknown as IssueChatComment,
    ]);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "workspace-ready",
      kind: "message",
      author: "system",
      presentation,
      metadata,
      runAgentId: null,
      createdAtIso: "2026-09-02T12:59:03.318Z",
    });
    expect(items[0]).toHaveProperty("authorName", undefined);
    expect(items[0]).toHaveProperty("agentIcon", undefined);
  });

  it("keeps an agent comment with message presentation as an agent bubble", () => {
    const [item] = commentsToTaskChatItems([
      {
        id: "agent-message",
        body: "Implementation is complete.",
        authorType: "agent",
        authorAgentId: "agent-1",
        presentation: { kind: "message" },
        metadata: { version: 1, sections: [] },
        createdAt: "2026-09-02T13:00:00.000Z",
      } as unknown as IssueChatComment,
    ]);

    expect(item).toMatchObject({ kind: "message", author: "agent" });
    if (item.kind !== "message") throw new Error("expected message item");
    expect(item.presentation).toBeUndefined();
    expect(item.metadata).toBeUndefined();
  });

  it("renders fast_response acknowledgements as agent messages instead of New session markers", () => {
    const items = commentsToTaskChatItems([
      {
        id: "fast-gen-0",
        body: "Sure, I’ll pull the latest information for you right away.",
        authorType: "agent",
        authorAgentId: "agent-1",
        origin: "fast_response",
        conversationSessionGeneration: 0,
        createdAt: "2026-09-02T13:01:00.000Z",
      } as unknown as IssueChatComment,
      {
        id: "session-reset-1",
        body: "/new",
        authorType: "user",
        authorUserId: "user-1",
        authorAgentId: null,
        origin: "comment",
        conversationSessionGeneration: 1,
        createdAt: "2026-09-02T13:02:00.000Z",
      } as unknown as IssueChatComment,
      {
        id: "fast-gen-1",
        body: "On it, checking now.",
        authorType: "agent",
        authorAgentId: "agent-1",
        origin: "fast_response",
        conversationSessionGeneration: 1,
        createdAt: "2026-09-02T13:03:00.000Z",
      } as unknown as IssueChatComment,
    ]);

    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      id: "fast-gen-0",
      kind: "message",
      author: "agent",
      origin: "fast_response",
      text: "Sure, I’ll pull the latest information for you right away.",
    });
    expect(items[1]).toMatchObject({
      id: "session-reset-1",
      kind: "marker",
      variant: "session_start",
      label: "New session",
      detail: "Earlier messages and files are still available.",
    });
    expect(items[2]).toMatchObject({
      id: "fast-gen-1",
      kind: "message",
      author: "agent",
      origin: "fast_response",
      text: "On it, checking now.",
    });
  });

  it("does not render a generation-0 comment as a New session marker", () => {
    const [item] = commentsToTaskChatItems([
      {
        id: "comment-gen-0",
        body: "Still in the initial session.",
        authorType: "user",
        authorUserId: "user-1",
        authorAgentId: null,
        origin: "comment",
        conversationSessionGeneration: 0,
        createdAt: "2026-09-02T13:04:00.000Z",
      } as unknown as IssueChatComment,
    ]);

    expect(item).toMatchObject({
      id: "comment-gen-0",
      kind: "message",
      author: "human",
      text: "Still in the initial session.",
    });
  });
});

describe("groupFastReplies", () => {
  const agent = { id: "agent" };
  const receipt = { id: "receipt", kind: "message", origin: "fast_response", author: "agent", agent, text: "Checking." } as const;
  const answer = { id: "answer", kind: "message", author: "agent", agent, sourceRunId: "run", text: "Done." } as const;

  it("continues the first task receipt and leaves missing or paged-out sources alone", () => {
    const comments = new Map([[receipt.id, { fastResponseSourceCommentId: null } as IssueChatComment]]);
    const items = [{ kind: "brief" as const, id: "brief" }, receipt, answer];
    expect(groupFastReplies(items, comments, { initialRunId: "run" }).items[2]).toMatchObject({ fastReplyText: receipt.text });
    expect(groupFastReplies(items, comments, { initialRunId: "cancelled" }).items).toBe(items);
    expect(groupFastReplies(items, new Map(), { initialRunId: "run" }).items).toBe(items);
    comments.set(receipt.id, { fastResponseSourceCommentId: "older" } as IssueChatComment);
    expect(groupFastReplies(items, comments).items).toBe(items);
  });

  it("copies every paragraph once and stops at a different run, author or human turn", () => {
    const comments = new Map([[receipt.id, { fastResponseSourceCommentId: null } as IssueChatComment]]);
    const progress = { ...answer, id: "progress", text: "First draft." };
    for (const other of [
      { ...answer, id: "unrelated", sourceRunId: "other" },
      { ...answer, id: "unrelated", agent: { id: "other" } },
      { kind: "message" as const, id: "unrelated", author: "human" as const, text: "Wait." },
    ]) {
      const { items } = groupFastReplies([receipt, progress, answer, other], comments, { initialRunId: "run" });
      expect(items[1]).toMatchObject({ hasContinuation: true });
      const last = items[2]!;
      if (last.kind !== "message") throw Error("Expected the saved answer");
      expect(replyCopyText(last)).toBe("Checking.\n\nFirst draft.\n\nDone.");
      expect(items[3]).toBe(other);
    }
  });

  it("matches each source and run once in a long thread without mutating the input", () => {
    const comments = new Map<string, IssueChatComment>();
    const items = Array.from({ length: 500 }, (_, i) => {
      const id = "question-" + i;
      const run = "run-" + i;
      const fast = { ...receipt, id: "receipt-" + i };
      comments.set(id, { consumedByRunId: run } as IssueChatComment);
      comments.set(fast.id, { fastResponseSourceCommentId: id } as IssueChatComment);
      return [
        { kind: "message" as const, id, author: "human" as const, text: "Check?" },
        fast, { ...answer, id: "answer-" + i, sourceRunId: run },
      ];
    }).flat();
    let visits = 0;
    const indexed = new Proxy(items, { get(target, key, receiver) {
      if (++visits > items.length * 8) throw new Error("Excessive thread scans");
      return Reflect.get(target, key, receiver);
    } });
    const grouped = groupFastReplies(indexed, comments).items;
    expect(grouped.filter(item => item.kind === "message" && item.fastReplyText)).toHaveLength(500);
    expect(items[1]).not.toHaveProperty("hasContinuation");
  });

  it("hoists replyTo and reportedTasks from continuations onto the opening fast_response receipt", () => {
    const prompt = { kind: "message" as const, id: "user-1", author: "human" as const, text: "can we fix the root cause please" };
    const replyTo = { id: "user-1", authorName: "You", excerpt: "can we fix the root cause please" };
    const reportedTasks = [{ id: "h1", issueId: "t1", identifier: "PAP-1", title: "Fix monitor loop", status: "done" as const }];
    const comments = new Map<string, IssueChatComment>([
      ["user-1", { consumedByRunId: "run" } as IssueChatComment],
      [receipt.id, { fastResponseSourceCommentId: "user-1" } as IssueChatComment],
    ]);

    const { items: withReplyTo } = groupFastReplies([prompt, receipt, { ...answer, replyTo }], comments);
    expect(withReplyTo[1]).toMatchObject({ id: receipt.id, hasContinuation: true, replyTo });
    expect(withReplyTo[2]).toMatchObject({ id: answer.id, fastReplyText: receipt.text });
    expect(withReplyTo[2]).not.toHaveProperty("replyTo");

    const turn = {
      id: "turn-1",
      kind: "turn" as const,
      sourceRunId: "run",
      standaloneHeader: true,
      settled: true,
      agent,
      items: [],
      summary: { toolCount: 1, added: 0, removed: 0 },
      finalResponse: { ...answer, replyTo, reportedTasks },
    };
    const { items: withTurn } = groupFastReplies([prompt, receipt, turn], comments);
    expect(withTurn[1]).toMatchObject({ id: receipt.id, hasContinuation: true, replyTo, reportedTasks });
    const groupedTurn = withTurn[2];
    expect(groupedTurn?.kind).toBe("turn");
    if (groupedTurn?.kind === "turn") {
      expect(groupedTurn.finalResponse).toMatchObject({ id: answer.id, fastReplyText: receipt.text });
      expect(groupedTurn.finalResponse).not.toHaveProperty("replyTo");
      expect(groupedTurn.finalResponse).not.toHaveProperty("reportedTasks");
    }
  });

  it("merges reportedTasks by task ID across multiple continuation replies in the same run", () => {
    const prompt = { kind: "message" as const, id: "user-1", author: "human" as const, text: "check both tasks" };
    const taskA = { id: "h1", issueId: "t1", identifier: "PAP-1", title: "Fix monitor loop", status: "done" as const };
    const taskB = { id: "h2", issueId: "t2", identifier: "PAP-2", title: "Fix reply header", status: "done" as const };
    const taskC = { id: "h3", issueId: "t3", identifier: "PAP-3", title: "Add browser check", status: "in_progress" as const };
    const comments = new Map<string, IssueChatComment>([
      ["user-1", { consumedByRunId: "run" } as IssueChatComment],
      [receipt.id, { fastResponseSourceCommentId: "user-1" } as IssueChatComment],
    ]);

    const firstReply = { ...answer, id: "answer-1", text: "First update.", reportedTasks: [taskA, taskB] };
    const secondReply = { ...answer, id: "answer-2", text: "Second update.", reportedTasks: [taskB, taskC] };
    const { items } = groupFastReplies([prompt, receipt, firstReply, secondReply], comments);

    expect(items[1]).toMatchObject({
      id: receipt.id,
      hasContinuation: true,
      reportedTasks: [taskA, taskB, taskC],
    });
    expect(items[2]).not.toHaveProperty("reportedTasks");
    expect(items[3]).not.toHaveProperty("reportedTasks");
  });

  it("carries referencedAttachments from comments onto TaskChatMessageItem", () => {
    const referencedAttachments = [
      {
        id: "2db7d97b-23ba-4015-a714-ef6881bc9926",
        contentType: "image/png",
        byteSize: 2048,
        originalFilename: "dark-mode.png",
        contentPath: "/api/attachments/2db7d97b-23ba-4015-a714-ef6881bc9926/content",
        openPath: "/api/attachments/2db7d97b-23ba-4015-a714-ef6881bc9926/content",
        downloadPath: "/api/attachments/2db7d97b-23ba-4015-a714-ef6881bc9926/content?download=1",
      },
    ];
    const items = commentsToTaskChatItems([
      {
        id: "c-ref",
        companyId: "co-1",
        issueId: "chat-1",
        authorType: "agent",
        authorAgentId: "agent-1",
        authorUserId: null,
        body: "See [dark mode](/api/attachments/2db7d97b-23ba-4015-a714-ef6881bc9926/content)",
        presentation: null,
        metadata: null,
        referencedAttachments,
        createdAt: new Date("2026-12-29T12:00:00Z"),
        updatedAt: new Date("2026-12-29T12:00:00Z"),
      },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "message",
      id: "c-ref",
      referencedAttachments,
    });
  });

  it("marks replyTo.isCurrentUser only when the referenced comment was authored by currentUserId", () => {
    const items = commentsToTaskChatItems(
      [
        { id: "c-self", body: "My original message", authorUserId: "user-me", authorAgentId: null, createdAt: new Date("2026-12-29T10:00:00.000Z") } as IssueChatComment,
        { id: "c-other", body: "Teammate message", authorUserId: "user-alex", authorAgentId: null, createdAt: new Date("2026-12-29T10:00:01.000Z") } as IssueChatComment,
        { id: "c-agent-1", body: "Replying to you", authorUserId: null, authorAgentId: "agent-1", replyToCommentId: "c-self", createdAt: new Date("2026-12-29T10:00:02.000Z") } as IssueChatComment,
        { id: "c-agent-2", body: "Replying to Alex", authorUserId: null, authorAgentId: "agent-1", replyToCommentId: "c-other", createdAt: new Date("2026-12-29T10:00:03.000Z") } as IssueChatComment,
        { id: "c-self-2", body: "Replying to agent", authorUserId: "user-me", authorAgentId: null, replyToCommentId: "c-agent-1", createdAt: new Date("2026-12-29T10:00:04.000Z") } as IssueChatComment,
      ],
      {
        currentUserId: "user-me",
        agentMap: new Map([["agent-1", { name: "Mayer" }]]),
        userLabelMap: new Map([["user-alex", "Alex"]]),
      },
    );

    const messages = items.filter((item) => item.kind === "message");
    expect(messages[2]?.replyTo).toMatchObject({ id: "c-self", authorName: "You", isCurrentUser: true, excerpt: "My original message" });
    expect(messages[3]?.replyTo).toMatchObject({ id: "c-other", authorName: "Alex", excerpt: "Teammate message" });
    expect(messages[3]?.replyTo?.isCurrentUser).toBeUndefined();
    expect(messages[4]?.replyTo).toMatchObject({ id: "c-agent-1", authorName: "Mayer", excerpt: "Replying to you" });
    expect(messages[4]?.replyTo?.isCurrentUser).toBeUndefined();
  });
});
