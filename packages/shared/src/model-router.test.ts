import { describe, expect, it } from "vitest";
import {
  candidateKey,
  extractModelRouterFeatures,
  heuristicModelRouterDecision,
  modelRouterBucket,
  parseModelRouterPolicy,
  type ModelRouterCandidate,
} from "./model-router.js";

const light = (effort: string, capability: number, costRank: number): ModelRouterCandidate => ({ model: "light", effort, capability, costRank });
const strong = (effort: string, capability: number, costRank: number): ModelRouterCandidate => ({ model: "strong", effort, capability, costRank });
const candidates = [
  light("low", 0.32, 1),
  light("medium", 0.44, 1.6),
  strong("low", 0.55, 3),
  strong("medium", 0.67, 4.8),
  strong("high", 0.75, 7.5),
  strong("xhigh", 0.83, 12),
];
const baseline = candidates[4]!;

describe("model router policy", () => {
  it("reads off, missing or invalid policies as no routing", () => {
    expect(parseModelRouterPolicy(undefined)).toBeNull();
    expect(parseModelRouterPolicy({ mode: "off", baseline: { model: "gpt-6-sol" } })).toBeNull();
    expect(parseModelRouterPolicy({ mode: "auto" })).toBeNull();
    expect(parseModelRouterPolicy({ mode: "auto", baseline: { model: "gpt-6-sol" }, surprise: true })).toBeNull();
  });

  it("fills safe defaults", () => {
    expect(parseModelRouterPolicy({ mode: "shadow", baseline: { model: "gpt-6-sol", effort: "high" } })).toEqual({
      mode: "shadow", baseline: { model: "gpt-6-sol", effort: "high" }, taskFamilies: [], routedPercent: 50,
      allowAboveBaseline: false, decider: "heuristic",
    });
  });
});

describe("task features", () => {
  it("classifies by title before description", () => {
    expect(extractModelRouterFeatures({ title: "Fix the flaky login test", description: "Write up what you find." }).family).toBe("code_change");
    expect(extractModelRouterFeatures({ title: "Draft the launch email", description: "Fix any typos you see." }).family).toBe("writing");
  });

  it("uses work mode, status and conversations ahead of keywords", () => {
    expect(extractModelRouterFeatures({ title: "Fix it", isConversation: true }).family).toBe("conversation");
    expect(extractModelRouterFeatures({ title: "Fix it", workMode: "ask" }).family).toBe("conversation");
    expect(extractModelRouterFeatures({ title: "Fix it", status: "in_review" }).family).toBe("review");
    expect(extractModelRouterFeatures({ title: "Fix it", workMode: "planning" }).family).toBe("investigation");
  });

  it("scores small edits below risky, ambiguous work", () => {
    const small = extractModelRouterFeatures({ title: "Fix a typo in the README" });
    const risky = extractModelRouterFeatures({ title: "Fix the billing race condition in production", description: "Not sure why; figure out the root cause." });
    expect(small.difficulty).toBeLessThan(0.4);
    expect(risky.difficulty).toBeGreaterThan(0.8);
    expect(risky.signals).toEqual(expect.arrayContaining(["architecture", "production", "ambiguity"]));
  });

  it("raises difficulty after failed runs", () => {
    const first = extractModelRouterFeatures({ title: "Add a column for the export date" });
    const retry = extractModelRouterFeatures({ title: "Add a column for the export date", priorFailedRuns: 2 });
    expect(retry.difficulty).toBeGreaterThan(first.difficulty);
    expect(retry.signals).toContain("prior_failures");
  });
});

describe("heuristic decision", () => {
  it("picks the cheapest candidate that covers the task", () => {
    const features = extractModelRouterFeatures({ title: "Fix a typo in the README" });
    const result = heuristicModelRouterDecision({ features, candidates, baseline, allowAboveBaseline: false });
    expect(candidateKey(result.candidate)).toBe("light@medium");
  });

  it("never goes above the baseline unless allowed", () => {
    const features = extractModelRouterFeatures({ title: "Migrate billing auth across all services end to end", description: "Production outage risk; not sure why it fails." });
    expect(heuristicModelRouterDecision({ features, candidates, baseline, allowAboveBaseline: false }).candidate).toBe(baseline);
    expect(candidateKey(heuristicModelRouterDecision({ features, candidates, baseline, allowAboveBaseline: true }).candidate)).toBe("strong@xhigh");
  });

  it("orders equal-cost candidates by effort", () => {
    const tied = [strong("high", 0.9, 2), strong("low", 0.9, 2)];
    const features = extractModelRouterFeatures({ title: "Status check" });
    expect(heuristicModelRouterDecision({ features, candidates: tied, baseline: tied[0]!, allowAboveBaseline: false }).candidate.effort).toBe("low");
  });
});

describe("arm assignment", () => {
  it("is stable per task and splits roughly evenly", () => {
    expect(modelRouterBucket("issue:abc")).toBe(modelRouterBucket("issue:abc"));
    const buckets = Array.from({ length: 2000 }, (_, index) => modelRouterBucket(`issue:${index}`));
    const routed = buckets.filter((bucket) => bucket < 50).length;
    expect(routed).toBeGreaterThan(900);
    expect(routed).toBeLessThan(1100);
  });
});

describe("signal matching", () => {
  it("does not read a commit's author trailer as auth work", () => {
    const features = extractModelRouterFeatures({ title: "Fix the button label", description: "Co-Authored-By: Someone <a@b.c>" });
    expect(features.signals).not.toContain("architecture");
  });
  it("still flags real auth work", () => {
    const features = extractModelRouterFeatures({ title: "Fix OAuth token refresh", description: "" });
    expect(features.signals).toContain("architecture");
  });
});
