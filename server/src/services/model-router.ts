import { and, desc, eq, sql } from "drizzle-orm";
import { documents, heartbeatRuns, type Db } from "@paperclipai/db";
import {
  candidateKey,
  isBlockedAgentModel,
  extractModelRouterFeatures,
  heuristicModelRouterDecision,
  modelRouterBucket,
  modelRouterDecisionRequest,
  type ModelRouterCandidate,
  type ModelRouterDecisionRecord,
  type ModelRouterFeatures,
  type ModelRouterPolicy,
  type ModelRouterTaskInput,
} from "@paperclipai/shared";
import {
  codexChatGptRetirementForModel,
  codexCliVersionAtLeast,
  codexLocalReasoningEffortsForModel,
  isCodexLocalKnownModel,
  minimumCodexCliVersionForModel,
  normalizeCodexModel,
} from "@paperclipai/adapter-codex-local";
import { decisionModelService, defineDecisionFeature } from "./decision-models.js";

/** Background decision feature, so it obeys the company's "allow background decisions" switch. */
export const modelRouterDecisionFeature = defineDecisionFeature("model_router.select", { background: true });

export type ModelRouterHarness = { kind: "codex"; effortKey: "modelReasoningEffort" };

/** Only harnesses with a known catalog are routed. Anything else is left exactly as configured. */
export function modelRouterHarness(adapterType: string, config: Record<string, unknown>): ModelRouterHarness | null {
  if (adapterType === "codex_local") return { kind: "codex", effortKey: "modelReasoningEffort" };
  if (adapterType === "paperclip_runner" && (config.provider === undefined || config.provider === "codex")) {
    return { kind: "codex", effortKey: "modelReasoningEffort" };
  }
  return null;
}

// Relative figures for one Codex subscription. These are estimates, not
// measured prices: the report is what checks them. Capability is matched
// against task difficulty; cost orders candidates.
const CODEX_MODEL_PROFILE: Record<string, { capability: number; cost: number }> = {
  "gpt-6.2-sol": { capability: 0.82, cost: 3.4 },
  "gpt-6.2-astra": { capability: 0.8, cost: 3.2 },
  "gpt-6.1-sol": { capability: 0.78, cost: 3 },
  "gpt-6-astra": { capability: 0.76, cost: 3 },
  "gpt-6-sol": { capability: 0.74, cost: 2.8 },
  "gpt-6-luna": { capability: 0.52, cost: 1 },
  "gpt-5.6-sol": { capability: 0.7, cost: 2.6 },
  "gpt-5.6-terra": { capability: 0.62, cost: 1.8 },
  "gpt-5.6-luna": { capability: 0.46, cost: 0.9 },
};
const EFFORT_PROFILE: Record<string, { capability: number; tokens: number }> = {
  minimal: { capability: -0.3, tokens: 0.6 },
  low: { capability: -0.2, tokens: 1 },
  medium: { capability: -0.08, tokens: 1.6 },
  high: { capability: 0, tokens: 2.5 },
  xhigh: { capability: 0.08, tokens: 4 },
  max: { capability: 0.12, tokens: 6 },
  ultra: { capability: 0.15, tokens: 9 },
};
const DEFAULT_ROUTED_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
/** The light model each generation routes down to when the policy names no candidates. */
const LIGHT_MODEL_FOR: Record<string, string> = {
  "gpt-6.2-sol": "gpt-6-luna",
  "gpt-6.2-astra": "gpt-6-luna",
  "gpt-6.1-sol": "gpt-6-luna",
  "gpt-6-astra": "gpt-6-luna",
  "gpt-6-sol": "gpt-6-luna",
  "gpt-5.6-sol": "gpt-5.6-luna",
  "gpt-5.6-terra": "gpt-5.6-luna",
};

export function codexCandidate(model: string, effort: string | null): ModelRouterCandidate | null {
  const normalized = normalizeCodexModel(model);
  if (!isCodexLocalKnownModel(normalized) || isBlockedAgentModel(normalized)) return null;
  // Retired for ChatGPT sign-in, which is how subscription connections run.
  if (codexChatGptRetirementForModel(normalized)) return null;
  const efforts = codexLocalReasoningEffortsForModel(normalized) as readonly string[];
  if (effort && !efforts.includes(effort)) return null;
  const profile = CODEX_MODEL_PROFILE[normalized];
  if (!profile) return null;
  const effortProfile = EFFORT_PROFILE[effort ?? "medium"] ?? EFFORT_PROFILE.medium!;
  return {
    model: normalized,
    effort,
    capability: Math.max(0, Math.min(1, Math.round((profile.capability + effortProfile.capability) * 1000) / 1000)),
    costRank: Math.round(profile.cost * effortProfile.tokens * 100) / 100,
  };
}

