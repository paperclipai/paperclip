import { z } from "zod";
import type { TaskInterruptionPresentation } from "../types/execution-projection.js";

export const connectionsSearchInputSchema = z.object({
  query: z.string().trim().max(4000).default(""),
  retryProviderChoice: z.boolean().optional().describe("Only when the user explicitly asks to reconsider a previous provider choice or decline"),
}).strict();

export const connectionRequestInputSchema = z.object({
  service: z.string().trim().min(1).max(120),
  connectionId: z.string().guid().optional().describe("Reuse this saved connection; never create a replacement gateway"),
  toolNames: z.array(z.string().trim().min(1).max(160)).min(1).max(20).refine(names => new Set(names).size === names.length, "Requested tools must be unique").optional().describe("Exact indexed tool names needed by this agent; writes require approval"),
  selectionInteractionId: z.string().guid().optional(),
  targetService: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/).optional().describe("App slug returned by search only when the user explicitly named this external provider"),
}).strict();

export const completeConnectionIntentSchema = z.object({
  connectionId: z.string().guid(),
}).strict();

export const declineConnectionIntentSchema = z.object({
  reason: z.string().trim().max(4000).optional(),
}).strict();

export function isRetiredSatisfiedConnectionIntent(interaction: {
  status?: string | null;
  result?: unknown;
} | null | undefined): boolean {
  if (!interaction || interaction.status !== "expired") return false;
  if (!interaction.result || typeof interaction.result !== "object" || Array.isArray(interaction.result)) return false;
  const result = interaction.result as { outcome?: unknown; connectionId?: unknown };
  return result.outcome === "expired" && typeof result.connectionId === "string" && result.connectionId.length > 0;
}

export function isSatisfiedConnectionIntent(
  interaction: {
    status?: string | null;
    payload?: unknown;
    result?: unknown;
  } | null | undefined,
  options?: {
    purpose?: "tool" | "channel" | "ai";
    excludeAgentSetup?: boolean;
  },
): boolean {
  if (!interaction) return false;
  if (options?.purpose !== undefined || options?.excludeAgentSetup) {
    const payload =
      interaction.payload && typeof interaction.payload === "object" && !Array.isArray(interaction.payload)
        ? (interaction.payload as { purpose?: unknown; agentSetup?: unknown })
        : {};
    if (options.purpose !== undefined && payload.purpose !== options.purpose) return false;
    if (options.excludeAgentSetup && payload.agentSetup === true) return false;
  }
  return interaction.status === "accepted" || isRetiredSatisfiedConnectionIntent(interaction);
}

export function projectRepairedAiAuthInterruption(
  presentation: TaskInterruptionPresentation,
): TaskInterruptionPresentation {
  const { providerFailure: _pf, runtimeSecretFailure: _rsf, ...rest } = presentation;
  const nextUserAction = rest.userAction === "reconnect" ? null : rest.userAction;
  const hasRemainingInterruption =
    Boolean(nextUserAction)
    || Boolean(rest.recoveryStep)
    || Boolean(rest.retryWait)
    || Boolean(rest.workspaceFailure)
    || Boolean(rest.setupFailure)
    || Boolean(rest.projectAccess);
  if (hasRemainingInterruption) {
    return {
      ...rest,
      userAction: nextUserAction,
      ...(nextUserAction
        ? {}
        : {
            responsibility: "system",
            state: rest.state === "waiting_for_user" ? "failed" : rest.state,
          }),
    };
  }
  return {
    ...rest,
    responsibility: "system",
    state: "resolved",
    userAction: null,
    canRetry: false,
  };
}

export type ConnectionsSearchInput = z.infer<typeof connectionsSearchInputSchema>;
export type ConnectionRequestInput = z.infer<typeof connectionRequestInputSchema>;
export type CompleteConnectionIntent = z.infer<typeof completeConnectionIntentSchema>;
export type DeclineConnectionIntent = z.infer<typeof declineConnectionIntentSchema>;
