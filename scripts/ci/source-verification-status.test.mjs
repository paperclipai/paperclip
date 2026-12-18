import assert from "node:assert/strict";
import test from "node:test";
import { reportSourceVerification } from "./source-verification-status.mjs";

const sha = "a".repeat(40);
function fixture({ outcome = "success", deferred = false, pending = false, moved = false, unreadable = false, checks = [] } = {}) {
  const writes = [], run = { id: 12, workflow_id: 10, path: ".github/workflows/cloud-readiness.yml", run_attempt: 2,
    repository: { full_name: "paperclipai/paperclip" }, head_repository: { full_name: "paperclipai/paperclip" },
    head_sha: sha, head_branch: "master", event: "push", status: pending ? "in_progress" : "completed", conclusion: "success" };
  let refs = 0;
  return { writes, write: async (...args) => writes.push(args), api: async path => {
    if (unreadable) throw new Error("API unreadable");
    if (path.endsWith("/git/ref/heads/master")) return { ref: "refs/heads/master", object: { sha: moved && ++refs > 1 ? "b".repeat(40) : sha } };
    if (path.endsWith("/workflows/cloud-readiness.yml")) return { id: 10, path: run.path };
    if (path.includes("/workflows/10/runs?")) return { total_count: 1, workflow_runs: [run] };
    if (path.includes("/attempts/2/jobs?")) {
      const job = { run_id: 12, run_attempt: 2, head_sha: sha, id: 20, name: "Cloud source verified v1",
        status: pending ? "in_progress" : "completed", conclusion: pending ? null : deferred ? "skipped" : outcome };
      return { jobs: deferred ? [{ ...job, id: 19, name: "Cloud candidate admission v1", conclusion: "success" }, job] : [job] };
    }
    if (path.endsWith("/runs/12")) return run;
    if (path.includes("/check-runs?")) return { check_runs: checks };
    assert.fail(`Unexpected API path ${path}`);
  } };
}

test("only an exact-source receipt produces a successful monitor check", async () => {
  const f = fixture();
  assert.equal((await reportSourceVerification(f)).state, "verified");
  assert.equal(f.writes[0][2].conclusion, "success");
  assert.match(f.writes[0][2].output.summary, /attempt 2, job 20/);
});

test("green admission-only workflows produce an explicit neutral deferred check", async () => {
  const f = fixture({ deferred: true });
  assert.equal((await reportSourceVerification(f)).state, "deferred");
  assert.equal(f.writes[0][2].conclusion, "neutral");
  assert.match(f.writes[0][2].output.title, /tests have not run/);
});

test("pending and failed source attempts never report success", async () => {
  const f = fixture({ pending: true });
  assert.equal((await reportSourceVerification(f)).state, "pending");
  assert.equal(f.writes[0][2].status, "in_progress");
  assert.equal(f.writes[0][2].conclusion, undefined);
  for (const outcome of ["failure", "cancelled", "skipped"]) {
    const f = fixture({ outcome });
    assert.equal((await reportSourceVerification(f)).state, "failed");
    assert.equal(f.writes[0][2].conclusion, "failure");
  }
});

test("API faults and a superseded master cannot publish a healthy status", async () => {
  const f = fixture({ unreadable: true });
  await assert.rejects(reportSourceVerification(f), /API unreadable/);
  assert.deepEqual(f.writes, []);
  const moved = fixture({ moved: true });
  assert.equal((await reportSourceVerification(moved)).state, "superseded");
  assert.deepEqual(moved.writes, []);
});

test("unchanged evidence avoids writes and a new pending attempt supersedes a completed status", async () => {
  const initial = fixture();
  await reportSourceVerification(initial);
  const existing = { ...initial.writes[0][2], id: 50, app: { id: 15368 } };
  const unchanged = fixture({ checks: [existing] });
  await reportSourceVerification(unchanged);
  assert.deepEqual(unchanged.writes, []);
  const pending = fixture({ pending: true, checks: [existing] });
  await reportSourceVerification(pending);
  assert.equal(pending.writes[0][0], "POST");
  assert.equal(pending.writes[0][2].status, "in_progress");
  const deferred = fixture({ deferred: true, checks: [existing] });
  await reportSourceVerification(deferred);
  assert.equal(deferred.writes[0][0], "PATCH");
  assert.match(deferred.writes[0][1], /check-runs\/50$/);
  assert.equal(deferred.writes[0][2].head_sha, undefined);
  assert.equal(deferred.writes[0][2].conclusion, "neutral");
});
