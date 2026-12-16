import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  channelAccessMembers,
  channels,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  executionWorkspaces,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issues,
  projects,
  workspaceOperations,
  type Db,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { headlessChannelsSchemasRoutes } from "../routes/headless-channels-schemas.js";
import { listChannelThreads } from "../services/headless-channels.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  captureClientQueries,
  explainGenericPlanTree,
} from "./helpers/query-plan.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

function rootPlanBuffers(plan: Record<string, unknown>): number {
  return (
    Number(plan["Shared Hit Blocks"] ?? 0) +
    Number(plan["Shared Read Blocks"] ?? 0)
  );
}

function collectPlanNodeTypes(
  plan: Record<string, unknown>,
  out: Array<{ type: string; relation?: string; index?: string }> = [],
) {
  out.push({
    type: String(plan["Node Type"] ?? ""),
    relation:
      typeof plan["Relation Name"] === "string"
        ? plan["Relation Name"]
        : undefined,
    index:
      typeof plan["Index Name"] === "string" ? plan["Index Name"] : undefined,
  });
  if (Array.isArray(plan.Plans)) {
    for (const child of plan.Plans) {
      collectPlanNodeTypes(child as Record<string, unknown>, out);
    }
  }
  return out;
}

describeEmbeddedPostgres("GET /companies/:companyId/channels fast path", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null =
    null;

  let companyId!: string;
  let otherCompanyId!: string;
  let ownerUserId!: string;
  let memberUserId!: string;
  let agentId!: string;
  let projectId!: string;
  let channelIdsByPath = new Map<string, string>();
  let expectedCountsByPath = new Map<
    string,
    { threadCount: number; openTaskCount: number; readyTaskCount: number }
  >();

  function buildApp(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use(
      "/api",
      headlessChannelsSchemasRoutes(db, { deploymentMode: "authenticated" }),
    );
    app.use(errorHandler);
    return app;
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase(
      "paperclip-channels-list-perf-",
    );
    db = createDb(tempDb.connectionString, {
      maxConnections: 1,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });

    companyId = randomUUID();
    otherCompanyId = randomUUID();
    ownerUserId = `user-owner-${randomUUID()}`;
    memberUserId = `user-member-${randomUUID()}`;
    agentId = randomUUID();
    projectId = randomUUID();

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Channels Perf Primary",
        issuePrefix: "CHP",
        agentIdentityPolicy: "open_local_profiles",
      },
      {
        id: otherCompanyId,
        name: "Channels Perf Noise",
        issuePrefix: "CHN",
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

    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: ownerUserId,
        membershipRole: "owner",
        status: "active",
      },
      {
        companyId,
        principalType: "user",
        principalId: memberUserId,
        membershipRole: "operator",
        status: "active",
      },
    ]);

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Channel Worker",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Core Project",
      status: "in_progress",
    });

    const channelDefs: Array<{
      path: string;
      visibility: "open" | "private";
      createdByUserId: string;
      archivedAt?: Date | null;
      grantMember?: boolean;
    }> = [
      { path: "general", visibility: "open", createdByUserId: ownerUserId },
      { path: "eng", visibility: "open", createdByUserId: ownerUserId },
      { path: "eng/backend", visibility: "open", createdByUserId: ownerUserId },
      { path: "eng/frontend", visibility: "open", createdByUserId: ownerUserId },
      { path: "ops", visibility: "open", createdByUserId: ownerUserId },
      { path: "support", visibility: "open", createdByUserId: ownerUserId },
      {
        path: "private-created",
        visibility: "private",
        createdByUserId: memberUserId,
      },
      {
        path: "private-member-1",
        visibility: "private",
        createdByUserId: ownerUserId,
        grantMember: true,
      },
      {
        path: "private-member-2",
        visibility: "private",
        createdByUserId: ownerUserId,
        grantMember: true,
      },
      {
        path: "private-hidden",
        visibility: "private",
        createdByUserId: ownerUserId,
      },
      {
        path: "archived-channel",
        visibility: "open",
        createdByUserId: ownerUserId,
        archivedAt: new Date("2025-01-01T00:00:00Z"),
      },
    ];

    const insertedChannels = await db
      .insert(channels)
      .values(
        channelDefs.map((def) => ({
          companyId,
          path: def.path,
          visibility: def.visibility,
          createdByUserId: def.createdByUserId,
          archivedAt: def.archivedAt ?? null,
        })),
      )
      .returning();

    for (const ch of insertedChannels) {
      channelIdsByPath.set(ch.path, ch.id);
      expectedCountsByPath.set(ch.path, {
        threadCount: 0,
        openTaskCount: 0,
        readyTaskCount: 0,
      });
    }

    const memberGrants = channelDefs
      .filter((d) => d.grantMember)
      .map((d) => ({
        companyId,
        channelId: channelIdsByPath.get(d.path)!,
        subjectType: "user" as const,
        subjectId: memberUserId,
      }));
    await db.insert(channelAccessMembers).values(memberGrants);

    const [noiseCh] = await db
      .insert(channels)
      .values({
        companyId: otherCompanyId,
        path: "noise",
        visibility: "open",
        createdByUserId: ownerUserId,
      })
      .returning();

    const issueRows: Array<typeof issues.$inferInsert> = [];
    let issueNum = 1;
    const activePaths = channelDefs
      .filter((d) => !d.archivedAt)
      .map((d) => d.path);

    const statusCycle: Array<{
      status: string;
      assigned: boolean;
      hidden?: boolean;
    }> = [
      { status: "done", assigned: true },
      { status: "done", assigned: true },
      { status: "done", assigned: false },
      { status: "cancelled", assigned: false },
      { status: "backlog", assigned: false },
      { status: "in_progress", assigned: true },
      { status: "in_review", assigned: true },
      { status: "blocked", assigned: true },
      { status: "todo", assigned: true },
      { status: "todo", assigned: false },
      { status: "done", assigned: false, hidden: true },
    ];

    for (const path of activePaths) {
      const chId = channelIdsByPath.get(path)!;
      const expected = expectedCountsByPath.get(path)!;
      for (let i = 0; i < 100; i += 1) {
        const spec = statusCycle[i % statusCycle.length]!;
        const num = issueNum++;
        issueRows.push({
          companyId,
          channelId: chId,
          issueNumber: num,
          identifier: `CHP-${num}`,
          title: `Issue ${num}`,
          status: spec.status,
          priority: "medium",
          assigneeAgentId: spec.assigned ? agentId : null,
          hiddenAt: spec.hidden ? new Date("2025-01-01T00:00:00Z") : null,
        });
        if (!spec.hidden) {
          expected.threadCount += 1;
          if (
            spec.status === "todo" ||
            spec.status === "in_progress" ||
            spec.status === "in_review" ||
            spec.status === "blocked"
          ) {
            expected.openTaskCount += 1;
          }
          if (spec.status === "todo" && !spec.assigned) {
            expected.readyTaskCount += 1;
          }
        }
      }
    }

    const noiseIssues: Array<typeof issues.$inferInsert> = [];
    for (let i = 1; i <= 200; i += 1) {
      noiseIssues.push({
        companyId: otherCompanyId,
        channelId: noiseCh!.id,
        issueNumber: i,
        identifier: `CHN-${i}`,
        title: `Noise ${i}`,
        status: "todo",
        priority: "medium",
      });
    }

    await db.insert(issues).values(issueRows);
    await db.insert(issues).values(noiseIssues);

    const engChId = channelIdsByPath.get("eng")!;
    const engExpected = expectedCountsByPath.get("eng")!;

    const [
      blockerOpen,
      blockerDoneNoWs,
      blockerDonePendingWs,
      blockerDoneSettledWs,
      depBlockedByOpen,
      depBlockedByDoneNoWs,
      depBlockedByPendingWs,
      depBlockedBySettledWs,
    ] = await db
      .insert(issues)
      .values([
        {
          companyId,
          channelId: null,
          issueNumber: issueNum++,
          identifier: `CHP-${issueNum}`,
          title: "Blocker Open",
          status: "in_progress",
          priority: "medium",
        },
        {
          companyId,
          channelId: null,
          issueNumber: issueNum++,
          identifier: `CHP-${issueNum}`,
          title: "Blocker Done No WS",
          status: "done",
          priority: "medium",
        },
        {
          companyId,
          channelId: null,
          issueNumber: issueNum++,
          identifier: `CHP-${issueNum}`,
          title: "Blocker Done Pending WS",
          status: "done",
          priority: "medium",
        },
        {
          companyId,
          channelId: null,
          issueNumber: issueNum++,
          identifier: `CHP-${issueNum}`,
          title: "Blocker Done Settled WS",
          status: "done",
          priority: "medium",
        },
        {
          companyId,
          channelId: engChId,
          issueNumber: issueNum++,
          identifier: `CHP-${issueNum}`,
          title: "Dep Blocked By Open",
          status: "todo",
          priority: "medium",
        },
        {
          companyId,
          channelId: engChId,
          issueNumber: issueNum++,
          identifier: `CHP-${issueNum}`,
          title: "Dep Blocked By Done No WS",
          status: "todo",
          priority: "medium",
        },
        {
          companyId,
          channelId: engChId,
          issueNumber: issueNum++,
          identifier: `CHP-${issueNum}`,
          title: "Dep Blocked By Pending WS",
          status: "todo",
          priority: "medium",
        },
        {
          companyId,
          channelId: engChId,
          issueNumber: issueNum++,
          identifier: `CHP-${issueNum}`,
          title: "Dep Blocked By Settled WS",
          status: "todo",
          priority: "medium",
        },
      ])
      .returning();

    const [wsPending, wsSettled] = await db
      .insert(executionWorkspaces)
      .values([
        {
          companyId,
          projectId,
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          name: "ws-pending",
          status: "active",
        },
        {
          companyId,
          projectId,
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          name: "ws-settled",
          status: "active",
        },
      ])
      .returning();

    await db.$client`UPDATE issues SET execution_workspace_id = ${wsPending!.id} WHERE id = ${blockerDonePendingWs!.id}`;
    await db.$client`UPDATE issues SET execution_workspace_id = ${wsSettled!.id} WHERE id = ${blockerDoneSettledWs!.id}`;

    const [runPending, runSettled] = await db
      .insert(heartbeatRuns)
      .values([
        {
          companyId,
          agentId,
          invocationSource: "assignment",
          status: "running",
        },
        {
          companyId,
          agentId,
          invocationSource: "assignment",
          status: "succeeded",
        },
      ])
      .returning();

    await db.insert(workspaceOperations).values([
      {
        companyId,
        executionWorkspaceId: wsPending!.id,
        heartbeatRunId: runPending!.id,
        issueId: blockerDonePendingWs!.id,
        phase: "worktree_prepare",
        command: "git worktree add",
        status: "succeeded",
        startedAt: new Date("2025-02-01T00:00:00Z"),
        finishedAt: new Date("2025-02-01T00:00:01Z"),
      },
      {
        companyId,
        executionWorkspaceId: wsSettled!.id,
        heartbeatRunId: runSettled!.id,
        issueId: blockerDoneSettledWs!.id,
        phase: "worktree_prepare",
        command: "git worktree add",
        status: "succeeded",
        startedAt: new Date("2025-02-01T00:00:00Z"),
        finishedAt: new Date("2025-02-01T00:00:01Z"),
      },
      {
        companyId,
        executionWorkspaceId: wsSettled!.id,
        heartbeatRunId: runSettled!.id,
        issueId: blockerDoneSettledWs!.id,
        phase: "workspace_finalize",
        command: "git merge",
        status: "succeeded",
        startedAt: new Date("2025-02-01T00:00:02Z"),
        finishedAt: new Date("2025-02-01T00:00:03Z"),
      },
    ]);

    await db.insert(issueRelations).values([
      {
        companyId,
        issueId: blockerOpen!.id,
        relatedIssueId: depBlockedByOpen!.id,
        type: "blocks",
      },
      {
        companyId,
        issueId: blockerDoneNoWs!.id,
        relatedIssueId: depBlockedByDoneNoWs!.id,
        type: "blocks",
      },
      {
        companyId,
        issueId: blockerDonePendingWs!.id,
        relatedIssueId: depBlockedByPendingWs!.id,
        type: "blocks",
      },
      {
        companyId,
        issueId: blockerDoneSettledWs!.id,
        relatedIssueId: depBlockedBySettledWs!.id,
        type: "blocks",
      },
    ]);

    engExpected.threadCount += 4;
    engExpected.openTaskCount += 4;
    engExpected.readyTaskCount += 2;

    await db.$client`ANALYZE companies, channels, channel_access_members, issues, issue_relations, execution_workspaces, workspace_operations, heartbeat_runs`;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("returns exact channel counts, enforces privacy/scopes, and minimizes SQL round trips", async () => {
    const memberActor: Express.Request["actor"] = {
      type: "board",
      userId: memberUserId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
      memberships: [
        { companyId, membershipRole: "operator", status: "active" },
      ],
    };
    const app = buildApp(memberActor);

    const captured = await captureClientQueries(db, async () => {
      const res = await request(app).get(`/api/companies/${companyId}/channels`);
      return res;
    });

    expect(captured.result.status).toBe(200);
    const items = captured.result.body.items as Array<{
      path: string;
      threadCount: number;
      openTaskCount: number;
      readyTaskCount: number;
    }>;

    const returnedPaths = items.map((item) => item.path);
    expect(returnedPaths).toEqual([
      "eng",
      "eng/backend",
      "eng/frontend",
      "general",
      "ops",
      "private-created",
      "private-member-1",
      "private-member-2",
      "support",
    ]);

    for (const item of items) {
      const expected = expectedCountsByPath.get(item.path)!;
      expect({
        path: item.path,
        threadCount: item.threadCount,
        openTaskCount: item.openTaskCount,
        readyTaskCount: item.readyTaskCount,
      }).toEqual({
        path: item.path,
        ...expected,
      });
    }

    const planSummaries: Array<{
      index: number;
      buffers: number;
      executionMs: number;
      nodes: string[];
    }> = [];
    for (let i = 0; i < captured.queries.length; i += 1) {
      const q = captured.queries[i]!;
      const plan = await explainGenericPlanTree(db, q);
      planSummaries.push({
        index: i,
        buffers: rootPlanBuffers(plan),
        executionMs: Number(plan["Actual Total Time"] ?? 0),
        nodes: collectPlanNodeTypes(plan).map(
          (n) => `${n.type}${n.index ? `(${n.index})` : n.relation ? `[${n.relation}]` : ""}`,
        ),
      });
    }

    expect(captured.queries.length).toBeLessThanOrEqual(3);
    expect(planSummaries[0]!.buffers).toBeLessThan(100);
  });

  it("handles prefix filter without ambiguous workspace blockers in a single SQL query", async () => {
    const memberActor: Express.Request["actor"] = {
      type: "board",
      userId: memberUserId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
      memberships: [
        { companyId, membershipRole: "operator", status: "active" },
      ],
    };
    const app = buildApp(memberActor);

    const captured = await captureClientQueries(db, async () => {
      return request(app).get(
        `/api/companies/${companyId}/channels?prefix=ops`,
      );
    });

    expect(captured.result.status).toBe(200);
    const items = captured.result.body.items as Array<{
      path: string;
      threadCount: number;
      openTaskCount: number;
      readyTaskCount: number;
    }>;
    expect(items.map((i) => i.path)).toEqual(["ops"]);
    expect({
      threadCount: items[0]!.threadCount,
      openTaskCount: items[0]!.openTaskCount,
      readyTaskCount: items[0]!.readyTaskCount,
    }).toEqual(expectedCountsByPath.get("ops"));

    expect(captured.queries.length).toBe(1);
  });

  it("returns empty array in a single SQL query for a company with no channels", async () => {
    const emptyCompanyId = randomUUID();
    await db.insert(companies).values({
      id: emptyCompanyId,
      name: "Empty Channels Co",
      issuePrefix: "EMC",
      agentIdentityPolicy: "open_local_profiles",
    });

    const adminActor: Express.Request["actor"] = {
      type: "board",
      userId: ownerUserId,
      source: "session",
      isInstanceAdmin: true,
      companyIds: [emptyCompanyId],
    };
    const app = buildApp(adminActor);

    const captured = await captureClientQueries(db, async () => {
      return request(app).get(`/api/companies/${emptyCompanyId}/channels`);
    });

    expect(captured.result.status).toBe(200);
    expect(captured.result.body).toEqual({ items: [] });
    expect(captured.queries.length).toBe(1);
  });

  it("enforces actor scopes header and agent actor visibility", async () => {
    const memberActor: Express.Request["actor"] = {
      type: "board",
      userId: memberUserId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
      memberships: [
        { companyId, membershipRole: "operator", status: "active" },
      ],
    };
    const memberApp = buildApp(memberActor);

    const scopedRes = await request(memberApp)
      .get(`/api/companies/${companyId}/channels`)
      .set(
        "x-paperclip-actor-scopes",
        JSON.stringify({ channels: ["eng/*"], actions: ["read"] }),
      );
    expect(scopedRes.status).toBe(200);
    expect(
      (scopedRes.body.items as Array<{ path: string }>).map((i) => i.path),
    ).toEqual(["eng", "eng/backend", "eng/frontend"]);

    const deniedRes = await request(memberApp)
      .get(`/api/companies/${companyId}/channels`)
      .set(
        "x-paperclip-actor-scopes",
        JSON.stringify({ actions: ["post"] }),
      );
    expect(deniedRes.status).toBe(403);

    const agentActor: Express.Request["actor"] = {
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
    };
    const agentApp = buildApp(agentActor);
    const agentRes = await request(agentApp).get(
      `/api/companies/${companyId}/channels`,
    );
    expect(agentRes.status).toBe(200);
    expect(
      (agentRes.body.items as Array<{ path: string }>).map((i) => i.path),
    ).toEqual(["eng", "eng/backend", "eng/frontend", "general", "ops", "support"]);
  });

  it("returns 401 unauthenticated, 404 for unknown company, and 403 for unauthorized company", async () => {
    const unauthApp = buildApp({ type: "none", source: "none" });
    const unauthRes = await request(unauthApp).get(
      `/api/companies/${companyId}/channels`,
    );
    expect(unauthRes.status).toBe(401);

    const adminActor: Express.Request["actor"] = {
      type: "board",
      userId: ownerUserId,
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyId],
    };
    const adminApp = buildApp(adminActor);
    const missingRes = await request(adminApp).get(
      `/api/companies/${randomUUID()}/channels`,
    );
    expect(missingRes.status).toBe(404);

    const memberActor: Express.Request["actor"] = {
      type: "board",
      userId: memberUserId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
      memberships: [
        { companyId, membershipRole: "operator", status: "active" },
      ],
    };
    const memberApp = buildApp(memberActor);
    const forbiddenRes = await request(memberApp).get(
      `/api/companies/${otherCompanyId}/channels`,
    );
    expect(forbiddenRes.status).toBe(403);

    const memberMissingRes = await request(memberApp).get(
      `/api/companies/${randomUUID()}/channels`,
    );
    expect(memberMissingRes.status).toBe(404);

    const adminMissingBadPrefixRes = await request(adminApp).get(
      `/api/companies/${randomUUID()}/channels?prefix=bad!`,
    );
    expect(adminMissingBadPrefixRes.status).toBe(404);

    const adminExistingBadPrefixRes = await request(adminApp).get(
      `/api/companies/${companyId}/channels?prefix=bad!`,
    );
    expect(adminExistingBadPrefixRes.status).toBe(400);
  });

  it("applies channel scopes in SQL before counting issues or checking unrelated blockers", async () => {
    const scopedActor: Express.Request["actor"] = {
      type: "board",
      userId: memberUserId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
      memberships: [
        { companyId, membershipRole: "operator", status: "active" },
      ],
      keyScopes: { channels: ["ops"], actions: ["read"] },
    };
    const app = buildApp(scopedActor);

    const captured = await captureClientQueries(db, async () => {
      return request(app).get(`/api/companies/${companyId}/channels`);
    });

    expect(captured.result.status).toBe(200);
    const items = captured.result.body.items as Array<{
      path: string;
      threadCount: number;
      openTaskCount: number;
      readyTaskCount: number;
    }>;
    expect(items.map((i) => i.path)).toEqual(["ops"]);
    expect({
      threadCount: items[0]!.threadCount,
      openTaskCount: items[0]!.openTaskCount,
      readyTaskCount: items[0]!.readyTaskCount,
    }).toEqual(expectedCountsByPath.get("ops"));
    expect(captured.queries.length).toBe(1);
  });

  it("computes listChannelThreads replyCounts and latestReplies in SQL with literal LIMIT", async () => {
    const opsChannelId = channelIdsByPath.get("ops")!;
    const t0 = new Date("2026-01-01T00:00:00.000Z");
    const t1 = new Date("2026-01-01T00:01:00.000Z");
    const t2 = new Date("2026-01-01T00:02:00.000Z");

    const threadWithRepliesId = randomUUID();
    const threadWithoutRepliesId = randomUUID();
    await db.insert(issues).values([
      {
        id: threadWithRepliesId,
        companyId,
        channelId: opsChannelId,
        title: "Thread with replies",
        status: "todo",
        priority: "medium",
        createdAt: new Date("2099-01-02T00:00:00.000Z"),
        updatedAt: new Date("2099-01-02T00:00:00.000Z"),
      },
      {
        id: threadWithoutRepliesId,
        companyId,
        channelId: opsChannelId,
        title: "Thread without replies",
        status: "todo",
        priority: "medium",
        createdAt: new Date("2099-01-01T00:00:00.000Z"),
        updatedAt: new Date("2099-01-01T00:00:00.000Z"),
      },
    ]);

    const lowerTieId = "00000000-0000-4000-8000-000000000001";
    const higherTieId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    await db.insert(issueComments).values([
      {
        id: randomUUID(),
        companyId,
        issueId: threadWithRepliesId,
        authorUserId: ownerUserId,
        body: "Older comment",
        createdAt: t0,
        updatedAt: t0,
      },
      {
        id: lowerTieId,
        companyId,
        issueId: threadWithRepliesId,
        authorUserId: ownerUserId,
        body: "Tie comment lower id",
        createdAt: t1,
        updatedAt: t1,
      },
      {
        id: higherTieId,
        companyId,
        issueId: threadWithRepliesId,
        authorAgentId: agentId,
        authorType: "agent",
        body: "Tie comment higher id (expected latest)",
        createdAt: t1,
        updatedAt: t1,
      },
      {
        id: randomUUID(),
        companyId,
        issueId: threadWithRepliesId,
        authorUserId: ownerUserId,
        body: "Deleted newer comment",
        createdAt: t2,
        updatedAt: t2,
        deletedAt: t2,
      },
    ]);

    const captured = await captureClientQueries(db, () =>
      listChannelThreads(
        db,
        companyId,
        {
          companyId,
          companyName: "Channels Perf Primary",
          companyPrefix: "CHP",
          agentIdentityPolicy: "open_local_profiles",
          principalType: "user",
          userId: ownerUserId,
          agentId: null,
          agentName: null,
          agentRole: null,
          actorProfile: null,
          isInstanceAdmin: true,
          responsibleUserId: ownerUserId,
          scopes: null,
        },
        { channel: "ops", limit: 2 },
      ),
    );

    const byId = new Map(captured.result.items.map((item) => [item.id, item]));
    const withReplies = byId.get(threadWithRepliesId);
    const withoutReplies = byId.get(threadWithoutRepliesId);
    expect(withReplies).toBeDefined();
    expect(withReplies!.replyCount).toBe(3);
    expect(withReplies!.latestReply?.id).toBe(higherTieId);
    expect(withReplies!.latestReply?.body).toBe("Tie comment higher id (expected latest)");
    expect(withReplies!.latestReply?.authorType).toBe("agent");
    expect(withoutReplies).toBeDefined();
    expect(withoutReplies!.replyCount).toBe(0);
    expect(withoutReplies!.latestReply).toBeNull();

    const issuePageQuery = captured.queries.find(
      (q) => /\bfrom\s+"issues"(?=\s|$)/i.test(q.query) && /\blimit\b/i.test(q.query),
    );
    expect(issuePageQuery).toBeDefined();
    expect(issuePageQuery!.query).toMatch(/\blimit\s+2\b/i);
    expect(issuePageQuery!.query).not.toMatch(/\blimit\s+\$\d+/i);

    const commentQueries = captured.queries.filter((q) =>
      /\bfrom\s+"issue_comments"(?=\s|$)/i.test(q.query),
    );
    expect(commentQueries).toHaveLength(2);
    expect(commentQueries.some((q) => /\bgroup by\b/i.test(q.query))).toBe(true);
    expect(commentQueries.some((q) => /\bdistinct on\b/i.test(q.query))).toBe(true);
  });
});
