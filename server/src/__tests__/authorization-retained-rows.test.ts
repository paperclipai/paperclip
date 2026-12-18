import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issues, projects, type Db } from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  authorizationService, authorizationServiceWithRetainedRows, issueReadPrivacySelection,
  type AuthorizationActor, type RetainedAuthorizationRows,
} from "../services/authorization.js";
import { clearMembershipReadCacheForDb } from "../services/membership-read-cache.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("authorization with retained rows", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let metered: Db;
  const queries: string[] = [];
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-authorization-retained-");
    db = createDb(database.connectionString);
    metered = drizzle(db.$client, { schema: db._.fullSchema, logger: { logQuery: query => queries.push(query) } }) as unknown as Db;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await database?.cleanup(); });

  async function seed(options: { privateIssue?: boolean; responsibleUser?: "member" | "missing" | "none"; lowTrustProjectIds?: string[] } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), projectId = randomUUID(), runId = randomUUID(), issueId = randomUUID();
    const userId = options.responsibleUser && options.responsibleUser !== "none" ? randomUUID() : null;
    await db.insert(companies).values({ id: companyId, name: "Retained", issuePrefix: `RT${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Runner", role: "engineer", adapterType: "process" });
    await db.insert(companyMemberships).values({ companyId, principalType: "agent", principalId: agentId, status: "active", membershipRole: "member" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Project" });
    if (userId && options.responsibleUser === "member") {
      const now = new Date();
      await db.insert(authUsers).values({ id: userId, name: "Person", email: `${userId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "member" });
    }
    await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Task", status: "in_progress", assigneeAgentId: agentId,
      ...(options.privateIssue ? { visibility: "private" } : {}) });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", responsibleUserId: userId,
      contextSnapshot: options.lowTrustProjectIds ? { executionPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET,
        authorizationPolicy: { trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, projectIds: options.lowTrustProjectIds } } } } : {} });
    const actor: AuthorizationActor = { type: "agent", source: "agent_jwt", companyId, agentId, runId, onBehalfOfUserId: userId };
    return { companyId, agentId, projectId, runId, issueId, userId, actor };
  }

  /** The rows a caller like the native runner binding reads in one statement. */
  async function retainedRows(fixture: Awaited<ReturnType<typeof seed>>, withReadable: boolean,
    privacyActor: AuthorizationActor = fixture.actor): Promise<RetainedAuthorizationRows> {
    const selection = withReadable ? issueReadPrivacySelection(privacyActor)! : null;
    const [row] = await db.select({ issue: issues, agent: agents, run: heartbeatRuns, project: projects, user: { id: authUsers.id },
      readable: selection ? selection.column : sql<boolean | null>`null` })
      .from(heartbeatRuns)
      .innerJoin(issues, eq(issues.id, fixture.issueId))
      .innerJoin(agents, eq(agents.id, fixture.agentId))
      .leftJoin(projects, eq(projects.id, issues.projectId))
      .leftJoin(authUsers, eq(authUsers.id, heartbeatRuns.responsibleUserId))
      .where(and(eq(heartbeatRuns.id, fixture.runId), eq(heartbeatRuns.companyId, fixture.companyId)));
    return {
      agent: row!.agent,
      issue: row!.issue,
      ...(selection ? { issuePrivacy: { selection, readable: row!.readable } } : {}),
      ...(row!.project ? { project: row!.project } : {}),
      run: row!.run,
      ...(fixture.userId ? { user: { id: fixture.userId, exists: Boolean(row!.user?.id) } } : {}),
    };
  }

  async function compare(fixture: Awaited<ReturnType<typeof seed>>) {
    const input = { actor: fixture.actor, action: "issue:read" as const,
      resource: { type: "issue" as const, companyId: fixture.companyId, issueId: fixture.issueId } };
    clearMembershipReadCacheForDb(metered);
    queries.length = 0;
    const loaded = await authorizationService(metered).decide({ ...input, actor: { ...fixture.actor } });
    const loadedQueries = queries.length;
    const results = [];
    for (const withReadable of [false, true]) {
      const retained = await retainedRows(fixture, withReadable);
      clearMembershipReadCacheForDb(metered);
      queries.length = 0;
      const decision = await authorizationServiceWithRetainedRows(metered, retained).decide({ ...input, actor: { ...fixture.actor } });
      results.push({ decision, queries: [...queries] });
    }
    return { loaded, loadedQueries, results };
  }

  it("decides like a fresh read for a standard run and skips the rows it was given", async () => {
    const fixture = await seed({ responsibleUser: "member" });
    const { loaded, loadedQueries, results } = await compare(fixture);
    expect(loaded).toMatchObject({ allowed: true });
    for (const { decision, queries: retainedQueries } of results) {
      expect(decision).toEqual(loaded);
      expect(retainedQueries.length).toBeLessThan(loadedQueries);
      for (const table of ["agents", "issues", "projects", "heartbeat_runs", "user"]) {
        expect(retainedQueries.filter(query => new RegExp(`from "${table}" where "${table}"."id" = \\$1$`).test(query))).toEqual([]);
      }
    }
    // With the privacy result retained too, only membership is read.
    expect(results[1]!.queries.every(query => /from "company_memberships"/.test(query))).toBe(true);
  });

  it("still denies a private task the responsible user cannot read", async () => {
    const fixture = await seed({ privateIssue: true, responsibleUser: "member" });
    const { loaded, results } = await compare(fixture);
    expect(loaded).toMatchObject({ allowed: false, reason: "deny_issue_private" });
    for (const { decision } of results) expect(decision).toEqual(loaded);
  });

  it("accepts a privacy verdict only from its own selection for the same privacy actor", async () => {
    const fixture = await seed({ privateIssue: true, responsibleUser: "member" });
    const input = { actor: fixture.actor, action: "issue:read" as const,
      resource: { type: "issue" as const, companyId: fixture.companyId, issueId: fixture.issueId } };
    const base = await retainedRows(fixture, false);
    // A verdict on the raw row is not a privacy result.
    expect(await authorizationServiceWithRetainedRows(db, { ...base, issue: { ...base.issue!, readable: true } as never }).decide(input))
      .toMatchObject({ allowed: false, reason: "deny_issue_private" });
    // A forged selection is ignored.
    const forged = { column: sql<boolean>`true`, actorKey: JSON.stringify(["agent", fixture.agentId, fixture.userId, null]) };
    expect(await authorizationServiceWithRetainedRows(db, { ...base, issuePrivacy: { selection: forged, readable: true } }).decide(input))
      .toMatchObject({ allowed: false, reason: "deny_issue_private" });
    // A result evaluated for another responsible user (here: none, so the
    // assignee agent alone can read it) is not used for this actor.
    const otherActor = await retainedRows(fixture, true, { ...fixture.actor, onBehalfOfUserId: null });
    expect(otherActor.issuePrivacy?.readable).toBe(true);
    expect(await authorizationServiceWithRetainedRows(db, otherActor).decide(input))
      .toMatchObject({ allowed: false, reason: "deny_issue_private" });
  });

  it("still refuses when the responsible user no longer exists", async () => {
    const fixture = await seed({ responsibleUser: "missing" });
    const { loaded, results } = await compare(fixture);
    expect(loaded).toMatchObject({ allowed: false, code: "RESPONSIBLE_USER_UNAVAILABLE" });
    for (const { decision } of results) expect(decision).toEqual(loaded);
  });

  it("applies the run's saved low-trust boundary from the retained run row", async () => {
    const outside = await seed({ lowTrustProjectIds: [randomUUID()] });
    const outsideResult = await compare(outside);
    expect(outsideResult.loaded.allowed).toBe(false);
    for (const { decision } of outsideResult.results) expect(decision).toEqual(outsideResult.loaded);

    const inside = await seed();
    await db.update(heartbeatRuns).set({ contextSnapshot: { executionPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET,
      authorizationPolicy: { trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, projectIds: [inside.projectId] } } } } })
      .where(eq(heartbeatRuns.id, inside.runId));
    const insideResult = await compare(inside);
    expect(insideResult.loaded.allowed).toBe(true);
    for (const { decision } of insideResult.results) expect(decision).toEqual(insideResult.loaded);
  });

  it("reads project privacy itself when a retained project has no privacy result", async () => {
    const fixture = await seed();
    await db.update(projects).set({ visibility: "private" }).where(eq(projects.id, fixture.projectId));
    const retained = await retainedRows(fixture, false);
    const input = { actor: fixture.actor, action: "project:read" as const,
      resource: { type: "project" as const, companyId: fixture.companyId, projectId: fixture.projectId } };
    const loaded = await authorizationService(db).decide(input);
    expect(loaded).toMatchObject({ allowed: false, reason: "deny_project_private" });
    expect(await authorizationServiceWithRetainedRows(db, retained).decide(input)).toEqual(loaded);
  });
});
