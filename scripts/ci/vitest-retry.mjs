// One Vitest retry is a PR, merge-queue, and Cloud readiness safety net for
// contention flakes: a test that fails once under a loaded runner otherwise
// forces a whole-workflow re-run, queue eviction, or failed master deploy.
// Every pass that needed a retry is surfaced by scripts/ci/retry-reporter.mjs;
// tagged Release verification stays at 0.
//
export const vitestRetryEnvName = "PAPERCLIP_VITEST_RETRY";
export const prWorkflowName = "PR";
export const mergeQueueWorkflowName = "Merge queue checks";
export const cloudReadinessWorkflowName = "Cloud readiness";
export const prDefaultVitestRetry = 1;
const defaultRetryWorkflows = new Set([prWorkflowName, mergeQueueWorkflowName, cloudReadinessWorkflowName]);

export function vitestRetryCount(env = process.env) {
  const configured = env[vitestRetryEnvName]?.trim();
  if (configured) {
    const parsed = Number(configured);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new Error(`${vitestRetryEnvName} must be a non-negative integer. Received "${configured}".`);
    }
    return parsed;
  }
  return env.GITHUB_ACTIONS === "true" && defaultRetryWorkflows.has(env.GITHUB_WORKFLOW) ? prDefaultVitestRetry : 0;
}

export function vitestRetryArgs(env = process.env) {
  const count = vitestRetryCount(env);
  return count > 0 ? [`--retry=${count}`] : [];
}

// Report retried passes in any GitHub Actions job, and wherever retry is on.
export function retryReporterEnabled(env = process.env) {
  return env.GITHUB_ACTIONS === "true" || vitestRetryCount(env) > 0;
}
