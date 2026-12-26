import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, toolMcpGateways, toolProfiles } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { createToolGatewayService } from "../services/tool-gateway.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// A native run creates a gateway for its own agent while it prepares. The
// gateway insert records an agent runtime change, which takes the agent's
// runtime advisory lock. Writers that take that advisory lock first and then
// lock the agent row (for example an interaction check FOR SHARE) must not wait
// on the gateway transaction, or each retry of the create loses a deadlock.
describeEmbeddedPostgres("self-scoped named MCP gateway lock order", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-self-gateway-lock-order-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("creates an agent's own gateway while runtime writers lock the agent row", async () => {
    const [company] = await db.insert(companies).values({
      name: `Self gateway ${randomUUID()}`,
      issuePrefix: `SG${randomUUID().slice(0, 5).toUpperCase()}`,
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company!.id,
      name: "Native agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      adapterConfig: {},
    }).returning();
    const [profile] = await db.insert(toolProfiles).values({
      companyId: company!.id,
      profileKey: `native:${agent!.id}:${randomUUID()}`,
      name: "Native assignment",
      defaultAction: "deny",
    }).returning();
    const slug = `native-${agent!.id.replaceAll("-", "").slice(0, 12)}-${randomUUID().slice(0, 8)}`;
    const runtimeLock = `paperclip_agent_runtime:${agent!.id}`;

    const writer = createDb(tempDb!.connectionString);
    let settled = false;
    let contended = 0;
    let firstHeld!: () => void;
    const held = new Promise<void>(resolve => { firstHeld = resolve; });
    // Each round holds the runtime advisory lock until a gateway attempt waits
    // for it, then locks the agent row. The writer checks for deadlocks last,
    // so a cycle always aborts the gateway attempt, as on staging.
    const writes = (async () => {
      while (!settled) {
        await writer.transaction(async tx => {
          await tx.execute(sql`set local deadlock_timeout = '20s'`);
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${runtimeLock}, 0))`);
          firstHeld();
          while (!settled) {
            const [waiting] = await db.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity
              where wait_event_type = 'Lock' and wait_event = 'advisory' and query like 'insert into "tool_mcp_gateways"%'`);
            if (waiting?.count) break;
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          if (settled) return;
          contended += 1;
          await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agent!.id)).for("share");
        });
      }
    })();

    try {
      await held;
      const outcome = await createToolGatewayService(db).createNamedGateway({
        companyId: company!.id,
        body: {
          name: "Native gateway",
          slug,
          description: "Run-scoped Paperclip Runner MCP gateway.",
          profileId: profile!.id,
          defaultProfileMode: "gateway_only",
          agentId: agent!.id,
          contextScopeType: "agent",
          contextScopeId: agent!.id,
          metadata: { agentId: agent!.id },
        },
        actor: { agentId: agent!.id },
      }).then(value => ({ value }), error => ({ error }));
      settled = true;
      await writes;

      expect(contended).toBeGreaterThan(0);
      expect(outcome).not.toHaveProperty("error");
      expect(outcome).toMatchObject({ value: { slug, agentId: agent!.id, profileId: profile!.id } });
      expect(await db.select({ id: toolMcpGateways.id }).from(toolMcpGateways)
        .where(eq(toolMcpGateways.slug, slug))).toHaveLength(1);
    } finally {
      settled = true;
      await writes.catch(() => undefined);
      await writer.$client.end({ timeout: 1 });
    }
  }, 60_000);
});
