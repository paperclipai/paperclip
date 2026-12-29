import type { AdapterBillingType } from "@paperclipai/adapter-utils";
import { parseObject } from "@paperclipai/adapter-utils/server-utils";
import { isClaudeModelId } from "./model-order.js";

export function resolveManagedApiKeyBilling(
  config: Record<string, unknown>,
): { provider: string; biller: string; billingType: AdapterBillingType; preferRequestedModel: true } | null {
  const connection = parseObject(config.managedAiConnection);
  const provider = typeof connection.provider === "string" ? connection.provider.trim() : "";
  if (connection.method !== "api_key" || !provider) return null;
  const routingKind = parseObject(config.managedAiRouting).kind;
  return {
    provider: routingKind === "boundless" ? "boundless" : provider,
    biller:
      routingKind === "bedrock"
        ? "aws_bedrock"
        : routingKind === "boundless"
          ? "boundless"
          : provider,
    billingType: "metered_api",
    preferRequestedModel: true,
  };
}

export function resolveEnvBillingIdentity(
  readEnvValue: (key: string) => string,
): { provider: string; biller: string; billingType: AdapterBillingType } {
  const bedrockFlag = readEnvValue("CLAUDE_CODE_USE_BEDROCK");
  const bedrock = bedrockFlag === "1" || bedrockFlag === "true" || Boolean(readEnvValue("ANTHROPIC_BEDROCK_BASE_URL"));
  const billingType: AdapterBillingType = bedrock
    ? "metered_api"
    : readEnvValue("ANTHROPIC_API_KEY")
    ? "api"
    : "subscription";
  return {
    provider: "anthropic",
    biller: bedrock ? "aws_bedrock" : "anthropic",
    billingType,
  };
}

interface ServedRecord {
  provider?: string | null;
  biller?: string | null;
  model?: string | null;
  usageByModel?: Array<{ model: string }>;
  resultJson?: Record<string, unknown> | null;
}

/**
 * Claude Code can point at an Anthropic-compatible gateway that serves other
 * models. When no model the session reports is a Claude model, Paperclip cannot
 * tell who served the run, so it records the provider and biller as unknown.
 */
export function labelServedProvider<T extends ServedRecord>(record: T): T {
  if (record.provider !== "anthropic") return record;
  const reported = record.usageByModel?.map((part) => part.model)
    ?? Object.keys(parseObject(record.resultJson?.modelUsage));
  const models = reported.length > 0 ? reported : [record.model ?? ""];
  const servedByOther = models.every((model) => model.trim() && model !== "mixed" && !isClaudeModelId(model));
  return servedByOther ? { ...record, provider: "unknown", biller: "unknown" } : record;
}
