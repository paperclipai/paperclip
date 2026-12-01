import { z } from "zod";

/**
 * Per-task model routing inside one subscription.
 *
 * The agent keeps its own AI connection. Before each run a decision step picks
 * the model and reasoning effort for the task from the models that connection
 * serves, then the run uses that connection as usual. Every decision is logged
 * on the run so total cost per accepted task can be compared with a pinned
 * baseline before routing is widened.
 *
 * This module is pure: candidate catalogs, task features and the heuristic
 * decider. The server supplies the catalog for the agent's provider and owns
 * persistence, pinning and the optional decision-model call.
 */

export const MODEL_ROUTER_MODES = ["off", "shadow", "auto"] as const;
export type ModelRouterMode = (typeof MODEL_ROUTER_MODES)[number];

export const MODEL_ROUTER_TASK_FAMILIES = [
  "conversation",
  "review",
  "code_change",
  "investigation",
  "writing",
  "triage",
  "general",
] as const;
export type ModelRouterTaskFamily = (typeof MODEL_ROUTER_TASK_FAMILIES)[number];

/** Effort ladder shared by the harnesses Paperclip routes today. Cheapest first. */
export const MODEL_ROUTER_EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

const modelChoiceSchema = z.object({
  model: z.string().trim().min(1).max(200),
  effort: z.string().trim().min(1).max(40).optional(),
}).strict();
export type ModelRouterChoice = z.infer<typeof modelChoiceSchema>;

export const modelRouterPolicySchema = z.object({
  /** off: do nothing. shadow: decide and log only. auto: apply the decision. */
  mode: z.enum(MODEL_ROUTER_MODES).default("off"),
  /** The pinned baseline every routed task is measured against. */
  baseline: modelChoiceSchema,
  /** Only tasks in these families are routed. Empty means every family. */
  taskFamilies: z.array(z.enum(MODEL_ROUTER_TASK_FAMILIES)).max(MODEL_ROUTER_TASK_FAMILIES.length).default([]),
  /**
   * Share of eligible tasks that are routed in auto mode (0-100). The rest stay
   * on the baseline as a concurrent control arm. The arm is a stable hash of the
   * task, so a task never switches arms between runs.
   */
  routedPercent: z.number().int().min(0).max(100).default(50),
  /** Optional allowlist. Without it the server derives candidates from the baseline. */
  candidates: z.array(modelChoiceSchema).max(40).optional(),
  /** Route upward from the baseline for hard tasks. Off by default, so routing can only lower cost. */
  allowAboveBaseline: z.boolean().default(false),
  /** heuristic: local rules, no cost. decision_model: ask the company's decision model, fall back to heuristic. */
  decider: z.enum(["heuristic", "decision_model"]).default("heuristic"),
  /**
   * A Paperclip document, written in plain language, saying when to use which
   * model and reasoning effort. When set, the decision model reads it on every
   * decision and follows it ahead of the local scoring. It can only choose among
   * the candidates this policy allows, so it never goes above the baseline
   * unless `allowAboveBaseline` is on.
   */
  guidanceDocumentId: z.string().uuid().optional(),
}).strict();
export type ModelRouterPolicy = z.infer<typeof modelRouterPolicySchema>;
export type ModelRouterPolicyInput = z.input<typeof modelRouterPolicySchema>;

/** Reads `runtimeConfig.modelRouter`; anything invalid reads as off, never as a failed run. */
export function parseModelRouterPolicy(raw: unknown): ModelRouterPolicy | null {
  if (!raw || typeof raw !== "object") return null;
  const parsed = modelRouterPolicySchema.safeParse(raw);
  if (!parsed.success || parsed.data.mode === "off") return null;
  return parsed.data;
}

export interface ModelRouterCandidate {
  model: string;
  effort: string | null;
  /** Relative cost on this subscription; higher is costlier and more capable. */
  costRank: number;
  /** Rough capability on a 0-1 scale used to match task difficulty. */
  capability: number;
}

