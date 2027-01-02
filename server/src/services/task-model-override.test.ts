import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { agents, companies, createDb, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { issueService } from "./issues.js";
import {
  assertIssueEffortOverrideSupported,
  resolveTaskAssigneeAdapterOverrides,
  summarizeAgentModelRuntime,
} from "./task-model-override.js";

describe("summarizeAgentModelRuntime", () => {
  it("extracts non-sensitive harness, model, and effort without leaking env or credentials", () => {
    const summary = summarizeAgentModelRuntime({
      adapterType: "paperclip_runner",
      adapterConfig: {
        provider: "codex",
        model: "gpt-6.1-sol",
        modelReasoningEffort: "medium",
        env: { OPENAI_API_KEY: "secret" },
        homeMode: "isolated",
      },
    });
    expect(summary).toEqual({
      harness: "codex_local",
      model: "gpt-6.1-sol",
      reasoningEffort: "medium",
    });
  });
});

describe("resolveTaskAssigneeAdapterOverrides", () => {
  it("resolves modelTier=frontier for a Codex runner agent to gpt-6-astra + highest supported effort", async () => {
    const listModels = vi.fn(async () => [
      { id: "gpt-6-luna", label: "GPT-6 Luna" },
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { id: "gpt-6-astra", label: "GPT-6 Astra" },
    ]);
    const resolved = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "codex", model: "gpt-6.1-sol", modelReasoningEffort: "medium" },
      },
      { modelTier: "frontier" },
      { listModels },
    );
    expect(listModels).toHaveBeenCalledWith("codex_local");
    expect(resolved?.assigneeAdapterOverrides.adapterConfig?.model).toBe("gpt-6-astra");
    expect(resolved?.assigneeAdapterOverrides.adapterConfig?.modelReasoningEffort).toBeTruthy();
    expect(resolved?.applied.model).toBe("gpt-6-astra");
    expect(resolved?.applied.modelTier).toBe("frontier");
  });

  it("resolves modelTier=frontier for a Claude local agent using the `effort` config key", async () => {
    const listModels = vi.fn(async () => [
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "claude-fable-4-7", label: "Claude Fable 4.7" },
    ]);
    const resolved = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "claude_local",
        adapterConfig: { model: "claude-sonnet-4-6", effort: "medium" },
      },
      { modelTier: "frontier" },
      { listModels },
    );
    expect(listModels).toHaveBeenCalledWith("claude_local");
    expect(resolved?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "claude-fable-4-7",
        effort: expect.any(String),
      },
    });
  });

  it("applies explicit model + reasoningEffort without calling model catalog discovery", async () => {
    const listModels = vi.fn(async () => []);
    const resolved = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "grok_local",
        adapterConfig: { model: "grok-4.6-fast" },
      },
      { model: "grok-4.7", reasoningEffort: "xhigh" },
      { listModels },
    );
    expect(listModels).not.toHaveBeenCalled();
    expect(resolved).toEqual({
      assigneeAdapterOverrides: {
        adapterConfig: {
          model: "grok-4.7",
          reasoningEffort: "xhigh",
        },
      },
      applied: {
        model: "grok-4.7",
        modelTier: null,
        reasoningEffort: "xhigh",
      },
    });
  });

  it("encodes reasoningEffort into Antigravity Gemini model IDs", async () => {
    const resolved = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-4-carbon-medium" },
      },
      { reasoningEffort: "high" },
    );
    expect(resolved?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "gemini-4-carbon-high",
      },
    });
    expect(resolved?.applied.reasoningEffort).toBe("high");
  });

  it("clamps Antigravity reasoningEffort to supported catalog variants and uses catalog spelling", async () => {
    const carbonMax = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-4-carbon-medium" },
      },
      { reasoningEffort: "max" },
    );
    expect(carbonMax?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "gemini-4-carbon-high",
      },
    });
    expect(carbonMax?.applied.reasoningEffort).toBe("high");

    const neonXhigh = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-4-neon-medium" },
      },
      { reasoningEffort: "xhigh" },
    );
    expect(neonXhigh?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "gemini-4-neon-xhigh",
      },
    });
    expect(neonXhigh?.applied.reasoningEffort).toBe("xhigh");

    const proMedium = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-3.1-pro-low" },
      },
      { reasoningEffort: "medium" },
    );
    expect(proMedium?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "gemini-3.1-pro-low",
      },
    });
    expect(proMedium?.applied.reasoningEffort).toBe("low");
  });

  it("resolves modelTier=frontier for Antigravity using the shipped generated catalog", async () => {
    const resolved = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-4-neon-medium" },
      },
      { modelTier: "frontier" },
    );
    expect(resolved?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "gemini-4-carbon-high",
      },
    });
    expect(resolved?.applied.model).toBe("gemini-4-carbon-high");
  });

  it("routes ACPX Codex agents to codex_local catalog instead of claude_local", async () => {
    const listModels = vi.fn(async () => [
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { id: "gpt-6-astra", label: "GPT-6 Astra" },
    ]);
    const resolved = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "codex", model: "gpt-6.1-sol" },
      },
      { modelTier: "frontier" },
      { listModels },
    );
    expect(listModels).toHaveBeenCalledWith("codex_local");
    expect(resolved?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "gpt-6-astra",
      },
    });
  });

  it("maps Runner Pi effort overrides onto piThinkingLevel with Pi-supported levels", async () => {
    const listModels = vi.fn(async () => [
      { id: "openrouter/anthropic/claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "openrouter/anthropic/claude-fable-4-7", label: "Claude Fable 4.7" },
    ]);
    const frontier = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "pi", model: "openrouter/anthropic/claude-sonnet-4-6", piThinkingLevel: "low" },
      },
      { modelTier: "frontier" },
      { listModels },
    );
    expect(frontier?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "openrouter/anthropic/claude-fable-4-7",
        piThinkingLevel: "max",
      },
    });

    const clamped = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "pi", model: "openrouter/anthropic/claude-sonnet-4-6", piThinkingLevel: "low" },
      },
      { reasoningEffort: "medium" },
    );
    expect(clamped?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        piThinkingLevel: "low",
      },
    });
  });

  it("omits unsupported variant effort on Runner OpenCode while preserving model overrides", async () => {
    const resolved = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "opencode", model: "openrouter/qwen/qwen3-coder-next" },
      },
      { model: "openrouter/anthropic/claude-fable-4-7", reasoningEffort: "high" },
    );
    expect(resolved?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "openrouter/anthropic/claude-fable-4-7",
      },
    });
    expect(resolved?.applied.reasoningEffort).toBeNull();
  });

  it("supports Antigravity Google account legacy IDs and -effort suffixes", async () => {
    const proAgentLow = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: {
          provider: "acpx",
          acpxAgent: "antigravity",
          model: "gemini-pro-agent",
          managedAiConnection: { method: "subscription" },
        },
      },
      { reasoningEffort: "low" },
    );
    expect(proAgentLow?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "gemini-3.1-pro-low",
      },
    });
    expect(proAgentLow?.applied.reasoningEffort).toBe("low");

    const proLowHigh = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: {
          provider: "acpx",
          acpxAgent: "antigravity",
          model: "gemini-3.1-pro-low",
        },
        runtimeConfig: {
          aiConnection: { provider: "google", method: "subscription", mode: "delegated" },
        },
      },
      { reasoningEffort: "high" },
    );
    expect(proLowHigh?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "gemini-pro-agent",
      },
    });
    expect(proLowHigh?.applied.reasoningEffort).toBe("high");

    const flashLegacyMax = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: {
          provider: "acpx",
          acpxAgent: "antigravity",
          model: "gemini-3.5-flash-low",
        },
        runtimeConfig: {
          aiConnection: { provider: "google", method: "subscription", mode: "delegated" },
        },
      },
      { reasoningEffort: "max" },
    );
    expect(flashLegacyMax?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "gemini-3-flash-agent",
      },
    });
    expect(flashLegacyMax?.applied.reasoningEffort).toBe("high");

    const effortSuffix = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: {
          provider: "acpx",
          acpxAgent: "antigravity",
          model: "gemini-4-neon-medium-effort",
          managedAiConnection: { method: "subscription" },
        },
      },
      { reasoningEffort: "xhigh" },
    );
    expect(effortSuffix?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "gemini-4-neon-xhigh-effort",
      },
    });
    expect(effortSuffix?.applied.reasoningEffort).toBe("xhigh");

    const accountFallbackWithoutConnection = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: {
          provider: "acpx",
          acpxAgent: "antigravity",
          model: "gemini-4-carbon-medium-effort",
        },
      },
      { reasoningEffort: "max" },
    );
    expect(accountFallbackWithoutConnection?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "gemini-4-carbon-high-effort",
      },
    });
    expect(accountFallbackWithoutConnection?.applied.reasoningEffort).toBe("high");
    const responsibleUserAccountId = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: {
          provider: "acpx",
          acpxAgent: "antigravity",
          model: "gemini-pro-agent",
        },
        runtimeConfig: {
          aiConnection: { provider: "google", method: "api_key", mode: "responsible_user" },
        },
      },
      { reasoningEffort: "low" },
    );
    expect(responsibleUserAccountId?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "gemini-3.1-pro-low",
      },
    });
    expect(responsibleUserAccountId?.applied.reasoningEffort).toBe("low");
  });

  it("omits unsupported reasoningEffort for Claude models that support no effort levels", async () => {
    const haikuEffortOnly = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "claude", model: "claude-haiku-4-5" },
      },
      { reasoningEffort: "ultra" },
    );
    expect(haikuEffortOnly).toBeNull();

    const haikuExplicitModel = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-4-6" },
      },
      { model: "claude-haiku-4-5", reasoningEffort: "ultra" },
    );
    expect(haikuExplicitModel?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "claude-haiku-4-5",
      },
    });
    expect(haikuExplicitModel?.applied.reasoningEffort).toBeNull();
  });

  it("routes Cursor Cloud agents to the cursor catalog instead of codex_local", async () => {
    const listModels = vi.fn(async () => [
      { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
      { id: "claude-fable-5-1", label: "Claude Fable 5.1" },
      { id: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
    ]);
    const runnerCursorCloud = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "cursor_cloud", model: "claude-sonnet-5" },
      },
      { modelTier: "frontier" },
      { listModels },
    );
    expect(listModels).toHaveBeenCalledWith("cursor");
    expect(runnerCursorCloud?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "claude-fable-5-1",
      },
    });
    expect(runnerCursorCloud?.applied.model).toBe("claude-fable-5-1");

    const directCursorCloud = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "cursor_cloud",
        adapterConfig: { model: "claude-sonnet-5" },
      },
      { modelTier: "frontier" },
      { listModels },
    );
    expect(directCursorCloud?.assigneeAdapterOverrides.adapterConfig.model).toBe("claude-fable-5-1");
  });

  it("returns null when no override or modelTier=default is requested", async () => {
    expect(await resolveTaskAssigneeAdapterOverrides(null, {})).toBeNull();
    expect(await resolveTaskAssigneeAdapterOverrides(null, { modelTier: "default" })).toBeNull();
  });
});

