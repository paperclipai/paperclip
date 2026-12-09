import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { attachLiveRunOutputRedactor } from "../run-secret-redaction.js";
import { secretFreshEnvironmentBindings } from "../secret-fresh-capability.js";

function bindings(env: Record<string, unknown>) {
  return secretFreshEnvironmentBindings(Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  ));
}

export function reachableSecretFreshEnvironment<T extends Record<string, unknown>>(
  target: AdapterExecutionTarget | null | undefined,
  env: T,
): T {
  if (target?.kind !== "remote" || (target.transport === "sandbox" && target.runnerTask)) return env;
  const reachable = { ...env };
  for (const binding of bindings(env)) {
    delete reachable[binding.urlKey];
    delete reachable[binding.tokenKey];
  }
  return reachable;
}

export function maskRefreshedSecretOutput(
  runId: string,
  env: Record<string, unknown>,
  maskOutput: (values: readonly string[]) => void,
) {
  if (bindings(env).length > 0) attachLiveRunOutputRedactor(runId, maskOutput);
}
