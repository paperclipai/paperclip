import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies } from "@paperclipai/db";
import {
  AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE,
  type AiBillingPolicy,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { aiConnectionConfigurationFailure } from "./ai-connection-configuration-failure.js";

const PI_PAID_PROVIDER_API_KEY_ENV_VARS = [
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_ACCESS_TOKEN",
  "XAI_API_KEY",
  "GROQ_API_KEY",
  "CEREBRAS_API_KEY",
  "MISTRAL_API_KEY",
  "DEEPSEEK_API_KEY",
  "NVIDIA_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "AI_GATEWAY_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "MOONSHOT_API_KEY",
  "HF_TOKEN",
  "FIREWORKS_API_KEY",
  "TOGETHER_API_KEY",
  "BASETEN_API_KEY",
  "OPENCODE_API_KEY",
  "KIMI_API_KEY",
  "KIMI_MODEL_API_KEY",
  "META_API_KEY",
  "CLOUDFLARE_API_KEY",
  "XIAOMI_API_KEY",
  "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  "ANT_LING_API_KEY",
  "QWEN_TOKEN_PLAN_API_KEY",
  "QWEN_TOKEN_PLAN_CN_API_KEY",
  "TYPESAFE_API_KEY",
  "RADIUS_API_KEY",
  "COPILOT_GITHUB_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "PERPLEXITY_API_KEY",
  "COHERE_API_KEY",
] as const;

/**
 * Paid API key and metered cloud credential environment variables that must not
 * be used when a company enforces `aiBillingPolicy = "subscription_only"`.
 * Kept standalone (no import from `ai-connection-runtime.ts`) to avoid a module
 * initialization cycle (`ai-connection-runtime` -> `ai-connections` -> here).
 */
export const PAID_AI_API_KEY_ENV_VARS = [
  ...PI_PAID_PROVIDER_API_KEY_ENV_VARS,
  "CODEX_API_KEY",
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "GROK_API_KEY",
  "PAPERCLIP_AI_PROVIDER_KEY",
  "PAPERCLIP_AI_PROXY_TOKEN",
  "PAPERCLIP_OPENROUTER_PROXY_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
] as const;

const PAID_CLOUD_ROUTING_FLAG_ENV_VARS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "GOOGLE_GENAI_USE_VERTEXAI",
] as const;

const RUNNER_PAID_HOST_KEYS = [
  ...PI_PAID_PROVIDER_API_KEY_ENV_VARS,
  "CODEX_API_KEY",
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "GROK_API_KEY",
] as const;

const HOST_FALLBACK_KEYS_BY_ADAPTER: Record<string, readonly string[]> = {
  codex_local: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  claude_local: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  cursor: ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN", "OPENAI_API_KEY"],
  cursor_cloud: ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"],
  gemini_local: [
    "GEMINI_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_CLOUD_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_ACCESS_TOKEN",
  ],
  grok_local: ["XAI_API_KEY", "GROK_API_KEY"],
  kimi_local: ["KIMI_MODEL_API_KEY", "KIMI_API_KEY", "MOONSHOT_API_KEY"],
  opencode_local: [
    "OPENROUTER_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "GEMINI_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "XAI_API_KEY",
    "GROQ_API_KEY",
    "OPENCODE_API_KEY",
    "DEEPSEEK_API_KEY",
    "MISTRAL_API_KEY",
    "FIREWORKS_API_KEY",
    "TOGETHER_API_KEY",
    "ZAI_API_KEY",
    "MINIMAX_API_KEY",
    "KIMI_API_KEY",
    "CEREBRAS_API_KEY",
    "AZURE_OPENAI_API_KEY",
    "PERPLEXITY_API_KEY",
    "COHERE_API_KEY",
  ],
  pi_local: PI_PAID_PROVIDER_API_KEY_ENV_VARS,
  hermes_local: [
    "ANTHROPIC_API_KEY",
    "OPENROUTER_API_KEY",
    "OPENAI_API_KEY",
    "ZAI_API_KEY",
    "KIMI_API_KEY",
    "MINIMAX_API_KEY",
  ],
  copilot_runtime: ["COPILOT_GITHUB_TOKEN"],
  antigravity_runtime: ["GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_API_KEY"],
  acpx_local: RUNNER_PAID_HOST_KEYS,
  paperclip_runner: RUNNER_PAID_HOST_KEYS,
};

function isTruthyEnvFlag(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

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
  options: { hostEnv?: Record<string, string | undefined>; adapterType?: string | null } = {},
): Promise<void> {
  const foundKey = PAID_AI_API_KEY_ENV_VARS.find((key) => {
    const value = env[key];
    return typeof value === "string" && value.trim().length > 0;
  });
  const foundRoutingFlag = !foundKey
    ? PAID_CLOUD_ROUTING_FLAG_ENV_VARS.find((key) => isTruthyEnvFlag(env[key]))
    : undefined;
  // Check adapter-specific host env keys when not explicitly blanked (managed
  // subscription connections blank AI_AUTH_ENV_KEYS in prepareManagedAiRuntime).
  const adapterHostKeys = options.adapterType
    ? HOST_FALLBACK_KEYS_BY_ADAPTER[options.adapterType]
    : undefined;
  const hostFallbackKey =
    !foundKey &&
    !foundRoutingFlag &&
    options.hostEnv &&
    adapterHostKeys
      ? adapterHostKeys.find((key) => {
          const explicit = env[key];
          if (explicit === "") return false;
          const hostVal = options.hostEnv?.[key];
          return typeof hostVal === "string" && hostVal.trim().length > 0;
        })
      : undefined;

  const blockedKey = foundKey ?? foundRoutingFlag ?? hostFallbackKey;
  if (!blockedKey) return;
  const policy = await getCompanyAiBillingPolicy(db, companyId);
  if (policy !== "subscription_only") return;

  throw aiConnectionConfigurationFailure(
    AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE,
    `Company AI billing policy is set to Subscription-only. Raw paid API key or cloud credential (${blockedKey}) cannot be used for run execution.`,
  );
}
