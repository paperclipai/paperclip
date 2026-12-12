import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies } from "@paperclipai/db";
import {
  AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE,
  type AiBillingPolicy,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { aiConnectionConfigurationFailure } from "./ai-connection-configuration-failure.js";

export const PAID_AI_API_KEY_ENV_VARS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
  "PAPERCLIP_HOSTED_AI_TOKEN",
  "PAPERCLIP_CLOUD_AI_TOKEN",
] as const;

export async function getCompanyAiBillingPolicy(db: Db, companyId: string): Promise<AiBillingPolicy> {
  const [row] = await db
    .select({ aiBillingPolicy: companies.aiBillingPolicy })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);
  return row?.aiBillingPolicy === "subscription_only" ? "subscription_only" : "allow_paid";
}

export function isPaidAiBillingMethod(input: {
  method?: string | null;
  provider?: string | null;
  routing?: unknown;
}): boolean {
  if (input.method !== "subscription") return true;
  if (input.provider === "openrouter") return true;
  if (input.routing) return true;
  return false;
}

export async function assertCompanyAiBillingPolicyAllowsConnection(
  db: Db,
  companyId: string,
  input: { method?: string | null; provider?: string | null; routing?: unknown },
  options: { forRunAdmission?: boolean } = {},
): Promise<void> {
  if (!isPaidAiBillingMethod(input)) return;
  const policy = await getCompanyAiBillingPolicy(db, companyId);
  if (policy !== "subscription_only") return;

  const message =
    "Company AI billing policy is set to Subscription-only. Paid API keys and Cloud hosted / OpenRouter credits are blocked with zero paid fallback.";
  if (options.forRunAdmission) {
    throw aiConnectionConfigurationFailure(AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE, message);
  }
  throw unprocessable(message, { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE });
}

export async function assertCompanyAiBillingPolicyAllowsRunEnv(
  db: Db,
  companyId: string,
  env: Record<string, unknown>,
): Promise<void> {
  const foundKey = PAID_AI_API_KEY_ENV_VARS.find((key) => {
    const value = env[key];
    return typeof value === "string" && value.trim().length > 0;
  });
  if (!foundKey) return;
  const policy = await getCompanyAiBillingPolicy(db, companyId);
  if (policy !== "subscription_only") return;

  throw aiConnectionConfigurationFailure(
    AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE,
    `Company AI billing policy is set to Subscription-only. Raw paid API key or hosted credit (${foundKey}) cannot be used for run execution.`,
  );
}
