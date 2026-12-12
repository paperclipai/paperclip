import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies } from "@paperclipai/db";
import {
  AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE,
  type AiBillingPolicy,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { aiConnectionConfigurationFailure } from "./ai-connection-configuration-failure.js";
import { AI_AUTH_ENV_KEYS } from "./ai-connection-runtime.js";

const NON_PAID_AI_AUTH_ENV_KEYS = new Set<string>([
  "CLAUDE_CODE_OAUTH_TOKEN",
  "PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET",
  "CODEX_HOME",
  "GROK_HOME",
  "GEMINI_HOME",
  "HERMES_HOME",
  "CLAUDE_CONFIG_DIR",
  "OPENCODE_AUTH_JSON",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "PAPERCLIP_CODEX_PROVIDERS",
  "PAPERCLIP_OPENCODE_PROVIDERS",
  "PAPERCLIP_PI_PROVIDERS",
  "PAPERCLIP_AI_PROVIDER_URL",
  "PAPERCLIP_OPENROUTER_PROXY_URL",
  "GOOGLE_GEMINI_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_BASE_URL",
  "OPENAI_BASE_URL",
  "XAI_BASE_URL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
]);

const EXTRA_PAID_AI_ENV_KEYS = [
  "DEEPSEEK_API_KEY",
  "MISTRAL_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "PERPLEXITY_API_KEY",
  "COHERE_API_KEY",
] as const;

export const PAID_AI_API_KEY_ENV_VARS: readonly string[] = Array.from(
  new Set([
    ...AI_AUTH_ENV_KEYS.filter((key) => !NON_PAID_AI_AUTH_ENV_KEYS.has(key)),
    ...EXTRA_PAID_AI_ENV_KEYS,
  ]),
);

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
  usePaidCredits?: boolean | null;
}): boolean {
  if (input.method !== "subscription") return true;
  if (input.provider === "openrouter") return true;
  if (input.routing) return true;
  if (input.usePaidCredits === true) return true;
  // Google Antigravity subscriptions default usePaidCredits to true when unset.
  if (input.provider === "google" && input.usePaidCredits !== false) return true;
  return false;
}

export async function assertCompanyAiBillingPolicyAllowsConnection(
  db: Db,
  companyId: string,
  input: {
    method?: string | null;
    provider?: string | null;
    routing?: unknown;
    usePaidCredits?: boolean | null;
  },
  options: { forRunAdmission?: boolean } = {},
): Promise<void> {
  if (!isPaidAiBillingMethod(input)) return;
  const policy = await getCompanyAiBillingPolicy(db, companyId);
  if (policy !== "subscription_only") return;

  const message =
    "Company AI billing policy is set to Subscription-only. Paid API keys, paid Google credits, and Cloud hosted / OpenRouter credits are blocked with zero paid fallback.";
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
    `Company AI billing policy is set to Subscription-only. Raw paid API key or cloud credential (${foundKey}) cannot be used for run execution.`,
  );
}
