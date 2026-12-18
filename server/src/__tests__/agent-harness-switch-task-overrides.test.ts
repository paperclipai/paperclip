import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { activityLog, agentConfigRevisions, agents, agentRuntimeState, agentTaskSessions, companies, createDb, issues, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentService } from "../services/agents.ts";
import { issueService } from "../services/issues.ts";
import { assertAgentInteraction } from "../services/agent-interaction-policy.ts";
import { postgresErrorCode } from "../services/transient-lock-contention.ts";
import { parseIssueAssigneeAdapterOverridesForHarness } from "../services/execution-workspace-policy.ts";
import { CLAUDE_CODE_VERSION_FAILURE, claudeCodeRetryBlocks } from "../services/claude-code-version-failure.ts";

const checkedClaudeConfigs = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("@paperclipai/adapter-claude-local/server", async (importOriginal) => ({
  ...await importOriginal<typeof import("@paperclipai/adapter-claude-local/server")>(),
  resolveClaudeExecutionEngine: () => ({ engine: "acp" }),
  buildClaudeAcpConfig: (config: Record<string, unknown>) => config,
  createLocalClaudeAcpVersionCheck: () => async (config: Record<string, unknown>) => {
    checkedClaudeConfigs.push(config);
    return null;
  },
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres harness switch tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("task overrides across an agent harness switch", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-harness-switch-overrides-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    checkedClaudeConfigs.length = 0;
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(agentConfigRevisions);
    await db.delete(agentTaskSessions);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Harness switch", issuePrefix: `H${companyId.slice(0, 6).toUpperCase()}` });
    const config = { model: "claude-sonnet-4-6", cwd: "/tmp/harness-switch" };
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Switcher", role: "engineer", adapterType: "claude_local", adapterConfig: config },
      { id: otherAgentId, companyId, name: "Bystander", role: "engineer", adapterType: "claude_local", adapterConfig: config },
    ]);
    const claudeChoice = { adapterConfig: { model: "claude-opus-4-5", effort: "high" } };
    const rows = {
      open: { assigneeAgentId: agentId, status: "todo", assigneeAdapterOverrides: claudeChoice },
      done: { assigneeAgentId: agentId, status: "done", assigneeAdapterOverrides: { ...claudeChoice, useProjectWorkspace: false } },
      alreadyRecorded: { assigneeAgentId: agentId, status: "todo", assigneeAdapterOverrides: { ...claudeChoice, harnessType: "grok_local" } },
      noOverrides: { assigneeAgentId: agentId, status: "todo", assigneeAdapterOverrides: null },
      otherAgent: { assigneeAgentId: otherAgentId, status: "todo", assigneeAdapterOverrides: claudeChoice },
    } as const;
    const ids: Record<keyof typeof rows, string> = { open: "", done: "", alreadyRecorded: "", noOverrides: "", otherAgent: "" };
    let issueNumber = 1;
    for (const [key, row] of Object.entries(rows) as [keyof typeof rows, (typeof rows)[keyof typeof rows]][]) {
      ids[key] = randomUUID();
      await db.insert(issues).values({ id: ids[key], companyId, title: key, issueNumber: issueNumber++, ...row });
    }
    return { companyId, agentId, otherAgentId, ids, claudeChoice, config };
  }

  async function overridesOf(issueId: string) {
    const [row] = await db.select({ overrides: issues.assigneeAdapterOverrides, updatedAt: issues.updatedAt }).from(issues).where(eq(issues.id, issueId));
    return row;
  }

  it("records the previous harness on the agent's task overrides and keeps every stored value", async () => {
    const f = await seed();
    const before = await overridesOf(f.ids.open);
    await agentService(db).update(f.agentId, { adapterType: "codex_local", adapterConfig: { ...f.config, model: "gpt-6.1-sol" } });

    expect((await overridesOf(f.ids.open))).toEqual({ overrides: { ...f.claudeChoice, harnessType: "claude_local" }, updatedAt: before!.updatedAt });
    expect((await overridesOf(f.ids.done))?.overrides).toEqual({ ...f.claudeChoice, useProjectWorkspace: false, harnessType: "claude_local" });
    expect((await overridesOf(f.ids.alreadyRecorded))?.overrides).toEqual({ ...f.claudeChoice, harnessType: "grok_local" });
    expect((await overridesOf(f.ids.noOverrides))?.overrides).toBeNull();
    expect((await overridesOf(f.ids.otherAgent))?.overrides).toEqual(f.claudeChoice);

    await agentService(db).update(f.agentId, { adapterType: "claude_local", adapterConfig: f.config });
    expect((await overridesOf(f.ids.open))?.overrides).toEqual({ ...f.claudeChoice, harnessType: "claude_local" });
  });

  it("records the harness without logging per-task activity", async () => {
    const f = await seed();
    await agentService(db).update(f.agentId, { adapterType: "codex_local", adapterConfig: { ...f.config, model: "gpt-6.1-sol" } });
    expect((await overridesOf(f.ids.done))?.overrides).toHaveProperty("harnessType", "claude_local");
    const taskActivity = await db.select({ entityId: activityLog.entityId }).from(activityLog)
      .where(and(eq(activityLog.entityType, "issue"), inArray(activityLog.entityId, Object.values(f.ids))));
    expect(taskActivity).toEqual([]);
  });

  it("keeps the stale model unused when a write changes only its effort", async () => {
    const f = await seed();
    await agentService(db).update(f.agentId, { adapterType: "codex_local", adapterConfig: { ...f.config, model: "gpt-6.1-sol" } });
    await issueService(db).update(f.ids.open, { assigneeAdapterOverrides: { adapterConfig: { model: "claude-opus-4-5", effort: "low" } } });
    const stored = (await overridesOf(f.ids.open))?.overrides;
    expect(stored).toEqual({ harnessType: "claude_local", adapterConfig: { model: "claude-opus-4-5", effort: "low" } });
    expect(parseIssueAssigneeAdapterOverridesForHarness(stored, "codex_local").overrides).toBeNull();

    await issueService(db).update(f.ids.open, { assigneeAdapterOverrides: { adapterConfig: { model: "claude-opus-4-5", effort: "low" } } });
    expect((await overridesOf(f.ids.open))?.overrides).toHaveProperty("harnessType", "claude_local");
  });

  it("clears the recorded harness when any write changes the model and keeps it otherwise", async () => {
    const f = await seed();
    await agentService(db).update(f.agentId, { adapterType: "codex_local", adapterConfig: { ...f.config, model: "gpt-6.1-sol" } });
    const tagged = { ...f.claudeChoice, harnessType: "claude_local" };

    await issueService(db).update(f.ids.open, { assigneeAdapterOverrides: { ...tagged, useProjectWorkspace: true } });
    expect((await overridesOf(f.ids.open))?.overrides).toEqual({ ...tagged, useProjectWorkspace: true });

    await issueService(db).update(f.ids.open, { assigneeAdapterOverrides: { adapterConfig: { ...f.claudeChoice.adapterConfig, chrome: true } } });
    expect((await overridesOf(f.ids.open))?.overrides).toEqual({ harnessType: "claude_local", adapterConfig: { ...f.claudeChoice.adapterConfig, chrome: true } });

    await issueService(db).update(f.ids.open, { assigneeAdapterOverrides: { ...tagged, adapterConfig: { model: "gpt-6.1-sol" } } });
    expect((await overridesOf(f.ids.open))?.overrides).toEqual({ adapterConfig: { model: "gpt-6.1-sol" } });

    await issueService(db).update(f.ids.alreadyRecorded, { assigneeAdapterOverrides: { harnessType: "codex_local", adapterConfig: { model: "claude-opus-4-5", effort: "low" } } });
    expect((await overridesOf(f.ids.alreadyRecorded))?.overrides).toEqual({ harnessType: "grok_local", adapterConfig: { model: "claude-opus-4-5", effort: "low" } });

    const created = await issueService(db).create((await db.select({ companyId: agents.companyId }).from(agents).where(eq(agents.id, f.agentId)))[0]!.companyId, {
      title: "New with a copied override", status: "backlog", assigneeAgentId: f.agentId, assigneeAdapterOverrides: tagged,
    });
    expect((await overridesOf(created.id))?.overrides).toEqual(f.claudeChoice);
  });

  it("checks the Claude version against the model the run will use, not one saved for another harness", async () => {
    const f = await seed();
    await agentService(db).update(f.agentId, { adapterType: "codex_local", adapterConfig: { ...f.config, model: "gpt-6.1-sol" } });
    await db.update(issues).set({ assigneeAdapterOverrides: { adapterConfig: { model: "gpt-6.1-sol" } } }).where(eq(issues.id, f.ids.open));
    await agentService(db).update(f.agentId, { adapterType: "claude_local", adapterConfig: f.config });
    const [row] = await db.select({ companyId: issues.companyId }).from(issues).where(eq(issues.id, f.ids.open));
    const run = { status: "failed", errorCode: CLAUDE_CODE_VERSION_FAILURE, error: null, resultJson: { claudeCodeEngine: "acp" },
      agentId: f.agentId, claudeExecutionPolicy: null };

    await claudeCodeRetryBlocks(db, row!.companyId, [{ issueId: f.ids.open, run }]);
    expect(checkedClaudeConfigs.at(-1)?.model).toBe("claude-sonnet-4-6");

    await claudeCodeRetryBlocks(db, row!.companyId, [{ issueId: f.ids.open, run,
      pendingOverrides: { harnessType: "codex_local", adapterConfig: { model: "claude-opus-4-5" } } }]);
    expect(checkedClaudeConfigs.at(-1)?.model).toBe("claude-opus-4-5");
  });

  it("retries a harness switch that deadlocks with an agent's edit of an affected task", async () => {
    const f = await seed();
    let editPid = 0;
    let editHoldsTask!: () => void;
    let releaseEdit!: () => void;
    const taskLocked = new Promise<void>((resolve) => { editHoldsTask = resolve; });
    const editMayContinue = new Promise<void>((resolve) => { releaseEdit = resolve; });
    const edit = db.transaction(async (tx) => {
      await tx.execute(sql`set local deadlock_timeout = '30s'`);
      editPid = Number((await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!.pid);
      await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, f.ids.open)).for("update");
      editHoldsTask();
      await editMayContinue;
      await assertAgentInteraction(tx as unknown as Db, {
        companyId: f.companyId, actorAgentId: f.otherAgentId, operation: "edit", issueId: f.ids.open, lock: true,
      });
    });
    await taskLocked;
    const save = agentService(db).update(f.agentId, { adapterType: "codex_local", adapterConfig: { ...f.config, model: "gpt-6.1-sol" } });
    await vi.waitFor(async () => {
      const blocked = await db.execute<{ count: number }>(
        sql`select count(*)::int as count from pg_stat_activity where ${editPid}::int = any(pg_blocking_pids(pid))`);
      expect(Number(blocked[0]!.count)).toBe(1);
    }, { timeout: 10_000, interval: 10 });
    releaseEdit();

    const [saved, edited] = await Promise.allSettled([save, edit]);
    expect(edited).toMatchObject({ status: "fulfilled" });
    expect(saved.status === "rejected" ? postgresErrorCode(saved.reason) ?? saved.reason : null).toBeNull();
    expect((await overridesOf(f.ids.open))?.overrides).toEqual({ ...f.claudeChoice, harnessType: "claude_local" });
    const [agent] = await db.select({ adapterType: agents.adapterType }).from(agents).where(eq(agents.id, f.agentId));
    expect(agent?.adapterType).toBe("codex_local");
  }, 30_000);

  it("leaves task overrides untouched when only the model changes or the runner keeps the same harness", async () => {
    const f = await seed();
    await agentService(db).update(f.agentId, { adapterConfig: { ...f.config, model: "claude-opus-4-5" } });
    expect((await overridesOf(f.ids.open))?.overrides).toEqual(f.claudeChoice);

    await agentService(db).update(f.agentId, { adapterType: "paperclip_runner", adapterConfig: { ...f.config, provider: "acpx", acpxAgent: "claude" } });
    expect((await overridesOf(f.ids.open))?.overrides).toEqual(f.claudeChoice);
  });
});