describe("assertIssueEffortOverrideSupported", () => {
  it("refuses an effort value the assignee model does not support", () => {
    expect(() => assertIssueEffortOverrideSupported(
      { adapterType: "claude_local", adapterConfig: { model: "claude-haiku-4-5" } },
      { adapterConfig: { effort: "high" } },
    )).toThrowError(expect.objectContaining({ status: 422 }));
  });

  it("refuses an effort key the assignee harness does not read", () => {
    expect(() => assertIssueEffortOverrideSupported(
      { adapterType: "codex_local", adapterConfig: { model: "gpt-6-luna", modelReasoningEffort: "medium" } },
      { adapterConfig: { effort: "low" } },
    )).toThrowError(expect.objectContaining({ status: 422 }));
  });

  it("accepts the canonical key with a supported value for the override model", () => {
    expect(() => assertIssueEffortOverrideSupported(
      { adapterType: "claude_local", adapterConfig: { model: "claude-haiku-4-5" } },
      { adapterConfig: { model: "claude-sonnet-4-6", effort: "max" } },
    )).not.toThrow();
  });

  it("does not check adapters that publish no effort list", () => {
    expect(() => assertIssueEffortOverrideSupported(
      { adapterType: "process", adapterConfig: {} },
      { adapterConfig: { effort: "high" } },
    )).not.toThrow();
  });

  it("accepts Runner effort aliases the task projection reads", () => {
    for (const key of ["effort", "reasoningEffort", "modelReasoningEffort"]) {
      expect(() => assertIssueEffortOverrideSupported(
        { adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-4-6" } },
        { adapterConfig: { [key]: "high" } },
      )).not.toThrow();
    }
  });

  it("ignores a task provider field Runner does not honor", () => {
    expect(() => assertIssueEffortOverrideSupported(
      { adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "claude", model: "claude-haiku-4-5" } },
      { adapterConfig: { provider: "opencode", effort: "high" } },
    )).toThrowError(expect.objectContaining({ status: 422 }));
  });

  it("checks Grok Runner effort against the grok-4.7 runtime model", () => {
    for (const adapterConfig of [
      { provider: "acpx", acpxAgent: "grok" },
      { provider: "acpx", acpxAgent: "grok", model: "grok-build" },
    ]) {
      expect(() => assertIssueEffortOverrideSupported(
        { adapterType: "paperclip_runner", adapterConfig },
        { adapterConfig: { reasoningEffort: "xhigh" } },
      )).not.toThrow();
    }
  });

  it("checks Claude effort against ANTHROPIC_MODEL when no model is set", () => {
    expect(() => assertIssueEffortOverrideSupported(
      { adapterType: "claude_local", adapterConfig: { env: { ANTHROPIC_MODEL: "claude-haiku-4-5" } } },
      { adapterConfig: { effort: "high" } },
    )).toThrowError(expect.objectContaining({ status: 422 }));
  });

  it("refuses a padded effort value the harness would reject unchanged", () => {
    expect(() => assertIssueEffortOverrideSupported(
      { adapterType: "codex_local", adapterConfig: { model: "gpt-6.1-sol" } },
      { adapterConfig: { modelReasoningEffort: " high " } },
    )).toThrowError(expect.objectContaining({ status: 422 }));
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("issue effort override writes", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const unsupported = { adapterConfig: { effort: "high" } };

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-effort-override-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Effort override", issuePrefix: "EO" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Haiku agent",
      adapterType: "claude_local", adapterConfig: { model: "claude-haiku-4-5" }, status: "idle" });
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); });

  it("refuses a create whose effort the assignee model does not support", async () => {
    await expect(issueService(db).create(companyId, {
      title: "Unsupported effort", assigneeAgentId: agentId, assigneeAdapterOverrides: unsupported,
    })).rejects.toMatchObject({ status: 422 });
  });

  it("refuses an update that sets an unsupported effort", async () => {
    const issue = await issueService(db).create(companyId, { title: "Plain task", assigneeAgentId: agentId });
    await expect(issueService(db).update(issue.id, { assigneeAdapterOverrides: unsupported }))
      .rejects.toMatchObject({ status: 422 });
  });

  it("keeps unrelated updates working when a stored override is unsupported", async () => {
    const [issue] = await db.insert(issues).values({ companyId, title: "Stored override",
      assigneeAgentId: agentId, assigneeAdapterOverrides: unsupported }).returning();
    const updated = await issueService(db).update(issue!.id, { title: "Renamed task" });
    expect(updated?.title).toBe("Renamed task");
  });

  it("does not save an unchecked effort when an assignee appears concurrently", async () => {
    const [issue] = await db.insert(issues).values({ companyId, title: "Unassigned task" }).returning();
    let releaseLock!: () => void;
    let signalLockHeld!: () => void;
    const lockHeld = new Promise<void>((resolve) => { signalLockHeld = resolve; });
    const release = new Promise<void>((resolve) => { releaseLock = resolve; });
    const assigning = db.transaction(async (tx) => {
      await tx.select().from(issues).where(eq(issues.id, issue!.id)).for("update");
      await tx.update(issues).set({ assigneeAgentId: agentId }).where(eq(issues.id, issue!.id));
      signalLockHeld();
      await release;
    });
    // Only start the update once the assigning transaction holds the row
    // lock, so its pre-lock read still sees the unassigned issue.
    await lockHeld;
    const updating = issueService(db).update(issue!.id, { assigneeAdapterOverrides: unsupported });
    const rejection = expect(updating).rejects.toMatchObject({ status: 409 });
    // Wait until the update is actually blocked on the row lock instead of
    // guessing with a sleep: poll pg_stat_activity for a lock waiter.
    const deadline = Date.now() + 10_000;
    for (;;) {
      const rows = await db.execute(sql`
        select count(*)::int as waiters from pg_stat_activity
        where wait_event_type = 'Lock' and pid <> pg_backend_pid()
      `);
      const waiters = Number(Array.from(rows as unknown as Iterable<{ waiters: number }>)[0]?.waiters ?? 0);
      if (waiters > 0) break;
      if (Date.now() > deadline) throw new Error("update never blocked on the issue row lock");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    releaseLock();
    await assigning;
    await rejection;
    const [after] = await db.select().from(issues).where(eq(issues.id, issue!.id));
    expect(after?.assigneeAdapterOverrides).toBeNull();
  });
});
