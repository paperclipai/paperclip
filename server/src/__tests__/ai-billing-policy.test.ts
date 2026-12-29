import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE } from "@paperclipai/shared";
import { assertCompanyAiBillingPolicyAllowsRunEnv } from "../services/ai-billing-policy.js";

function createSubscriptionOnlyDb(): Db {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ aiBillingPolicy: "subscription_only" }],
        }),
      }),
    }),
  } as unknown as Db;
}

describe("ai-billing-policy adapter host-env and paid-key enforcement", () => {
  const db = createSubscriptionOnlyDb();
  const companyId = "company-subscription-only";

  it("blocks Cursor, Kimi, Z.AI, and MiniMax API keys in explicit run env", async () => {
    for (const [key, value] of [
      ["CURSOR_API_KEY", "cur-live"],
      ["CURSOR_AUTH_TOKEN", "cur-tok"],
      ["KIMI_MODEL_API_KEY", "kimi-live"],
      ["KIMI_API_KEY", "kimi-live"],
      ["ZAI_API_KEY", "zai-live"],
      ["MINIMAX_API_KEY", "mm-live"],
    ] as const) {
      await expect(
        assertCompanyAiBillingPolicyAllowsRunEnv(db, companyId, { [key]: value }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
      });
    }
  });

  it("blocks inherited host-env paid credentials across registered local and runner adapters unless explicitly blanked", async () => {
    for (const [adapterType, key] of [
      ["cursor", "CURSOR_API_KEY"],
      ["cursor_cloud", "CURSOR_API_KEY"],
      ["grok_local", "XAI_API_KEY"],
      ["gemini_local", "GEMINI_API_KEY"],
      ["kimi_local", "KIMI_MODEL_API_KEY"],
      ["opencode_local", "OPENROUTER_API_KEY"],
      ["pi_local", "FIREWORKS_API_KEY"],
      ["pi_local", "TOGETHER_API_KEY"],
      ["pi_local", "ZAI_API_KEY"],
      ["pi_local", "MINIMAX_API_KEY"],
      ["pi_local", "CEREBRAS_API_KEY"],
      ["pi_local", "AWS_BEARER_TOKEN_BEDROCK"],
      ["hermes_local", "ZAI_API_KEY"],
      ["acpx_local", "CURSOR_API_KEY"],
      ["paperclip_runner", "CURSOR_API_KEY"],
      ["paperclip_runner", "FIREWORKS_API_KEY"],
    ] as const) {
      await expect(
        assertCompanyAiBillingPolicyAllowsRunEnv(
          db,
          companyId,
          {},
          { hostEnv: { [key]: "host-secret" }, adapterType },
        ),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
      });
      await expect(
        assertCompanyAiBillingPolicyAllowsRunEnv(
          db,
          companyId,
          { [key]: "" },
          { hostEnv: { [key]: "host-secret" }, adapterType },
        ),
      ).resolves.toBeUndefined();
    }
  });
});
