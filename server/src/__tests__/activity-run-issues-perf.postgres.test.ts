import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  applyPendingMigrations,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { activityService } from "../services/activity.js";
import { heartbeatService } from "../services/heartbeat.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RUN_ISSUES_PERF_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("activityService.issuesForRun and run redactor parity on Postgres", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let capture = false;
  const capturedQueries: string[] = [];

  beforeAll(async () => {
    if (external) await applyPendingMigrations(external);
    else temporary = await startEmbeddedPostgresTestDatabase("run-issues-perf-");
    db = createDb(external ?? temporary!.connectionString, {
      maxConnections: 6,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    db.$client.options.onnotice = () => {};
    db.$client.options.debug = (_connection, query) => {
      if (capture && /^\s*(?:select|with)\b/i.test(query)) {
        capturedQueries.push(query);
      }
    };
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await temporary?.cleanup();
  });

  async function seedFixture() {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const prefix = `P${companyId.slice(0, 4).toUpperCase()}`;
    const otherPrefix = `O${otherCompanyId.slice(0, 4).toUpperCase()}`;
    const agentId = randomUUID();
    const runId = randomUUID();
    const otherRunId = randomUUID();
    const issueLowId = `00000000-0000-4000-8000-${randomUUID().slice(-12)}`;
    const issueMidId = `55555555-5555-4555-8555-${randomUUID().slice(-12)}`;
    const issueHighId = `ffffffff-ffff-4fff-8fff-${randomUUID().slice(-12)}`;
    const issueHiddenId = randomUUID();
    const issueDeniedId = randomUUID();
    const otherCompanyIssueId = randomUUID();

    await db.insert(companies).values([
      { id: companyId, name: "Run Detail Perf Co", issuePrefix: prefix },
      { id: otherCompanyId, name: "Other Co", issuePrefix: otherPrefix },
    ]);

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Perf Agent",
      role: "engineer",
      status: "idle",
      adapterType: "process",
    });

    await db.insert(issues).values([
      {
        id: issueLowId,
        companyId,
        issueNumber: 1,
        identifier: `${prefix}-1`,
        title: "Low UUID issue",
        status: "in_progress",
        priority: "high",
      },
      {
        id: issueMidId,
        companyId,
        issueNumber: 2,
        identifier: `${prefix}-2`,
        title: "Mid UUID issue",
        status: "todo",
        priority: "medium",
      },
      {
        id: issueHighId,
        companyId,
        issueNumber: 3,
        identifier: `${prefix}-3`,
        title: "Context issue sorting last",
        status: "in_review",
        priority: "urgent",
      },
      {
        id: issueHiddenId,
        companyId,
        issueNumber: 4,
        identifier: `${prefix}-4`,
        title: "Hidden issue",
        status: "todo",
        priority: "low",
        hiddenAt: new Date(),
      },
      {
        id: issueDeniedId,
        companyId,
        issueNumber: 5,
        identifier: `${prefix}-5`,
        title: "Denied by ACL",
        status: "todo",
        priority: "low",
      },
      {
        id: otherCompanyIssueId,
        companyId: otherCompanyId,
        issueNumber: 1,
        identifier: `${otherPrefix}-1`,
        title: "Other company issue",
        status: "todo",
        priority: "low",
      },
    ]);

    await db.insert(heartbeatRuns).values([
      {
        id: runId,
        companyId,
        agentId,
        status: "succeeded",
        invocationSource: "on_demand",
        scopeKind: "issue",
        issueId: issueHighId,
      },
      {
        id: otherRunId,
        companyId,
        agentId,
        status: "succeeded",
        invocationSource: "on_demand",
        scopeKind: "company",
        issueId: null,
      },
    ]);

    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueMidId,
        runId,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.comment_added",
        entityType: "issue",
        entityId: issueLowId,
        runId,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueLowId,
        runId,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueHiddenId,
        runId,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueDeniedId,
        runId,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: "not-a-valid-uuid",
        runId,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "agent.updated",
        entityType: "agent",
        entityId: agentId,
        runId,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: otherCompanyIssueId,
        runId,
      },
    ]);

    return {
      companyId,
      prefix,
      runId,
      otherRunId,
      issueLowId,
      issueMidId,
      issueHighId,
      issueDeniedId,
    };
  }

  it("prepends contextIssueId not in activity, preserves sorted order, respects ACL and visibility, and eliminates duplicate heartbeat_runs reads", async () => {
    const f = await seedFixture();
    const svc = activityService(db);
    const readCondition = sql<boolean>`${issues.id} <> ${f.issueDeniedId}`;

    capturedQueries.length = 0;
    capture = true;
    const withKnownRun = await svc.issuesForRun(f.runId, readCondition, {
      companyId: f.companyId,
      issueId: f.issueHighId,
    });
    capture = false;

    const queriesWithKnownRun = [...capturedQueries];
    expect(queriesWithKnownRun.some((query) => /\bheartbeat_runs\b/i.test(query))).toBe(false);
    expect(queriesWithKnownRun.length).toBeLessThanOrEqual(2);

    const withFallbackLookup = await svc.issuesForRun(f.runId, readCondition);

    const expected = [
      {
        issueId: f.issueHighId,
        identifier: `${f.prefix}-3`,
        title: "Context issue sorting last",
        status: "in_review",
        priority: "urgent",
      },
      {
        issueId: f.issueLowId,
        identifier: `${f.prefix}-1`,
        title: "Low UUID issue",
        status: "in_progress",
        priority: "high",
      },
      {
        issueId: f.issueMidId,
        identifier: `${f.prefix}-2`,
        title: "Mid UUID issue",
        status: "todo",
        priority: "medium",
      },
    ];
    expect(withKnownRun).toEqual(expected);
    expect(withFallbackLookup).toEqual(expected);
  });

  it("keeps contextIssueId in sorted position without duplication when it is already present in activity_log", async () => {
    const f = await seedFixture();
    await db.insert(activityLog).values({
      companyId: f.companyId,
      actorType: "agent",
      actorId: "agent",
      action: "issue.updated",
      entityType: "issue",
      entityId: f.issueHighId,
      runId: f.runId,
    });

    const svc = activityService(db);
    const rows = await svc.issuesForRun(f.runId, sql<boolean>`true`, {
      companyId: f.companyId,
      issueId: f.issueHighId,
    });

    expect(rows.map((row) => row.issueId)).toEqual(
      [f.issueLowId, f.issueMidId, f.issueHighId, f.issueDeniedId].sort(),
    );
  });

  it("redactorForRun produces identical output to redactForRun for registered secrets", async () => {
    const f = await seedFixture();
    const registry = createRunSecretRedactionRegistry(db);
    const secret = `run-secret-${randomUUID()}`;
    await registry.register(f.companyId, f.runId, secret);

    const payload = {
      stdoutExcerpt: `leaked ${secret}`,
      nested: [{ text: secret }],
      paperclipSecretRedactions: [{ fingerprintSha256: "should-strip" }],
    };

    const redactor = await registry.redactorForRun(f.companyId, f.runId, null);
    const fromPrepared = redactor(payload);
    const fromDirect = await registry.redactForRun(f.companyId, f.runId, payload, null);

    expect(fromPrepared).toEqual(fromDirect);
    expect(JSON.stringify(fromPrepared)).not.toContain(secret);
    expect("paperclipSecretRedactions" in fromPrepared).toBe(false);
  });

  it("getRunReadAccess and getRunLogAccess project status for terminal-run redaction overlap", async () => {
    const f = await seedFixture();
    const heartbeat = heartbeatService(db);

    const readAccess = await heartbeat.getRunReadAccess(f.runId);
    const logAccess = await heartbeat.getRunLogAccess(f.runId);

    expect(readAccess).toEqual({
      id: f.runId,
      companyId: f.companyId,
      scopeKind: "issue",
      issueId: f.issueHighId,
      status: "succeeded",
    });
    expect(logAccess).toEqual(expect.objectContaining({
      id: f.runId,
      companyId: f.companyId,
      status: "succeeded",
    }));
  });
});
