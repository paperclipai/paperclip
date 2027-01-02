import { recorder } from "./record.mjs";
import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function buildProfileStepSummary(env = process.env, now = Math.floor(Date.now() / 1000)) {
  const key = `${env.GITHUB_REPOSITORY}:${env.GITHUB_RUN_ID}:${env.GITHUB_RUN_ATTEMPT}`;
  const traceId = createHash("sha256").update(key).digest("hex").slice(0, 32);
  const team = env.HONEYCOMB_TEAM?.trim();
  const environment = env.HONEYCOMB_ENVIRONMENT?.trim();
  const dataset = env.HONEYCOMB_CI_DATASET?.trim();
  // This job does not know when the last parallel lane will finish. A bounded
  // search window includes queued jobs; the exporter writes the exact range.
  const params = new URLSearchParams({ trace_id: traceId, trace_start_ts: String(now - 86400), trace_end_ts: String(now + 86400) });
  const linkLine = team && environment && dataset
    ? `[Open the Honeycomb waterfall](https://ui.honeycomb.io/${encodeURIComponent(team)}/environments/${encodeURIComponent(environment)}/datasets/${encodeURIComponent(dataset)}/trace?${params})`
    : `Trace ID: \`${traceId}\``;
  return `### Full CI profile\n\n${linkLine}\n\n` +
    "The trace becomes available after this attempt completes and the CI profile exporter finishes. Keep the profile-ci label on the PR until then.\n";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  recorder("profile")({ kind: "job", start: Date.now() });
  if (process.env.PAPERCLIP_CI_PROFILE_JOB === "policy" && process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, buildProfileStepSummary(process.env));
  }
}
