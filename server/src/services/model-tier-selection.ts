import { and, eq, sql } from "drizzle-orm";
import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import {
  MODEL_TIER_EFFORT_KEYS,
  MODEL_TIER_SELECTION_CONTEXT_KEY,
  modelTiersForAdapter,
  readAgentModelTiers,
  readModelTierSelection,
  tierModelFor,
  type ModelTierAdapterType,
  type ModelTierSelection,
} from "@paperclipai/shared";
import { resolveGitHubRunModelTier } from "./chat-channels/github/model-tier.js";

type Agent = typeof agents.$inferSelect;
type Run = typeof heartbeatRuns.$inferSelect;

export type RunModelTier = {
  selection: ModelTierSelection;
  adapterConfigOverrides: Record<string, unknown>;
};

/**
 * The model and effort a run uses for its tier, or null when the agent has no tiers for this engine or the run
 * reviews no pull request. The tier saved on the run (from a first claim, a retry or an escalation) is reused;
 * otherwise it is scored now and saved, so a retry never scores it again.
 */
export async function prepareRunModelTier(db: Db, input: {
  run: Run;
  /** The agent as this run executes it. */
  agent: Agent;
  context: Record<string, unknown>;
  issueId: string | null;
  now: Date;
  fetchImpl?: typeof fetch;
}): Promise<RunModelTier | null> {
  const tiers = modelTiersForAdapter(readAgentModelTiers(input.agent.runtimeConfig), input.agent.adapterType);
  if (!tiers) return null;
  let selection = readModelTierSelection(input.context);
  if (!selection) {
    if (!input.issueId) return null;
    selection = await resolveGitHubRunModelTier(db, { run: input.run, issueId: input.issueId, now: input.now, fetchImpl: input.fetchImpl });
    if (!selection) return null;
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ [MODEL_TIER_SELECTION_CONTEXT_KEY]: selection })}::jsonb` })
      .where(and(eq(heartbeatRuns.id, input.run.id), eq(heartbeatRuns.companyId, input.run.companyId)));
    input.context[MODEL_TIER_SELECTION_CONTEXT_KEY] = selection;
  }
  const tierModel = tierModelFor(tiers, selection.tier);
  const effortKey = MODEL_TIER_EFFORT_KEYS[input.agent.adapterType as ModelTierAdapterType];
  return {
    selection,
    adapterConfigOverrides: {
      model: tierModel.model,
      ...(tierModel.effort ? { [effortKey]: tierModel.effort } : {}),
    },
  };
}
