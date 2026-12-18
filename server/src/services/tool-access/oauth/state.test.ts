import { describe, expect, it } from "vitest";
import { createOAuthStateStore } from "./state.js";

function mockStateDb(row: Record<string, unknown> | null) {
  let stored = row;
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (stored ? [stored] : []),
        }),
      }),
    }),
    delete: () => ({
      where: () => ({
        returning: async () => {
          const current = stored;
          stored = null;
          return current ? [current] : [];
        },
      }),
    }),
  };
}

describe("createOAuthStateStore session binding", () => {
  const future = new Date(Date.UTC(2099, 0, 1));

  it("requires matching sessionId when a user-initiated OAuth state specifies subjectUserId and createdBySessionId", async () => {
    const row = {
      state: "state-user-1",
      companyId: "company-1",
      connectionId: "conn-1",
      subjectUserId: "user-1",
      subjectAgentId: null,
      createdByActorType: "user",
      createdByActorId: "user-1",
      createdBySessionId: "session-A",
      expiresAt: future,
    };

    const store = createOAuthStateStore(mockStateDb(row) as never);

    await expect(
      store.validateOAuthState("state-user-1", {
        actorType: "user",
        actorId: "user-1",
        sessionId: "session-B",
      }),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "oauth_session_mismatch" },
    });

    await expect(
      store.validateOAuthState("state-user-1", {
        actorType: "user",
        actorId: "user-1",
        sessionId: null,
      }),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "oauth_session_mismatch" },
    });

    const matched = await store.consumeOAuthState("state-user-1", {
      actorType: "user",
      actorId: "user-1",
      sessionId: "session-A",
    });
    expect(matched).toMatchObject({ state: "state-user-1" });
  });

  it("preserves agent-initiated OAuth handoffs where createdByActorType is agent and createdBySessionId is null", async () => {
    const row = {
      state: "state-agent-handoff",
      companyId: "company-1",
      connectionId: "conn-1",
      subjectUserId: "user-1",
      subjectAgentId: null,
      createdByActorType: "agent",
      createdByActorId: "agent-1",
      createdBySessionId: null,
      expiresAt: future,
    };

    const store = createOAuthStateStore(mockStateDb(row) as never);
    const consumed = await store.consumeOAuthState("state-agent-handoff", {
      actorType: "user",
      actorId: "user-1",
      sessionId: "user-browser-session-1",
    });
    expect(consumed).toMatchObject({ state: "state-agent-handoff" });
  });
});