/**
 * Candidates the agent's own subscription can serve. A candidate never needs a
 * newer Codex CLI than the baseline already does, so routing cannot turn a
 * working setup into a "model not supported" failure.
 */
export function codexModelRouterCatalog(policy: Pick<ModelRouterPolicy, "baseline" | "candidates">): {
  baseline: ModelRouterCandidate | null;
  candidates: ModelRouterCandidate[];
} {
  const baseline = codexCandidate(policy.baseline.model, policy.baseline.effort ?? null);
  if (!baseline) return { baseline: null, candidates: [] };
  const baselineFloor = minimumCodexCliVersionForModel(baseline.model);
  const withinCliFloor = (candidate: ModelRouterCandidate) => {
    const floor = minimumCodexCliVersionForModel(candidate.model);
    if (!floor) return true;
    if (!baselineFloor) return false;
    return codexCliVersionAtLeast(baselineFloor, floor);
  };
  const requested = policy.candidates?.length
    ? policy.candidates.map((choice) => [choice.model, choice.effort ?? null] as const)
    : [
        ...DEFAULT_ROUTED_EFFORTS.map((effort) => [baseline.model, effort] as const),
        ...(LIGHT_MODEL_FOR[baseline.model]
          ? (["low", "medium", "high"] as const).map((effort) => [LIGHT_MODEL_FOR[baseline.model]!, effort] as const)
          : []),
      ];
  const byKey = new Map<string, ModelRouterCandidate>([[candidateKey(baseline), baseline]]);
  for (const [model, effort] of requested) {
    const candidate = codexCandidate(model, effort);
    if (candidate && withinCliFloor(candidate)) byKey.set(candidateKey(candidate), candidate);
  }
  return { baseline, candidates: [...byKey.values()].sort((a, b) => a.costRank - b.costRank) };
}

export interface ModelRouterDecideInput {
  companyId: string;
  agentId: string;
  adapterType: string;
  config: Record<string, unknown>;
  policy: ModelRouterPolicy;
  taskKey: string;
  issueId: string | null;
  task: ModelRouterTaskInput;
  /** A human-set model on the task wins; the router only logs what it would have done. */
  humanModelOverride: boolean;
  /** What the run uses without the router: the agent's config with any task override applied. */
  current: { model: string | null; effort: string | null };
  /**
   * The task already has a saved session from before routing was on. Changing
   * its model would reset that session, so the router only logs.
   */
  hasSessionFromBeforeRouting: boolean;
}

export type ModelRouterOutcome =
  | { status: "skipped"; reason: string }
  | { status: "decided"; record: ModelRouterDecisionRecord; overrides: Record<string, string> };

type Decider = (input: {
  companyId: string;
  issueId: string | null;
  task: ModelRouterTaskInput;
  features: ModelRouterFeatures;
  candidates: ModelRouterCandidate[];
  baseline: ModelRouterCandidate;
  heuristic: ModelRouterCandidate;
  guidance?: string | null;
}) => Promise<{ candidate: ModelRouterCandidate; invocationId?: string; reason: string } | null>;

export interface ModelRouterGuidance {
  documentId: string;
  revision: number;
  body: string;
}
type GuidanceLoader = (companyId: string, documentId: string) => Promise<ModelRouterGuidance | null>;

/** Guidance is read at decision time; a short cache keeps a burst of runs from re-reading it. */
const GUIDANCE_CACHE_MS = 60_000;

export interface ModelRouterTaskHistory {
  record?: ModelRouterDecisionRecord;
  runId?: string;
  latestFailed: boolean;
  failures: number;
}

