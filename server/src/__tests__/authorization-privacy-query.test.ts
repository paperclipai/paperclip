import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { agents, approvals, companies, companyMemberships, createDb, executionWorkspaces, issueAccessGrants, issueApprovals, issues, projectAccessMembers, projects, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { approvalReadSqlCondition, canActorReadApproval, canActorReadExecutionWorkspace, canActorReadIssuePrivacy, issueReadSqlCondition, type AuthorizationActor } from "../services/authorization.js";
import { issueService } from "../services/issues.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { recursiveIssueWork, seedPrivacyFixture } from "./helpers/privacy-query-fixture.js";

describe("privacy ancestry query work", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: ReturnType<typeof createDb>;
  beforeAll(async () => { database = await startEmbeddedPostgresTestDatabase("privacy-query-"); db = createDb(database.connectionString); }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  it("does not rescan company tasks when resolving absent privacy parents", async () => {
    const f = await seedPrivacyFixture(db, { name: "open roots", count: 1200, participated: 0, history: 0, comments: 0 });
    const condition = await issueReadSqlCondition(db, { type: "board", userId: f.userId, authorizingUserId: f.userId });
    const query = db.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId, f.companyId), condition)).orderBy(issues.id);
    expect((await query).map(row => row.id)).toEqual([...f.ids].sort());
    const statement = query.toSQL();
    await db.execute(sql`set jit=off`);
    const [explain] = await db.$client.unsafe(`explain (analyze,buffers,format json) ${statement.sql}`, statement.params as never[]);
    const work = recursiveIssueWork(explain["QUERY PLAN"][0].Plan);
    expect(work.recursiveNodes).toBeGreaterThan(0);
    // Open roots have no restricted ancestor. Their count reads must not
    // execute a recursive privacy lookup for every task.
    expect(work.inspectedRows).toBe(0);
    expect(work.inspectedRows).toBeLessThanOrEqual(f.ids.length * 3);
    expect(work.projectProbes).toBeLessThanOrEqual(f.ids.length * 3);

    // Open tasks in an open project also bypass the recursive privacy walk,
    // while open tasks in a private project stay hidden from non-members.
    const [openProject, privateProject] = await db.insert(projects).values([
      { companyId: f.companyId, name: "Open project", visibility: "open" },
      { companyId: f.companyId, name: "Private project", visibility: "private" },
    ]).returning();
    const openIds = f.ids.slice(0, f.ids.length - 1);
    const privateTaskId = f.ids[f.ids.length - 1]!;
    await db.update(issues).set({ projectId: openProject!.id, createdByUserId: "someone-else" }).where(inArray(issues.id, openIds));
    await db.update(issues).set({ projectId: privateProject!.id, createdByUserId: "someone-else" }).where(eq(issues.id, privateTaskId));
    expect((await query).map(row => row.id)).toEqual([...openIds].sort());
    const [projExplain] = await db.$client.unsafe(`explain (analyze,buffers,format json) ${statement.sql}`, statement.params as never[]);
    const projWork = recursiveIssueWork(projExplain["QUERY PLAN"][0].Plan);
    // Only the single private-project task should invoke the recursive check.
    expect(projWork.inspectedRows).toBeLessThanOrEqual(3);
  });
  it("retains grant direction, private-only traversal, cycles and tenant boundaries", async () => {
    const companyId = randomUUID(), otherCompany = randomUUID(), userId = randomUUID();
    await db.insert(companies).values([companyId, otherCompany].map(id => ({ id, name: "Privacy graph", issuePrefix: `P${id.slice(0,7)}` })));
    const ids = Object.fromEntries(["root", "child", "grandchild", "sibling", "barrier", "behindBarrier", "cycleA", "cycleB", "foreign", "foreignChild"].map(name => [name, randomUUID()]));
    await db.insert(issues).values(Object.entries(ids).map(([name,id]) => ({ id, companyId: name === "foreign" ? otherCompany : companyId, title: name, visibility: name === "barrier" ? "open" : "private", createdByUserId: "other-user" })));
    const parents = { child: "root", grandchild: "child", sibling: "root", barrier: "root", behindBarrier: "barrier", cycleA: "cycleB", cycleB: "cycleA", foreignChild: "foreign" };
    for (const [child,parent] of Object.entries(parents)) await db.update(issues).set({ privacyParentIssueId: ids[parent]! }).where(eq(issues.id,ids[child]!));
    const privacyRows = new Map((await db.select().from(issues).where(eq(issues.companyId, companyId))).map(row => [row.id, row]));
    const actor: AuthorizationActor = { type: "board", userId, authorizingUserId: userId };
    const [grant] = await db.insert(issueAccessGrants).values({ issueId: ids.child!, subjectType: "user", subjectId: userId, source: "explicit" }).returning();
    const condition = await issueReadSqlCondition(db, actor);
    const read = async () => (await db.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId,companyId),condition))).map(row=>row.id).sort();
    expect(await read()).toEqual([ids.child!,ids.grandchild!].sort());
    await db.update(issueAccessGrants).set({ revokedAt:new Date() }).where(eq(issueAccessGrants.id,grant!.id));
    expect(await read()).toEqual([]);
    await db.insert(issueAccessGrants).values([ids.root!,ids.cycleB!,ids.foreign!].map(issueId=>({ issueId, subjectType:"user", subjectId:userId, source:"explicit" })));
    expect(await read()).toEqual([ids.root!,ids.child!,ids.grandchild!,ids.sibling!,ids.barrier!,ids.cycleA!,ids.cycleB!].sort());
    for (const [name,expected] of [["cycleA",true],["cycleB",true],["behindBarrier",false],["foreignChild",false]] as const) {
      expect(await canActorReadIssuePrivacy(db,actor,privacyRows.get(ids[name]!)!)).toBe(expected);
    }
    await db.update(issueAccessGrants).set({ revokedAt:new Date() }).where(eq(issueAccessGrants.issueId,ids.cycleB!));
    expect(await canActorReadIssuePrivacy(db,actor,privacyRows.get(ids.cycleA!)!)).toBe(false);
  });

  it("intersects current agent, responsible-user and authorizing-user grants through ancestors", async () => {
    const companyId=randomUUID(), owner=randomUUID(), authorizer=randomUUID();
    await db.insert(companies).values({id:companyId,name:"Agent privacy",issuePrefix:`P${companyId.slice(0,7)}`});
    await db.insert(companyMemberships).values([owner,authorizer].map(principalId=>({companyId,principalType:"user",principalId,status:"active",membershipRole:"operator"})));
    const [agent]=await db.insert(agents).values({companyId,name:"Shared agent",adapterType:"process"}).returning();
    const [parent]=await db.insert(issues).values({companyId,title:"Ancestor",visibility:"private",createdByUserId:"someone-else"}).returning();
    const [child]=await db.insert(issues).values({companyId,title:"Descendant",visibility:"private",privacyParentIssueId:parent!.id,createdByUserId:"someone-else"}).returning();
    const actor:AuthorizationActor={type:"agent",agentId:agent!.id,onBehalfOfUserId:owner,authorizingUserId:authorizer};
    const readable=()=>canActorReadIssuePrivacy(db,actor,child!);
    await db.insert(issueAccessGrants).values({issueId:parent!.id,subjectType:"agent",subjectId:agent!.id,source:"explicit"});
    expect(await readable()).toBe(false);
    await db.insert(issueAccessGrants).values({issueId:parent!.id,subjectType:"user",subjectId:owner,source:"explicit"});
    expect(await readable()).toBe(false);
    const [grant]=await db.insert(issueAccessGrants).values({issueId:parent!.id,subjectType:"user",subjectId:authorizer,source:"explicit"}).returning();
    expect(await readable()).toBe(true);
    const condition=await issueReadSqlCondition(db,actor);
    expect((await db.select({id:issues.id}).from(issues).where(and(eq(issues.id,child!.id),condition))).length).toBe(1);
    await db.update(issueAccessGrants).set({revokedAt:new Date()}).where(eq(issueAccessGrants.id,grant!.id));
    expect(await readable()).toBe(false);
    expect(await db.select({id:issues.id}).from(issues).where(and(eq(issues.id,child!.id),condition))).toEqual([]);
    await db.update(issueAccessGrants).set({revokedAt:null}).where(eq(issueAccessGrants.id,grant!.id));
    await db.update(companyMemberships).set({status:"archived"}).where(and(eq(companyMemberships.companyId,companyId),eq(companyMemberships.principalId,owner)));
    expect(await readable()).toBe(false);
  });

  it("applies fresh inherited project membership before list pagination", async () => {
    const f=await seedPrivacyFixture(db,{name:"paged",count:130,participated:130,history:1,comments:1});
    await db.update(issues).set({createdByUserId:"other-human",visibility:"private"}).where(eq(issues.companyId,f.companyId));
    const [project]=await db.insert(projects).values({companyId:f.companyId,name:"Private project",visibility:"private"}).returning();
    const ordered=[...f.ids].sort(), allowed=ordered.slice(100);
    await db.update(issues).set({projectId:project!.id}).where(inArray(issues.id,allowed));
    const actor:AuthorizationActor={type:"board",userId:f.userId,authorizingUserId:f.userId};
    const condition=await issueReadSqlCondition(db,actor), svc=issueService(db);
    const read=()=>svc.list(f.companyId,{readCondition:condition,limit:20,sortField:"id",sortDir:"asc",touchedByUserId:f.userId});
    expect(await read()).toEqual([]);
    const [member]=await db.insert(projectAccessMembers).values({companyId:f.companyId,projectId:project!.id,subjectType:"user",subjectId:f.userId}).returning();
    expect((await read()).map(row=>row.id)).toEqual(allowed.slice(0,20));
    expect((await svc.unreadInboxIssueIds(f.companyId,f.userId,condition)).sort()).toEqual(allowed);
    await db.delete(projectAccessMembers).where(eq(projectAccessMembers.id,member!.id));
    expect(await read()).toEqual([]);
    expect(await svc.unreadInboxIssueIds(f.companyId,f.userId,condition)).toEqual([]);
  });

  it("traverses a complete deep private chain with a root-only grant and revokes it fresh", async () => {
    const f=await seedPrivacyFixture(db,{name:"deep",count:64,participated:0,history:0,comments:0,graph:"deep"});
    const actor:AuthorizationActor={type:"board",userId:f.userId,authorizingUserId:f.userId};
    const condition=await issueReadSqlCondition(db,actor);
    const query=()=>db.select({id:issues.id}).from(issues).where(and(eq(issues.companyId,f.companyId),condition)).orderBy(issues.id);
    expect((await query()).map(row=>row.id)).toEqual([...f.ids].sort());
    await db.update(issueAccessGrants).set({revokedAt:new Date()}).where(eq(issueAccessGrants.issueId,f.ids[0]!));
    expect(await query()).toEqual([]);
  });

  it("follows an open ancestor in a private project and rechecks its restriction and inherited grant", async () => {
    const companyId = randomUUID(), userId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Project ancestor", issuePrefix: `P${companyId.slice(0, 7)}` });
    const [project] = await db.insert(projects).values({ companyId, name: "Private ancestor project", visibility: "private" }).returning();
    const [grandparent] = await db.insert(issues).values({ companyId, title: "Granted grandparent", visibility: "private", createdByUserId: "other-user" }).returning();
    const [parent] = await db.insert(issues).values({ companyId, title: "Open parent in private project", visibility: "open", projectId: project!.id, privacyParentIssueId: grandparent!.id, createdByUserId: "other-user" }).returning();
    const [child] = await db.insert(issues).values({ companyId, title: "Private child", visibility: "private", privacyParentIssueId: parent!.id, createdByUserId: "other-user" }).returning();
    const actor: AuthorizationActor = { type: "board", userId, authorizingUserId: userId };
    const condition = await issueReadSqlCondition(db, actor);
    const read = async () => (await db.select({ id: issues.id }).from(issues).where(and(eq(issues.id, child!.id), condition))).map(row => row.id);
    expect(await canActorReadIssuePrivacy(db, actor, child!)).toBe(false);
    const [grant] = await db.insert(issueAccessGrants).values({ issueId: grandparent!.id, subjectType: "user", subjectId: userId, source: "explicit" }).returning();
    expect(await read()).toEqual([child!.id]);
    expect(await canActorReadIssuePrivacy(db, actor, child!)).toBe(true);
    await db.update(projects).set({ visibility: "open" }).where(eq(projects.id, project!.id));
    expect(await read()).toEqual([]);
    await db.update(projects).set({ visibility: "private" }).where(eq(projects.id, project!.id));
    expect(await read()).toEqual([child!.id]);
    await db.update(issueAccessGrants).set({ revokedAt: new Date() }).where(eq(issueAccessGrants.id, grant!.id));
    expect(await read()).toEqual([]);
    expect(await canActorReadIssuePrivacy(db, actor, child!)).toBe(false);
  });

  it("evaluates strictly false when negated for null-owner private tasks and keeps implicit owner access", async () => {
    const companyId = randomUUID(), ownerId = randomUUID(), outsiderId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Null owner privacy", issuePrefix: `N${companyId.slice(0, 7)}` });
    await db.insert(companyMemberships).values([ownerId, outsiderId].map((principalId) => ({
      companyId,
      principalType: "user",
      principalId,
      status: "active",
      membershipRole: "operator",
    })));
    const [privateProject] = await db.insert(projects).values({
      companyId,
      name: "Private project",
      visibility: "private",
    }).returning();
    const [nullOwnerPrivate] = await db.insert(issues).values({
      companyId,
      title: "Private task with null owners",
      visibility: "private",
      createdByUserId: null,
      assigneeUserId: null,
      responsibleUserId: null,
    }).returning();
    const [ownedInPrivateProject] = await db.insert(issues).values({
      companyId,
      title: "Implicitly owned private-project task",
      visibility: "open",
      projectId: privateProject!.id,
      createdByUserId: ownerId,
    }).returning();
    const [approval] = await db.insert(approvals).values({
      companyId,
      type: "approve_ceo_strategy",
      status: "pending",
      payload: {},
    }).returning();
    await db.insert(issueApprovals).values({
      companyId,
      issueId: nullOwnerPrivate!.id,
      approvalId: approval!.id,
    });

    const outsider: AuthorizationActor = { type: "board", userId: outsiderId, authorizingUserId: outsiderId };
    const owner: AuthorizationActor = { type: "board", userId: ownerId, authorizingUserId: ownerId };
    const outsiderCondition = await issueReadSqlCondition(db, outsider);
    const ownerCondition = await issueReadSqlCondition(db, owner);

    // Negation must match the unreadable row (two-valued FALSE, never NULL).
    const deniedIds = (await db.select({ id: issues.id }).from(issues).where(
      and(eq(issues.companyId, companyId), sql`not (${outsiderCondition})`),
    )).map((row) => row.id).sort();
    expect(deniedIds).toEqual([nullOwnerPrivate!.id, ownedInPrivateProject!.id].sort());
    expect(await canActorReadApproval(db, outsider, approval!.id)).toBe(false);

    // Implicit owner reads their own task even inside a private project they are not a member of.
    expect(await canActorReadIssuePrivacy(db, owner, ownedInPrivateProject!)).toBe(true);
    expect(await canActorReadIssuePrivacy(db, outsider, ownedInPrivateProject!)).toBe(false);
    expect((await db.select({ id: issues.id }).from(issues).where(
      and(eq(issues.companyId, companyId), ownerCondition),
    )).map((row) => row.id)).toEqual([ownedInPrivateProject!.id]);
  });

  it("uses keyed issue lookups in approvalReadSqlCondition while preserving fail-closed semantics", async () => {
    const f = await seedPrivacyFixture(db, { name: "approval uuid lookup", count: 1200, participated: 0, history: 0, comments: 0 });
    const otherCompanyId = randomUUID();
    const ownerId = `owner-${randomUUID()}`;
    const outsiderId = f.userId;
    const agentId = randomUUID();
    await db.insert(companies).values({ id: otherCompanyId, name: "Foreign Co", issuePrefix: `F${otherCompanyId.slice(0, 6)}` });
    const [otherCompanyIssue] = await db.insert(issues).values({
      companyId: otherCompanyId,
      title: "Other company open task",
      visibility: "open",
    }).returning();
    const [privateIssue] = await db.insert(issues).values({
      companyId: f.companyId,
      title: "Private task",
      visibility: "private",
      responsibleUserId: ownerId,
      createdByUserId: ownerId,
    }).returning();
    const [unassignedDashboardIssue] = await db.insert(issues).values({
      companyId: f.companyId,
      title: "Personal dashboard task",
      originKind: "responsibility_dashboard",
      originId: ownerId,
      visibility: "open",
      responsibleUserId: ownerId,
      assigneeAgentId: null,
    }).returning();

    const openIdA = f.ids[0]!;
    const openIdB = f.ids[1]!;
    const cases: Array<{
      name: string;
      payload: Record<string, unknown>;
      rawPayloadSql?: string;
      linkedIssueIds?: string[];
      expectedOutsider: boolean;
      expectedOwner: boolean;
      expectedAgent: boolean;
    }> = [
      { name: "open payload.issueId + link", payload: { issueId: openIdA }, linkedIssueIds: [openIdA], expectedOutsider: true, expectedOwner: true, expectedAgent: true },
      { name: "open payload.sourceIssueId", payload: { sourceIssueId: openIdB }, expectedOutsider: true, expectedOwner: true, expectedAgent: true },
      { name: "private payload.issueId", payload: { issueId: privateIssue!.id }, expectedOutsider: false, expectedOwner: true, expectedAgent: false },
      { name: "mixed open issueId + private sourceIssueId", payload: { issueId: openIdA, sourceIssueId: privateIssue!.id }, expectedOutsider: false, expectedOwner: true, expectedAgent: false },
      { name: "open payload + private issue_approvals link", payload: { issueId: openIdA }, linkedIssueIds: [openIdA, privateIssue!.id], expectedOutsider: false, expectedOwner: true, expectedAgent: false },
      { name: "empty payload + open issue_approvals link", payload: {}, linkedIssueIds: [openIdA], expectedOutsider: true, expectedOwner: true, expectedAgent: true },
      { name: "empty payload + private issue_approvals link", payload: {}, linkedIssueIds: [privateIssue!.id], expectedOutsider: false, expectedOwner: true, expectedAgent: false },
      { name: "company-level approval (no issue refs)", payload: {}, expectedOutsider: true, expectedOwner: true, expectedAgent: true },
      { name: "missing/deleted UUID", payload: { issueId: randomUUID() }, expectedOutsider: false, expectedOwner: false, expectedAgent: false },
      { name: "cross-company UUID", payload: { issueId: otherCompanyIssue!.id }, expectedOutsider: false, expectedOwner: false, expectedAgent: false },
      { name: "uppercase UUID fails closed", payload: { issueId: openIdA.toUpperCase() }, expectedOutsider: false, expectedOwner: false, expectedAgent: false },
      { name: "malformed non-UUID fails closed", payload: { issueId: "not-a-uuid" }, expectedOutsider: false, expectedOwner: false, expectedAgent: false },
      { name: "empty string fails closed", payload: { issueId: "" }, expectedOutsider: false, expectedOwner: false, expectedAgent: false },
      { name: "numeric issueId fails closed", payload: { issueId: 12345 }, expectedOutsider: false, expectedOwner: false, expectedAgent: false },
      { name: "explicit null issueId + valid sourceIssueId", payload: { issueId: null, sourceIssueId: openIdB }, expectedOutsider: true, expectedOwner: true, expectedAgent: true },
      { name: "non-object JSONB array payload", payload: {}, rawPayloadSql: `'["not-an-object"]'::jsonb`, expectedOutsider: true, expectedOwner: true, expectedAgent: true },
      { name: "unassigned personal dashboard via payload", payload: { issueId: unassignedDashboardIssue!.id }, expectedOutsider: false, expectedOwner: true, expectedAgent: false },
      { name: "unassigned personal dashboard via issue_approvals", payload: {}, linkedIssueIds: [unassignedDashboardIssue!.id], expectedOutsider: false, expectedOwner: true, expectedAgent: false },
    ];

    const approvalIdByName = new Map<string, string>();
    const insertedApprovals: Array<typeof approvals.$inferInsert> = [];
    const insertedLinks: Array<typeof issueApprovals.$inferInsert> = [];
    for (const c of cases) {
      const id = randomUUID();
      approvalIdByName.set(c.name, id);
      insertedApprovals.push({ id, companyId: f.companyId, type: "hire_agent", status: "approved", payload: c.payload });
      for (const issueId of c.linkedIssueIds ?? []) {
        insertedLinks.push({ companyId: f.companyId, issueId, approvalId: id });
      }
    }
    // Add 30 more ordinary approvals so EXPLAIN exercises a realistic batch.
    for (let i = 0; i < 30; i++) {
      const id = randomUUID();
      const targetId = f.ids[(i + 2) % f.ids.length]!;
      insertedApprovals.push({ id, companyId: f.companyId, type: "hire_agent", status: "approved", payload: { issueId: targetId } });
      insertedLinks.push({ companyId: f.companyId, issueId: targetId, approvalId: id });
    }
    await db.insert(approvals).values(insertedApprovals);
    await db.insert(issueApprovals).values(insertedLinks);
    for (const c of cases) {
      if (c.rawPayloadSql) {
        await db.execute(sql`update approvals set payload = ${sql.raw(c.rawPayloadSql)} where id = ${approvalIdByName.get(c.name)!}`);
      }
    }
    await db.execute(sql`ANALYZE issues`);
    await db.execute(sql`ANALYZE approvals`);
    await db.execute(sql`ANALYZE issue_approvals`);

    const outsider: AuthorizationActor = { type: "board", userId: outsiderId, source: "cloud_tenant" };
    const owner: AuthorizationActor = { type: "board", userId: ownerId, source: "cloud_tenant" };
    const agent: AuthorizationActor = { type: "agent", agentId };

    for (const [actor, expectedKey] of [
      [outsider, "expectedOutsider"],
      [owner, "expectedOwner"],
      [agent, "expectedAgent"],
    ] as const) {
      const cond = await approvalReadSqlCondition(db, actor);
      const visibleIds = new Set(
        (await db.select({ id: approvals.id }).from(approvals).where(and(eq(approvals.companyId, f.companyId), cond))).map((r) => r.id),
      );
      for (const c of cases) {
        const id = approvalIdByName.get(c.name)!;
        expect(visibleIds.has(id), `${expectedKey} mismatch for "${c.name}"`).toBe(c[expectedKey]);
      }
    }

    // Verify negated issueReadSqlCondition is strictly two-valued for an agent on
    // an unassigned personal dashboard task (never collapses to NULL) across both
    // approvalReadSqlCondition and executionWorkspaceReadSqlCondition.
    const agentIssueCond = await issueReadSqlCondition(db, agent);
    const agentDeniedDashboard = await db.select({ id: issues.id }).from(issues).where(
      and(eq(issues.companyId, f.companyId), eq(issues.id, unassignedDashboardIssue!.id), sql`not (${agentIssueCond})`),
    );
    expect(agentDeniedDashboard.map((r) => r.id)).toEqual([unassignedDashboardIssue!.id]);
    expect(await canActorReadApproval(db, agent, approvalIdByName.get("unassigned personal dashboard via payload")!)).toBe(false);
    expect(await canActorReadApproval(db, owner, approvalIdByName.get("unassigned personal dashboard via payload")!)).toBe(true);
    const [dashboardWorkspace] = await db.insert(executionWorkspaces).values({
      companyId: f.companyId,
      sourceIssueId: unassignedDashboardIssue!.id,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Dashboard workspace",
    }).returning();
    expect(await canActorReadExecutionWorkspace(db, agent, dashboardWorkspace!.id)).toBe(false);
    expect(await canActorReadExecutionWorkspace(db, owner, dashboardWorkspace!.id)).toBe(true);

    // Verify EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) examines bounded issue rows
    // via keyed lookups rather than scanning all company tasks per approval.
    const outsiderCond = await approvalReadSqlCondition(db, outsider);
    const listQuery = db.select({ id: approvals.id }).from(approvals).where(and(eq(approvals.companyId, f.companyId), outsiderCond));
    const statement = listQuery.toSQL();
    await db.execute(sql`set jit=off`);
    const [explain] = await db.$client.unsafe(`explain (analyze,buffers,format json) ${statement.sql}`, statement.params as never[]);
    const executedIssueNodes: Array<{
      nodeType: string;
      actualRows: number;
      rowsRemovedByFilter: number;
      actualLoops: number;
    }> = [];
    const visit = (node: Record<string, unknown> | undefined) => {
      if (!node) return;
      const actualLoops = Number(node["Actual Loops"] ?? 0);
      if (node["Relation Name"] === "issues" && actualLoops > 0) {
        executedIssueNodes.push({
          nodeType: String(node["Node Type"] ?? ""),
          actualRows: Number(node["Actual Rows"] ?? 0),
          rowsRemovedByFilter: Number(node["Rows Removed by Filter"] ?? 0),
          actualLoops,
        });
      }
      if (Array.isArray(node.Plans)) {
        for (const child of node.Plans) visit(child as Record<string, unknown>);
      }
    };
    visit(explain["QUERY PLAN"][0].Plan as Record<string, unknown>);
    expect(executedIssueNodes.length).toBeGreaterThan(0);
    expect(executedIssueNodes.every((n) => n.nodeType !== "Seq Scan")).toBe(true);
    const totalIssueRowsExamined = executedIssueNodes.reduce(
      (sum, n) => sum + (n.actualRows + n.rowsRemovedByFilter) * n.actualLoops,
      0,
    );
    expect(totalIssueRowsExamined).toBeLessThan(200);
  });

});
