import assert from "node:assert/strict";
import test from "node:test";
import { currentQueueBase, mergeGroupIdentity, waitForHealthyMaster } from "./merge-queue-health.mjs";

const baseSha = "a".repeat(40), headSha = "b".repeat(40);
const ref = "refs/heads/gh-readonly-queue/master/pr-1-fixture";
const event = () => ({ action: "checks_requested", repository: { full_name: "paperclipai/paperclip", id: 1170821064 },
  merge_group: { base_ref: "refs/heads/master", base_sha: baseSha, head_sha: headSha, head_ref: ref } });
const env = () => ({ GITHUB_EVENT_NAME: "merge_group", GITHUB_REPOSITORY: "paperclipai/paperclip", GITHUB_SHA: headSha, GITHUB_REF: ref });

test("master admission accepts only the exact canonical queue event", () => {
  assert.deepEqual(mergeGroupIdentity(event(), env()), { baseSha, headSha, headRef: ref });
  for (const [key, value] of [["GITHUB_EVENT_NAME", "pull_request"], ["GITHUB_REPOSITORY", "fork/paperclip"],
    ["GITHUB_SHA", "c".repeat(40)], ["GITHUB_REF", "refs/heads/master"]]) {
    assert.throws(() => mergeGroupIdentity(event(), { ...env(), [key]: value }));
  }
  for (const change of [{ base_ref: "refs/heads/release" }, { base_sha: "master" }, { head_ref: "refs/pull/1/merge" }]) {
    const value = event(); Object.assign(value.merge_group, change);
    assert.throws(() => mergeGroupIdentity(value, env()));
  }
  assert.throws(() => mergeGroupIdentity({ ...event(), repository: { full_name: "paperclipai/paperclip", id: 1 } }, env()));
});

function fixture({ outcome = "success", pending = 0, moved = false, speculative = false, replaced = false } = {}) {
  let clock = 0, reads = 0, refs = 0;
  const currentSha = speculative ? "c".repeat(40) : baseSha;
  const run = { id: 12, workflow_id: 10, path: ".github/workflows/cloud-readiness.yml", run_attempt: 2,
    repository: { full_name: "paperclipai/paperclip" }, head_repository: { full_name: "paperclipai/paperclip" },
    head_sha: currentSha, head_branch: "master", event: "push", status: "completed" };
  const api = async path => {
    if (path.endsWith(`/git/ref/${ref.slice(5)}`)) return { ref, object: { sha: replaced ? baseSha : headSha } };
    if (path.endsWith("/git/ref/heads/master")) return { ref: "refs/heads/master", object: { sha: moved && ++refs > 1 ? headSha : currentSha } };
    if (path.includes("/compare/")) return { status: speculative ? "ahead" : "diverged" };
    if (path.endsWith("/workflows/cloud-readiness.yml")) return { id: 10, path: run.path };
    if (path.includes("/workflows/10/runs?")) return ++reads <= pending ? { total_count: 0, workflow_runs: [] } : { total_count: 1, workflow_runs: [run] };
    if (path.includes("/attempts/2/jobs?")) return { jobs: [{ id: 20, name: "Cloud source verified v1",
      status: "completed", conclusion: outcome, head_sha: currentSha, run_id: 12, run_attempt: 2 }] };
    if (path.endsWith("/runs/12")) return run;
    assert.fail(`Unexpected API path ${path}`);
  };
  return { baseSha, headSha, headRef: ref, api, now: () => clock, sleep: async ms => { clock += ms; }, timeoutMs: 100, intervalMs: 10 };
}

test("master must have current exact-source proof before the queue can complete", async () => {
  const proof = await waitForHealthyMaster(fixture({ pending: 2 }));
  assert.deepEqual(proof, { sha: baseSha, runId: 12, attempt: 2, jobId: 20 });
});

test("failed, cancelled and unreadable master qualification cannot admit a queue candidate", async () => {
  for (const outcome of ["failure", "cancelled", "timed_out", "skipped"]) {
    await assert.rejects(waitForHealthyMaster(fixture({ outcome })), /source verification/i);
  }
  await assert.rejects(waitForHealthyMaster({ ...fixture(), api: async () => { throw new Error("read unavailable"); } }), /read unavailable/);
});

test("missing proof is bounded and a moved base invalidates a previously healthy candidate", async () => {
  await assert.rejects(waitForHealthyMaster(fixture({ pending: 100 })), /not ready/);
  await assert.rejects(waitForHealthyMaster(fixture({ moved: true })), /Master moved/);
});

test("a speculative candidate survives both before and after its predecessor merges", async () => {
  const f = fixture({ speculative: true });
  assert.equal(await currentQueueBase(f), "c".repeat(40));
  assert.deepEqual(await waitForHealthyMaster(f), { sha: "c".repeat(40), runId: 12, attempt: 2, jobId: 20 });

  const masterSha = "0".repeat(40);
  const stackedOnUnmergedPredecessor = {
    baseSha,
    headSha,
    headRef: ref,
    api: async path => {
      if (path.endsWith(`/git/ref/${ref.slice(5)}`)) return { ref, object: { sha: headSha } };
      if (path.endsWith("/git/ref/heads/master")) return { ref: "refs/heads/master", object: { sha: masterSha } };
      if (path.endsWith(`/compare/${baseSha}...${masterSha}`)) return { status: "behind" };
      if (path.endsWith(`/compare/${masterSha}...${headSha}`)) return { status: "ahead" };
      assert.fail(`Unexpected API path ${path}`);
    },
  };
  assert.equal(await currentQueueBase(stackedOnUnmergedPredecessor), masterSha);
});

test("a replaced queue candidate cannot start or finish verification", async () => {
  await assert.rejects(currentQueueBase(fixture({ replaced: true })), /candidate was replaced/);
  await assert.rejects(waitForHealthyMaster(fixture({ replaced: true })), /candidate was replaced/);
});
