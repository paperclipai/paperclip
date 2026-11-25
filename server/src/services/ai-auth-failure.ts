import { sql, type SQL } from "drizzle-orm";
import { AI_PROVIDERS, AI_CONNECTION_CAPABILITIES, isAiConnectionCompatible, readProviderFailure, type AiConnectionBinding, type AiProvider } from "@paperclipai/shared";

type AuthenticationFailure = {
  errorCode?: string | null;
  resultJson?: unknown;
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

/** A personal model credential gap is repairable without changing other secrets. */
function missingPersonalAiCredentialProvider(run: AuthenticationFailure): AiProvider | undefined {
  if (run.errorCode !== "configuration_incomplete") return undefined;
  const gap = record(record(run.resultJson)?.configurationIncomplete);
  if (gap?.reason !== "secret_binding_missing" || !Array.isArray(gap.missingBindings) || !gap.missingBindings.length) return undefined;
  if (typeof gap.agentId !== "string" || !gap.agentId) return undefined;
  const missingBindings = gap.missingBindings;
  return AI_PROVIDERS.find(provider => {
    const keys = new Set(Object.values(AI_CONNECTION_CAPABILITIES[provider].methods).map(method => method.envKey));
    return missingBindings.every((value: unknown) => {
      const binding = record(value);
      return binding?.bindingType === "user_secret_ref"
        // Account repair replaces this agent's model credential. It cannot
        // satisfy project, environment, routine, or another agent's bindings.
        && binding.consumerType === "agent" && binding.consumerId === gap.agentId
        && ["user_secret_missing", "secret_inactive"].includes(String(binding.errorCode))
        && typeof binding.envKey === "string" && keys.has(binding.envKey)
        && binding.configPath === `env.${binding.envKey}`;
    });
  });
}

export function isAiConnectionConfigurationFailure(run: AuthenticationFailure): boolean {
  return run.errorCode === "configuration_incomplete" && (
    record(record(run.resultJson)?.configurationIncomplete)?.reason === "ai_connection_unavailable"
    || Boolean(missingPersonalAiCredentialProvider(run))
  );
}

/** Driver names that identify the same account as the Connections provider. */
const AUTHENTICATION_PROVIDERS = new Map<string, AiProvider>([
  ["claude", "anthropic"], ["codex", "openai"], ["grok", "xai"],
  ["gemini", "google"], ["antigravity", "google"], ["copilot", "github"],
]);

function authenticationProvider(run: AuthenticationFailure): AiProvider | undefined {
  const failure = readProviderFailure(record(run.resultJson)?.providerFailure);
  if (failure?.category !== "authentication") return undefined;
  return AI_PROVIDERS.find(provider => provider === failure.provider) ?? AUTHENTICATION_PROVIDERS.get(failure.provider);
}

export function isAiAuthenticationRepairable(run: AuthenticationFailure, provider?: AiProvider): boolean {
  const failure = readProviderFailure(record(run.resultJson)?.providerFailure);
  if (failure?.provider === "sandbox") return false;
  const failedProvider = authenticationProvider(run);
  if (provider && failedProvider && provider !== failedProvider) return false;
  return Boolean(failedProvider) || isAiAuthenticationFailure(run.errorCode) || isAiConnectionConfigurationFailure(run);
}

const AI_AUTH_REQUIRED_PROVIDER_SQL_REGEX = "^(acpx|claude|codex|grok|opencode|gemini|kimi|pi|cursor|copilot)_auth_required$";
const AI_AUTH_REQUIRED_PROVIDER_RE = new RegExp(AI_AUTH_REQUIRED_PROVIDER_SQL_REGEX, "i");
export const AI_AUTH_FAILURE_CODES = [
  "adapter_auth_missing",
  "provider_invalid_credentials",
  "authentication_required",
  "auth_required",
  "refresh_token_reused",
  "refresh_token_expired",
  "refresh_token_invalidated",
] as const;

/** Provider authentication signals only. Tool authorization and quotas need different repairs. */
export function isAiAuthenticationFailure(code: string | null | undefined): boolean {
  return Boolean(code && (
    AI_AUTH_REQUIRED_PROVIDER_RE.test(code)
    || (AI_AUTH_FAILURE_CODES as readonly string[]).includes(code)
  ));
}

/** SQL twin for `isAiAuthenticationFailure(code)` so batched SQL gates cannot drift from the JS classifier. */
export function isAiAuthenticationFailureSql(errorCodeExpr: SQL): SQL {
  const codes = sql.join(AI_AUTH_FAILURE_CODES.map((code) => sql`${code}`), sql`, `);
  return sql`(${errorCodeExpr} in (${codes}) or ${errorCodeExpr} ~* ${AI_AUTH_REQUIRED_PROVIDER_SQL_REGEX})`;
}

export function isAiAuthenticationFailureRun(run: AuthenticationFailure): boolean {
  return isAiAuthenticationFailure(run.errorCode) || Boolean(authenticationProvider(run));
}

/** Only a persisted blocked classification confirms that an inline repair owns recovery. */
export function isAiAuthenticationBlocked(run: (AuthenticationFailure & { livenessState?: string | null }) | null | undefined): boolean {
  return run?.livenessState === "blocked" && isAiAuthenticationRepairable(run);
}

export const PROVIDER_ACCESS_FAILURE_CATEGORIES = ["authentication", "permission"] as const;

/** Whether a failed run requires an AI account sign-in or reconnect (excludes sandbox and permission denials). */
export function isAiAuthenticationActionRequired(run: AuthenticationFailure | null | undefined): boolean {
  if (!run) return false;
  const failure = readProviderFailure(record(run.resultJson)?.providerFailure);
  if (failure?.provider === "sandbox") return false;
  return isAiAuthenticationRepairable(run) || failure?.category === "authentication";
}

/** Any provider authentication or permission refusal requires user action before retrying. */
export function isProviderAccessActionRequired(run: AuthenticationFailure | null | undefined): boolean {
  if (!run) return false;
  const failure = readProviderFailure(record(run.resultJson)?.providerFailure);
  if (failure && (PROVIDER_ACCESS_FAILURE_CATEGORIES as readonly string[]).includes(failure.category)) return true;
  return isAiAuthenticationRepairable(run);
}

/** SQL twin for `result_json.providerFailure.category` access refusals in automatic-continuation queries. */
export function providerAccessFailureSql(alias: string): SQL {
  const categories = sql.join(PROVIDER_ACCESS_FAILURE_CATEGORIES.map(value => sql`${value}`), sql`, `);
  return sql`coalesce(${sql.raw(`${alias}.result_json`)}#>>'{providerFailure,category}', '') in (${categories})`;
}

/** Suppress immediate release-time recovery for blocked or failed provider access runs. */
export function isProviderAccessRecoverySuppressed(
  run: (AuthenticationFailure & { livenessState?: string | null }) | null | undefined,
): boolean {
  return (run?.livenessState === "blocked" || run?.livenessState === "failed") && isProviderAccessActionRequired(run);
}

export function aiBindingForAuthRecovery(
  adapterType: string,
  config: Record<string, unknown>,
  failure?: AuthenticationFailure,
): AiConnectionBinding | undefined {
  if (failure?.errorCode === "configuration_incomplete" && !isAiConnectionConfigurationFailure(failure)) return undefined;
  const missingProvider = failure ? missingPersonalAiCredentialProvider(failure) : undefined;
  const failedProvider = failure ? authenticationProvider(failure) : undefined;
  for (const provider of AI_PROVIDERS) {
    if (missingProvider && missingProvider !== provider) continue;
    if (failedProvider && failedProvider !== provider) continue;
    for (const method of ["subscription", "api_key"] as const) {
      if (!AI_CONNECTION_CAPABILITIES[provider].methods[method]) continue;
      // Recovery presents a concrete sign-in method. A responsible-user binding
      // normally follows any compatible default, so check exact metadata first.
      if (isAiConnectionCompatible({ provider, method }, adapterType, config.model, config.provider, config.acpxAgent)) {
        return { provider, method, mode: "responsible_user" };
      }
    }
  }
  return undefined;
}
