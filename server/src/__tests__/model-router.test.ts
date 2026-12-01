import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { modelRouterBucket, parseModelRouterPolicy, type ModelRouterDecisionRecord } from "@paperclipai/shared";
import { codexModelRouterCatalog, modelRouterHarness, modelRouterService, type ModelRouterDecideInput, type ModelRouterTaskHistory } from "../services/model-router.js";

const noHistory = async (): Promise<ModelRouterTaskHistory> => ({ latestFailed: false, failures: 0 });

function service(history: () => Promise<ModelRouterTaskHistory> = noHistory, decisionModel?: Parameters<typeof modelRouterService>[1]["decisionModel"]) {
  return modelRouterService({} as Db, { history, decisionModel, now: () => new Date("2026-12-01T00:00:00Z") });
}

/** A task key that lands in the routed arm at 50%. */
const routedKey = Array.from({ length: 200 }, (_, index) => `issue:${index}`).find((key) => modelRouterBucket(key) < 50)!;
const controlKey = Array.from({ length: 200 }, (_, index) => `issue:${index}`).find((key) => modelRouterBucket(key) >= 50)!;

function input(overrides: Partial<ModelRouterDecideInput> = {}): ModelRouterDecideInput {
  return {
    companyId: "company", agentId: "agent", adapterType: "paperclip_runner", config: { provider: "codex", model: "gpt-6-sol", modelReasoningEffort: "high" },
    policy: parseModelRouterPolicy({ mode: "auto", baseline: { model: "gpt-6-sol", effort: "high" } })!,
    taskKey: routedKey, issueId: "issue", task: { title: "Fix a typo in the README" },
    humanModelOverride: false, current: { model: "gpt-6-sol", effort: "high" }, hasSessionFromBeforeRouting: false,
    ...overrides,
  };
}

describe("codex catalog", () => {
  it("offers the baseline's model at lower efforts and the light model of its generation", () => {
    const { baseline, candidates } = codexModelRouterCatalog({ baseline: { model: "gpt-6-sol", effort: "high" } });
    expect(baseline).toMatchObject({ model: "gpt-6-sol", effort: "high" });
    expect(candidates.map((candidate) => `${candidate.model}@${candidate.effort}`)).toEqual(expect.arrayContaining([
      "gpt-6-luna@low", "gpt-6-luna@medium", "gpt-6-luna@high", "gpt-6-sol@low", "gpt-6-sol@medium", "gpt-6-sol@high", "gpt-6-sol@xhigh",
    ]));
    // Cheapest first.
    expect(candidates[0]).toMatchObject({ model: "gpt-6-luna", effort: "low" });
  });

  it("drops models retired for ChatGPT sign-in and unsupported efforts", () => {
    const { candidates } = codexModelRouterCatalog({
      baseline: { model: "gpt-6-sol", effort: "high" },
      candidates: [{ model: "gpt-5.4", effort: "high" }, { model: "gpt-6-luna", effort: "ultra" }, { model: "gpt-6-luna", effort: "low" }],
    });
    expect(candidates.map((candidate) => `${candidate.model}@${candidate.effort}`).sort()).toEqual(["gpt-6-luna@low", "gpt-6-sol@high"]);
  });

  it("never offers a model that needs a newer Codex CLI than the baseline", () => {
    const { candidates } = codexModelRouterCatalog({ baseline: { model: "gpt-6-sol", effort: "high" }, candidates: [{ model: "gpt-6.2-sol", effort: "low" }] });
    expect(candidates.some((candidate) => candidate.model === "gpt-6.2-sol")).toBe(false);
  });

  it("refuses a baseline the subscription cannot serve", () => {
    expect(codexModelRouterCatalog({ baseline: { model: "gpt-5.5" } }).baseline).toBeNull();
  });

  it("routes only Codex harnesses", () => {
    expect(modelRouterHarness("paperclip_runner", { provider: "codex" })).not.toBeNull();
    expect(modelRouterHarness("codex_local", {})).not.toBeNull();
    expect(modelRouterHarness("paperclip_runner", { provider: "acpx", acpxAgent: "claude" })).toBeNull();
    expect(modelRouterHarness("claude_local", {})).toBeNull();
  });
});

