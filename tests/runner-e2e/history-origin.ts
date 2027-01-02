export const DEFAULT_RUNNER_E2E_HISTORY_ORIGIN = "https://history.example.test";

export const RUNNER_E2E_HISTORY_ORIGIN_ENV_VARS = [
  "PAPERCLIP_EVALS_HISTORY_ORIGIN",
  "RUNNER_E2E_HISTORY_PUBLIC_BASE_URL",
  "PAPERCLIP_RUNNER_E2E_HISTORY_PUBLIC_BASE_URL",
] as const;

export function normalizeRunnerE2EHistoryBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("History origin must be a credential-free HTTPS URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("History origin must be a credential-free HTTPS URL");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("History origin must be a credential-free HTTPS URL");
  }
  return parsed.href.replace(/\/+$/, "");
}

export function resolveConfiguredRunnerE2EHistoryBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const name of RUNNER_E2E_HISTORY_ORIGIN_ENV_VARS) {
    const value = env[name]?.trim();
    if (value) return normalizeRunnerE2EHistoryBaseUrl(value);
  }
  return null;
}

export function resolveRunnerE2EHistoryRoot(
  env: NodeJS.ProcessEnv = process.env,
  options: { fallbackOrigin?: string | null } = {},
): string | null {
  const configured = resolveConfiguredRunnerE2EHistoryBaseUrl(env);
  const base = configured ?? (options.fallbackOrigin ? normalizeRunnerE2EHistoryBaseUrl(options.fallbackOrigin) : null);
  if (!base) return null;
  return base.endsWith("/runner-e2e") ? `${base}/` : `${base}/runner-e2e/`;
}
