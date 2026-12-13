import assert from "node:assert/strict";
import test from "node:test";
import {
  currentQueueBase,
  mergeGroupIdentity,
  resolveVerifiedQueueBase,
  verifyQueueMasterAnchor,
  waitForHealthyMaster,
} from "./merge-queue-health.mjs";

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

test("resolveVerifiedQueueBase walks past in-progress master commits to the latest verified ancestor and fails on red master", async () => {
  const m2 = "2".repeat(40), m1 = "1".repeat(40), m0 = "0".repeat(40);
  const historyApi = (states) => {
    const runsBySha = new Map(Object.entries(states).map(([sha, state], idx) => [sha, {
      id: 100 + idx,
      state,
      run: {
        id: 100 + idx,
        workflow_id: 10,
        path: ".github/workflows/cloud-readiness.yml",
        run_attempt: 1,
        repository: { full_name: "paperclipai/paperclip" },
        head_repository: { full_name: "paperclipai/paperclip" },
        head_sha: sha,
        head_branch: "master",
        event: "push",
        status: state === "pending" ? "in_progress" : "completed",
      },
    }]));
    return async path => {
      if (path.endsWith(`/git/ref/${ref.slice(5)}`)) return { ref, object: { sha: headSha } };
      if (path.endsWith("/git/ref/heads/master")) return { ref: "refs/heads/master", object: { sha: m2 } };
      if (path.includes("/compare/")) return { status: "ahead" };
      if (path.startsWith("/repos/paperclipai/paperclip/commits?sha=")) {
        return [
          { sha: m2, parents: [{ sha: m1 }] },
          { sha: m1, parents: [{ sha: m0 }] },
          { sha: m0, parents: [] },
        ];
      }
      if (path.endsWith("/workflows/cloud-readiness.yml")) return { id: 10, path: ".github/workflows/cloud-readiness.yml" };
      if (path.includes("/workflows/10/runs?")) {
        const sha = new URL(`https://api.github.com${path}`).searchParams.get("head_sha");
        const entry = runsBySha.get(sha);
        return entry ? { total_count: 1, workflow_runs: [entry.run] } : { total_count: 0, workflow_runs: [] };
      }
      for (const [sha, entry] of runsBySha.entries()) {
        if (path.includes(`/runs/${entry.id}/attempts/1/jobs?`)) {
          if (entry.state === "pending") return { jobs: [] };
          return {
            jobs: [{
              id: entry.id * 10,
              name: "Cloud source verified v1",
              status: "completed",
              conclusion: entry.state,
              head_sha: sha,
              run_id: entry.id,
              run_attempt: 1,
            }],
          };
        }
        if (path.endsWith(`/runs/${entry.id}`)) return entry.run;
      }
      assert.fail(`Unexpected API path ${path}`);
    };
  };

  // Pending m2 + pending m1 + verified m0 -> returns m0 immediately without waiting 15m
  const resolved = await resolveVerifiedQueueBase({
    baseSha,
    headSha,
    headRef: ref,
    api: historyApi({ [m2]: "pending", [m1]: "pending", [m0]: "success" }),
  });
  assert.equal(resolved.currentMaster, m2);
  assert.equal(resolved.verifiedSha, m0);

  // Pending m2 + failed m1 + verified m0 -> fails closed because m1 broke master after m0
  await assert.rejects(
    resolveVerifiedQueueBase({
      baseSha,
      headSha,
      headRef: ref,
      api: historyApi({ [m2]: "pending", [m1]: "failure", [m0]: "success" }),
    }),
    /source verification failed/i,
  );

  // All pending in window -> returns verifiedSha: null so caller runs full CI
  const noneInWindow = await resolveVerifiedQueueBase({
    baseSha,
    headSha,
    headRef: ref,
    api: historyApi({ [m2]: "pending", [m1]: "pending", [m0]: "pending" }),
    maxCommits: 2,
  });
  assert.equal(noneInWindow.verifiedSha, null);

  // verifyQueueMasterAnchor enforces full CI or diff anchored at/before verifiedSha
  const validPlan = JSON.stringify({
    version: 1,
    diff: { source: "git-queue-range", base: m0, head: headSha },
  });
  const verifiedDiff = await verifyQueueMasterAnchor({
    baseSha,
    headSha,
    headRef: ref,
    api: historyApi({ [m2]: "pending", [m1]: "pending", [m0]: "success" }),
    fullCi: "true",
    rawPlan: validPlan,
    isAncestor: () => false,
  });
  assert.equal(verifiedDiff.mode, "diff-anchored");

  // Rejects diff base that skips unverified m1 (diffing from m2 instead of m0)
  await assert.rejects(
    verifyQueueMasterAnchor({
      baseSha,
      headSha,
      headRef: ref,
      api: historyApi({ [m2]: "pending", [m1]: "pending", [m0]: "success" }),
      fullCi: "true",
      rawPlan: JSON.stringify({
        version: 1,
        diff: { source: "git-queue-range", base: m2, head: headSha },
      }),
      isAncestor: () => false,
    }),
    /does not cover all unverified master commits/,
  );

  // Rejects diff plan when verifiedSha is null, but accepts empty-plan full CI
  await assert.rejects(
    verifyQueueMasterAnchor({
      baseSha,
      headSha,
      headRef: ref,
      api: historyApi({ [m2]: "pending", [m1]: "pending" }),
      fullCi: "true",
      rawPlan: validPlan,
      maxCommits: 2,
    }),
    /require a verified master receipt or full-suite fallback/,
  );
  const fullFallback = await verifyQueueMasterAnchor({
    baseSha,
    headSha,
    headRef: ref,
    api: historyApi({ [m2]: "pending", [m1]: "pending" }),
    fullCi: "true",
    rawPlan: "",
    maxCommits: 2,
  });
  assert.equal(fullFallback.mode, "full");

  await assert.rejects(
    verifyQueueMasterAnchor({
      baseSha,
      headSha,
      headRef: ref,
      api: historyApi({ [m2]: "success" }),
      fullCi: "false",
      rawPlan: "",
    }),
    /full_ci=true/,
  );
});
