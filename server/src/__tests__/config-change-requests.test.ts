import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { agents, approvals, issueComments, issues } from "@paperclipai/db";

const root = mkdtempSync(path.join(os.tmpdir(), "config-change-requests-"));
vi.mock("../home-paths.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../home-paths.js")>(),
  resolvePaperclipInstanceRoot: () => root,
}));

const { describeEmbeddedPostgres, useEmbeddedPostgres, seedCompanyWithBoardAccess } = await import("./helpers/route-test-harness.js");
const { configChangeRequestService, registerConfigChangePort, resetConfigChangePortsForTests } = await import("../services/config-change-requests.js");
const { approvalService } = await import("../services/approvals.js");
const { readCompanyInstructions, updateCompanyInstructions } = await import("../services/company-instructions.js");

afterAll(() => rmSync(root, { recursive: true, force: true }));

describeEmbeddedPostgres("config change requests", () => {
  const ctx = useEmbeddedPostgres("config-change-requests-");

  async function seed() {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Config changes");
    const lead = randomUUID(), report = randomUUID(), peer = randomUUID();
    await ctx.db.insert(agents).values([
      { id: lead, companyId: company.companyId, name: "Product Lead", role: "pm", adapterType: "process",
        adapterConfig: { model: "gpt-6.2-sol", maxTurnsPerRun: 40 }, status: "idle" },
      { id: report, companyId: company.companyId, name: "Designer", role: "designer", adapterType: "process",
        adapterConfig: { model: "gpt-6.2-sol" }, status: "idle", reportsTo: lead },
      { id: peer, companyId: company.companyId, name: "Growth Lead", role: "cmo", adapterType: "process",
        adapterConfig: {}, status: "idle" },
    ]);
    const issueId = randomUUID();
    await ctx.db.insert(issues).values({ id: issueId, companyId: company.companyId, title: "Set up the design tools", assigneeAgentId: lead });
    return { ...company, lead, report, peer, issueId };
  }

  async function comments(issueId: string) {
    return ctx.db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
  }

  beforeEach(() => resetConfigChangePortsForTests());

  it("applies exactly the proposed change when the owner approves", async () => {
    const s = await seed();
    const svc = configChangeRequestService(ctx.db);
    await updateCompanyInstructions(s.companyId, { instructions: "- Ship small." }, s.userId);

    const proposed = await svc.propose(s.companyId, {
      change: { kind: "company_instructions", instructions: "- Ship small.\n- Propose config changes instead of asking for them by hand." },
      reason: "Agents keep filing tickets for things they could propose.",
      issueId: s.issueId,
    }, { agentId: s.lead, userId: null });

    expect(proposed.type).toBe("config_change");
    expect(proposed.status).toBe("pending");
    expect(proposed.payload).toMatchObject({
      kind: "company_instructions",
      reason: "Agents keep filing tickets for things they could propose.",
      before: { instructions: "- Ship small." },
      diff: { before: "- Ship small.", after: "- Ship small.\n- Propose config changes instead of asking for them by hand." },
      requestedByAgentId: s.lead,
      issueId: s.issueId,
    });
    // Nothing changes before approval.
    expect((await readCompanyInstructions(s.companyId)).instructions).toBe("- Ship small.");

    const { approval, applied } = await approvalService(ctx.db).approve(proposed.id, s.userId, null, { actor: s.actor });
    expect(applied).toBe(true);
    expect(approval.status).toBe("approved");
    expect(approval.decidedByUserId).toBe(s.userId);
    expect((approval.payload as { outcome: { state: string } }).outcome.state).toBe("applied");
    expect((await readCompanyInstructions(s.companyId)).instructions)
      .toBe("- Ship small.\n- Propose config changes instead of asking for them by hand.");
    const posted = await comments(s.issueId);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body).toContain("approved and applied");
    expect(posted[0]!.body).toContain(`/approvals/${proposed.id}`);
  });

  it("applies a safe runtime change for a report through the agent's own update path", async () => {
    const s = await seed();
    const svc = configChangeRequestService(ctx.db);
    const proposed = await svc.propose(s.companyId, {
      change: { kind: "agent_runtime_config", agentId: s.report, changes: { maxTurnsPerRun: 80 } },
      reason: "Designer runs out of turns on long reviews.",
    }, { agentId: s.lead, userId: null });
    expect(proposed.payload).toMatchObject({ before: { values: { maxTurnsPerRun: null } } });

    await approvalService(ctx.db).approve(proposed.id, s.userId, null, { actor: s.actor });
    const [row] = await ctx.db.select().from(agents).where(eq(agents.id, s.report));
    expect(row!.adapterConfig).toMatchObject({ model: "gpt-6.2-sol", maxTurnsPerRun: 80 });
  });

  it("runs the registered skill sync with the approver's authority, not the agent's", async () => {
    const s = await seed();
    const port = vi.fn(async () => ({ message: "Product Lead now has design-review." }));
    registerConfigChangePort("agent_skills", port);
    const proposed = await configChangeRequestService(ctx.db).propose(s.companyId, {
      change: { kind: "agent_skills", agentId: s.lead, mode: "add", skills: ["design-review"] },
      reason: "I review designs every week.",
    }, { agentId: s.lead, userId: null });
    expect(proposed.payload).toMatchObject({ title: "Add 1 skill to Product Lead", diff: { before: "(none)", after: "- design-review" } });

    await approvalService(ctx.db).approve(proposed.id, s.userId, null, { actor: s.actor });
    expect(port).toHaveBeenCalledWith(expect.objectContaining({
      companyId: s.companyId,
      change: expect.objectContaining({ mode: "add", skills: ["design-review"] }),
      actor: s.actor,
    }));
  });

  it("marks the request stale and changes nothing when the target moved after it was proposed", async () => {
    const s = await seed();
    const svc = configChangeRequestService(ctx.db);
    await updateCompanyInstructions(s.companyId, { instructions: "v1" }, s.userId);
    const proposed = await svc.propose(s.companyId, {
      change: { kind: "company_instructions", instructions: "v2 from the agent" },
      reason: "Clarify.",
      issueId: s.issueId,
    }, { agentId: s.lead, userId: null });

    // Someone edits the target before the owner decides.
    await updateCompanyInstructions(s.companyId, { instructions: "v1 edited by Sebastian" }, s.userId);

    const { approval, applied } = await approvalService(ctx.db).approve(proposed.id, s.userId, null, { actor: s.actor });
    expect(applied).toBe(true);
    expect(approval.status).toBe("stale");
    expect((approval.payload as { outcome: { state: string } }).outcome.state).toBe("stale");
    expect((await readCompanyInstructions(s.companyId)).instructions).toBe("v1 edited by Sebastian");
    const posted = await comments(s.issueId);
    expect(posted[0]!.body).toContain("out of date");

    // A stale request can't be approved later.
    await expect(approvalService(ctx.db).approve(proposed.id, s.userId, null, { actor: s.actor })).rejects.toThrow(/already stale/);
  });

  it("changes nothing on reject and tells the task", async () => {
    const s = await seed();
    const svc = configChangeRequestService(ctx.db);
    const proposed = await svc.propose(s.companyId, {
      change: { kind: "agent_runtime_config", agentId: s.lead, changes: { model: "gpt-6.2-luna" } },
      reason: "Cheaper for triage.",
      issueId: s.issueId,
    }, { agentId: s.lead, userId: null });

    const { approval } = await approvalService(ctx.db).reject(proposed.id, s.userId, "Keep sol for now.");
    expect(approval.status).toBe("rejected");
    const [row] = await ctx.db.select().from(agents).where(eq(agents.id, s.lead));
    expect(row!.adapterConfig).toMatchObject({ model: "gpt-6.2-sol" });
    const posted = await comments(s.issueId);
    expect(posted[0]!.body).toContain("rejected");
    expect(posted[0]!.body).toContain("Keep sol for now.");
  });

  it("refuses forbidden kinds, banned models, credentials and out-of-scope targets without storing anything", async () => {
    const s = await seed();
    const svc = configChangeRequestService(ctx.db);
    const requester = { agentId: s.lead, userId: null };
    const attempts: Array<[unknown, RegExp]> = [
      [{ change: { kind: "secret", name: "OPENAI_API_KEY", value: "x" }, reason: "r" }, /Secrets and credential values/],
      [{ change: { kind: "spend", amountCents: 5000 }, reason: "r" }, /Spending money/],
      [{ change: { kind: "send_message", to: "a@b.c" }, reason: "r" }, /Messages outside Veto/],
      [{ change: { kind: "delete_agent", agentId: s.report }, reason: "r" }, /Deleting data/],
      [{ change: { kind: "rotate_api_token" }, reason: "r" }, /stays manual/],
      [{ change: { kind: "agent_runtime_config", agentId: s.lead, changes: { model: "gpt-6.1-sol" } }, reason: "r" }, /gpt-6\.1-sol is not allowed/],
      [{ change: { kind: "agent_runtime_config", agentId: s.lead, changes: { env: { KEY: "v" } } }, reason: "r" }, /Unrecognized key/],
      [{ change: { kind: "tool_connect", link: "https://mcp.example.com/sse?api_key=abc" }, reason: "r" }, /carries a credential/],
      [{ change: { kind: "company_instructions", instructions: "Use sk-ant-REDACTEDREDACTEDREDACTEDREDACTED" }, reason: "r" }, /looks like it contains a credential/],
      [{ change: { kind: "agent_runtime_config", agentId: s.peer, changes: { maxTurnsPerRun: 5 } }, reason: "r" }, /only for yourself or agents who report to you/],
    ];
    for (const [input, message] of attempts) {
      await expect(svc.propose(s.companyId, input, requester)).rejects.toThrow(message);
    }
    const stored = await ctx.db.select().from(approvals)
      .where(and(eq(approvals.companyId, s.companyId), eq(approvals.type, "config_change")));
    expect(stored).toHaveLength(0);
  });

  it("can only be approved by a person", async () => {
    const s = await seed();
    const proposed = await configChangeRequestService(ctx.db).propose(s.companyId, {
      change: { kind: "company_instructions", instructions: "new" }, reason: "r",
    }, { agentId: s.lead, userId: null });
    await expect(approvalService(ctx.db).approve(proposed.id, s.userId, null))
      .rejects.toThrow(/approved by a person/);
    await expect(approvalService(ctx.db).approve(proposed.id, s.userId, null, { actor: { type: "agent", agentId: s.lead } }))
      .rejects.toThrow(/approved by a person/);
    const [row] = await ctx.db.select().from(approvals).where(eq(approvals.id, proposed.id));
    expect(row!.status).toBe("pending");
  });
});