export function modelRouterService(db: Db, deps: {
  decisionModel?: Decider;
  now?: () => Date;
  history?: (companyId: string, agentId: string, taskKey: string) => Promise<ModelRouterTaskHistory>;
  guidance?: GuidanceLoader;
} = {}) {
  const now = deps.now ?? (() => new Date());
  const guidanceCache = new Map<string, { at: number; value: ModelRouterGuidance | null }>();
  const loadGuidance: GuidanceLoader = deps.guidance ?? (async (companyId, documentId) => {
    const cacheKey = `${companyId}:${documentId}`;
    const cached = guidanceCache.get(cacheKey);
    if (cached && now().getTime() - cached.at < GUIDANCE_CACHE_MS) return cached.value;
    const [row] = await db
      .select({ body: documents.latestBody, revision: documents.latestRevisionNumber })
      .from(documents)
      .where(and(eq(documents.id, documentId), eq(documents.companyId, companyId)))
      .limit(1);
    const value = row && row.body.trim() ? { documentId, revision: row.revision, body: row.body } : null;
    guidanceCache.set(cacheKey, { at: now().getTime(), value });
    return value;
  });
  const decisionModel: Decider = deps.decisionModel ?? (async (input) => {
    const service = decisionModelService(db);
    const request = modelRouterDecisionRequest(input);
    if (!request) return null;
    const result = await service.decide(
      { companyId: input.companyId, feature: modelRouterDecisionFeature, actor: { type: "system" }, ...(input.issueId ? { issueId: input.issueId } : {}) },
      request,
      AbortSignal.timeout(8000),
    );
    if (result.status !== "succeeded") return null;
    const answer = result.answers.model;
    if (answer?.type !== "choice") return null;
    const chosen = input.candidates.find((candidate) => candidateKey(candidate) === answer.choice);
    if (!chosen) return null;
    return {
      candidate: chosen,
      invocationId: result.invocationId,
      reason: input.guidance ? `decision model chose ${answer.choice} following your guidance` : `decision model chose ${answer.choice}`,
    };
  });

  /** The latest decision for this task, and whether the run that used it failed. */
  async function latestDecision(companyId: string, agentId: string, taskKey: string): Promise<ModelRouterTaskHistory> {
    if (deps.history) return deps.history(companyId, agentId, taskKey);
    const rows = await db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status, contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.agentId, agentId),
        sql`${heartbeatRuns.contextSnapshot} -> 'modelRouterDecision' ->> 'taskKey' = ${taskKey}`,
      ))
      .orderBy(desc(heartbeatRuns.createdAt))
      .limit(10);
    const failures = rows.filter((row) => row.status === "failed" || row.status === "timed_out").length;
    const latest = rows.find((row) => row.status !== "queued" && row.status !== "running" && row.status !== "scheduled_retry");
    const record = latest?.contextSnapshot?.modelRouterDecision as ModelRouterDecisionRecord | undefined;
    return { record: record?.version === 1 ? record : undefined, runId: latest?.id, latestFailed: latest ? latest.status === "failed" || latest.status === "timed_out" : false, failures };
  }

  async function decide(input: ModelRouterDecideInput): Promise<ModelRouterOutcome> {
    const harness = modelRouterHarness(input.adapterType, input.config);
    if (!harness) return { status: "skipped", reason: "This harness has no model catalog for routing yet" };
    const { baseline, candidates } = codexModelRouterCatalog(input.policy);
    if (!baseline) return { status: "skipped", reason: `Baseline ${input.policy.baseline.model} is not a model this subscription can serve` };

    const features = extractModelRouterFeatures(input.task);
    if (input.policy.taskFamilies.length > 0 && !input.policy.taskFamilies.includes(features.family)) {
      return { status: "skipped", reason: `Task family ${features.family} is not routed by this policy` };
    }

    const arm = input.policy.mode === "auto" && modelRouterBucket(input.taskKey) < input.policy.routedPercent ? "routed" : "baseline";
    const previous = await latestDecision(input.companyId, input.agentId, input.taskKey);
    const toChoice = (candidate: Pick<ModelRouterCandidate, "model" | "effort">) => ({ model: candidate.model, effort: candidate.effort });

    let recommended: ModelRouterCandidate;
    let decider: ModelRouterDecisionRecord["decider"];
    let reason: string;
    let decisionInvocationId: string | undefined;
    let pinnedFromRunId: string | undefined;
    let guidanceUsed: ModelRouterDecisionRecord["guidance"];
    let scoredFeatures: Pick<ModelRouterFeatures, "difficulty" | "signals"> = features;
    const reuse = previous.record && !previous.latestFailed && previous.record.mode === input.policy.mode
      ? candidates.find((candidate) => candidate.model === previous.record!.recommended.model && candidate.effort === previous.record!.recommended.effort)
      : undefined;
    if (reuse) {
      // Same model for the whole task keeps the resumed session coherent.
      recommended = reuse;
      decider = "pinned";
      reason = previous.record!.decider === "pinned" ? previous.record!.reason : `Reused this task's earlier decision: ${previous.record!.reason}`;
      pinnedFromRunId = previous.runId;
      scoredFeatures = { difficulty: previous.record!.difficulty, signals: previous.record!.signals };
    } else {
      const taskWithHistory = { ...input.task, priorFailedRuns: Math.max(input.task.priorFailedRuns ?? 0, previous.failures) };
      const scored = previous.failures > 0 ? extractModelRouterFeatures(taskWithHistory) : features;
      scoredFeatures = scored;
      const heuristic = heuristicModelRouterDecision({ features: scored, candidates, baseline, allowAboveBaseline: input.policy.allowAboveBaseline });
      recommended = heuristic.candidate;
      decider = "heuristic";
      reason = heuristic.reason;
      let guidance: ModelRouterGuidance | null = null;
      if (input.policy.guidanceDocumentId) {
        try {
          guidance = await loadGuidance(input.companyId, input.policy.guidanceDocumentId);
        } catch {
          guidance = null;
        }
        if (!guidance) reason = `${reason} (guidance document not found or empty)`;
      }
      // Written guidance always goes through the decision model, which is what reads it.
      if (input.policy.decider === "decision_model" || guidance) {
        // The guidance can steer within these, never past them: above-baseline
        // options are only offered when the policy allows them.
        const allowed = candidates.filter((candidate) => input.policy.allowAboveBaseline || candidate.costRank <= baseline.costRank);
        if (guidance) guidanceUsed = { documentId: guidance.documentId, revision: guidance.revision, followed: false };
        try {
          const modelChoice = await decisionModel({
            companyId: input.companyId, issueId: input.issueId, task: taskWithHistory, features: scored,
            candidates: allowed, baseline, heuristic: heuristic.candidate, guidance: guidance?.body ?? null,
          });
          if (modelChoice) {
            recommended = modelChoice.candidate;
            decider = "decision_model";
            reason = modelChoice.reason;
            decisionInvocationId = modelChoice.invocationId;
            if (guidanceUsed) guidanceUsed.followed = true;
          } else reason = `${reason} (decision model unavailable; used the local rules)`;
        } catch {
          reason = `${reason} (decision model failed; used the local rules)`;
        }
      }
    }

    // A task whose session predates routing keeps its model only until it has
    // a decision of its own; after that, the decision is pinned for it.
    const held: ModelRouterDecisionRecord["held"] = input.humanModelOverride ? "human_override"
      : (input.hasSessionFromBeforeRouting && !previous.record) || previous.record?.held === "session_before_routing" ? "session_before_routing"
      : undefined;
    const leaveAsIs = held !== undefined;
    const applied = input.policy.mode === "auto" && arm === "routed" && !leaveAsIs;
    // Auto mode pins the control arm to the baseline. Shadow mode, human
    // overrides and older sessions change nothing, so the record names what ran.
    const pinsBaseline = input.policy.mode === "auto" && !leaveAsIs;
    const chosen: Pick<ModelRouterCandidate, "model" | "effort"> = applied ? recommended
      : pinsBaseline ? baseline
      : { model: input.current.model ?? "(harness default)", effort: input.current.effort };
    const record: ModelRouterDecisionRecord = {
      version: 1,
      mode: input.policy.mode === "auto" ? "auto" : "shadow",
      taskKey: input.taskKey,
      arm,
      applied,
      chosen: toChoice(chosen),
      recommended: toChoice(recommended),
      baseline: toChoice(baseline),
      family: features.family,
      difficulty: scoredFeatures.difficulty,
      signals: scoredFeatures.signals,
      decider,
      ...(decisionInvocationId ? { decisionInvocationId } : {}),
      ...(guidanceUsed ? { guidance: guidanceUsed } : {}),
      reason: held === "human_override" ? `${reason}; a model set on the task takes precedence`
        : held === "session_before_routing" ? `${reason}; the task's session started before routing, so its model is kept`
        : reason,
      ...(held ? { held } : {}),
      decidedAt: now().toISOString(),
      ...(pinnedFromRunId ? { pinnedFromRunId } : {}),
    };
    // The control arm runs on the pinned baseline, not whatever the agent's
    // default drifts to, so both arms are measured against the same thing.
    const overrides: Record<string, string> = !pinsBaseline
      ? {}
      : { model: chosen.model, ...(chosen.effort ? { [harness.effortKey]: chosen.effort } : {}) };
    return { status: "decided", record, overrides };
  }

  return { decide, latestDecision };
}
