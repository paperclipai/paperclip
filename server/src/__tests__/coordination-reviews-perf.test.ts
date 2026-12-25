import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, authUsers, companies, companyMemberships, createDb, issues,
  recordDatabasePermissions, recordDatabases, recordIssueLinks, recordRequirements,
  records, requirements, responsibilities, responsibilityLinks, type Db,
} from "@paperclipai/db";
import {
  assertCanResolveRecordReviewBoardApproval,
  decideRecordReview,
  requestRecordReview,
} from "../services/coordination/reviews.js";
import type { RecordServiceActor } from "../services/records/common.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("coordination reviews parallel DB waves (Postgres)", () => {
  let pg: EmbeddedPostgresTestDatabase;
  let db: Db;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let companyId: string;
  let openDatabaseId: string;
  let restrictedDatabaseId: string;
  let openRecordId: string;
  let restrictedRecordId: string;
  let restrictedRrId: string;
  let ownerUserId: string;
  let viewerUserId: string;
  let otherUserId: string;
  let reviewerAgentId: string;
  let callerAgentId: string;
  let ownerActor: RecordServiceActor;
  let deniedAgentActor: RecordServiceActor;
  let callerAgentActor: RecordServiceActor;

  async function measure<T>(work: () => Promise<T>) {
    const before = meter.read();
    meter.startLog();
    try {
      const result = await work();
      const statements = meter.stopLog();
      const after = meter.read();
      return { result, statements, waits: after.waits - before.waits };
    } catch (error) {
      const statements = meter.stopLog();
      const after = meter.read();
      return { error, statements, waits: after.waits - before.waits };
    }
  }

  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("paperclip-coord-rev-perf-");
    db = createDb(pg.connectionString, { maxConnections: 10 });
    meter = meterDatabaseStatements(db, pg.connectionString);

    const now = new Date();
    ownerUserId = `owner-${randomUUID()}`;
    viewerUserId = `viewer-${randomUUID()}`;
    otherUserId = `other-${randomUUID()}`;

    const [company] = await db
      .insert(companies)
      .values({ name: "RevPerf Co", issuePrefix: `R${randomUUID().slice(0, 5).toUpperCase()}` })
      .returning();
    companyId = company!.id;

    await db.insert(authUsers).values([
      { id: ownerUserId, name: "Owner", email: `${ownerUserId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
      { id: viewerUserId, name: "Viewer", email: `${viewerUserId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
      { id: otherUserId, name: "Other", email: `${otherUserId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
    ]);
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerUserId, membershipRole: "owner", status: "active" },
      { companyId, principalType: "user", principalId: viewerUserId, membershipRole: "viewer", status: "active" },
      { companyId, principalType: "user", principalId: otherUserId, membershipRole: "member", status: "active" },
    ]);

    const [reviewerAgent, callerAgent, terminatedAgent] = await db
      .insert(agents)
      .values([
        { companyId, name: "Reviewer", role: "engineer", status: "idle" },
        { companyId, name: "Caller", role: "engineer", status: "idle" },
        { companyId, name: "Terminated", role: "engineer", status: "terminated" },
      ])
      .returning();
    reviewerAgentId = reviewerAgent!.id;
    callerAgentId = callerAgent!.id;

    const [resp] = await db
      .insert(responsibilities)
      .values({ companyId, title: "Quality", ownerUserId, accessMode: "company_open" })
      .returning();

    const [openDb, restrictedDb] = await db
      .insert(recordDatabases)
      .values([
        { companyId, path: "ops/reviews", name: "Reviews", singularName: "Review", accessMode: "company_open", createdByUserId: ownerUserId },
        { companyId, path: "ops/secret", name: "Secret", singularName: "Secret", accessMode: "restricted", createdByUserId: ownerUserId },
      ])
      .returning();
    openDatabaseId = openDb!.id;
    restrictedDatabaseId = restrictedDb!.id;

    await db.insert(recordDatabasePermissions).values({
      companyId, databaseId: restrictedDatabaseId, principalType: "agent", principalId: callerAgentId,
      canRead: true, canCreate: true, canUpdate: true, canDelete: false, canManageSchema: false,
    });

    const [openRec, restrictedRec] = await db.insert(records).values([
      { companyId, databaseId: openDatabaseId, title: "Launch Spec", createdByUserId: ownerUserId },
      { companyId, databaseId: restrictedDatabaseId, title: "Secret Spec", createdByUserId: ownerUserId },
    ]).returning();
    openRecordId = openRec!.id;
    restrictedRecordId = restrictedRec!.id;

    const [peerReq, humanReq, restrictedPeerReq, inactivePeerReq] = await db.insert(requirements).values([
      { companyId, key: "peer_review", title: "Peer Review", kind: "quality", strength: "required", ownerResponsibilityId: resp!.id, reviewConfig: { reviewerKind: "agent", reviewerAgentId, disallowSelfReview: true, invalidateOnChange: { body: false, columns: [] } } },
      { companyId, key: "human_signoff", title: "Human Sign-off", kind: "quality", strength: "required", reviewConfig: { reviewerKind: "human", reviewerUserId: ownerUserId, disallowSelfReview: false, invalidateOnChange: { body: false, columns: [] } } },
      { companyId, key: "restricted_peer", title: "Restricted Peer", kind: "quality", strength: "required", reviewConfig: { reviewerKind: "agent", reviewerAgentId, disallowSelfReview: true, invalidateOnChange: { body: false, columns: [] } } },
      { companyId, key: "inactive_peer", title: "Inactive Peer", kind: "quality", strength: "required", reviewConfig: { reviewerKind: "agent", reviewerAgentId: terminatedAgent!.id, disallowSelfReview: true, invalidateOnChange: { body: false, columns: [] } } },
    ]).returning();

    const [, , restrictedRr] = await db.insert(recordRequirements).values([
      { companyId, recordId: openRecordId, requirementId: peerReq!.id },
      { companyId, recordId: openRecordId, requirementId: humanReq!.id },
      { companyId, recordId: restrictedRecordId, requirementId: restrictedPeerReq!.id },
      { companyId, recordId: openRecordId, requirementId: inactivePeerReq!.id },
    ]).returning();
    restrictedRrId = restrictedRr!.id;

    ownerActor = {
      actorType: "user", actorId: ownerUserId, userId: ownerUserId, agentId: null,
      membershipRole: "owner", isInstanceAdmin: false, isLocalImplicit: false,
    };
    deniedAgentActor = {
      actorType: "agent", actorId: reviewerAgentId, userId: null, agentId: reviewerAgentId,
      isInstanceAdmin: false, isLocalImplicit: false,
    };
    callerAgentActor = {
      actorType: "agent", actorId: callerAgentId, userId: null, agentId: callerAgentId,
      isInstanceAdmin: false, isLocalImplicit: false,
    };
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    meter?.uninstall();
    await db?.$client.end({ timeout: 1 });
    await pg?.cleanup();
  });

  it("overlaps database, permission, and requirement reads in requestRecordReview, preserves 403-before-404, and reuses preloaded permissions", async () => {
    const denied = await measure(() =>
      requestRecordReview(db, companyId, restrictedRecordId, { requirementKeys: ["missing_key"] }, deniedAgentActor),
    );
    expect(denied.error).toMatchObject({ status: 403 });
    expect(denied.statements.filter((s) => s.sql.includes('"record_database_permissions"'))).toHaveLength(1);
    expect(denied.statements.filter((s) => s.sql.includes('"record_requirements"'))).toHaveLength(1);
    expect(denied.waits).toBe(5);

    const reviewerDenied = await measure(() =>
      requestRecordReview(db, companyId, restrictedRecordId, { requirementKeys: ["restricted_peer"] }, callerAgentActor),
    );
    expect(reviewerDenied.error).toMatchObject({ status: 403 });
    expect(reviewerDenied.statements.filter((s) => s.sql.includes('"record_database_permissions"'))).toHaveLength(1);
    expect(reviewerDenied.statements.filter((s) => s.sql.includes('"issues"'))).toHaveLength(0);

    const inactive = await measure(() =>
      requestRecordReview(db, companyId, openRecordId, { requirementKeys: ["inactive_peer"] }, ownerActor),
    );
    expect(inactive.error).toBeUndefined();
    expect(inactive.statements.filter((s) => s.sql.includes('from "issues"'))).toHaveLength(0);

    const created = await measure(() =>
      requestRecordReview(
        db,
        companyId,
        openRecordId,
        { requirementKeys: ["peer_review", "human_signoff"], note: "Ready" },
        ownerActor,
        { heartbeat: { wakeup: vi.fn(async () => null) } },
      ),
    );
    expect(created.error).toBeUndefined();
    expect(created.result).toHaveLength(2);
    expect(created.statements.filter((s) => s.sql.includes('"record_database_permissions"'))).toHaveLength(1);
    expect(created.statements.length - created.waits).toBeGreaterThanOrEqual(5);

    const peerIssues = (await db.select().from(issues).where(eq(issues.companyId, companyId))).filter(
      (i) => i.originKind === "coordination_peer_review",
    );
    expect(peerIssues).toHaveLength(1);
    const [recLinks, respLinks] = await Promise.all([
      db.select().from(recordIssueLinks).where(eq(recordIssueLinks.issueId, peerIssues[0]!.id)),
      db.select().from(responsibilityLinks).where(eq(responsibilityLinks.issueId, peerIssues[0]!.id)),
    ]);
    expect(recLinks).toHaveLength(1);
    expect(respLinks).toHaveLength(1);

    const humanDto = created.result!.find((d) => d.requirement.key === "human_signoff")!;
    expect(humanDto.approvalId).toBeTruthy();

    const boardCheck = await measure(() => assertCanResolveRecordReviewBoardApproval({ db, approvalId: humanDto.approvalId!, userId: ownerUserId }));
    expect(boardCheck.error).toBeUndefined();
    expect(boardCheck.statements).toHaveLength(5);
    expect(boardCheck.waits).toBe(2);

    const viewerCheck = await measure(() => assertCanResolveRecordReviewBoardApproval({ db, approvalId: humanDto.approvalId!, userId: viewerUserId }));
    expect(viewerCheck.error).toMatchObject({ status: 403 });
    expect(viewerCheck.waits).toBe(2);

    const nonDesignatedCheck = await measure(() => assertCanResolveRecordReviewBoardApproval({ db, approvalId: humanDto.approvalId!, userId: otherUserId }));
    expect(nonDesignatedCheck.error).toMatchObject({ status: 403 });
    expect(nonDesignatedCheck.waits).toBe(2);

    const decided = await measure(() => decideRecordReview(db, companyId, humanDto.id, { decision: "approved" }, ownerActor));
    expect(decided.error).toBeUndefined();
    expect(decided.result?.reviewPhase).toBe("approved");
    expect(decided.statements.length - decided.waits).toBeGreaterThanOrEqual(2);
  });

  it("overlaps database and permission reads in decideRecordReview inside db.transaction", async () => {
    const denied = await measure(() =>
      decideRecordReview(db, companyId, restrictedRrId, { decision: "approved" }, deniedAgentActor),
    );
    expect(denied.error).toMatchObject({ status: 403 });
    expect(denied.statements.filter((s) => s.sql.includes('"record_database_permissions"'))).toHaveLength(1);
    expect(denied.waits).toBe(6);
  });
});
