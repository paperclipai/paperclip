import { serverEnvironmentForRuns } from "./host-process-policy.js";

export async function readProviderSetting(env: Record<string, string>, name: string): Promise<{
  text: string | undefined;
  resolveEnv: (placeholder: string) => string | undefined;
}> {
  const suppliedByRun = env[name] !== undefined;
  const fallback = suppliedByRun ? await serverEnvironmentForRuns() : process.env;
  return {
    text: suppliedByRun ? env[name] : process.env[name],
    resolveEnv: (placeholder) => env[placeholder] ?? fallback[placeholder],
  };
}
