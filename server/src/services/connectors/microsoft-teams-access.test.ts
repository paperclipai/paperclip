import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";
import {
  assertTeamsReadBoundaryAllowed,
  authorizeMicrosoftTeamsConversation,
  recordTeamsReadBoundary,
  teamsPublicationAllowed,
} from "./microsoft-teams-access.js";
import type { MicrosoftTeamsTaskAuthority } from "./microsoft-teams-authority.js";
import {
  createMicrosoftTeamsClient,
  parseRetryAfterSeconds,
  validateTrustedTeamsServiceUrl,
  type MicrosoftTeamsClient,
} from "./microsoft-teams-client.js";

function makeEmptySelectDb(rows: unknown[] = []): Db {
  const chain: Record<string, unknown> = {};
  const terminal = Promise.resolve(rows);
  chain.from = () => chain;
  chain.where = () => Object.assign(Promise.resolve(rows), chain);
  chain.orderBy = () => chain;
  chain.limit = () => terminal;
  chain.leftJoin = () => chain;
  chain.innerJoin = () => chain;
  return {
    select: () => chain,
    insert: () => ({
      values: (val: unknown) => ({
        onConflictDoNothing: async () => {
          rows.push(val);
        },
      }),
    }),
  } as unknown as Db;
}

describe("microsoft-teams-client & access unit tests", () => {
  it("validates official Bot Framework Connector service URLs strictly", () => {
    expect(
      validateTrustedTeamsServiceUrl("https://smba.trafficmanager.net/amer/"),
    ).toBe("https://smba.trafficmanager.net/amer");
    expect(
      validateTrustedTeamsServiceUrl("https://api.botframework.com"),
    ).toBe("https://api.botframework.com");

    for (const untrusted of [
      "http://smba.trafficmanager.net/amer",
      "https://evil.example.com/amer",
      "https://smba.trafficmanager.net:8443/amer",
      "https://user:pass@smba.trafficmanager.net/amer",
      "https://smba.trafficmanager.net/amer?foo=1",
      "https://smba.trafficmanager.net/amer%2f..%2fadmin",
      "https://smba.trafficmanager.net/amer/extra/path",
    ]) {
      expect(() => validateTrustedTeamsServiceUrl(untrusted)).toThrow();
    }
  });

  it("parses Retry-After seconds and HTTP-dates within safe bounds", () => {
    const now = Date.parse("2026-12-24T01:00:00Z");
    expect(parseRetryAfterSeconds("45", now)).toBe(45);
    expect(parseRetryAfterSeconds("99999", now)).toBe(3600);
    expect(
      parseRetryAfterSeconds("Thu, 24 Dec 2026 01:02:00 GMT", now),
    ).toBe(120);
    expect(parseRetryAfterSeconds(null, now)).toBe(60);
  });

  it("rejects forged Graph pagination cursors pointing to another host or Graph resource", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("oauth2/v2.0/token")) {
        return Response.json({ access_token: "graph-token" });
      }
      return Response.json({ value: [] });
    });

    const client = createMicrosoftTeamsClient(
      makeEmptySelectDb(),
      {
        companyId: randomUUID(),
        endpointId: randomUUID(),
        tenantId: randomUUID(),
        clientId: randomUUID(),
        clientSecret: "secret",
      },
      fetchSpy as unknown as typeof fetch,
    );

    await expect(
      client.listGraphChatMessages({
        chatId: "19:group-a@thread.v2",
        cursor: "https://evil.example/v1.0/chats/19%3Agroup-a%40thread.v2/messages",
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      client.listGraphChatMessages({
        chatId: "19:group-a@thread.v2",
        cursor:
          "https://graph.microsoft.com/v1.0/chats/19%3Aother-group%40thread.v2/messages?$skiptoken=abc",
      }),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "teams_invalid_pagination_cursor" },
    });

    // Only the token mint call ran; neither forged cursor reached Graph.
    expect(
      fetchSpy.mock.calls.filter((c) =>
        String(c[0]).startsWith("https://graph.microsoft.com"),
      ),
    ).toHaveLength(0);
  });

  it("verifies multi-page pagedmembers case-insensitively, isolates tenants/guests, and blocks other users' DMs", async () => {
    const tenantId = "00000000-0000-4000-8000-000000000111";
    const botAppId = "00000000-0000-4000-8000-000000000222";
    const requesterAad = "00000000-0000-4000-8000-000000000abc";

    const authority = {
      endpoint: {
        id: randomUUID(),
        companyId: randomUUID(),
        allowDirectMessages: true,
        allowGroupChats: true,
      },
      issueId: randomUUID(),
      principalId: randomUUID(),
      conversation: null,
      teamsUserId: requesterAad,
      tenantId,
      botAppId,
    } as unknown as MicrosoftTeamsTaskAuthority;

    const fakeClient = {
      getPagedMembers: vi
        .fn()
        .mockResolvedValueOnce({
          members: [
            { id: `28:${botAppId}`, userRole: "bot" },
            {
              id: "29:other",
              aadObjectId: "00000000-0000-4000-8000-000000000999",
              tenantId,
              userRole: "user",
            },
          ],
          continuationToken: "page-2",
        })
        .mockResolvedValueOnce({
          members: [
            {
              id: "29:requester",
              aadObjectId: requesterAad.toUpperCase(),
              tenantId: tenantId.toUpperCase(),
              name: "Alex",
              userRole: "user",
            },
          ],
          continuationToken: "",
        }),
      resolveChannelContext: vi.fn(async () => ({
        teamId: "00000000-0000-4000-8000-000000000333",
        channelId: "19:eng@thread.tacv2",
      })),
      getGraphChannel: vi.fn(async () => ({
        id: "19:eng@thread.tacv2",
        displayName: "Engineering",
        membershipType: "standard",
      })),
    } as unknown as MicrosoftTeamsClient;

    const authorized = await authorizeMicrosoftTeamsConversation(
      makeEmptySelectDb(),
      authority,
      fakeClient,
      "19:eng@thread.tacv2",
    );
    expect(authorized).toMatchObject({
      id: "19:eng@thread.tacv2",
      name: "Engineering",
      surface: "channel",
      membershipType: "standard",
      isPrivateSource: false,
    });
    expect(fakeClient.getPagedMembers).toHaveBeenCalledTimes(2);

    // Other user's 1:1 DM fails closed with teams_other_user_dm_forbidden.
    const otherDmClient = {
      getPagedMembers: vi.fn().mockResolvedValue({
        members: [
          { id: `28:${botAppId}`, userRole: "bot" },
          {
            id: "29:someone-else",
            aadObjectId: "00000000-0000-4000-8000-000000000999",
            tenantId,
            userRole: "user",
          },
        ],
        continuationToken: "",
      }),
    } as unknown as MicrosoftTeamsClient;

    await expect(
      authorizeMicrosoftTeamsConversation(
        makeEmptySelectDb(),
        authority,
        otherDmClient,
        "a:1other_user_dm",
      ),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "teams_other_user_dm_forbidden" },
    });

    // Cross-tenant member fails closed with teams_tenant_mismatch.
    const crossTenantClient = {
      getPagedMembers: vi.fn().mockResolvedValue({
        members: [
          {
            id: "29:requester",
            aadObjectId: requesterAad,
            tenantId: "00000000-0000-4000-8000-000000000888",
            userRole: "user",
          },
        ],
        continuationToken: "",
      }),
    } as unknown as MicrosoftTeamsClient;

    await expect(
      authorizeMicrosoftTeamsConversation(
        makeEmptySelectDb(),
        authority,
        crossTenantClient,
        "19:group@thread.v2",
      ),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "teams_tenant_mismatch" },
    });
  });

  it("enforces cross-channel private research rules and private-source publication taint", async () => {
    const channelOriginAuthority = {
      endpoint: { id: "ep-1", companyId: "co-1" },
      issueId: "issue-1",
      principalId: "pr-1",
      teamsUserId: "00000000-0000-4000-8000-000000000abc",
      conversation: {
        id: "conv-1",
        isDirectMessage: false,
        externalConversationId: "19:general@thread.tacv2",
        externalThreadId: "",
      },
    } as unknown as MicrosoftTeamsTaskAuthority;

    expect(() =>
      assertTeamsReadBoundaryAllowed(channelOriginAuthority, {
        id: "19:secret-group@thread.v2",
        isPrivateSource: true,
      }),
    ).toThrow("1:1 DM");

    const inserted: unknown[] = [];
    const dmAuthority = {
      ...channelOriginAuthority,
      conversation: {
        id: "conv-dm",
        isDirectMessage: true,
        externalConversationId: "a:1requester_dm",
        externalThreadId: "",
      },
    } as unknown as MicrosoftTeamsTaskAuthority;

    await recordTeamsReadBoundary(makeEmptySelectDb(inserted), dmAuthority, {
      id: "19:secret-group@thread.v2",
      surface: "groupChat",
      isPrivateSource: true,
    });
    expect(inserted).toHaveLength(1);

    const taintDb = makeEmptySelectDb([
      {
        sourceEndpointId: "ep-1",
        payload: {
          issueId: "issue-1",
          endpointId: "ep-1",
          conversationId: "19:secret-group@thread.v2",
          requesterId: "00000000-0000-4000-8000-000000000abc",
          allowedDmConversation: "a:1requester_dm",
        },
      },
    ]);

    expect(
      await teamsPublicationAllowed(
        taintDb,
        "co-1",
        "ep-1",
        "issue-1",
        "19:general@thread.tacv2",
        null,
      ),
    ).toBe(false);
    // Cross-endpoint privacy boundary: a second Teams bot (ep-2) cannot publish
    // private research read through ep-1, even to a matching conversation ID or requester!
    expect(
      await teamsPublicationAllowed(
        taintDb,
        "co-1",
        "ep-2",
        "issue-1",
        "19:secret-group@thread.v2",
        "00000000-0000-4000-8000-000000000abc",
      ),
    ).toBe(false);
    expect(
      await teamsPublicationAllowed(
        taintDb,
        "co-1",
        "ep-1",
        "issue-1",
        "19:secret-group@thread.v2",
        null,
      ),
    ).toBe(true);
    expect(
      await teamsPublicationAllowed(
        taintDb,
        "co-1",
        "ep-1",
        "issue-1",
        "a:1requester_dm",
        null,
      ),
    ).toBe(true);
    expect(
      await teamsPublicationAllowed(
        taintDb,
        "co-1",
        "ep-1",
        "issue-1",
        "a:1other_dm",
        "00000000-0000-4000-8000-000000000999",
      ),
    ).toBe(false);
  });
});
