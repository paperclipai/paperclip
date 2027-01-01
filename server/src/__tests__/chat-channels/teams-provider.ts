export interface FakeTeamsFetchMember {
  id: string;
  aadObjectId?: string;
  name?: string;
  email?: string;
  userPrincipalName?: string;
  tenantId?: string;
  userRole?: string;
}

export interface FakeTeamsFetchOptions {
  tenantId?: string;
  botAppId?: string;
  teamId?: string;
  teamAadGroupId?: string;
  dmConversationId?: string;
  membersByConversation?: Record<string, FakeTeamsFetchMember[][]>;
  channelsById?: Record<
    string,
    {
      id: string;
      displayName: string;
      description?: string;
      membershipType?: "standard" | "private" | "shared";
    }
  >;
  messagesByConversation?: Record<string, Array<Record<string, unknown>>>;
  repliesByMessage?: Record<string, Array<Record<string, unknown>>>;
  missingRscConversations?: ReadonlySet<string>;
  rateLimitNextPostSeconds?: number;
}

export function fakeTeamsFetch(options: FakeTeamsFetchOptions = {}) {
  const tenantId = (
    options.tenantId ?? "00000000-0000-4000-8000-000000000701"
  ).toLowerCase();
  const botAppId = (
    options.botAppId ?? "00000000-0000-4000-8000-000000000702"
  ).toLowerCase();
  const teamId = options.teamId ?? "19:team-root@thread.tacv2";
  const teamAadGroupId = (
    options.teamAadGroupId ?? "00000000-0000-4000-8000-000000000703"
  ).toLowerCase();
  const dmConversationId = options.dmConversationId ?? "a:1requester_bot_dm";

  let activitySeq = 0;
  let remainingRateLimitSeconds = options.rateLimitNextPostSeconds ?? 0;
  const sentActivities: Array<{
    method: string;
    url: string;
    conversationId: string;
    body: Record<string, unknown>;
    id: string;
  }> = [];

  const handler = async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = String(input);
    const parsed = new URL(rawUrl);
    const method = (init?.method ?? "GET").toUpperCase();

    // 1. Entra OAuth2 client_credentials token endpoint
    if (
      parsed.hostname === "login.microsoftonline.com" &&
      parsed.pathname.endsWith("/oauth2/v2.0/token")
    ) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const scope = form.get("scope") ?? "";
      return Response.json({
        access_token: scope.includes("graph.microsoft.com")
          ? "fake-teams-graph-token"
          : "fake-teams-bot-token",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }

    // 2. Bot Framework Connector v3 endpoints
    const v3Idx = parsed.pathname.indexOf("/v3/");
    if (v3Idx !== -1) {
      const v3Path = parsed.pathname.slice(v3Idx);

      if (method === "POST" && v3Path === "/v3/conversations") {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        sentActivities.push({
          method,
          url: rawUrl,
          conversationId: dmConversationId,
          body,
          id: dmConversationId,
        });
        return Response.json({
          id: dmConversationId,
          serviceUrl: `${parsed.origin}${parsed.pathname.slice(0, v3Idx) || "/teams"}`,
        });
      }

      const teamChannelsMatch = /^\/v3\/teams\/([^/]+)\/conversations$/.exec(
        v3Path,
      );
      if (method === "GET" && teamChannelsMatch) {
        const standard = Object.values(options.channelsById ?? {})
          .filter((ch) => (ch.membershipType ?? "standard") === "standard")
          .map((ch) => ({ id: ch.id, name: ch.displayName }));
        return Response.json({ conversations: standard });
      }

      const teamMatch = /^\/v3\/teams\/([^/]+)$/.exec(v3Path);
      if (method === "GET" && teamMatch) {
        const requestedTeam = decodeURIComponent(teamMatch[1]!);
        return Response.json({
          id: requestedTeam || teamId,
          name: "Paperclip Engineering",
          aadGroupId: teamAadGroupId,
        });
      }

      const pagedMembersMatch =
        /^\/v3\/conversations\/([^/]+)\/pagedmembers$/.exec(v3Path);
      if (method === "GET" && pagedMembersMatch) {
        const convId = decodeURIComponent(pagedMembersMatch[1]!).replace(
          /;messageid=[^;]+/i,
          "",
        );
        const pages = options.membersByConversation?.[convId];
        if (!pages) {
          return new Response(
            JSON.stringify({ error: { code: "ConversationNotFound" } }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        const token = parsed.searchParams.get("continuationToken") ?? "";
        const pageIndex = token ? Number(token.replace("page-", "")) : 0;
        const members = pages[pageIndex] ?? [];
        const nextToken =
          pageIndex + 1 < pages.length ? `page-${pageIndex + 1}` : "";
        return Response.json({
          members,
          ...(nextToken ? { continuationToken: nextToken } : {}),
        });
      }

      const singleMemberMatch =
        /^\/v3\/conversations\/([^/]+)\/members\/([^/]+)$/.exec(v3Path);
      if (method === "GET" && singleMemberMatch) {
        const convId = decodeURIComponent(singleMemberMatch[1]!).replace(
          /;messageid=[^;]+/i,
          "",
        );
        const memberId = decodeURIComponent(singleMemberMatch[2]!);
        const allMembers = (
          options.membersByConversation?.[convId] ?? []
        ).flat();
        const found = allMembers.find(
          (m) =>
            m.id === memberId ||
            m.aadObjectId?.toLowerCase() === memberId.toLowerCase(),
        );
        if (!found) {
          return new Response(
            JSON.stringify({ error: { code: "MemberNotFound" } }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        return Response.json(found);
      }

      const activityMatch =
        /^\/v3\/conversations\/([^/]+)\/activities(?:\/([^/]+))?$/.exec(v3Path);
      if (activityMatch) {
        if (remainingRateLimitSeconds > 0 && method === "POST") {
          const retry = String(remainingRateLimitSeconds);
          remainingRateLimitSeconds = 0;
          return new Response("", {
            status: 429,
            headers: { "retry-after": retry },
          });
        }
        const convId = decodeURIComponent(activityMatch[1]!).replace(
          /;messageid=[^;]+/i,
          "",
        );
        const targetActId = activityMatch[2]
          ? decodeURIComponent(activityMatch[2])
          : null;
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        activitySeq += 1;
        const id =
          method === "POST"
            ? `teams-act-${activitySeq}`
            : (targetActId ?? `teams-act-${activitySeq}`);
        sentActivities.push({
          method,
          url: rawUrl,
          conversationId: convId,
          body,
          id,
        });
        if (method === "DELETE") {
          return new Response(null, { status: 200 });
        }
        return Response.json({ id });
      }
    }

    // 3. Microsoft Graph v1.0 read-only endpoints
    if (parsed.hostname === "graph.microsoft.com") {
      const channelMsgMatch =
        /^\/v1\.0\/teams\/([^/]+)\/channels\/([^/]+)(?:\/messages(?:\/([^/]+))?(?:\/replies(?:\/([^/]+))?)?)?$/.exec(
          parsed.pathname,
        );
      if (method === "GET" && channelMsgMatch) {
        const channelId = decodeURIComponent(channelMsgMatch[2]!);
        if (options.missingRscConversations?.has(channelId)) {
          return new Response(
            JSON.stringify({ error: { code: "Forbidden" } }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        const msgId = channelMsgMatch[3]
          ? decodeURIComponent(channelMsgMatch[3])
          : null;
        const isReplies = parsed.pathname.includes("/replies");
        const replyId = channelMsgMatch[4]
          ? decodeURIComponent(channelMsgMatch[4])
          : null;

        if (!parsed.pathname.includes("/messages")) {
          const ch = options.channelsById?.[channelId];
          if (!ch) {
            return new Response(
              JSON.stringify({ error: { code: "NotFound" } }),
              { status: 404, headers: { "content-type": "application/json" } },
            );
          }
          return Response.json({
            id: ch.id,
            displayName: ch.displayName,
            description: ch.description ?? null,
            membershipType: ch.membershipType ?? "standard",
          });
        }

        if (isReplies && msgId) {
          const replies = options.repliesByMessage?.[`${channelId}:${msgId}`] ?? [];
          if (replyId) {
            const found = replies.find((r) => r.id === replyId);
            return found
              ? Response.json(found)
              : new Response("{}", { status: 404 });
          }
          return Response.json({ value: replies });
        }

        const msgs = options.messagesByConversation?.[channelId] ?? [];
        if (msgId) {
          const found = msgs.find((m) => m.id === msgId);
          return found
            ? Response.json(found)
            : new Response("{}", { status: 404 });
        }
        return Response.json({ value: msgs });
      }

      const chatMsgMatch =
        /^\/v1\.0\/chats\/([^/]+)\/messages(?:\/([^/]+))?$/.exec(
          parsed.pathname,
        );
      if (method === "GET" && chatMsgMatch) {
        const chatId = decodeURIComponent(chatMsgMatch[1]!);
        if (
          options.missingRscConversations?.has(chatId) ||
          chatId.startsWith("a:") ||
          chatId.endsWith("@unq.gbl.spaces")
        ) {
          return new Response(
            JSON.stringify({ error: { code: "Forbidden" } }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        const msgId = chatMsgMatch[2]
          ? decodeURIComponent(chatMsgMatch[2])
          : null;
        const msgs = options.messagesByConversation?.[chatId] ?? [];
        if (msgId) {
          const found = msgs.find((m) => m.id === msgId);
          return found
            ? Response.json(found)
            : new Response("{}", { status: 404 });
        }
        return Response.json({ value: msgs });
      }
    }

    throw new Error(`Unexpected Teams provider request: ${method} ${rawUrl}`);
  };

  return Object.assign(handler, {
    tenantId,
    botAppId,
    teamId,
    teamAadGroupId,
    dmConversationId,
    sentActivities,
    setNextPostRateLimit(seconds: number) {
      remainingRateLimitSeconds = seconds;
    },
  });
}
