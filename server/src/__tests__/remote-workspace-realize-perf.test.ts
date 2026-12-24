import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  PAPERCLIP_RUNNER_IDLE_TIMEOUT_DEFAULT_MS,
  resolveDefaultPaperclipRunnerIdleTimeoutMs,
  resolvePaperclipRunnerIdleTimeoutMs,
} from "@paperclipai/adapter-utils";
import {
  agents,
  companies,
  createDb,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import type { EnvironmentLease } from "@paperclipai/shared";
import { prepareRemoteWorkspace } from "../services/remote-workspaces.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describe("default warm runner idle timeout", () => {
  it("defaults to 30 minutes (1_800_000 ms)", () => {
    expect(PAPERCLIP_RUNNER_IDLE_TIMEOUT_DEFAULT_MS).toBe(1_800_000);
    expect(resolveDefaultPaperclipRunnerIdleTimeoutMs({})).toBe(1_800_000);
    expect(resolvePaperclipRunnerIdleTimeoutMs(undefined)).toBe(1_800_000);
  });
});

describeEmbeddedPostgres("remote workspace realization commit query budget and lease metadata folding", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("remote-ws-realize-perf");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(environmentLeases);
    await db.delete(heartbeatRuns);
    await db.delete(executionWorkspaces);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(environments);
    await db.delete(companies);
  });

  afterAll(async () => {
    await stopDb?.();
  });

  async function seedReusedRemoteWorkspace() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const environmentId = randomUUID();
    const runId = randomUUID();
    const workspaceId = randomUUID();
    const leaseId = randomUUID();
    const providerLeaseId = `sbx-${randomUUID().slice(0, 8)}`;
    const remoteCwd = `/workspace/.paperclip-workspaces/${workspaceId}-1`;

    await db.insert(companies).values({
      id: companyId,
      name: "Remote Realize Co",
      issuePrefix: `RR${randomUUID().slice(0, 4).toUpperCase()}`,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: `Sandbox Env ${environmentId.slice(0, 8)}`,
      driver: "sandbox",
      status: "active",
      config: { provider: "daytona", reuseLease: true, runnerLifecycleMode: "warm" },
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Sandbox Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Remote Realize Issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      issueId,
      nativeIssueId: issueId,
      invocationSource: "assignment",
      status: "running",
      contextSnapshot: { issueId },
    });
    const [workspace] = await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      name: "Remote Workspace",
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      cwd: remoteCwd,
      providerType: "remote_sandbox",
      providerRef: remoteCwd,
      status: "active",
      sourceIssueId: issueId,
      metadata: {
        remoteWorkspace: {
          schema: "paperclip.remote-workspace.v1",
          epoch: 1,
          writerRunId: runId,
          dirty: false,
          snapshotId: randomUUID(),
          source: { kind: "empty", repositories: [] },
          location: {
            environmentId,
            leaseId,
            providerLeaseId,
            remoteCwd,
          },
        },
      },
    }).returning();
    const [lease] = await db.insert(environmentLeases).values({
      id: leaseId,
      companyId,
      environmentId,
      executionWorkspaceId: workspaceId,
      issueId,
      heartbeatRunId: runId,
      leasePolicy: "reuse_by_environment",
      status: "active",
      provider: "daytona",
      providerLeaseId,
      metadata: { remoteCwd },
    }).returning();

    const target = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "daytona",
      environmentId,
      leaseId,
      remoteCwd,
      runner: {
        exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        syncIn: async () => ({}),
        syncOut: async () => ({}),
      },
    } as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["target"];

    return {
      companyId,
      issueId,
      environmentId,
      runId,
      workspaceId,
      leaseId,
      providerLeaseId,
      remoteCwd,
      workspace: workspace!,
      lease: lease! as unknown as EnvironmentLease,
      target,
    };
  }

  it("folds buildLeaseMetadata into workspace.remote.commit and eliminates redundant heartbeat_runs and parent lock queries", async () => {
    const seeded = await seedReusedRemoteWorkspace();
    const commitQueries: string[] = [];

    const origTx = db.transaction.bind(db);
    const instrumentedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (callback: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>) =>
            origTx(async (tx) => {
              const origSelect = tx.select.bind(tx);
              const origUpdate = tx.update.bind(tx);
              const origExecute = tx.execute.bind(tx);
              const wrappedTx = new Proxy(tx, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp === "select") {
                    return (...args: Parameters<typeof origSelect>) => {
                      const builder = origSelect(...args);
                      const origFrom = builder.from.bind(builder);
                      builder.from = ((table: unknown) => {
                        const tableName = (table as Record<symbol, unknown>)?.[Symbol.for("drizzle:Name")] ?? "unknown";
                        commitQueries.push(`select:${String(tableName)}`);
                        return origFrom(table as never);
                      }) as typeof builder.from;
                      return builder;
                    };
                  }
                  if (txProp === "update") {
                    return (table: unknown) => {
                      const tableName = (table as Record<symbol, unknown>)?.[Symbol.for("drizzle:Name")] ?? "unknown";
                      commitQueries.push(`update:${String(tableName)}`);
                      return origUpdate(table as never);
                    };
                  }
                  if (txProp === "execute") {
                    return (query: unknown) => {
                      commitQueries.push("execute");
                      return origExecute(query as never);
                    };
                  }
                  return Reflect.get(txTarget, txProp, txReceiver);
                },
              });
              return callback(wrappedTx);
            });
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const realizationMarker = {
      version: 1,
      mode: "in_place",
      authoritativeRoot: seeded.remoteCwd,
      provider: "daytona",
      environmentId: seeded.environmentId,
      leaseId: seeded.leaseId,
      providerLeaseId: seeded.providerLeaseId,
    };

    const prepared = await prepareRemoteWorkspace({
      db: instrumentedDb,
      workspace: seeded.workspace,
      runId: seeded.runId,
      issueId: seeded.issueId,
      lease: seeded.lease,
      target: seeded.target,
      buildLeaseMetadata: () => ({ workspaceRealization: realizationMarker }),
    });

    expect(prepared.remoteRoot).toBe(seeded.remoteCwd);
    expect(prepared.lease.metadata?.workspaceRealization).toEqual(realizationMarker);

    const [storedLease] = await db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.id, seeded.leaseId));
    expect(storedLease?.metadata?.workspaceRealization).toEqual(realizationMarker);
    expect(storedLease?.metadata?.remoteWorkspaceId).toBe(seeded.workspaceId);

    const [storedRun] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, seeded.runId));
    expect(storedRun?.runnerProfileJson?.remoteWorkspace).toMatchObject({
      workspaceId: seeded.workspaceId,
      leaseId: seeded.leaseId,
      state: "prepared",
    });

    // Exactly 1 heartbeat_runs SELECT (no unlocked pre-SELECT, no duplicate SELECT in persistRunReference),
    // and 0 separate companies/issues SELECTs (combined into 1 execute INNER JOIN FOR KEY SHARE / FOR UPDATE).
    expect(commitQueries.filter((q) => q === "select:heartbeat_runs")).toHaveLength(1);
    expect(commitQueries.filter((q) => q === "select:companies")).toHaveLength(0);
    expect(commitQueries.filter((q) => q === "select:issues")).toHaveLength(0);
    expect(commitQueries.filter((q) => q === "update:environment_leases")).toHaveLength(1);
    expect(commitQueries.filter((q) => q === "update:execution_workspaces")).toHaveLength(1);
    expect(commitQueries.filter((q) => q === "update:heartbeat_runs")).toHaveLength(1);
  });

  it("fails closed when expected issueId does not match the run binding", async () => {
    const seeded = await seedReusedRemoteWorkspace();
    const otherIssueId = randomUUID();
    await db.insert(issues).values({
      id: otherIssueId,
      companyId: seeded.companyId,
      title: "Other Issue",
      status: "in_progress",
      priority: "medium",
    });

    await expect(
      prepareRemoteWorkspace({
        db,
        workspace: seeded.workspace,
        runId: seeded.runId,
        issueId: otherIssueId,
        lease: seeded.lease,
        target: seeded.target,
      }),
    ).rejects.toThrow("remote_workspace_run_binding_changed");
  });
});
