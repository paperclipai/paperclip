import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  boardEvents,
  channelAccessMembers,
  channels,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import { listChannelThreads } from "../services/headless-channels.js";
import {
  canAccessChannel,
  type HeadlessActorContext,
} from "../services/headless-common.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

function countChannelMemberQueries(queries: Array<{ query: string }>): number {
  return queries.filter((q) =>
    /\bchannel_access_members\b/i.test(q.query),
  ).length;
}

describeEmbeddedPostgres("listChannelThreads batched access and parallel reads", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null =
    null;

  let companyId!: string;
  let otherCompanyId!: string;
  let ownerUserId!: string;
  let memberUserId!: string;
  let agentId!: string;
  let otherAgentId!: string;
  let channelByPath = new Map<string, typeof channels.$inferSelect>();
  let issueByChannelPath = new Map<string, string>();
  let latestEventSeq = 0;

  function makeActor(
    overrides: Partial<HeadlessActorContext> = {},
  ): HeadlessActorContext {
    return {
      companyId,
      companyName: "Thread Perf Co",
      companyPrefix: "TPC",
      agentIdentityPolicy: "open_local_profiles",
      principalType: "user",
      userId: memberUserId,
      agentId: null,
      agentName: null,
      agentRole: null,
      actorProfile: null,
      scopes: null,
      isInstanceAdmin: false,
      responsibleUserId: memberUserId,
      ...overrides,
    };
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase(
      "paperclip-list-threads-perf-",
    );
    db = createDb(tempDb.connectionString, {
      maxConnections: 4,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });

    companyId = randomUUID();
    otherCompanyId = randomUUID();
    ownerUserId = `user-owner-${randomUUID()}`;
    memberUserId = `user-member-${randomUUID()}`;
    agentId = randomUUID();
    otherAgentId = randomUUID();

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Thread Perf Co",
        issuePrefix: "TPC",
        agentIdentityPolicy: "open_local_profiles",
      },
      {
        id: otherCompanyId,
        name: "Other Co",
        issuePrefix: "OTH",
        agentIdentityPolicy: "open_local_profiles",
      },
    ]);

    await db.insert(authUsers).values([
      {
        id: ownerUserId,
        name: "Owner",
        email: `${ownerUserId}@example.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: memberUserId,
        name: "Member",
        email: `${memberUserId}@example.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "Agent One",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId,
        name: "Agent Two",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    const defs: Array<{
      companyId?: string;
      path: string;
      visibility: "open" | "private";
      createdByUserId?: string | null;
      createdByAgentId?: string | null;
      userMember?: boolean;
      agentMember?: boolean;
    }> = [
      { path: "eng/open", visibility: "open", createdByUserId: ownerUserId },
      {
        path: "eng/priv-user-created",
        visibility: "private",
        createdByUserId: memberUserId,
      },
      {
        path: "eng/priv-agent-created",
        visibility: "private",
        createdByAgentId: agentId,
      },
      {
        path: "eng/priv-member-1",
        visibility: "private",
        createdByUserId: ownerUserId,
        userMember: true,
      },
      {
        path: "eng/priv-member-2",
        visibility: "private",
        createdByUserId: ownerUserId,
        userMember: true,
        agentMember: true,
      },
      {
        path: "eng/priv-member-3",
        visibility: "private",
        createdByUserId: ownerUserId,
        userMember: true,
      },
      {
        path: "eng/priv-denied-1",
        visibility: "private",
        createdByUserId: ownerUserId,
      },
      {
        path: "eng/priv-denied-2",
        visibility: "private",
        createdByAgentId: otherAgentId,
      },
      {
        companyId: otherCompanyId,
        path: "eng/other-company",
        visibility: "private",
        createdByUserId: memberUserId,
      },
    ];

    const insertedChannels = await db
      .insert(channels)
      .values(
        defs.map((d) => ({
          companyId: d.companyId ?? companyId,
          path: d.path,
          visibility: d.visibility,
          createdByUserId: d.createdByUserId ?? null,
          createdByAgentId: d.createdByAgentId ?? null,
        })),
      )
      .returning();

    for (const ch of insertedChannels) {
      channelByPath.set(`${ch.companyId}:${ch.path}`, ch);
    }

    const memberRows: Array<{
      companyId: string;
      channelId: string;
      subjectType: "user" | "agent";
      subjectId: string;
    }> = [];
    for (const def of defs) {
      const targetCompanyId = def.companyId ?? companyId;
      const ch = channelByPath.get(`${targetCompanyId}:${def.path}`)!;
      if (def.userMember) {
        memberRows.push({
          companyId: targetCompanyId,
          channelId: ch.id,
          subjectType: "user",
          subjectId: memberUserId,
        });
      }
      if (def.agentMember) {
        memberRows.push({
          companyId: targetCompanyId,
          channelId: ch.id,
          subjectType: "agent",
          subjectId: agentId,
        });
      }
    }
    await db.insert(channelAccessMembers).values(memberRows);

    const baseTime = new Date("2026-01-10T00:00:00Z").getTime();
    let issueNum = 1;
    for (const def of defs) {
      if (def.companyId && def.companyId !== companyId) continue;
      const ch = channelByPath.get(`${companyId}:${def.path}`)!;
      const [issue] = await db
        .insert(issues)
        .values({
          companyId,
          channelId: ch.id,
          title: `Thread in ${def.path}`,
          status: "todo",
          priority: "medium",
          issueNumber: issueNum,
          identifier: `TPC-${issueNum}`,
          createdAt: new Date(baseTime + issueNum * 1000),
          updatedAt: new Date(baseTime + issueNum * 1000),
        })
        .returning();
      issueByChannelPath.set(def.path, issue!.id);

      if (def.path === "eng/priv-member-1") {
        await db.insert(issueComments).values([
          {
            companyId,
            issueId: issue!.id,
            authorType: "user",
            authorUserId: ownerUserId,
            body: "First reply",
            createdAt: new Date(baseTime + 10_000),
          },
          {
            companyId,
            issueId: issue!.id,
            authorType: "user",
            authorUserId: memberUserId,
            body: "Latest reply",
            createdAt: new Date(baseTime + 20_000),
          },
        ]);
      }

      const [evt] = await db
        .insert(boardEvents)
        .values({
          companyId,
          channelId: ch.id,
          issueId: issue!.id,
          eventType: "thread.posted",
          payload: { path: def.path },
        })
        .returning({ seq: boardEvents.seq });
      latestEventSeq = Math.max(latestEventSeq, Number(evt!.seq));
      issueNum += 1;
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("batches channel_access_members into 1 query for a private-heavy subtree and preserves reply/cursor output", async () => {
    const actor = makeActor();
    const captured = await captureClientQueries(db, () =>
      listChannelThreads(db, companyId, actor, { channel: "eng/" }),
    );

    expect(countChannelMemberQueries(captured.queries)).toBe(1);

    const expectedPaths = [
      "eng/open",
      "eng/priv-user-created",
      "eng/priv-member-1",
      "eng/priv-member-2",
      "eng/priv-member-3",
    ];
    const returnedPaths = captured.result.items.map((item) => item.channel).sort();
    expect(returnedPaths).toEqual([...expectedPaths].sort());
    expect(captured.result.cursor).toBe(`evt_${latestEventSeq}`);

    const member1Item = captured.result.items.find(
      (item) => item.channel === "eng/priv-member-1",
    )!;
    expect(member1Item.replyCount).toBe(2);
    expect(member1Item.latestReply?.body).toBe("Latest reply");

    const openItem = captured.result.items.find(
      (item) => item.channel === "eng/open",
    )!;
    expect(openItem.replyCount).toBe(0);
    expect(openItem.latestReply).toBeNull();
  });

  it("matches canAccessChannel identically for agent, admin, local_trusted, scoped, and anonymous actors", async () => {
    const companyChannels = Array.from(channelByPath.values()).filter(
      (ch) => ch.companyId === companyId,
    );

    const scenarios: Array<{
      name: string;
      actor: HeadlessActorContext;
      maxMemberQueries: number;
    }> = [
      {
        name: "agent actor",
        actor: makeActor({
          principalType: "agent",
          userId: null,
          agentId,
          agentName: "Agent One",
          responsibleUserId: null,
        }),
        maxMemberQueries: 1,
      },
      {
        name: "instance admin",
        actor: makeActor({ isInstanceAdmin: true }),
        maxMemberQueries: 0,
      },
      {
        name: "local_trusted",
        actor: makeActor({ principalType: "local_trusted" }),
        maxMemberQueries: 0,
      },
      {
        name: "scoped user",
        actor: makeActor({
          scopes: { channels: ["eng", "eng/open", "eng/priv-member-1"] },
        }),
        maxMemberQueries: 1,
      },
      {
        name: "actor without userId or agentId",
        actor: makeActor({ userId: null, agentId: null, responsibleUserId: null }),
        maxMemberQueries: 0,
      },
    ];

    for (const scenario of scenarios) {
      const expectedPaths: string[] = [];
      for (const ch of companyChannels) {
        if (
          scenario.actor.scopes?.channels &&
          !scenario.actor.scopes.channels.includes(ch.path)
        ) {
          continue;
        }
        if (await canAccessChannel(db, ch, scenario.actor)) {
          expectedPaths.push(ch.path);
        }
      }

      const captured = await captureClientQueries(db, () =>
        listChannelThreads(db, companyId, scenario.actor, { channel: "eng/" }),
      );

      expect(
        countChannelMemberQueries(captured.queries),
        `${scenario.name} channel_access_members query count`,
      ).toBeLessThanOrEqual(scenario.maxMemberQueries);
      expect(
        captured.result.items.map((i) => i.channel).sort(),
        `${scenario.name} accessible channels`,
      ).toEqual(expectedPaths.sort());
    }
  });

  it("avoids redundant membership queries on exact private channel reads and rejects unauthorized reads", async () => {
    const actor = makeActor();
    const captured = await captureClientQueries(db, () =>
      listChannelThreads(db, companyId, actor, { channel: "eng/priv-member-1" }),
    );
    expect(countChannelMemberQueries(captured.queries)).toBe(1);
    expect(captured.result.items).toHaveLength(1);
    expect(captured.result.items[0]!.replyCount).toBe(2);

    await expect(
      listChannelThreads(db, companyId, actor, { channel: "eng/priv-denied-1" }),
    ).rejects.toThrow(/not found/i);
  });

  it("awaits snapshot cursor completion before starting the candidate issues query", async () => {
    const actor = makeActor();
    for (const channel of ["eng/", "eng/priv-member-1"]) {
      let cursorCompleted = false;
      let cursorSawQuery = false;
      let issuesStartedBeforeCursorCompleted = false;

      const client = db.$client as unknown as {
        unsafe: (...args: unknown[]) => unknown;
      };
      const origUnsafe = client.unsafe.bind(client);
      client.unsafe = (query: unknown, params?: unknown, opts?: unknown) => {
        const pending = origUnsafe(query, params, opts) as {
          values: () => Promise<unknown>;
        };
        if (typeof query === "string") {
          if (
            /from\s+"?board_events"?/i.test(query) &&
            /order\s+by/i.test(query)
          ) {
            cursorSawQuery = true;
            const origValues = pending.values.bind(pending);
            pending.values = () =>
              new Promise((resolve, reject) => {
                const execPromise = origValues();
                setTimeout(() => {
                  execPromise.then(
                    (result) => {
                      cursorCompleted = true;
                      resolve(result);
                    },
                    (err) => reject(err),
                  );
                }, 40);
              });
          } else if (/from\s+"?issues"?/i.test(query) && !cursorCompleted) {
            issuesStartedBeforeCursorCompleted = true;
          }
        }
        return pending;
      };

      try {
        const res = await listChannelThreads(db, companyId, actor, { channel });
        expect(res.items.length).toBeGreaterThan(0);
      } finally {
        client.unsafe = origUnsafe;
      }

      expect(cursorSawQuery, `${channel} should query snapshot cursor`).toBe(true);
      expect(
        issuesStartedBeforeCursorCompleted,
        `${channel} must not start issues query before cursor query resolves`,
      ).toBe(false);
    }
  });
});
