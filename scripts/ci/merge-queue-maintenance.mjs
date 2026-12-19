import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { createActionsReader } from "../github-actions-reader.mjs";
import { createReleaseRerunner } from "../cloud-release-admission.mjs";
import { readSourceVerification, SourceVerificationDeferred } from "../cloud-source-verification.mjs";
import { requestDeferredProducer, sourceAdmissionJob } from "../cloud-release-admission.mjs";

const repository = "paperclipai/paperclip";
const repositoryId = 1170821064;
const workflows = ["merge-queue-checks.yml", "docker-merge-group.yml"];
const active = new Set(["queued", "in_progress", "pending", "waiting", "requested"]);
const sha = /^[a-f0-9]{40}$/;
const queueRef = /^gh-readonly-queue\/master\/pr-\d+-[a-f0-9]{40}$/;

function trusted(run, workflow) {
  return Number.isSafeInteger(run.id) && run.id > 0 && run.workflow_id === workflow.id && run.path === workflow.path &&
    run.repository?.id === repositoryId && run.head_repository?.id === repositoryId &&
    run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
    run.event === "merge_group" && queueRef.test(run.head_branch) && sha.test(run.head_sha) &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0;
}

async function currentRef(run, api) {
  const ref = `refs/heads/${run.head_branch}`;
  const matches = await api(`/repos/${repository}/git/matching-refs/heads/${run.head_branch}`);
  assert.ok(Array.isArray(matches), "Queue ref listing is unreadable");
  const exact = matches.filter(value => value.ref === ref);
  assert.ok(exact.length <= 1, "Queue ref is ambiguous");
  if (exact.length) assert.match(exact[0].object?.sha ?? "", sha, "Queue ref SHA is unreadable");
  return exact[0]?.object.sha;
}

export async function cancelObsoleteQueueRuns({ api, cancel, now = Date.now, minAgeMs = 120_000 }) {
  const cancelled = [], seen = new Set();
  for (const file of workflows) {
    const workflow = await api(`/repos/${repository}/actions/workflows/${file}`);
    assert.ok(Number.isSafeInteger(workflow.id) && workflow.id > 0 && workflow.path === `.github/workflows/${file}`,
      "Unexpected queue workflow identity");
    for (const status of active) {
      for (let page = 1; page <= 10; page++) {
        const listing = await api(`/repos/${repository}/actions/workflows/${workflow.id}/runs?event=merge_group&status=${status}&per_page=100&page=${page}`);
        assert.ok(Array.isArray(listing.workflow_runs), "Queue run listing is unreadable");
        for (const run of listing.workflow_runs) {
          if (seen.has(run.id) || !trusted(run, workflow) || !active.has(run.status)) continue;
          seen.add(run.id);
          const created = Date.parse(run.created_at);
          if (!Number.isFinite(created) || now() - created < minAgeMs) continue;
          if (await currentRef(run, api) === run.head_sha) continue;
          const fresh = await api(`/repos/${repository}/actions/runs/${run.id}`);
          if (!trusted(fresh, workflow) || !active.has(fresh.status) || fresh.run_attempt !== run.run_attempt ||
              fresh.head_sha !== run.head_sha || fresh.head_branch !== run.head_branch) continue;
          if (await currentRef(fresh, api) === fresh.head_sha) continue;
          await cancel(`/repos/${repository}/actions/runs/${fresh.id}/cancel`);
          cancelled.push(fresh.id);
        }
        if (listing.workflow_runs.length < 100) break;
        assert.ok(page < 10, "Queue run listing exceeded its safety bound");
      }
    }
  }
  return cancelled;
}

export async function admitQueuedMaster({ api, rerun }) {
  const refs = await api(`/repos/${repository}/git/matching-refs/heads/gh-readonly-queue/master/`);
  assert.ok(Array.isArray(refs), "Queue ref listing is unreadable");
  if (!refs.some(ref => queueRef.test(ref.ref?.slice(11)) && sha.test(ref.object?.sha))) return "idle";
  const master = await api(`/repos/${repository}/git/ref/heads/master`);
  assert.equal(master.ref, "refs/heads/master");
  assert.match(master.object?.sha ?? "", sha);
  try {
    return await readSourceVerification(master.object.sha, api, { failFast: true }) ? "verified" : "pending";
  } catch (error) {
    if (!(error instanceof SourceVerificationDeferred)) throw error;
    return requestDeferredProducer({ file: "cloud-readiness.yml", sha: master.object.sha,
      admissionJob: sourceAdmissionJob, api, rerun });
  }
}

export function createQueueCanceller(token, fetchImpl = fetch) {
  return async path => {
    assert.match(path, /^\/repos\/paperclipai\/paperclip\/actions\/runs\/[1-9]\d*\/cancel$/);
    const response = await fetchImpl(`https://api.github.com${path}`, { method: "POST", redirect: "error",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Queue run cancellation failed: HTTP ${response.status}`);
  };
}

export async function maintainQueue({ api, token, fetchImpl = fetch }) {
  const cancelled = await cancelObsoleteQueueRuns({ api, cancel: createQueueCanceller(token, fetchImpl) });
  const source = await admitQueuedMaster({ api, rerun: createReleaseRerunner(token, fetchImpl) });
  return { cancelled, source };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assert.equal(process.env.GITHUB_REPOSITORY, repository);
    assert.equal(process.env.GITHUB_REF, "refs/heads/master");
    assert.ok(process.env.GITHUB_TOKEN, "Actions write access is required");
    const api = createActionsReader({ token: process.env.GITHUB_TOKEN, tokenSource: "github.token" });
    const { cancelled, source } = await maintainQueue({ api, token: process.env.GITHUB_TOKEN });
    console.log(`Cancelled ${cancelled.length} obsolete queue runs: ${cancelled.join(", ") || "none"}.`);
    console.log(`Queued master source verification: ${source}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