export interface ModelRouterTaskInput {
  title?: string | null;
  description?: string | null;
  status?: string | null;
  priority?: string | null;
  workMode?: string | null;
  isConversation?: boolean;
  wakeReason?: string | null;
  commentCount?: number | null;
  priorFailedRuns?: number | null;
  labels?: readonly string[] | null;
}

export interface ModelRouterFeatures {
  family: ModelRouterTaskFamily;
  /** 0 is trivial, 1 is the hardest work this agent sees. */
  difficulty: number;
  signals: string[];
  textLength: number;
}

const FAMILY_PATTERNS: ReadonlyArray<[ModelRouterTaskFamily, RegExp]> = [
  ["review", /\b(review|code review|look over|approve|audit the (pr|diff)|pr #?\d+)\b/i],
  ["code_change", /\b(fix|bug|implement|refactor|migrat\w*|build|add (a |an )?(endpoint|test|flag|column|field)|pull request|\bpr\b|typecheck|failing test|regression|deploy)\b/i],
  ["investigation", /\b(investigate|why (is|does|did)|root cause|debug|diagnos\w*|figure out|look into|research|compare)\b/i],
  ["writing", /\b(write|draft|blog|post|copy|email|announcement|doc(s|umentation)?|summar\w*|memo|spec)\b/i],
  ["triage", /\b(triage|label|assign|route|close (out )?stale|dedupe|duplicate|sort)\b/i],
];

const HARD_SIGNALS: ReadonlyArray<[string, RegExp, number]> = [
  ["architecture", /\b(architect\w*|design (doc|the)|migration|schema change|concurren\w*|race condition|security|auth(entication|orization|n|z)?|oauth|billing|payments?)\b/i, 0.18],
  ["multi_part", /\b(and then|step \d|phase \d|end[- ]to[- ]end|across (all|every|the))\b/i, 0.1],
  ["ambiguity", /\b(not sure|unclear|somehow|investigate|figure out|why)\b/i, 0.08],
  ["production", /\b(prod(uction)?|outage|incident|customer[- ]facing|data loss)\b/i, 0.14],
];

const EASY_SIGNALS: ReadonlyArray<[string, RegExp, number]> = [
  ["small_edit", /\b(typo|rename|bump|copy change|wording|one[- ]line|small|quick|tiny|trivial)\b/i, 0.18],
  ["mechanical", /\b(format|lint|reorder|update (the )?(readme|changelog|version))\b/i, 0.12],
  ["status_only", /\b(status|ping|check in|follow up|remind)\b/i, 0.1],
];

export function extractModelRouterFeatures(task: ModelRouterTaskInput): ModelRouterFeatures {
  const title = task.title?.trim() ?? "";
  const description = task.description?.trim() ?? "";
  const text = `${title}\n${description}`;
  const signals: string[] = [];

  let family: ModelRouterTaskFamily = "general";
  if (task.isConversation || task.workMode === "ask") family = "conversation";
  else if (task.status === "in_review") family = "review";
  else if (task.workMode === "planning") family = "investigation";
  else {
    for (const [candidate, pattern] of FAMILY_PATTERNS) {
      // Titles name the work; the description often mentions everything.
      if (pattern.test(title)) { family = candidate; break; }
    }
    if (family === "general") {
      for (const [candidate, pattern] of FAMILY_PATTERNS) {
        if (pattern.test(description)) { family = candidate; break; }
      }
    }
  }

  const familyBase: Record<ModelRouterTaskFamily, number> = {
    conversation: 0.3, triage: 0.2, writing: 0.35, review: 0.45, general: 0.45, investigation: 0.55, code_change: 0.55,
  };
  let difficulty = familyBase[family];
  for (const [name, pattern, weight] of HARD_SIGNALS) {
    if (pattern.test(text)) { difficulty += weight; signals.push(name); }
  }
  for (const [name, pattern, weight] of EASY_SIGNALS) {
    if (pattern.test(text)) { difficulty -= weight; signals.push(name); }
  }
  if (text.length > 2500) { difficulty += 0.1; signals.push("long_brief"); }
  else if (text.length < 140) { difficulty -= 0.05; signals.push("short_brief"); }
  if (task.priority === "critical") { difficulty += 0.1; signals.push("high_priority"); }
  if ((task.priorFailedRuns ?? 0) > 0) {
    // A task that already failed once deserves more headroom on the retry.
    difficulty += Math.min(0.3, 0.15 * (task.priorFailedRuns ?? 0));
    signals.push("prior_failures");
  }
  if ((task.commentCount ?? 0) >= 8) { difficulty += 0.05; signals.push("long_thread"); }

  return { family, difficulty: clamp01(difficulty), signals, textLength: text.length };
}

export function effortRank(effort: string | null | undefined): number {
  if (!effort) return MODEL_ROUTER_EFFORT_ORDER.indexOf("medium");
  const index = MODEL_ROUTER_EFFORT_ORDER.indexOf(effort as (typeof MODEL_ROUTER_EFFORT_ORDER)[number]);
  return index === -1 ? MODEL_ROUTER_EFFORT_ORDER.indexOf("medium") : index;
}

export function candidateKey(candidate: Pick<ModelRouterCandidate, "model" | "effort">): string {
  return candidate.effort ? `${candidate.model}@${candidate.effort}` : candidate.model;
}

export interface ModelRouterHeuristicResult {
  candidate: ModelRouterCandidate;
  reason: string;
}

/**
 * RouteLLM-style threshold routing: the cheapest candidate whose capability
 * covers the task's difficulty plus a safety margin. Ties go to the lower
 * effort. With `allowAboveBaseline` off, the baseline's cost rank is a ceiling.
 */
export function heuristicModelRouterDecision(input: {
  features: ModelRouterFeatures;
  candidates: readonly ModelRouterCandidate[];
  baseline: ModelRouterCandidate;
  allowAboveBaseline: boolean;
  margin?: number;
}): ModelRouterHeuristicResult {
  const margin = input.margin ?? 0.1;
  const required = clamp01(input.features.difficulty + margin);
  const pool = input.candidates.filter(
    (candidate) => input.allowAboveBaseline || candidate.costRank <= input.baseline.costRank,
  );
  const sorted = [...pool].sort((a, b) => a.costRank - b.costRank || effortRank(a.effort) - effortRank(b.effort));
  const fit = sorted.find((candidate) => candidate.capability >= required);
  if (fit) {
    return {
      candidate: fit,
      reason: `${input.features.family} task at difficulty ${input.features.difficulty.toFixed(2)} needs capability ${required.toFixed(2)}; ${candidateKey(fit)} is the cheapest that covers it`,
    };
  }
  // Nothing in the allowed pool covers the task: use the most capable allowed option.
  const strongest = [...pool].sort((a, b) => b.capability - a.capability || b.costRank - a.costRank)[0] ?? input.baseline;
  return {
    candidate: strongest,
    reason: `${input.features.family} task at difficulty ${input.features.difficulty.toFixed(2)} exceeds every allowed option; using the strongest, ${candidateKey(strongest)}`,
  };
}

/** Stable 0-99 bucket for the routed/control split. */
export function modelRouterBucket(taskKey: string): number {
  // FNV-1a, so the split is the same on every host and in tests.
  let hash = 0x811c9dc5;
  for (let index = 0; index < taskKey.length; index += 1) {
    hash ^= taskKey.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 100;
}

export type ModelRouterArm = "routed" | "baseline";

export interface ModelRouterDecisionRecord {
  version: 1;
  mode: Exclude<ModelRouterMode, "off">;
  taskKey: string;
  arm: ModelRouterArm;
  /** True when the run actually used `chosen`. Shadow decisions are never applied. */
  applied: boolean;
  chosen: { model: string; effort: string | null };
  /** What the routed arm would pick; equals `chosen` on the routed arm. */
  recommended: { model: string; effort: string | null };
  baseline: { model: string; effort: string | null };
  family: ModelRouterTaskFamily;
  difficulty: number;
  signals: string[];
  decider: "heuristic" | "decision_model" | "pinned";
  decisionInvocationId?: string;
  /** The guidance revision the decision read, when the policy names a guidance document. */
  guidance?: { documentId: string; revision: number; followed: boolean };
  reason: string;
  /** Why the router left the run's model alone, when it did. */
  held?: "human_override" | "session_before_routing";
  decidedAt: string;
  /** Set when a later run reused an earlier run's decision for the same task. */
  pinnedFromRunId?: string;
}

/** Longest guidance sent to the decision model; the rest is cut and the cut is said in the request. */
export const MODEL_ROUTER_GUIDANCE_MAX_CHARS = 12000;

const BASE_INSTRUCTIONS = "An autonomous agent will work on this task. Pick the cheapest model and reasoning effort that will still finish it correctly on the first try. Prefer cheaper options for routine, well-specified work and stronger ones for ambiguous, risky or multi-step work.";
const GUIDANCE_INSTRUCTIONS = "An autonomous agent will work on this task. The person who runs these agents wrote guidance, in `guidance`, on when to use which model and reasoning effort. Follow that guidance first: when it covers this kind of task, pick the option it asks for, or the closest option on offer if that exact one is not listed. Only when the guidance says nothing that applies, pick the cheapest option that will still finish the task correctly on the first try. Never pick an option that is not listed.";

/**
 * The question the router asks the decision model. Each candidate is described
 * in words the guidance is likely to use: its model name, its reasoning effort,
 * whether it is the light model or the full one, and its relative cost.
 */
export function modelRouterDecisionRequest(input: {
  task: ModelRouterTaskInput;
  features: Pick<ModelRouterFeatures, "family" | "difficulty">;
  candidates: readonly ModelRouterCandidate[];
  baseline: Pick<ModelRouterCandidate, "model" | "effort">;
  heuristic: Pick<ModelRouterCandidate, "model" | "effort">;
  guidance?: string | null;
}): { state: Record<string, string | number>; questions: { model: { type: "choice"; instructions: string; criteria: Record<string, string> } } } | null {
  const candidates = input.candidates.slice(0, 20);
  if (candidates.length < 2) return null;
  const criteria = Object.fromEntries(candidates.map((candidate) => {
    const tier = candidate.model === input.baseline.model ? "the agent's full model" : "a lighter, cheaper model";
    const effort = candidate.effort ? `${candidate.effort} reasoning effort` : "the model's default reasoning effort";
    return [
      candidateKey(candidate),
      `${candidate.model} (${tier}) with ${effort}. Relative cost ${candidate.costRank}; suited to work of difficulty up to ${candidate.capability.toFixed(2)} on a 0-1 scale.`,
    ];
  }));
  const guidance = input.guidance?.trim() ?? "";
  const state: Record<string, string | number> = {
    title: input.task.title ?? "",
    description: (input.task.description ?? "").slice(0, 4000),
    taskKind: input.features.family,
    estimatedDifficulty: input.features.difficulty,
    agentDefault: candidateKey(input.baseline),
    localRulesWouldPick: candidateKey(input.heuristic),
  };
  if (guidance) {
    state.guidance = guidance.length > MODEL_ROUTER_GUIDANCE_MAX_CHARS
      ? `${guidance.slice(0, MODEL_ROUTER_GUIDANCE_MAX_CHARS)}\n[guidance cut here for length]`
      : guidance;
  }
  return {
    state,
    questions: { model: { type: "choice", instructions: guidance ? GUIDANCE_INSTRUCTIONS : BASE_INSTRUCTIONS, criteria } },
  };
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, Math.round(value * 1000) / 1000));
}
