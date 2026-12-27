import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  authUsers,
  chatExternalPrincipals,
  companyMemberships,
} from "@paperclipai/db";
import type { ChatChannelHarness } from "./harness.js";
import {
  FakeChatSdkRuntime,
  fakeTelegramFetch,
  makeMessage,
  makeThread,
} from "./providers.js";

export function createTelegramChaosHarness(h: ChatChannelHarness) {
  const {
    seedCompany,
    createService,
    deliverMessage,
    qualifySetupRoundTrip,
  } = h;

  async function seedActiveTelegramDm(options?: { polling?: boolean }) {
    const db = h.db;
    const fixture = await seedCompany();
    const calls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    const baseFetch = fakeTelegramFetch();
    const wrappedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      let body: Record<string, unknown> | null = null;
      if (typeof init?.body === "string") {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          body = null;
        }
      }
      calls.push({ url, body });
      if (url.endsWith("/getUpdates")) {
        return new Response(JSON.stringify({ ok: true, result: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/deleteWebhook")) {
        return new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return baseFetch(input);
    }) as typeof globalThis.fetch;

    const { runtime, service, wakeup } = createService(
      new FakeChatSdkRuntime(),
      wrappedFetch,
      options?.polling
        ? { publicBaseUrl: "http://localhost:3100", webhookPublicBaseUrl: null }
        : undefined,
    );
    const endpoint = await service.create(
      fixture.companyId,
      {
        provider: "telegram",
        assignedAgentId: fixture.assignedAgentId,
        name: "Chaos Telegram Bot",
      },
      "owner-user",
    );
    await service.update(endpoint.id, { allowUnlinkedPeople: true }, "owner-user");
    await service.configure(
      endpoint.id,
      {
        action: "configure",
        credentials: { botToken: "987654321:chaos-bot-token-0001" },
      },
      "owner-user",
    );

    const chatId = "88001122";
    const callbacks = runtime.configurations.get(endpoint.id)!.callbacks;
    const providerRuntime = runtime.get(endpoint.id)!;
    for (let i = 100; i < 200; i += 1) {
      providerRuntime.postResultIds.push(`${chatId}:${i}`);
    }
    const thread = makeThread({
      id: `telegram:${chatId}`,
      channelId: chatId,
      isDM: true,
      name: "Chaos DM",
    });
    let nextThreadPostMessageId = 300;
    thread.post.mockImplementation((async (msg: unknown) => {
      providerRuntime.posts.push({
        threadId: thread.thread.id,
        text: typeof msg === "string" ? msg : JSON.stringify(msg),
      });
      return {
        id: `${chatId}:${nextThreadPostMessageId++}`,
        threadId: thread.thread.id,
      };
    }) as never);

    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "telegram",
      thread: thread.thread,
      message: makeMessage({
        id: `${chatId}:10`,
        text: "Bootstrap chaos conversation",
        userId: chatId,
        raw: {
          message_id: 10,
          chat: { id: Number(chatId), type: "private" },
          from: { id: Number(chatId), is_bot: false, username: "chaos_user" },
          text: "Bootstrap chaos conversation",
        },
      }),
      trigger: "direct_message",
    });
    await qualifySetupRoundTrip(service, endpoint.id, chatId);
    await service.test(endpoint.id);
    const linkedUserId = `tg-chaos-user-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id: linkedUserId,
      name: "Telegram Chaos User",
      email: `${linkedUserId}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId: fixture.companyId,
      principalType: "user",
      principalId: linkedUserId,
      status: "active",
      membershipRole: "operator",
    });
    const [principal] = await db
      .select()
      .from(chatExternalPrincipals)
      .where(
        and(
          eq(chatExternalPrincipals.companyId, fixture.companyId),
          eq(chatExternalPrincipals.provider, "telegram"),
          eq(chatExternalPrincipals.externalId, chatId),
        ),
      );
    const linkIntent = await service.createLinkIntent(endpoint.id, principal!.id, 1_800, null);
    const linkToken = new URL(linkIntent.confirmationUrl).searchParams.get("token")!;
    await service.confirmIdentityLink(linkToken, linkedUserId, null);
    const [conversation] = await service.listConversations(endpoint.id);
    return {
      fixture,
      endpoint,
      conversation: conversation!,
      thread,
      callbacks,
      providerRuntime,
      service,
      wakeup,
      calls,
      chatId,
    };
  }

  return { seedActiveTelegramDm };
}

export type TelegramChaosDm = Awaited<
  ReturnType<ReturnType<typeof createTelegramChaosHarness>["seedActiveTelegramDm"]>
>;
