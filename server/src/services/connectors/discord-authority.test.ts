import type { Db } from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";
import {
  invalidateDiscordPreparationAuthority,
  isDiscordBotEnabled,
  registerDiscordTaskAuthority,
  resolveDiscordTaskAuthority,
  resolveDiscordTaskAuthorization,
  withDiscordPreparationScope,
  type DiscordTaskAuthority,
} from "./discord-authority.js";
import { prepareDiscordEndpoints } from "./discord-endpoint-preparation.js";
import { computeDiscordAuthorityRevisionHash } from "./discord-revision.js";

function fakeAuthority(revision = "rev-1"): DiscordTaskAuthority {
  return {
    endpoint: { id: "ep-1" } as DiscordTaskAuthority["endpoint"],
    issueId: "issue-1",
    conversation: null,
    userId: "user-1",
    discordUserId: "300000000000000001",
    guildId: "100000000000000001",
    botUserId: "200000000000000001",
    principalId: "principal-1",
    deliveryId: null,
    identityContextId: "ctx-1",
    revision,
    workMode: "standard",
    botToken: "bot-token-secret",
  };
}

describe("Discord task authority & endpoint preparation", () => {
  it("deduplicates authority lookups within a preparation scope and clears on invalidation", async () => {
    const db = {} as Db;
    const resolve = vi.fn(async () => fakeAuthority("rev-1"));
    const unregister = registerDiscordTaskAuthority(db, resolve);
    try {
      const binding = {
        companyId: "co-1",
        agentId: "ag-1",
        runId: "run-1",
        issueId: "issue-1",
        endpointId: "ep-1",
      };
      await withDiscordPreparationScope(
        db,
        { companyId: "co-1", agentId: "ag-1", runId: "run-1" },
        async () => {
          const a = await resolveDiscordTaskAuthority(db, binding);
          const b = await resolveDiscordTaskAuthority(db, binding);
          const c = await resolveDiscordTaskAuthorization(db, {
            ...binding,
            identityContextId: "ctx-1",
          });
          expect(a).toBe(b);
          expect(c.userId).toBe("user-1");
          expect(resolve).toHaveBeenCalledTimes(1);

          invalidateDiscordPreparationAuthority(db, {
            companyId: "co-1",
            agentId: "ag-1",
            runId: "run-1",
          });
          await resolveDiscordTaskAuthority(db, binding);
          expect(resolve).toHaveBeenCalledTimes(2);
        },
      );
    } finally {
      unregister();
    }
  });

  it("prepares at most two Discord endpoints concurrently and preserves order", async () => {
    let active = 0;
    let peak = 0;
    const endpoints = [
      { id: "ep-1", connectionId: "c-1" },
      { id: "ep-2", connectionId: "c-2" },
      { id: "ep-3", connectionId: "c-3" },
      { id: "ep-4", connectionId: "c-4" },
      { id: "ep-5", connectionId: "c-5" },
    ];
    const results = await prepareDiscordEndpoints(endpoints, async (ep) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      return [ep.id];
    });
    expect(peak).toBeLessThanOrEqual(2);
    expect(results).toEqual(["ep-1", "ep-2", "ep-3", "ep-4", "ep-5"]);
  });

  it("changes revision hash when authorization inputs change", () => {
    const base = {
      endpointStatus: "active",
      endpointAssignedAgentId: "ag-1",
      issueAssigneeAgentId: "ag-1",
      allowDirectMessages: true,
      conversationSessionGeneration: 1,
      userId: "user-1",
      discordUserId: "300000000000000001",
      guildId: "100000000000000001",
      botUserId: "200000000000000001",
      botToken: "tok-1",
      revisionDigest: "digest-1",
    };
    const h1 = computeDiscordAuthorityRevisionHash(base);
    const h2 = computeDiscordAuthorityRevisionHash({
      ...base,
      allowDirectMessages: false,
    });
    const h3 = computeDiscordAuthorityRevisionHash({
      ...base,
      botToken: "tok-2",
    });
    expect(h1).not.toBe(h2);
    expect(h1).not.toBe(h3);
    expect(isDiscordBotEnabled({ enableChatConnectors: true })).toBe(true);
  });
});
