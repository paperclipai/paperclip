import {
  ADAPTER_AUTH_MISSING_CHECK_CODE,
  agentHarnessType,
  agentRunner,
  isEnvironmentDriverSupportedForAdapter,
  type AdapterEnvironmentTestResult,
  type AgentRunnerChoice,
  type Environment,
} from "@paperclipai/shared";

export const ONBOARDING_CONNECTION_TEST_TIMEOUT_MS = 120_000;

/**
 * Resolve the runner sent on onboarding adapter test and save requests.
 *
 * When the user leaves runner selection on `auto`, preserve a saved agent's
 * current runner unless the target environment driver does not support that
 * legacy adapter (for example `plugin`, which only supports Paperclip Runner
 * and rejects explicit `legacy` requests with HTTP 422).
 */
export function resolveOnboardingRunner(input: {
  runner: AgentRunnerChoice;
  existingAgent?: { adapterType: string; adapterConfig: Record<string, unknown> } | null;
  adapterType: string;
  environmentDriver?: Environment["driver"] | null;
}): AgentRunnerChoice {
  const inherited =
    input.existingAgent &&
    input.runner === "auto" &&
    agentHarnessType(input.existingAgent.adapterType, input.existingAgent.adapterConfig) === input.adapterType
      ? agentRunner(input.existingAgent.adapterType)
      : input.runner;
  if (
    inherited === "legacy" &&
    input.runner === "auto" &&
    input.environmentDriver &&
    !isEnvironmentDriverSupportedForAdapter(input.adapterType, input.environmentDriver)
  ) {
    return "auto";
  }
  return inherited;
}

/**
 * Resolve the `runner` field sent on `agentsApi.update` during onboarding.
 *
 * When a saved legacy Claude/Codex agent is updated with `runner: "auto"` on an
 * environment whose driver rejects legacy adapters (e.g. `plugin`), send
 * `runner: "auto"` so the server re-resolves Paperclip Runner instead of
 * keeping or re-sending `runner: "legacy"`.
 */
export function resolveOnboardingUpdateRunner(input: {
  runner: AgentRunnerChoice;
  existingAgent?: { adapterType: string; adapterConfig: Record<string, unknown> } | null;
  adapterType: string;
  environmentDriver?: Environment["driver"] | null;
}): AgentRunnerChoice | undefined {
  if (!["codex_local", "claude_local"].includes(input.adapterType)) return undefined;
  const resolved = resolveOnboardingRunner(input);
  if (resolved !== "auto") return resolved;
  const upgradingIncompatibleLegacy = Boolean(
    input.existingAgent &&
    input.runner === "auto" &&
    agentHarnessType(input.existingAgent.adapterType, input.existingAgent.adapterConfig) === input.adapterType &&
    agentRunner(input.existingAgent.adapterType) === "legacy",
  );
  return upgradingIncompatibleLegacy ? "auto" : undefined;
}

/**
 * Whether an adapter environment test result blocks creating the onboarding
 * agent. True on `status === "fail"` and on `warn`/`pass` results carrying
 * `ADAPTER_AUTH_MISSING_CHECK_CODE`.
 */
export function blocksAgentCreate(result: AdapterEnvironmentTestResult): boolean {
  if (result.status === "fail") return true;
  return result.checks.some((check) => check.code === ADAPTER_AUTH_MISSING_CHECK_CODE);
}

/** Bound the entire check, including environment preparation and response parsing. */
export async function runOnboardingConnectionTest<T>(
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      const error = new Error("The connection test took too long. Try connecting again.");
      reject(error);
      controller.abort(error);
    }, ONBOARDING_CONNECTION_TEST_TIMEOUT_MS);
  });
  try {
    return await Promise.race([operation(controller.signal), deadline]);
  } finally {
    clearTimeout(timeout);
  }
}
