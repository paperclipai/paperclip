import { describe, expect, it } from "vitest";
import { pluginManifestV1Schema } from "@paperclipai/shared";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { TICKET_OPTIMIZER, agent } from "./fixtures.js";
import { STARTER_MANIFEST } from "../src/ui/starter.js";

type ImportResult = {
  valid: boolean;
  rootIssueId: string | null;
  steps: Array<{ stepId: string; issueId: string; executor: string; assigneeAgentId: string | null }>;
  failed: { stepId: string | null; message: string } | null;
  plan?: { steps: Array<{ id: string; assigneeAgentId: string | null }> } | null;
};

const USER = { actor: { type: "user" as const, userId: "user-1" } };

async function setup(overrides: { status?: "idle" | "terminated" } = {}) {
  const companyId = crypto.randomUUID();
  const agentId = crypto.randomUUID();
  const harness = createTestHarness({ manifest });
  harness.seed({ agents: [{ ...agent({ id: agentId, companyId, name: "Optimizer", urlKey: "optimizer" }), status: overrides.status ?? "idle" }] });
  await plugin.definition.setup(harness.ctx);
  return { companyId, agentId, harness };
}

describe("AWP plugin", () => {
  it("declares a valid manifest with a page and an issue panel", () => {
    expect(pluginManifestV1Schema.parse(manifest)).toMatchObject({
      id: "paperclipai.plugin-awp",
      ui: { slots: [expect.objectContaining({ type: "page" }), expect.objectContaining({ type: "taskDetailView" })] },
    });
  });

  it("previews a plan and creates nothing", async () => {
    const { companyId, agentId, harness } = await setup();
    const result = await harness.performAction<{ valid: boolean; plan: { steps: Array<{ assigneeAgentId: string | null }> } }>("plan", { companyId, manifest: TICKET_OPTIMIZER });
    expect(result.valid).toBe(true);
    expect(result.plan.steps[1].assigneeAgentId).toBe(agentId);
    expect(await harness.ctx.issues.list({ companyId })).toEqual([]);
  });

  it("stops at a failed step and creates only the missing tasks when the import is resumed", async () => {
    const { companyId, harness } = await setup();
    const create = harness.ctx.issues.create.bind(harness.ctx.issues);
    let calls = 0;
    harness.ctx.issues.create = async (input) => {
      calls += 1;
      if (calls === 3) throw new Error("Cannot assign work to terminated agents");
      return create(input);
    };
    const stopped = await harness.performAction<ImportResult>("import", { companyId, manifest: TICKET_OPTIMIZER }, USER);
    expect(stopped.failed).toEqual({ stepId: "optimize", message: "Cannot assign work to terminated agents" });
    expect(stopped.steps.map((step) => step.stepId)).toEqual(["read"]);
    harness.ctx.issues.create = create;
    const resumed = await harness.performAction<ImportResult>("import", { companyId, manifest: TICKET_OPTIMIZER, rootIssueId: stopped.rootIssueId }, USER);
    expect(resumed.failed).toBeNull();
    expect(resumed.rootIssueId).toBe(stopped.rootIssueId);
    expect(resumed.steps.map((step) => step.stepId)).toEqual(["read", "optimize", "write"]);
    expect(resumed.steps[0].issueId).toBe(stopped.steps[0].issueId);
    const all = await harness.ctx.issues.list({ companyId, limit: 200 });
    expect(all.filter((issue) => issue.parentId === stopped.rootIssueId)).toHaveLength(3);
    expect(all.filter((issue) => issue.parentId === null || issue.parentId === undefined)).toHaveLength(1);
    const checked: Array<string | null | undefined> = [];
    harness.ctx.authorization.policies.previewAssignment = async (input) => {
      checked.push(input.target.parentIssueId);
      return { allowed: true, action: "tasks:assign", explanation: "ok", reason: "test" };
    };
    await harness.performAction<ImportResult>("import", { companyId, manifest: TICKET_OPTIMIZER, rootIssueId: stopped.rootIssueId }, USER);
    expect(checked).toEqual([]);
    await expect(harness.performAction("import", { companyId, manifest: STARTER_MANIFEST, rootIssueId: stopped.rootIssueId }, USER)).rejects.toThrow("The task is not an import of this manifest");
  });

  it("creates nothing when the host denies an assignment for the user", async () => {
    const { companyId, agentId, harness } = await setup();
    const targets: Array<string | null | undefined> = [];
    harness.ctx.authorization.policies.previewAssignment = async (input) => {
      targets.push(input.target.assigneeAgentId);
      return { allowed: input.target.assigneeAgentId !== agentId, action: "tasks:assign", explanation: "No grant for this agent.", reason: "denied" };
    };
    await expect(harness.performAction("import", { companyId, manifest: TICKET_OPTIMIZER }, USER)).rejects.toThrow("step optimize: No grant for this agent.");
    expect(targets).toContain(agentId);
    await expect(harness.ctx.issues.list({ companyId, limit: 10 })).resolves.toHaveLength(0);
    await expect(harness.performAction("import", { companyId, manifest: TICKET_OPTIMIZER })).rejects.toThrow("signed-in user");
  });

  it("refuses each action for an agent actor", async () => {
    const { companyId, agentId, harness } = await setup();
    const actor = { actor: { type: "agent" as const, agentId } };
    await expect(harness.performAction("plan", { companyId, manifest: TICKET_OPTIMIZER }, actor)).rejects.toThrow("not available to agents");
    await expect(harness.performAction("import", { companyId, manifest: TICKET_OPTIMIZER }, actor)).rejects.toThrow("not available to agents");
    await expect(harness.performAction("export", { companyId, issueId: "x" }, actor)).rejects.toThrow("not available to agents");
    await expect(harness.ctx.issues.list({ companyId, limit: 10 })).resolves.toHaveLength(0);
  });

  it("creates each missing task one time when two resumes overlap", async () => {
    const { companyId, harness } = await setup();
    const create = harness.ctx.issues.create.bind(harness.ctx.issues);
    let calls = 0;
    harness.ctx.issues.create = async (input) => {
      calls += 1;
      if (calls === 3) throw new Error("stop");
      return create(input);
    };
    const stopped = await harness.performAction<ImportResult>("import", { companyId, manifest: TICKET_OPTIMIZER }, USER);
    harness.ctx.issues.create = create;
    const resume = () => harness.performAction<ImportResult>("import", { companyId, manifest: TICKET_OPTIMIZER, rootIssueId: stopped.rootIssueId }, USER);
    const [first, second] = await Promise.all([resume(), resume()]);
    expect(first.steps.map((step) => step.issueId)).toEqual(second.steps.map((step) => step.issueId));
    const all = await harness.ctx.issues.list({ companyId, limit: 200 });
    expect(all.filter((issue) => issue.parentId === stopped.rootIssueId)).toHaveLength(3);
  });

  it("does not assign a step to a terminated agent", async () => {
    const { companyId, harness } = await setup({ status: "terminated" });
    const result = await harness.performAction<ImportResult>("plan", { companyId, manifest: TICKET_OPTIMIZER });
    expect(result.plan?.steps.find((step) => step.id === "optimize")).toMatchObject({ assigneeAgentId: null });
  });

  it("assigns human steps to the host actor and ignores a user id in the action parameters", async () => {
    const { companyId, harness } = await setup();
    const result = await harness.performAction<ImportResult>(
      "import",
      { companyId, manifest: STARTER_MANIFEST, actorUserId: "spoofed-user" },
      { actor: { type: "user", userId: "user-1" } },
    );
    expect(result.valid).toBe(true);
    const review = result.steps.find((step) => step.stepId === "review");
    const issue = await harness.ctx.issues.get(review?.issueId as string, companyId);
    expect(issue).toMatchObject({ assigneeUserId: "user-1" });
  });

  it("imports a workflow as an issue tree with blockers, assignees and the manifest document", async () => {
    const { companyId, agentId, harness } = await setup();
    const result = await harness.performAction<ImportResult>("import", { companyId, manifest: TICKET_OPTIMIZER }, USER);
    expect(result.valid).toBe(true);
    expect(result.steps.map((step) => [step.stepId, step.executor, step.assigneeAgentId])).toEqual([
      ["read", "operator", null],
      ["optimize", "agent", agentId],
      ["write", "operator", null],
    ]);
    const rootIssueId = result.rootIssueId as string;
    const root = await harness.ctx.issues.get(rootIssueId, companyId);
    expect(root).toMatchObject({ title: "ticket-optimizer 0.1.0", originKind: "plugin:paperclipai.plugin-awp:workflow", billingCode: "awp:ticket-optimizer@0.1.0" });
    const documents = await harness.ctx.issues.documents.list(rootIssueId, companyId);
    expect(documents).toEqual([expect.objectContaining({ key: "awp-manifest" })]);
    const byStep = new Map(result.steps.map((step) => [step.stepId, step.issueId]));
    const optimize = await harness.ctx.issues.get(byStep.get("optimize") as string, companyId);
    expect(optimize).toMatchObject({ parentId: rootIssueId, assigneeAgentId: agentId, status: "todo", originId: `${rootIssueId}:optimize` });
    const read = await harness.ctx.issues.get(byStep.get("read") as string, companyId);
    expect(read).toMatchObject({ assigneeAgentId: null, status: "backlog" });
    const relations = await harness.ctx.issues.relations.get(byStep.get("write") as string, companyId);
    expect(relations.blockedBy.map((blocker) => blocker.id).sort()).toEqual([byStep.get("read"), byStep.get("optimize")].sort());
    await expect(harness.getData("issue-origin", { companyId, issueId: byStep.get("write") })).resolves.toEqual({ kind: "step", stepId: "write", rootIssueId });
  });

  it("creates nothing for an invalid manifest", async () => {
    const { companyId, harness } = await setup();
    const result = await harness.performAction<ImportResult>("import", { companyId, manifest: TICKET_OPTIMIZER.replace("type: tool", "type: magic") }, USER);
    expect(result.valid).toBe(false);
    expect(result.rootIssueId).toBeNull();
    expect(await harness.ctx.issues.list({ companyId })).toEqual([]);
  });

  it("exports the imported tree as a valid AWP manifest", async () => {
    const { companyId, harness } = await setup();
    const imported = await harness.performAction<ImportResult>("import", { companyId, manifest: TICKET_OPTIMIZER }, USER);
    const exported = await harness.performAction<{ valid: boolean; yaml: string }>("export", { companyId, issueId: imported.rootIssueId });
    expect(exported.valid).toBe(true);
    expect(exported.yaml).toContain("id: optimize");
    expect(exported.yaml).toContain("- read");
  });

  it("rejects a manifest that is too large and a call without a company", async () => {
    const { companyId, harness } = await setup();
    await expect(harness.performAction("plan", { companyId, manifest: "x".repeat(300_000) })).rejects.toThrow("256 KiB");
    await expect(harness.performAction("plan", { manifest: TICKET_OPTIMIZER })).rejects.toThrow("companyId");
  });
});