describe("model router decisions", () => {
  it("routes an easy task down and sets model and effort for the run", async () => {
    const outcome = await service().decide(input());
    expect(outcome.status).toBe("decided");
    if (outcome.status !== "decided") return;
    expect(outcome.record).toMatchObject({ arm: "routed", applied: true, mode: "auto", decider: "heuristic", family: "code_change" });
    expect(outcome.record.chosen.model).toBe("gpt-6-luna");
    expect(outcome.overrides).toEqual({ model: outcome.record.chosen.model, modelReasoningEffort: outcome.record.chosen.effort });
  });

  it("pins the control arm to the baseline and records what it would have picked", async () => {
    const outcome = await service().decide(input({ taskKey: controlKey, config: { provider: "codex", model: "gpt-6-astra" }, current: { model: "gpt-6-astra", effort: null } }));
    if (outcome.status !== "decided") throw new Error("expected a decision");
    expect(outcome.record).toMatchObject({ arm: "baseline", applied: false, chosen: { model: "gpt-6-sol", effort: "high" } });
    expect(outcome.record.recommended.model).toBe("gpt-6-luna");
    expect(outcome.overrides).toEqual({ model: "gpt-6-sol", modelReasoningEffort: "high" });
  });

  it("only logs in shadow mode", async () => {
    const policy = parseModelRouterPolicy({ mode: "shadow", baseline: { model: "gpt-6-sol", effort: "high" } })!;
    const outcome = await service().decide(input({ policy, current: { model: "gpt-6-astra", effort: "max" } }));
    if (outcome.status !== "decided") throw new Error("expected a decision");
    expect(outcome.record).toMatchObject({ mode: "shadow", applied: false, chosen: { model: "gpt-6-astra", effort: "max" } });
    expect(outcome.overrides).toEqual({});
  });

  it("leaves a model set on the task alone", async () => {
    const outcome = await service().decide(input({ humanModelOverride: true, current: { model: "gpt-6-astra", effort: "high" } }));
    if (outcome.status !== "decided") throw new Error("expected a decision");
    expect(outcome.record).toMatchObject({ applied: false, held: "human_override", chosen: { model: "gpt-6-astra" } });
    expect(outcome.overrides).toEqual({});
  });

  it("keeps the model of a session that started before routing, on every later run too", async () => {
    const first = await service().decide(input({ hasSessionFromBeforeRouting: true }));
    if (first.status !== "decided") throw new Error("expected a decision");
    expect(first.record).toMatchObject({ applied: false, held: "session_before_routing" });
    expect(first.overrides).toEqual({});
    const later = await service(async () => ({ record: first.record, runId: "run-1", latestFailed: false, failures: 0 })).decide(input({ hasSessionFromBeforeRouting: true }));
    if (later.status !== "decided") throw new Error("expected a decision");
    expect(later.record).toMatchObject({ applied: false, held: "session_before_routing", decider: "pinned", pinnedFromRunId: "run-1" });
  });

  it("reuses a task's decision so the model does not change mid-task", async () => {
    const first = await service().decide(input());
    if (first.status !== "decided") throw new Error("expected a decision");
    const harder = input({ task: { title: "Fix the billing race condition in production" }, hasSessionFromBeforeRouting: true });
    const later = await service(async () => ({ record: first.record, runId: "run-1", latestFailed: false, failures: 0 })).decide(harder);
    if (later.status !== "decided") throw new Error("expected a decision");
    expect(later.record).toMatchObject({ decider: "pinned", applied: true, recommended: first.record.recommended });
  });

  it("decides again with more headroom after a failed run", async () => {
    const first = await service().decide(input());
    if (first.status !== "decided") throw new Error("expected a decision");
    const retry = await service(async () => ({ record: first.record, runId: "run-1", latestFailed: true, failures: 2 })).decide(input());
    if (retry.status !== "decided") throw new Error("expected a decision");
    expect(retry.record.decider).toBe("heuristic");
    expect(retry.record.signals).toContain("prior_failures");
    expect(retry.record.difficulty).toBeGreaterThan(first.record.difficulty);
    expect(retry.record.chosen).not.toEqual(first.record.chosen);
  });

  it("skips families the policy does not route", async () => {
    const policy = parseModelRouterPolicy({ mode: "auto", baseline: { model: "gpt-6-sol", effort: "high" }, taskFamilies: ["writing"] })!;
    expect(await service().decide(input({ policy }))).toEqual({ status: "skipped", reason: "Task family code_change is not routed by this policy" });
  });

  it("skips harnesses without a catalog", async () => {
    const outcome = await service().decide(input({ config: { provider: "acpx", acpxAgent: "claude" } }));
    expect(outcome.status).toBe("skipped");
  });

  it("uses the decision model when configured and falls back when it fails", async () => {
    const policy = parseModelRouterPolicy({ mode: "auto", baseline: { model: "gpt-6-sol", effort: "high" }, decider: "decision_model" })!;
    const picked = await service(noHistory, async ({ candidates }) => ({ candidate: candidates.find((c) => c.model === "gpt-6-sol" && c.effort === "medium")!, invocationId: "inv-1", reason: "decision model chose gpt-6-sol@medium" })).decide(input({ policy }));
    if (picked.status !== "decided") throw new Error("expected a decision");
    expect(picked.record).toMatchObject({ decider: "decision_model", decisionInvocationId: "inv-1", chosen: { model: "gpt-6-sol", effort: "medium" } });
    const failed = await service(noHistory, async () => { throw new Error("boom"); }).decide(input({ policy }));
    if (failed.status !== "decided") throw new Error("expected a decision");
    expect(failed.record.decider).toBe("heuristic");
    expect(failed.record.reason).toContain("decision model failed");
  });

  it("offers the decision model nothing above the baseline", async () => {
    const policy = parseModelRouterPolicy({ mode: "auto", baseline: { model: "gpt-6-sol", effort: "medium" }, decider: "decision_model" })!;
    let offered: string[] = [];
    await service(noHistory, async ({ candidates }) => { offered = candidates.map((c) => `${c.model}@${c.effort}`); return null; }).decide(input({ policy }));
    expect(offered).not.toContain("gpt-6-sol@high");
    expect(offered).toContain("gpt-6-sol@medium");
  });

  it("records a decision a later run can read back", async () => {
    const outcome = await service().decide(input());
    if (outcome.status !== "decided") throw new Error("expected a decision");
    const roundTrip = JSON.parse(JSON.stringify(outcome.record)) as ModelRouterDecisionRecord;
    expect(roundTrip).toEqual(outcome.record);
    expect(roundTrip.taskKey).toBe(routedKey);
  });
});
