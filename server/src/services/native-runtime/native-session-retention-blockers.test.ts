import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentTaskSessions,
  agents,
  companies,
  createDb,
  environmentLeases,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  startEmbeddedPostgresTestDatabase,
  type Db,
} from "@paperclipai/db";
import { assessSessionRetention } from "./native-session-retention-blockers.js";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("assessSessionRetention", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-session-retention-blockers-");
    db = createDb(temporary.connectionString);
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  it("returns an empty map for empty input", async () => {
    const result = await assessSessionRetention(db, [], {
      closedBefore: new Date(),
      checkpoint: true,
    });
    expect(result.size).toBe(0);
  });

  it("classifies every retention blocker, lease reference, and resumable state in one batch", async () => {
    const now = new Date();
    const oldDate = new Date(now.getTime() - 14 * DAY_MS);
    const closedBefore = new Date(now.getTime() - 7 * DAY_MS);
    const recentDate = new Date(now.getTime() - 2 * DAY_MS);

    const [company] = await db
      .insert(companies)
      .values({ name: "Retention Co", issuePrefix: "RET" })
      .returning();
    const [otherCompany] = await db
      .insert(companies)
      .values({ name: "Other Co", issuePrefix: "OTH" })
      .returning();
    const [agent] = await db
      .insert(agents)
      .values({ companyId: company!.id, name: "Worker" })
      .returning();
    const [otherAgent] = await db
      .insert(agents)
      .values({ companyId: company!.id, name: "OtherWorker" })
      .returning();

    const makeClosedIssue = async (completedAt: Date | null = oldDate, executionRunId: string | null = null) => {
      const [issue] = await db
        .insert(issues)
        .values({
          companyId: company!.id,
          title: `Issue ${randomUUID().slice(0, 8)}`,
          status: "done",
          completedAt,
          executionRunId,
        })
        .returning();
      return issue!;
    };

    const makeOpenIssue = async () => {
      const [issue] = await db
        .insert(issues)
        .values({
          companyId: company!.id,
          title: `Open ${randomUUID().slice(0, 8)}`,
          status: "in_progress",
        })
        .returning();
      return issue!;
    };

    const makeRun = async (overrides: Partial<typeof heartbeatRuns.$inferInsert> = {}) => {
      const [run] = await db
        .insert(heartbeatRuns)
        .values({
          companyId: company!.id,
          agentId: agent!.id,
          status: "succeeded",
          runtimeMode: "native",
          finishedAt: oldDate,
          nativeSessionId: randomUUID(),
          ...overrides,
        })
        .returning();
      return run!;
    };

    const finalizeRun = async (
      runId: string,
      issueId: string,
      overrides: Partial<typeof nativeRunFinalizations.$inferInsert> = {},
    ) => {
      await db.insert(nativeRunFinalizations).values({
        runId,
        companyId: company!.id,
        issueId,
        phase: "committed",
        ...overrides,
      });
    };

    const eligibleIssue = await makeClosedIssue();
    const eligibleSessionId = randomUUID();
    const eligibleRun = await makeRun({
      issueId: eligibleIssue.id,
      nativeIssueId: eligibleIssue.id,
      nativeSessionId: eligibleSessionId,
    });
    await finalizeRun(eligibleRun.id, eligibleIssue.id);
    await db.insert(environmentLeases).values({
      companyId: otherCompany!.id,
      status: "active",
      metadata: { nativeHarnessBackup: { normalizedSessionId: eligibleSessionId } },
    });
    await db.insert(environmentLeases).values({
      companyId: company!.id,
      status: "cleaned_up",
      metadata: { nativeHarnessBackup: { normalizedSessionId: eligibleSessionId } },
    });
    await db.insert(agentTaskSessions).values({
      companyId: company!.id,
      agentId: otherAgent!.id,
      adapterType: "codex",
      taskKey: `other-agent-${eligibleSessionId}`,
      sessionParamsJson: { sessionId: eligibleSessionId },
    });

    const liveIssue = await makeClosedIssue();
    const liveRun = await makeRun({
      issueId: liveIssue.id,
      nativeIssueId: liveIssue.id,
      status: "running",
      finishedAt: null,
    });

    const incompleteIssue = await makeClosedIssue();
    const incompleteRun = await makeRun({
      issueId: incompleteIssue.id,
      nativeIssueId: incompleteIssue.id,
      runnerProfileJson: {
        nativeControllerRecovery: {
          schema: "paperclip.native-controller-recovery.v1",
          checkpoint: null,
        },
      },
    });
    await finalizeRun(incompleteRun.id, incompleteIssue.id);

    const recentRunIssue = await makeClosedIssue();
    const recentRun = await makeRun({
      issueId: recentRunIssue.id,
      nativeIssueId: recentRunIssue.id,
      finishedAt: recentDate,
    });
    await finalizeRun(recentRun.id, recentRunIssue.id);

    const noIssueRun = await makeRun({ issueId: null, nativeIssueId: null });

    const openIssue = await makeOpenIssue();
    const openIssueRun = await makeRun({ issueId: openIssue.id, nativeIssueId: openIssue.id });
    await finalizeRun(openIssueRun.id, openIssue.id);

    const executingAnchorRun = await makeRun();
    const executingIssue = await makeClosedIssue(oldDate, executingAnchorRun.id);
    const executingRun = await makeRun({
      issueId: executingIssue.id,
      nativeIssueId: executingIssue.id,
    });
    await finalizeRun(executingRun.id, executingIssue.id);

    const recentlyClosedIssue = await makeClosedIssue(recentDate);
    const recentlyClosedRun = await makeRun({
      issueId: recentlyClosedIssue.id,
      nativeIssueId: recentlyClosedIssue.id,
    });
    await finalizeRun(recentlyClosedRun.id, recentlyClosedIssue.id);

    const unfinalizedIssue = await makeClosedIssue();
    const unfinalizedRun = await makeRun({
      issueId: unfinalizedIssue.id,
      nativeIssueId: unfinalizedIssue.id,
    });

    const pendingFinIssue = await makeClosedIssue();
    const pendingFinRun = await makeRun({
      issueId: pendingFinIssue.id,
      nativeIssueId: pendingFinIssue.id,
    });
    await finalizeRun(pendingFinRun.id, pendingFinIssue.id, { leaseOwner: "native-finalizer:1" });

    const runLeaseIssue = await makeClosedIssue();
    const runLeaseRun = await makeRun({ issueId: runLeaseIssue.id, nativeIssueId: runLeaseIssue.id });
    await finalizeRun(runLeaseRun.id, runLeaseIssue.id);
    const [runLease] = await db
      .insert(environmentLeases)
      .values({ companyId: company!.id, heartbeatRunId: runLeaseRun.id, status: "active" })
      .returning();

    const scopeLeaseIssue = await makeClosedIssue();
    const scopeLeaseRun = await makeRun({
      issueId: scopeLeaseIssue.id,
      nativeIssueId: scopeLeaseIssue.id,
    });
    await finalizeRun(scopeLeaseRun.id, scopeLeaseIssue.id);
    const scopeDigest = createHash("sha256").update(scopeLeaseRun.id).digest("hex");
    const [scopeLease] = await db
      .insert(environmentLeases)
      .values({
        companyId: company!.id,
        status: "retained",
        metadata: { nativeHarnessBackup: { sessionScopeSha256: scopeDigest } },
      })
      .returning();

    const issueLeaseIssue = await makeClosedIssue();
    const issueLeaseRun = await makeRun({
      issueId: issueLeaseIssue.id,
      nativeIssueId: issueLeaseIssue.id,
    });
    await finalizeRun(issueLeaseRun.id, issueLeaseIssue.id);
    await db
      .insert(environmentLeases)
      .values({ companyId: company!.id, issueId: issueLeaseIssue.id, status: "released" });

    const normSessionLeaseIssue = await makeClosedIssue();
    const normSessionId = randomUUID();
    const normSessionRun = await makeRun({
      issueId: normSessionLeaseIssue.id,
      nativeIssueId: normSessionLeaseIssue.id,
      nativeSessionId: normSessionId,
    });
    await finalizeRun(normSessionRun.id, normSessionLeaseIssue.id);
    await db.insert(environmentLeases).values({
      companyId: company!.id,
      status: "pending_cleanup",
      metadata: { nativeHarnessBackup: { normalizedSessionId: normSessionId } },
    });

    const idLeaseIssue = await makeClosedIssue();
    const idLeaseRun = await makeRun({ issueId: idLeaseIssue.id, nativeIssueId: idLeaseIssue.id });
    await finalizeRun(idLeaseRun.id, idLeaseIssue.id);
    const [idLease] = await db
      .insert(environmentLeases)
      .values({ companyId: company!.id, status: "active" })
      .returning();

    const resumableByRunIssue = await makeClosedIssue();
    const resumableByRun = await makeRun({
      issueId: resumableByRunIssue.id,
      nativeIssueId: resumableByRunIssue.id,
    });
    await finalizeRun(resumableByRun.id, resumableByRunIssue.id);
    await db.insert(agentTaskSessions).values({
      companyId: company!.id,
      agentId: agent!.id,
      adapterType: "codex",
      taskKey: `resumable-run-${resumableByRun.id}`,
      lastRunId: resumableByRun.id,
    });

    const resumableBySessionIssue = await makeClosedIssue();
    const resumableSessionId = randomUUID();
    const resumableBySessionRun = await makeRun({
      issueId: resumableBySessionIssue.id,
      nativeIssueId: resumableBySessionIssue.id,
      nativeSessionId: resumableSessionId,
    });
    await finalizeRun(resumableBySessionRun.id, resumableBySessionIssue.id);
    await db.insert(agentTaskSessions).values({
      companyId: company!.id,
      agentId: agent!.id,
      adapterType: "codex",
      taskKey: `resumable-session-${resumableSessionId}`,
      sessionParamsJson: { sessionId: resumableSessionId },
    });

    const batch = [
      {
        key: "missing",
        scopeDigest: null,
        identity: { runId: randomUUID(), normalizedSessionId: randomUUID(), environmentLeaseId: null },
      },
      {
        key: "eligible",
        scopeDigest: null,
        identity: { runId: eligibleRun.id, normalizedSessionId: eligibleSessionId, environmentLeaseId: null },
      },
      {
        key: "live",
        scopeDigest: null,
        identity: { runId: liveRun.id, normalizedSessionId: liveRun.nativeSessionId!, environmentLeaseId: null },
      },
      {
        key: "incomplete",
        scopeDigest: null,
        identity: {
          runId: incompleteRun.id,
          normalizedSessionId: incompleteRun.nativeSessionId!,
          environmentLeaseId: null,
        },
      },
      {
        key: "recent-run",
        scopeDigest: null,
        identity: {
          runId: recentRun.id,
          normalizedSessionId: recentRun.nativeSessionId!,
          environmentLeaseId: null,
        },
      },
      {
        key: "issue-unknown",
        scopeDigest: null,
        identity: {
          runId: noIssueRun.id,
          normalizedSessionId: noIssueRun.nativeSessionId!,
          environmentLeaseId: null,
        },
      },
      {
        key: "issue-open",
        scopeDigest: null,
        identity: {
          runId: openIssueRun.id,
          normalizedSessionId: openIssueRun.nativeSessionId!,
          environmentLeaseId: null,
        },
      },
      {
        key: "issue-executing",
        scopeDigest: null,
        identity: {
          runId: executingRun.id,
          normalizedSessionId: executingRun.nativeSessionId!,
          environmentLeaseId: null,
        },
      },
      {
        key: "recently-closed",
        scopeDigest: null,
        identity: {
          runId: recentlyClosedRun.id,
          normalizedSessionId: recentlyClosedRun.nativeSessionId!,
          environmentLeaseId: null,
        },
      },
      {
        key: "unfinalized",
        scopeDigest: null,
        identity: {
          runId: unfinalizedRun.id,
          normalizedSessionId: unfinalizedRun.nativeSessionId!,
          environmentLeaseId: null,
        },
      },
      {
        key: "pending-finalization",
        scopeDigest: null,
        identity: {
          runId: pendingFinRun.id,
          normalizedSessionId: pendingFinRun.nativeSessionId!,
          environmentLeaseId: null,
        },
      },
      {
        key: "lease-run",
        scopeDigest: null,
        identity: {
          runId: runLeaseRun.id,
          normalizedSessionId: runLeaseRun.nativeSessionId!,
          environmentLeaseId: null,
        },
      },
      {
        key: "lease-scope",
        scopeDigest,
        identity: {
          runId: scopeLeaseRun.id,
          normalizedSessionId: scopeLeaseRun.nativeSessionId!,
          environmentLeaseId: null,
        },
      },
      {
        key: "lease-issue",
        scopeDigest: null,
        identity: {
          runId: issueLeaseRun.id,
          normalizedSessionId: issueLeaseRun.nativeSessionId!,
          environmentLeaseId: null,
        },
      },
      {
        key: "lease-normalized-session",
        scopeDigest: null,
        identity: {
          runId: normSessionRun.id,
          normalizedSessionId: normSessionId,
          environmentLeaseId: null,
        },
      },
      {
        key: "lease-id",
        scopeDigest: null,
        identity: {
          runId: idLeaseRun.id,
          normalizedSessionId: idLeaseRun.nativeSessionId!,
          environmentLeaseId: idLease!.id,
        },
      },
      {
        key: "resumable-run",
        scopeDigest: null,
        identity: {
          runId: resumableByRun.id,
          normalizedSessionId: resumableByRun.nativeSessionId!,
          environmentLeaseId: null,
        },
      },
      {
        key: "resumable-session",
        scopeDigest: null,
        identity: {
          runId: resumableBySessionRun.id,
          normalizedSessionId: resumableSessionId,
          environmentLeaseId: null,
        },
      },
    ];

    const checkpointResults = await assessSessionRetention(db, batch, {
      closedBefore,
      checkpoint: true,
    });

    expect(checkpointResults.get("missing")).toEqual({
      reason: "run_missing",
      companyId: null,
      agentId: null,
      runIds: [],
      issueIds: [],
      ownerIssueId: null,
      leaseIds: [],
      closedAt: null,
      resumable: false,
    });
    expect(checkpointResults.get("eligible")).toMatchObject({
      reason: null,
      companyId: company!.id,
      agentId: agent!.id,
      runIds: [eligibleRun.id],
      issueIds: [eligibleIssue.id],
      ownerIssueId: eligibleIssue.id,
      leaseIds: [],
      resumable: false,
    });
    expect(checkpointResults.get("eligible")?.closedAt).toBe(oldDate.getTime());
    expect(checkpointResults.get("live")?.reason).toBe("live_run");
    expect(checkpointResults.get("incomplete")?.reason).toBe("native_recovery_incomplete");
    expect(checkpointResults.get("recent-run")?.reason).toBe("recent_run");
    expect(checkpointResults.get("issue-unknown")?.reason).toBe("issue_unknown");
    expect(checkpointResults.get("issue-open")?.reason).toBe("issue_open");
    expect(checkpointResults.get("issue-executing")?.reason).toBe("live_run");
    expect(checkpointResults.get("recently-closed")?.reason).toBe("recently_closed");
    expect(checkpointResults.get("unfinalized")?.reason).toBe("pending_finalization");
    expect(checkpointResults.get("pending-finalization")?.reason).toBe("pending_finalization");
    expect(checkpointResults.get("lease-run")).toMatchObject({
      reason: "live_lease",
      leaseIds: [runLease!.id],
    });
    expect(checkpointResults.get("lease-scope")).toMatchObject({
      reason: "live_lease",
      leaseIds: [scopeLease!.id],
    });
    expect(checkpointResults.get("lease-issue")?.reason).toBe("live_lease");
    expect(checkpointResults.get("lease-normalized-session")?.reason).toBe("live_lease");
    expect(checkpointResults.get("lease-id")).toMatchObject({
      reason: "live_lease",
      leaseIds: [idLease!.id],
    });
    expect(checkpointResults.get("resumable-run")).toMatchObject({
      reason: null,
      resumable: true,
    });
    expect(checkpointResults.get("resumable-session")).toMatchObject({
      reason: null,
      resumable: true,
    });

    const reconcileResults = await assessSessionRetention(db, batch, {
      closedBefore: "infinity",
      checkpoint: false,
    });

    expect(reconcileResults.get("recent-run")?.reason).toBeNull();
    expect(reconcileResults.get("issue-executing")?.reason).toBeNull();
    expect(reconcileResults.get("unfinalized")?.reason).toBeNull();
    expect(reconcileResults.get("lease-issue")?.reason).toBeNull();
    expect(reconcileResults.get("lease-normalized-session")?.reason).toBeNull();
    expect(reconcileResults.get("lease-run")?.reason).toBe("live_lease");
    expect(reconcileResults.get("lease-scope")?.reason).toBe("live_lease");
    expect(reconcileResults.get("lease-id")?.reason).toBe("live_lease");
  });
});
