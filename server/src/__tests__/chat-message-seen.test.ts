import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agents, companies, createDb, issueCommentReactions, issueComments, issues } from "@paperclipai/db";
import { markChatMessageSeen } from "../services/comment-reactions.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
beforeAll(async () => {
  database = await startEmbeddedPostgresTestDatabase("chat-message-seen-");
  db = createDb(database.connectionString);
}, 60_000);
afterAll(async () => { await database?.cleanup(); });

async function send(body: string, agentValues: Partial<typeof agents.$inferInsert> = {}) {
  const [company] = await db.insert(companies).values({ name: "Seen", issuePrefix: `S${Math.random().toString(36).slice(2, 7).toUpperCase()}` }).returning();
  const companyId = company!.id;
  const [agent] = await db.insert(agents).values({ companyId, name: "Agent", adapterType: "claude_local", ...agentValues }).returning();
  const [chat] = await db.insert(issues).values({ companyId, title: "Chat", assigneeAgentId: agent!.id }).returning();
  const [comment] = await db.insert(issueComments).values({ companyId, issueId: chat!.id, authorUserId: "person", body }).returning();
  const message = { companyId, issueId: chat!.id, commentId: comment!.id, agentId: agent!.id, body };
  await markChatMessageSeen(db, message);
  await markChatMessageSeen(db, message);
  return db.select().from(issueCommentReactions).where(eq(issueCommentReactions.commentId, comment!.id));
}

it("puts one 👀 on a message in the agent's name", async () => {
  expect(await send("Hello")).toMatchObject([{ emoji: "👀", userId: null, createdByRunId: null }]);
});

it.each([
  ["a slash command", "/new", {}],
  ["a paused agent", "Hello", { status: "paused" }],
  ["a terminated agent", "Hello", { status: "terminated" }],
  ["Dot", "Hello", { adapterType: "paperclip_runner", adapterConfig: { provider: "openai_dot" } }],
  ["Grok Bot", "Hello", { adapterType: "paperclip_runner", adapterConfig: { provider: "grok_bot" } }],
  ["Muse", "Hello", { adapterType: "paperclip_runner", adapterConfig: { provider: "muse" } }],
] as const)("puts no 👀 for %s", async (_name, body, agentValues) => {
  expect(await send(body, agentValues)).toEqual([]);
});
