import { z } from "zod";

export const DEFAULT_RETRO_PROMPT = "You are reviewing a week of coding-agent runs for the person who manages these agents. Below are the runs, how each ended, and the patterns Paperclip already spotted. Suggest at most 5 changes to the instructions the agents get that would most cut failed or wasted runs next week. Each must name the behaviour to change and say exactly what the instruction should say. Skip anything that happened only once unless it was costly. Prefer one sharp rule over several soft ones.";

export const retroPromptSchema = z.object({ prompt: z.string().trim().min(1).max(12_000) });
export const retroDecisionSchema = z.object({ decision: z.enum(["pending", "accepted", "rejected"]) });

export type RetroDecision = z.infer<typeof retroDecisionSchema>["decision"];
export type RetroState = "running" | "completed" | "failed";
export type RetroSeverity = "high" | "medium" | "low";
export type RetroAgentStats = {
  agentId: string;
  name: string;
  runs: number;
  failures: number;
  retries: number;
};
export type RetroSummary = {
  id: string;
  sinceAt: string;
  untilAt: string;
  status: RetroState;
  error: string | null;
  runCount: number;
  issueCount: number;
};
export type RetroSuggestion = {
  id: string;
  agentId: string;
  kind: "prompt" | "skill";
  targetPath: string;
  title: string;
  why: string;
  severity: RetroSeverity;
  occurrences: number;
  diff: string;
  baseRef: string;
  decision: RetroDecision;
  batchId: string | null;
};
export type RetroChangeBatch = {
  id: string;
  title: string;
  status: RetroState;
  error: string | null;
  issueId: string | null;
  diff: string;
};
export type RetroDetail = {
  agents: RetroAgentStats[];
  suggestions: RetroSuggestion[];
  batches: RetroChangeBatch[];
};
export type RetroIndex = { prompt: string; pending: number; retros: RetroSummary[] };
