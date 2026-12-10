// One Vitest retry is a PR-only safety net for contention flakes: a test that
// fails once under a loaded runner otherwise forces a whole-workflow re-run.
// Every pass that needed a retry is surfaced by scripts/ci/retry-reporter.mjs.
//
export const vitestRetryEnvName = "PAPERCLIP_VITEST_RETRY";
export const prWorkflowName = "PR";
export const prDefaultVitestRetry = 1;

export function vitestRetryCount(env = process.env) {
  if (env.GITHUB_ACTIONS === "true" && env.GITHUB_EVENT_NAME === "merge_group") return 0;
  const configured = env[vitestRetryEnvName]?.trim();
  if (configured) {
    const parsed = Number(configured);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new Error(`${vitestRetryEnvName} must be a non-negative integer. Received "${configured}".`);
    }
    return parsed;
  }
  return env.GITHUB_ACTIONS === "true" && env.GITHUB_WORKFLOW === prWorkflowName ? prDefaultVitestRetry : 0;
}

export function vitestRetryArgs(env = process.env) {
  const count = vitestRetryCount(env);
  return count > 0 ? [`--retry=${count}`] : [];
}

// Report retried passes in any GitHub Actions job, and wherever retry is on.
export function retryReporterEnabled(env = process.env) {
  return env.GITHUB_ACTIONS === "true" || vitestRetryCount(env) > 0;
}
