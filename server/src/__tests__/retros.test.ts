import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, companySkills, createDb, heartbeatRuns, issueComments, issues, retros } from "@paperclipai/db";
import { DEFAULT_RETRO_PROMPT } from "@paperclipai/shared";
import { withBuiltInAgentMarker } from "../lib/built-in-agent-metadata.js";
import { agentInstructionRevisionService } from "../services/agent-instruction-revisions.js";
import { retroService } from "../services/retros.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("Retros", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  const actor = { type: "board", source: "local_implicit", userId: "local-board" } as const;

  beforeAll(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "retros-agent-home-")));
    vi.stubEnv("PAPERCLIP_HOME", home);
    database = await startEmbeddedPostgresTestDatabase("paperclip-retros-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  }, 60_000);

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runIds = [randomUUID(), randomUUID()];
    await db.insert(companies).values({ id: companyId, name: "Retros test", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Engineer", role: "engineer", adapterType: "codex_local" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Fix flaking build" });
    await db.insert(heartbeatRuns).values([
      ...runIds.map((id, index) => ({
        id, companyId, agentId, issueId, scopeKind: "issue" as const, status: "failed", exitCode: 1,
        finishedAt: new Date(Date.now() - 60_000), retryOfRunId: index ? runIds[0] : null,
      })),
      { companyId, agentId, status: "timed_out", finishedAt: new Date(Date.now() - 8 * 24 * 60 * 60_000) },
    ]);
    return { companyId, agentId, runIds };
  }

  it("generates from the last week, saves decisions, applies reviewed instruction changes once, and scopes data by company", async () => {
    const { companyId, agentId } = await seed();
    const other = await seed();
    const wakeup = vi.fn();
    const svc = retroService(db, { wakeup });
    const instructions = agentInstructionRevisionService(db);
    const target = { companyId, agentId };
    await instructions.commit({ ...target, entryFile: "AGENTS.md", baseRevisionId: null,
      content: "## Instructions\n\n- Validate the change.\n", source: "board" }, actor);
    expect((await svc.list(companyId, actor)).prompt).toBe(DEFAULT_RETRO_PROMPT);
    await svc.savePrompt(companyId, actor, "Review test failures.");
    expect((await svc.list(companyId, actor)).prompt).toBe("Review test failures.");
    expect((await svc.list(other.companyId, actor)).prompt).toBe(DEFAULT_RETRO_PROMPT);

    const { id } = await svc.start(companyId, actor);
    const index = await svc.list(companyId, actor);
    expect(index.retros).toMatchObject([{ status: "completed", runCount: 2, issueCount: 1 }]);
    expect(wakeup).not.toHaveBeenCalled();
    expect(index.pending).toBe(1);
    await expect(svc.detail(other.companyId, id)).rejects.toThrow("Retro not found");
    const detail = await svc.detail(companyId, id);
    expect(detail.agents).toEqual([{ agentId, name: "Engineer", runs: 2, failures: 2, retries: 1 }]);
    const [proposal] = detail.suggestions;
    expect(proposal).toMatchObject({ kind: "prompt", occurrences: 2, decision: "pending" });
    expect(proposal!.diff).toContain("+");
    await svc.decide(companyId, id, proposal!.id, actor, "rejected");
    expect((await svc.detail(companyId, id)).suggestions[0]?.decision).toBe("rejected");
    await svc.decide(companyId, id, proposal!.id, actor, "pending");
    await svc.decide(companyId, id, proposal!.id, actor, "accepted");
    expect((await svc.list(companyId, actor)).pending).toBe(0);
    await svc.apply(companyId, id, actor, true);
    await svc.apply(companyId, id, actor, true);
    expect((await svc.detail(companyId, id)).batches).toMatchObject([{ status: "completed", issueId: null }]);
    const snapshot = await instructions.readCurrent(target, actor);
    expect(snapshot?.content).toContain("Handle non-zero command exits");
    await expect(svc.decide(companyId, id, proposal!.id, actor, "pending")).rejects.toThrow("change batch");
    await svc.remove(companyId, id, actor);
    expect((await svc.list(companyId, actor)).retros).toEqual([]);
  });

  it("keeps a newer instruction revision and records a failed batch", async () => {
    const { companyId, agentId } = await seed();
    const svc = retroService(db, { wakeup: vi.fn() });
    const { id } = await svc.start(companyId, actor);
    const [proposal] = (await svc.detail(companyId, id)).suggestions;
    const instructions = agentInstructionRevisionService(db);
    await instructions.commit({ companyId, agentId, entryFile: "AGENTS.md", baseRevisionId: null,
      content: "Keep this newer edit.", source: "board" }, actor);
    await svc.decide(companyId, id, proposal!.id, actor, "accepted");
    await svc.apply(companyId, id, actor, true);
    expect((await svc.detail(companyId, id)).batches).toMatchObject([{ status: "failed" }]);
    const current = await instructions.readCurrent({ companyId, agentId }, actor);
    expect(current?.content).toBe("Keep this newer edit.");
  });

  it("processes a reviewer answer and creates one assigned skill implementation task", async () => {
    const { companyId, agentId, runIds } = await seed();
    const skillId = randomUUID();
    await db.insert(companySkills).values({ id: skillId, companyId, key: "build-check", slug: "build-check", name: "Build check", markdown: "# Build check\n" });
    const reviewerId = randomUUID();
    await db.insert(agents).values({
      id: reviewerId, companyId, name: "Reflection Coach", adapterType: "codex_local",
      adapterConfig: { model: "gpt-5" },
      metadata: withBuiltInAgentMarker(null, { key: "reflection-coach", featureKeys: ["reflection-coach"] }),
    });
    const wakeup = vi.fn().mockResolvedValue({});
    const svc = retroService(db, { wakeup });
    const { id } = await svc.start(companyId, actor);
    const [retro] = await db.select().from(retros).where(and(eq(retros.companyId, companyId), eq(retros.id, id)));
    expect(retro).toMatchObject({ status: "running", reviewerId, generationIssueId: expect.any(String) });
    expect(wakeup).toHaveBeenCalledWith(reviewerId, expect.objectContaining({ reason: "retro_generation_requested" }));
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, retro!.generationIssueId!));
    await db.insert(issueComments).values({ companyId, issueId: retro!.generationIssueId!, authorAgentId: reviewerId,
      body: JSON.stringify([{ agentId, skillId, title: "Check prerequisites", change: "Check prerequisites before building.", why: "Both builds failed.", runIds }]) });
    expect((await svc.list(companyId, actor)).retros[0]?.status).toBe("completed");
    const [proposal] = (await svc.detail(companyId, retro!.id)).suggestions;
    expect(proposal).toMatchObject({ kind: "skill", targetPath: "skills/build-check/SKILL.md" });
    await svc.decide(companyId, retro!.id, proposal!.id, actor, "accepted");
    await svc.apply(companyId, retro!.id, actor, true);
    await svc.apply(companyId, retro!.id, actor, true);
    const [batch] = (await svc.detail(companyId, retro!.id)).batches;
    expect(batch).toMatchObject({ status: "completed", issueId: expect.any(String) });
    const [implementation] = await db.select().from(issues).where(eq(issues.id, batch!.issueId!));
    expect(implementation).toMatchObject({ companyId, assigneeAgentId: agentId, status: "backlog" });
    expect(implementation?.description).toContain("Check prerequisites before building.");
  });
});
