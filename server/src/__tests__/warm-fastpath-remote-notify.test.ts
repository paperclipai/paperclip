import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySkillSources,
  createDb,
  createOwnedDatabaseListener,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueComments,
  issues,
  plugins,
  teamMembers,
  teamSkillSources,
  teams,
} from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { DATABASE_WORK_CHANNEL, enableDatabaseWorkNotifications } from "@paperclipai/db/work-signals";
import { prepareConversationTurn } from "../services/agent-conversations.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import {
  diffFingerprints,
  readWarmTurnPrepareRevisionFingerprintDetailed,
  WarmTurnPrepareCache,
  type WarmTurnExecutionConfigurationSnapshot,
} from "../services/heartbeat/warm-turn-prepare-cache.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("warm CTE fastpaths cross-connection pg_notify delivery", () => {
  let db: ReturnType<typeof createDb>;
  let cleanupDb: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("paperclip-warm-fastpath-notify-");
    cleanupDb = started.cleanup;
    db = createDb(started.connectionString);
    enableDatabaseWorkNotifications(db);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 2 });
    if (cleanupDb) await cleanupDb();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("delivers remote pg_notify payloads across database connections for conversation and run-identity CTE fastpaths", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const commentId = randomUUID();
    const userId = `notify-user-${randomUUID()}`;

    await db.insert(authUsers).values({
      id: userId, name: "Notify User", email: `${userId}@example.test`,
      emailVerified: true, createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId, name: "Notify Co",
      issuePrefix: `NTF${companyId.slice(0, 3).toUpperCase()}`, defaultResponsibleUserId: userId,
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner",
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Notify Agent", role: "engineer",
      status: "idle", adapterType: "paperclip_runner", adapterConfig: { provider: "codex" },
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Notify conversation", status: "in_review",
      conversationAgentId: agentId, conversationUserId: userId, conversationState: "waiting",
      conversationSessionGeneration: 1, assigneeAgentId: agentId,
      createdByUserId: userId, responsibleUserId: userId, issueNumber: 1,
    });
    await db.insert(issueComments).values({
      id: commentId, companyId, issueId, authorUserId: userId, authorType: "user",
      origin: "comment", clientRequestId: `req-${commentId}`, body: "Follow-up message",
    });
    const [run, run2] = await db
      .insert(heartbeatRuns)
      .values([1, 2].map(() => ({
        companyId, agentId, issueId, scopeKind: "issue" as const,
        status: "running" as const, responsibleUserId: userId,
        contextSnapshot: { issueId, commentId, wakeCommentId: commentId, wakeCommentIds: [commentId] },
      })))
      .returning();

    // Deterministic lock-order proof: while another tx holds FOR NO KEY UPDATE on `issues`,
    // `initializeRunIdentity` must block on `issues` BEFORE acquiring any row lock on `heartbeat_runs`.
    let markIssueLocked!: () => void;
    const issueLocked = new Promise<void>((resolve) => { markIssueLocked = resolve; });
    let releaseTx!: () => void;
    const canReleaseTx = new Promise<void>((resolve) => { releaseTx = resolve; });
    const holderTx = db.transaction(async (tx) => {
      await tx.execute(sql`select id from ${issues} where id = ${issueId}::uuid for no key update`);
      markIssueLocked();
      await canReleaseTx;
      const runNowait = await tx.execute(
        sql`select id from ${heartbeatRuns} where id = ${run2!.id}::uuid for no key update nowait`,
      );
      const lockedRows = Array.isArray(runNowait) ? runNowait : ((runNowait as { rows?: unknown[] }).rows ?? []);
      expect(lockedRows).toHaveLength(1);
    });
    await issueLocked;
    const ident2Promise = initializeRunIdentity(db, {
      companyId, runId: run2!.id, responsibleUserId: userId,
      issueId, messageIds: [commentId], cause: "issue_commented",
    });
    await expect
      .poll(
        async () => {
          const waiting = await db.execute<{ cnt: number }>(
            sql`select count(*)::int as cnt from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%locked_issue_barrier%'`,
          );
          const list = Array.isArray(waiting) ? waiting : ((waiting as { rows?: Array<{ cnt: number }> }).rows ?? []);
          return Number(list[0]?.cnt ?? 0);
        },
        { timeout: 3_000 },
      )
      .toBeGreaterThan(0);
    releaseTx();
    await holderTx;
    expect((await ident2Promise).id).toBeTruthy();

    const listener = createOwnedDatabaseListener(db);
    const payloads: string[] = [];
    const sub = await listener.listen(DATABASE_WORK_CHANNEL, (payload) => {
      payloads.push(payload);
    });
    try {
      const [conv, ident] = await Promise.all([
        prepareConversationTurn(db, run!, { adoptCheckoutForAgentId: agentId }),
        initializeRunIdentity(db, {
          companyId,
          runId: run!.id,
          responsibleUserId: userId,
          issueId,
          messageIds: [commentId],
          cause: "issue_commented",
        }),
      ]);
      expect(conv.conversation).toBe(true);
      expect(ident.id).toBeTruthy();

      await expect
        .poll(
          () => ({
            hasAgentTimers: payloads.some((p) => p.includes(DELIVERY_QUEUES.agentTimers)),
            hasIssueMonitors: payloads.some((p) => p.includes(DELIVERY_QUEUES.issueMonitors)),
            hasQueuedRunDispatch: payloads.some((p) => p.includes(DELIVERY_QUEUES.queuedRunDispatch)),
            hasAttentionRetention: payloads.some(
              (p) => p.includes(DELIVERY_QUEUES.attentionRetention) && !p.includes(issueId),
            ),
          }),
          { timeout: 3_000 },
        )
        .toEqual({
          hasAgentTimers: true,
          hasIssueMonitors: true,
          hasQueuedRunDispatch: true,
          hasAttentionRetention: true,
        });
    } finally {
      await sub.unlisten().catch(() => {});
      await listener.close().catch(() => {});
    }

    // `/new` followed by newline/tab must trigger reset (not fastpath ordinary turn).
    const resetCommentId = randomUUID();
    await db.insert(issueComments).values({
      id: resetCommentId, companyId, issueId, authorUserId: userId, authorType: "user",
      origin: "comment", clientRequestId: `req-${resetCommentId}`, body: "/new\n\t",
    });
    const [resetRun] = await db.insert(heartbeatRuns).values({
      companyId, agentId, issueId, scopeKind: "issue", status: "running", responsibleUserId: userId,
      contextSnapshot: { issueId, commentId: resetCommentId, wakeCommentId: resetCommentId, wakeCommentIds: [resetCommentId] },
    }).returning();
    const resetResult = await prepareConversationTurn(db, resetRun!, { adoptCheckoutForAgentId: agentId });
    expect(resetResult.reset).toBe(true);
    expect(resetResult.context.conversationSessionGeneration).toBe(2);
  });

  it("invalidates WarmTurnPrepareCache fingerprint when companies.aiBillingPolicy or plugins manifest changes", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const pluginKey = `test.plugin-${randomUUID().slice(0, 8)}`;

    await db.insert(companies).values({
      id: companyId, name: "Policy Co",
      issuePrefix: `POL${companyId.slice(0, 3).toUpperCase()}`, aiBillingPolicy: "allow_paid",
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Policy Agent", role: "engineer",
      status: "idle", adapterType: "paperclip_runner", adapterConfig: { provider: "codex" },
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Policy task",
      status: "in_progress", assigneeAgentId: agentId, issueNumber: 1,
    });
    const [pluginRow] = await db.insert(plugins).values({
      pluginKey, packageName: pluginKey, version: "1.0.0",
      manifestJson: {
        id: pluginKey, apiVersion: 1, version: "1.0.0", displayName: "Test Plugin",
        description: "Test", categories: ["workspace"], capabilities: ["environment.drivers.register"],
        entrypoints: { worker: "./worker.js" },
        environmentDrivers: [{ driverKey: "drv", label: "Drv", supportsTasks: false }],
      } as never,
    }).returning();

    const base = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId,
      agentId,
      issueId,
    });
    expect(base.ok).toBe(true);
    if (!base.ok) throw new Error("expected base fingerprint");

    await db
      .update(companies)
      .set({ aiBillingPolicy: "subscription_only" })
      .where(eq(companies.id, companyId));
    const afterBilling = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId,
      agentId,
      issueId,
      prior: { fingerprint: base.fingerprint, watermarks: base.watermarks },
    });
    expect(afterBilling.ok).toBe(true);
    if (!afterBilling.ok) throw new Error("expected afterBilling fingerprint");
    expect(diffFingerprints(base.fingerprint, afterBilling.fingerprint)).toContain(
      "pluginSettingsRev",
    );

    await db
      .update(plugins)
      .set({
        manifestJson: {
          id: pluginKey,
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Test Plugin",
          description: "Test",
          categories: ["workspace"],
          capabilities: ["environment.drivers.register"],
          entrypoints: { worker: "./worker.js" },
          environmentDrivers: [{ driverKey: "drv", label: "Drv", supportsTasks: true }],
        } as never,
      })
      .where(eq(plugins.id, pluginRow!.id));
    const afterPlugin = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId,
      agentId,
      issueId,
      prior: { fingerprint: afterBilling.fingerprint, watermarks: afterBilling.watermarks },
    });
    expect(afterPlugin.ok).toBe(true);
    if (!afterPlugin.ok) throw new Error("expected afterPlugin fingerprint");
    expect(diffFingerprints(afterBilling.fingerprint, afterPlugin.fingerprint)).toContain(
      "pluginSettingsRev",
    );
  });

  it("invalidates cached mentioned-skill snapshots when team membership, team archival, or team skill sources change", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const teamId = randomUUID();
    const sourceId = randomUUID();
    const userId = `team-user-${randomUUID()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Team Skill Co",
      issuePrefix: `TMS${companyId.slice(0, 3).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Team Skill Agent",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Team skill task",
      status: "in_progress",
      assigneeAgentId: agentId,
      responsibleUserId: userId,
      issueNumber: 1,
    });
    await db.insert(teams).values({
      id: teamId,
      companyId,
      slug: `eng-${teamId.slice(0, 8)}`,
      name: "Engineering",
    });
    await db.insert(teamMembers).values([
      { companyId, teamId, subjectType: "user", subjectId: userId, role: "member" },
      { companyId, teamId, subjectType: "agent", subjectId: agentId, role: "member" },
    ]);
    await db.insert(companySkillSources).values({
      id: sourceId,
      companyId,
      repositoryUrl: "https://github.com/example/private-team-skills",
      fullName: "example/private-team-skills",
      trackingRef: "main",
      accessScope: "teams",
    });
    await db.insert(teamSkillSources).values({
      companyId,
      teamId,
      skillSourceId: sourceId,
    });

    const initial = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId,
      agentId,
      issueId,
    });
    expect(initial.ok).toBe(true);
    if (!initial.ok) throw new Error("expected initial fingerprint");

    const cache = new WarmTurnPrepareCache();
    const key = { companyId, agentId, issueId };
    const snapshot = {
      mergedConfig: {}, configSnapshot: { environmentId: null } as never,
      runScopedMentionedSkillKeys: ["team-private-skill"], githubSelection: null as never,
      useHostGitHub: false, resolvedConfig: {}, configuredTaskEnvironment: {},
      secretKeys: [], secretManifest: { entries: [] } as never, runtimeSkillEntries: [],
      runtimeConfig: {}, agentIdentity: undefined,
      observabilityCache: { mode: "disabled", observability: undefined },
      connectionInstructions: null, connectorSkillInstructions: null, mcpAppContext: null,
      skillSnapshotPatch: null, resolvedSkillVersions: null, shadowedSkills: [],
      identityRedactorValues: [], hasAiBinding: false,
    } satisfies WarmTurnExecutionConfigurationSnapshot;

    cache.set(key, "digest-1", initial.fingerprint, snapshot, initial.watermarks);
    const warmHit = await cache.getValidatedDetailed(db, key, "digest-1");
    expect(warmHit.hit).toBe(true);

    // Removing the user from team_members must miss fail-closed so revoked team skills cannot be reused.
    await db
      .delete(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.subjectId, userId)));
    const afterMemberRemoved = await cache.getValidatedDetailed(db, key, "digest-1");
    expect(afterMemberRemoved).toMatchObject({
      hit: false,
      reason: "fingerprint_changed",
      changedFields: ["companyMembershipsRev"],
    });

    // Re-seed cache, then archive the team -> must also miss fail-closed.
    const postRemoveFp = await readWarmTurnPrepareRevisionFingerprintDetailed(db, key);
    expect(postRemoveFp.ok).toBe(true);
    if (!postRemoveFp.ok) throw new Error("expected postRemoveFp");
    cache.set(key, "digest-1", postRemoveFp.fingerprint, snapshot, postRemoveFp.watermarks);
    await db.update(teams).set({ archivedAt: new Date() }).where(eq(teams.id, teamId));
    const afterTeamArchived = await cache.getValidatedDetailed(db, key, "digest-1");
    expect(afterTeamArchived).toMatchObject({
      hit: false,
      reason: "fingerprint_changed",
      changedFields: ["companyMembershipsRev"],
    });

    // Re-seed cache, then remove team_skill_sources binding -> must also miss fail-closed.
    const postArchiveFp = await readWarmTurnPrepareRevisionFingerprintDetailed(db, key);
    expect(postArchiveFp.ok).toBe(true);
    if (!postArchiveFp.ok) throw new Error("expected postArchiveFp");
    cache.set(key, "digest-1", postArchiveFp.fingerprint, snapshot, postArchiveFp.watermarks);
    await db.delete(teamSkillSources).where(eq(teamSkillSources.skillSourceId, sourceId));
    const afterSourceUnbound = await cache.getValidatedDetailed(db, key, "digest-1");
    expect(afterSourceUnbound).toMatchObject({
      hit: false,
      reason: "fingerprint_changed",
      changedFields: ["skillSourcesRev"],
    });
  });
});
