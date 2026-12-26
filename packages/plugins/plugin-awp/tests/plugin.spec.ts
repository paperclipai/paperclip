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
};

async function setup() {
  const companyId = crypto.randomUUID();
  const agentId = crypto.randomUUID();
  const harness = createTestHarness({ manifest });
  harness.seed({ agents: [agent({ id: agentId, companyId, name: "Optimizer", urlKey: "optimizer" })] });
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
    const result = await harness.performAction<ImportResult>("import", { companyId, manifest: TICKET_OPTIMIZER });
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
    const result = await harness.performAction<ImportResult>("import", { companyId, manifest: TICKET_OPTIMIZER.replace("type: tool", "type: magic") });
    expect(result.valid).toBe(false);
    expect(result.rootIssueId).toBeNull();
    expect(await harness.ctx.issues.list({ companyId })).toEqual([]);
  });

  it("exports the imported tree as a valid AWP manifest", async () => {
    const { companyId, harness } = await setup();
    const imported = await harness.performAction<ImportResult>("import", { companyId, manifest: TICKET_OPTIMIZER });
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
