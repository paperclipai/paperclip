import { type chatEndpoints, chatExternalPrincipals, type Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { checkDiscordDestination } from "./chat-discord-audience.js";
import { directDiscordScope } from "./connectors/discord-scope.js";
import type { Scope } from "./connectors/discord-scope.js";

type Binding = Parameters<typeof directDiscordScope>[1];
type Endpoint = typeof chatEndpoints.$inferSelect;
interface Native {
  fetch: typeof globalThis.fetch;
  endpoint(id: string): Promise<Endpoint | undefined>;
  lease<T>(endpoint: Endpoint, use: (guard: {assertOwned(): Promise<void>}) => Promise<T>): Promise<T>;
  resolve(endpoint: Endpoint): Promise<Record<string, string>>;
}
const id = z.string().regex(/^[1-9][0-9]{16,19}$/);
const thread = z.object({id, parent_id:id, guild_id:id, type:z.literal(11)});
function denied(): never { throw new Error("Discord task access denied"); }

// Internal dependency of the chat service. No generic transport, runtime or
// lease callback is exported from the service to the gateway or connector.
export function discordTaskService(db: Db, native: Native) {
  function forRun(binding: Binding) {
    async function current(scope: Scope, channelId: string) {
      const now = await directDiscordScope(db, binding, channelId);
      for (const field of Object.keys(now) as (keyof Scope)[]) {
        if (!now[field] || now[field] !== scope[field]) denied();
      }
      const p = chatExternalPrincipals;
      const [person] = await db.select({id:p.externalId}).from(p).where(and(
        eq(p.companyId, now.companyId), eq(p.id, now.principalId), eq(p.provider, "discord"),
        eq(p.providerAccountId, now.guildId), eq(p.isBot, false),
      ));
      return id.parse(person?.id);
    }

    async function within<T>(scope: Scope, channelId: string,
      use: (session: {
        read(path: string): Promise<unknown>;
        assertOwned(): Promise<void>;
      }) => Promise<T>) {
      const requesterId = await current(scope, channelId);
      const endpoint = await native.endpoint(scope.endpointId);
      if (!endpoint || endpoint.companyId !== scope.companyId || endpoint.id !== scope.endpointId ||
          endpoint.provider !== "discord" || endpoint.assignedAgentId !== scope.agentId ||
          endpoint.botExternalId !== scope.botId || endpoint.providerAccountId !== scope.guildId ||
          endpoint.status !== "active") denied();
      const {connectionId, updatedAt} = endpoint;
      return native.lease(endpoint, async guard => {
        async function assertOwned() {
          if (await current(scope, channelId) !== requesterId) denied();
          const fresh = await native.endpoint(scope.endpointId);
          if (!fresh || fresh.connectionId !== connectionId ||
              fresh.updatedAt.getTime() !== updatedAt.getTime()) denied();
          await guard.assertOwned();
        }
        await assertOwned();
        const { botToken, guildId } = await native.resolve(endpoint);
        if (!botToken || (guildId && guildId !== scope.guildId)) denied();
        async function read(path: string): Promise<unknown> {
          await assertOwned();
          const response = await native.fetch("https://discord.com/api/v10" + path, {
            method:"GET", redirect:"error", signal:AbortSignal.timeout(10000),
            headers:{authorization:"Bot " + botToken},
          });
          if (!response.ok) denied();
          return response.json();
        }
        await checkDiscordDestination(read, {...scope, requesterId, channelId});
        await assertOwned();
        return use({assertOwned, read});
      });
    }

    return {within};
  }

  return Object.freeze({
    async readDiscordThread(binding: Binding, args: unknown) {
      const input = z.object({
        channelId:id, threadId:id, before:id.optional(), limit:z.number().int().min(1).max(100).default(25),
      }).strict().safeParse(args);
      if (!input.success) return {status:"invalid_arguments" as const};
      const {channelId, threadId, before, limit} = input.data;
      try {
        const scope = await directDiscordScope(db, binding, channelId);
        return await forRun(binding).within(scope, channelId, async ({read, assertOwned}) => {
          const path = "/channels/" + threadId;
          const dest = thread.extend({name:z.string().min(1).max(200)}).parse(await read(path));
          if (dest.guild_id !== scope.guildId || dest.id !== threadId || dest.parent_id !== channelId) denied();
          const membership = z.object({id, user_id:id}).parse(await read(path + "/thread-members/" + scope.botId));
          if (membership.id !== threadId || membership.user_id !== scope.botId) denied();
          const app = z.object({id, flags:z.number().int().nonnegative()}).parse(await read("/oauth2/applications/@me"));
          if (app.id !== scope.botId || !(app.flags & ((1 << 18) | (1 << 19)))) denied();
          const page = z.array(z.object({
            id, channel_id:id, author:z.object({id}), content:z.string().max(4000),
          })).max(limit).parse(await read(path + "/messages?limit=" + limit + (before ? "&before=" + before : "")));
          let cursor = before;
          const messages = page.map(row => {
            if (row.channel_id !== threadId || (cursor && BigInt(row.id) >= BigInt(cursor))) denied();
            cursor = row.id;
            return {id:row.id, authorId:row.author.id, content:row.content,
              link:"https://discord.com/channels/" + scope.guildId + "/" + threadId + "/" + row.id};
          });
          await assertOwned();
          return {status:"ok" as const, sourceTrust:"untrusted" as const, channelId, threadId,
            name:dest.name, starterMessageId:threadId, messages, complete:page.length < limit,
            nextBefore:page.length === limit ? cursor : null};
        });
      } catch {
        return {status:"unavailable" as const};
      }
    },
  });
}
