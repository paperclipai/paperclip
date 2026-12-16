import assert from "node:assert/strict";
import test from "node:test";
import { admitQueuedMaster, cancelObsoleteQueueRuns, createQueueCanceller, maintainQueue } from "./merge-queue-maintenance.mjs";

const head = "a".repeat(40), base = "b".repeat(40);
function fixture({ refs = [], change = {}, freshChange = {}, unreadable = false } = {}) {
  const cancelled = [], run = { id: 20, workflow_id: 10, path: ".github/workflows/merge-queue-checks.yml",
    repository: { id: 1170821064, full_name: "paperclipai/paperclip" },
    head_repository: { id: 1170821064, full_name: "paperclipai/paperclip" },
    event: "merge_group", head_branch: `gh-readonly-queue/master/pr-1-${base}`, head_sha: head,
    run_attempt: 1, status: "in_progress", created_at: "2000-01-01T00:00:00Z", ...change };
  let reads = 0;
  return { cancelled, api: async path => {
    if (path.endsWith("/workflows/merge-queue-checks.yml")) return { id: 10, path: run.path };
    if (path.endsWith("/workflows/docker-merge-group.yml")) return { id: 11, path: ".github/workflows/docker-merge-group.yml" };
    if (path.includes("/workflows/10/runs?") && path.includes("status=in_progress&")) return { workflow_runs: [run] };
    if (path.includes("/runs?")) return { workflow_runs: [] };
    if (path.includes("/git/matching-refs/")) {
      if (unreadable) throw new Error("ref API unavailable");
      const value = refs[Math.min(reads++, refs.length - 1)];
      return value ? [{ ref: `refs/heads/${run.head_branch}`, object: { sha: value } }] : [];
    }
    if (path.endsWith("/runs/20")) return { ...run, ...freshChange };
    assert.fail(`Unexpected API path ${path}`);
  }, cancel: async path => { cancelled.push(path); } };
}

test("deleted and replaced queue refs cancel only their obsolete workflow attempt", async () => {
  for (const refs of [[], [base]]) {
    const f = fixture({ refs });
    assert.deepEqual(await cancelObsoleteQueueRuns(f), [20]);
    assert.deepEqual(f.cancelled, ["/repos/paperclipai/paperclip/actions/runs/20/cancel"]);
  }
});

test("active speculative candidates and refs restored during the read are preserved", async () => {
  for (const refs of [[head], [undefined, head]]) {
    const f = fixture({ refs });
    assert.deepEqual(await cancelObsoleteQueueRuns(f), []);
    assert.deepEqual(f.cancelled, []);
  }
});

test("foreign runs, new refs, completed runs, and reruns cannot be cancelled", async () => {
  for (const change of [{ event: "pull_request" }, { head_branch: "master" }, { head_repository: { id: 1 } },
    { created_at: new Date().toISOString() }, { head_sha: "master" }]) {
    const f = fixture({ change });
    assert.deepEqual(await cancelObsoleteQueueRuns(f), []);
  }
  for (const freshChange of [{ status: "completed" }, { run_attempt: 2 }, { head_sha: base }]) {
    const f = fixture({ freshChange });
    assert.deepEqual(await cancelObsoleteQueueRuns(f), []);
  }
});

test("unreadable ref evidence fails closed without cancelling work", async () => {
  const f = fixture({ unreadable: true });
  await assert.rejects(cancelObsoleteQueueRuns(f), /ref API unavailable/);
  assert.deepEqual(f.cancelled, []);
});

test("an empty queue does not admit release work", async () => {
  assert.equal(await admitQueuedMaster({ api: async () => [], rerun: () => assert.fail("unexpected rerun") }), "idle");
});

test("the production maintenance wiring sends cancellation through the cancellation writer", async () => {
  const f = fixture(), requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, method: options.method, redirect: options.redirect });
    return new Response(null, { status: 202 });
  };
  assert.deepEqual(await maintainQueue({ api: f.api, token: "synthetic", fetchImpl }), { cancelled: [20], source: "idle" });
  assert.deepEqual(requests, [{ url: "https://api.github.com/repos/paperclipai/paperclip/actions/runs/20/cancel", method: "POST", redirect: "error" }]);
  const cancel = createQueueCanceller("synthetic", fetchImpl);
  for (const path of ["/repos/other/repo/actions/runs/20/cancel", "/repos/paperclipai/paperclip/actions/runs/20/rerun", "https://example.com/cancel"]) {
    await assert.rejects(cancel(path));
  }
  assert.equal(requests.length, 1);
});

test("a live queue admits only deferred canonical master source work", async () => {
  for (const deferred of [true, false]) {
    const writes = [], run = { id: 12, workflow_id: 10, path: ".github/workflows/cloud-readiness.yml", run_attempt: 1,
      repository: { id: 1170821064, full_name: "paperclipai/paperclip" },
      head_repository: { id: 1170821064, full_name: "paperclipai/paperclip" },
      head_sha: base, head_branch: "master", event: "push", status: "completed", conclusion: "success" };
    const job = { id: 20, name: "Cloud source verified v1", run_id: 12, run_attempt: 1, head_sha: base,
      status: "completed", conclusion: deferred ? "skipped" : "success" };
    const api = async path => {
      if (path.includes("/git/matching-refs/")) return [{ ref: `refs/heads/gh-readonly-queue/master/pr-1-${base}`, object: { sha: head } }];
      if (path.endsWith("/git/ref/heads/master")) return { ref: "refs/heads/master", object: { sha: base } };
      if (path.endsWith("/workflows/cloud-readiness.yml")) return { id: 10, path: run.path };
      if (path.includes("/workflows/10/runs?")) return { total_count: 1, workflow_runs: [run] };
      if (path.includes("/attempts/1/jobs?")) return { total_count: 2, jobs: [
        { ...job, id: 19, name: "Cloud candidate admission v1", conclusion: "success" }, job] };
      if (path.endsWith("/runs/12")) return run;
      assert.fail(`Unexpected API path ${path}`);
    };
    assert.equal(await admitQueuedMaster({ api, rerun: async path => writes.push(path) }), deferred ? "pending" : "verified");
    assert.deepEqual(writes, deferred ? ["/repos/paperclipai/paperclip/actions/runs/12/rerun"] : []);
  }
});
