import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  logShowsInternalError, main, publishNightlyUnsafeReason,
} from "../runner-loss-rerun.mjs";

const releaseWorkflow = readFileSync(new URL("../../retired-workflows/release.yml", import.meta.url), "utf8");

const json = (body, headers = {}) => new Response(JSON.stringify(body), {
  status: 200, headers: { "content-type": "application/json", ...headers },
});
const posted = (calls) => calls.filter((call) => call.method === "POST");

function fakeNightlyReleaseGithub({
  runOverrides = {},
  jobs,
  annotations = {},
  logs = {},
  logStatus = {},
  scheduleRuns,
} = {}) {
  const calls = [];
  const run = {
    id: 50000001001,
    name: "Release",
    head_branch: "master",
    head_sha: "a".repeat(40),
    path: ".github/workflows/release.yml",
    event: "schedule",
    status: "completed",
    conclusion: "failure",
    run_attempt: 1,
    created_at: "2026-12-15T09:00:00Z",
    repository: { id: 1170821064, full_name: "paperclipai/paperclip" },
    head_repository: { id: 1170821064, full_name: "paperclipai/paperclip" },
    ...runOverrides,
  };
  const resolvedJobs = jobs ?? [
    { id: 9001, name: "select_nightly", conclusion: "success", steps: [] },
    { id: 9002, name: "release_runner_source", conclusion: "success", steps: [] },
    { id: 9003, name: "release_runner_binaries / Build native daemons", conclusion: "success", steps: [] },
    { id: 9004, name: "smoke_nightly / Release onboarding smoke", conclusion: "success", steps: [] },
    {
      id: 9005,
      name: "publish_nightly",
      conclusion: "failure",
      started_at: "2026-12-15T09:10:00Z",
      steps: [
        { name: "Set up job", status: "completed", conclusion: "success" },
        { name: "Checkout repository", status: "completed", conclusion: "failure" },
        { name: "Publish nightly", status: "completed", conclusion: "skipped" },
        { name: "Push nightly tag", status: "completed", conclusion: "skipped" },
      ],
    },
  ];
  const fetcher = async (href, init) => {
    const url = new URL(href);
    calls.push({ method: init.method, path: url.pathname, query: url.search });
    const base = "/repos/paperclipai/paperclip";
    const route = url.pathname.slice(base.length);
    if (init.method === "POST" && route === `/actions/runs/${run.id}/rerun-failed-jobs`) {
      return new Response(null, { status: 201 });
    }
    if (route === `/actions/runs/${run.id}`) return json(run);
    if (route === `/actions/runs/${run.id}/attempts/1/jobs`) {
      return json({ total_count: resolvedJobs.length, jobs: resolvedJobs });
    }
    if (route === "/actions/workflows/release.yml/runs") {
      const runs = scheduleRuns ?? [{ id: run.id, conclusion: run.conclusion }];
      return json({ total_count: runs.length, workflow_runs: runs });
    }
    let match = route.match(/^\/check-runs\/(\d+)\/annotations$/);
    if (match) return json(annotations[match[1]] ?? []);
    match = route.match(/^\/actions\/jobs\/(\d+)\/logs$/);
    if (match) {
      const status = logStatus[match[1]] ?? 200;
      return new Response(logs[match[1]] ?? "", { status });
    }
    return new Response("not found", { status: 404 });
  };
  return { calls, fetcher, run };
}

async function runNightlyMain(options = {}) {
  const github = fakeNightlyReleaseGithub(options);
  const directory = mkdtempSync(path.join(tmpdir(), "runner-loss-nightly-"));
  try {
    const eventPath = path.join(directory, "event.json");
    const summaryPath = path.join(directory, "summary.md");
    writeFileSync(eventPath, JSON.stringify({ workflow_run: { id: github.run.id, run_attempt: github.run.run_attempt } }));
    writeFileSync(summaryPath, "");
    const decision = await main({
      env: { GITHUB_TOKEN: "test-token", GITHUB_EVENT_PATH: eventPath, GITHUB_STEP_SUMMARY: summaryPath },
      argv: [],
      fetcher: github.fetcher,
      log: () => {},
    });
    return { decision, calls: github.calls, summary: readFileSync(summaryPath, "utf8") };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("release.yml keeps the publish_nightly job and Publish nightly step names guarded by the rerun script", () => {
  const publishNightlyBlock = releaseWorkflow.split(/^ {2}publish_nightly:\n/m)[1]?.split(/^ {2}[a-z_]+:\n/m)[0] ?? "";
  assert.ok(publishNightlyBlock.length > 0, "publish_nightly job must exist in release.yml");
  assert.doesNotMatch(publishNightlyBlock, /^ {4}name:/m, "publish_nightly must not rename its job without updating PUBLISH_NIGHTLY_JOB_NAME");
  assert.match(publishNightlyBlock, /^ {6}- name: Publish nightly$/m);
});

test("scheduled Release: publish_nightly internal error before Publish nightly step re-runs failed jobs once", async () => {
  const { decision, calls, summary } = await runNightlyMain({
    annotations: {
      9005: [{ annotation_level: "failure", path: ".github", message: "GitHub Actions has encountered an internal error when running your job." }],
    },
  });
  assert.equal(decision.mode, "rerun_nightly");
  assert.equal(decision.rerun, true);
  assert.deepEqual(decision.jobs.map((job) => [job.name, job.lost]), [["publish_nightly", true]]);
  assert.deepEqual(posted(calls).map((call) => call.path), [
    "/repos/paperclipai/paperclip/actions/runs/50000001001/rerun-failed-jobs",
  ]);
  assert.match(summary, /\*\*Re-ran failed jobs\*\*/);
  assert.match(summary, /\| Job \| Infra fault \| Evidence \|/);
});

test("scheduled Release: publish_nightly Internal server error or zero-log infra abort before publish re-runs failed jobs once", async () => {
  const internalServerErr = await runNightlyMain({
    jobs: [
      { id: 9004, name: "smoke_nightly / Release onboarding smoke", conclusion: "success", steps: [] },
      {
        id: 9005,
        name: "publish_nightly",
        conclusion: "failure",
        started_at: "2026-12-15T09:10:00Z",
        steps: [
          { name: "Set up job", status: "completed", conclusion: "success" },
          { name: "Download exact-source release daemon receipts", status: "completed", conclusion: "failure" },
          { name: "Publish nightly", status: "queued", conclusion: null },
        ],
      },
    ],
    annotations: {
      9005: [{ annotation_level: "failure", path: ".github", message: "Internal server error" }],
    },
  });
  assert.equal(internalServerErr.decision.rerun, true);
  assert.equal(posted(internalServerErr.calls).length, 1);

  // Empty steps with no started_at or 404/empty log proves the job never ran a publish step.
  const zeroLog404 = await runNightlyMain({
    jobs: [
      { id: 9004, name: "smoke_nightly / Release onboarding smoke", conclusion: "success", steps: [] },
      { id: 9005, name: "publish_nightly", conclusion: "failure", started_at: "2026-12-15T09:10:00Z", steps: [] },
    ],
    annotations: { 9005: [] },
    logStatus: { 9005: 404 },
  });
  assert.equal(zeroLog404.decision.rerun, true);
  assert.match(zeroLog404.decision.jobs[0].evidence, /infrastructure abort/);
  assert.equal(posted(zeroLog404.calls).length, 1);
  // Log is cached per job so safety check and classifier share one request.
  assert.equal(zeroLog404.calls.filter((call) => call.path.endsWith("/logs")).length, 1);

  const neverStarted = await runNightlyMain({
    jobs: [
      { id: 9004, name: "smoke_nightly / Release onboarding smoke", conclusion: "success", steps: [] },
      { id: 9005, name: "publish_nightly", conclusion: "failure", started_at: null, steps: [] },
    ],
    annotations: {
      9005: [{ annotation_level: "failure", message: "GitHub Actions has encountered an internal error when running your job." }],
    },
  });
  assert.equal(neverStarted.decision.rerun, true);
  assert.equal(posted(neverStarted.calls).length, 1);

  const emptyLog = await runNightlyMain({
    jobs: [
      { id: 9004, name: "smoke_nightly / Release onboarding smoke", conclusion: "success", steps: [] },
      { id: 9005, name: "publish_nightly", conclusion: "failure", started_at: "2026-12-15T09:10:00Z", steps: [] },
    ],
    annotations: { 9005: [] },
    logs: { 9005: "   \n" },
  });
  assert.equal(emptyLog.decision.rerun, true);
  assert.equal(posted(emptyLog.calls).length, 1);
});

test("scheduled Release: refuses to re-run when Publish nightly started or step evidence is incomplete", async () => {
  const publishFailed = await runNightlyMain({
    jobs: [
      { id: 9004, name: "smoke_nightly / Release onboarding smoke", conclusion: "success", steps: [] },
      {
        id: 9005,
        name: "publish_nightly",
        conclusion: "failure",
        started_at: "2026-12-15T09:10:00Z",
        steps: [
          { name: "Checkout repository", status: "completed", conclusion: "success" },
          { name: "Publish nightly", status: "completed", conclusion: "failure" },
        ],
      },
    ],
    annotations: {
      // Even if a platform error or runner loss occurred mid-publish, never double-publish.
      9005: [{ annotation_level: "failure", message: "GitHub Actions has encountered an internal error when running your job." }],
    },
  });
  assert.equal(publishFailed.decision.rerun, false);
  assert.match(publishFailed.decision.jobs[0].evidence, /Publish nightly step already started/);
  assert.equal(posted(publishFailed.calls).length, 0);

  const publishCancelled = await runNightlyMain({
    runOverrides: { conclusion: "cancelled" },
    jobs: [
      {
        id: 9005,
        name: "publish_nightly",
        conclusion: "cancelled",
        started_at: "2026-12-15T09:10:00Z",
        steps: [
          { name: "Checkout repository", status: "completed", conclusion: "success" },
          { name: "Publish nightly", status: "completed", conclusion: "cancelled" },
        ],
      },
    ],
    annotations: {
      9005: [{ annotation_level: "failure", message: "The self-hosted runner lost communication with the server." }],
    },
  });
  assert.equal(publishCancelled.decision.rerun, false);
  assert.equal(posted(publishCancelled.calls).length, 0);

  const tagPushFailed = await runNightlyMain({
    jobs: [
      {
        id: 9005,
        name: "publish_nightly",
        conclusion: "failure",
        started_at: "2026-12-15T09:10:00Z",
        steps: [
          { name: "Publish nightly", status: "completed", conclusion: "success" },
          { name: "Push nightly tag", status: "completed", conclusion: "failure" },
        ],
      },
    ],
    annotations: {
      9005: [{ annotation_level: "failure", message: "Internal server error" }],
    },
  });
  assert.equal(tagPushFailed.decision.rerun, false);
  assert.equal(posted(tagPushFailed.calls).length, 0);

  // Incomplete non-empty step list omitting `Publish nightly` fails closed.
  const truncatedSteps = await runNightlyMain({
    jobs: [
      {
        id: 9005,
        name: "publish_nightly",
        conclusion: "failure",
        started_at: "2026-12-15T09:10:00Z",
        steps: [{ name: "Set up job", status: "completed", conclusion: "success" }],
      },
    ],
    annotations: {
      9005: [{ annotation_level: "failure", message: "GitHub Actions has encountered an internal error when running your job." }],
    },
  });
  assert.equal(truncatedSteps.decision.rerun, false);
  assert.match(truncatedSteps.decision.jobs[0].evidence, /missing from job steps/);
  assert.equal(posted(truncatedSteps.calls).length, 0);

  // Empty steps array when the job started and produced logs fails closed.
  const emptyStepsWithLogs = await runNightlyMain({
    jobs: [
      { id: 9005, name: "publish_nightly", conclusion: "failure", started_at: "2026-12-15T09:10:00Z", steps: [] },
    ],
    annotations: {
      9005: [{ annotation_level: "failure", message: "GitHub Actions has encountered an internal error when running your job." }],
    },
    logs: { 9005: "2026-12-15T09:10:05Z Running ./scripts/release.sh nightly\n" },
  });
  assert.equal(emptyStepsWithLogs.decision.rerun, false);
  assert.match(emptyStepsWithLogs.decision.jobs[0].evidence, /produced logs with an empty steps list/);
  assert.equal(posted(emptyStepsWithLogs.calls).length, 0);

  const missingSteps = await runNightlyMain({
    jobs: [{ id: 9005, name: "publish_nightly", conclusion: "failure" }],
    annotations: {
      9005: [{ annotation_level: "failure", message: "GitHub Actions has encountered an internal error when running your job." }],
    },
  });
  assert.equal(missingSteps.decision.rerun, false);
  assert.equal(posted(missingSteps.calls).length, 0);
  assert.match(await publishNightlyUnsafeReason({ name: "publish_nightly" }), /metadata is unavailable/);
});

test("scheduled Release: refuses to re-run on real smoke_nightly test failures, timeouts, or human cancellations", async () => {
  const realSmokeFailure = await runNightlyMain({
    jobs: [
      { id: 9001, name: "select_nightly", conclusion: "success", steps: [] },
      { id: 9004, name: "smoke_nightly / Release onboarding smoke", conclusion: "failure", steps: [] },
      { id: 9005, name: "publish_nightly", conclusion: "skipped", steps: [] },
    ],
    annotations: {
      9004: [
        { annotation_level: "failure", path: "tests/e2e/onboarding.spec.ts", message: "Error: expect(page).toHaveTitle failed" },
        { annotation_level: "failure", path: ".github", message: "Process completed with exit code 1." },
      ],
    },
  });
  assert.equal(realSmokeFailure.decision.rerun, false);
  assert.equal(realSmokeFailure.decision.jobs[0].lost, false);
  assert.equal(posted(realSmokeFailure.calls).length, 0);

  // Source-file annotation mentioning "Internal server error" is a test failure, not GitHub Actions infra.
  const appHttp500Test = await runNightlyMain({
    jobs: [{ id: 9004, name: "smoke_nightly / Release onboarding smoke", conclusion: "failure", steps: [] }],
    annotations: {
      9004: [{ annotation_level: "failure", path: "tests/e2e/api.spec.ts", message: "Expected 200 but received 500 Internal server error" }],
    },
  });
  assert.equal(appHttp500Test.decision.rerun, false);
  assert.equal(posted(appHttp500Test.calls).length, 0);

  // Mixed failure: one runner loss + one real failure -> refuse.
  const mixed = await runNightlyMain({
    jobs: [
      { id: 9003, name: "release_runner_binaries / Build native daemons", conclusion: "failure", steps: [] },
      { id: 9004, name: "smoke_nightly / Release onboarding smoke", conclusion: "failure", steps: [] },
    ],
    annotations: {
      9003: [{ annotation_level: "failure", message: "The self-hosted runner lost communication with the server." }],
      9004: [{ annotation_level: "failure", message: "Process completed with exit code 1." }],
    },
  });
  assert.equal(mixed.decision.rerun, false);
  assert.equal(posted(mixed.calls).length, 0);

  // Timed-out job is a real failure, never an infra abort.
  const timedOut = await runNightlyMain({
    jobs: [{ id: 9004, name: "smoke_nightly / Release onboarding smoke", conclusion: "timed_out", steps: [] }],
  });
  assert.equal(timedOut.decision.rerun, false);
  assert.match(timedOut.decision.jobs[0].evidence, /timed out/);
  assert.equal(posted(timedOut.calls).length, 0);

  // Human-cancelled run with no annotations or logs must not be treated as a zero-log infra abort.
  const humanCancelled = await runNightlyMain({
    runOverrides: { conclusion: "cancelled" },
    jobs: [{ id: 9005, name: "publish_nightly", conclusion: "cancelled", started_at: null, steps: [] }],
    annotations: { 9005: [] },
    logStatus: { 9005: 404 },
  });
  assert.equal(humanCancelled.decision.rerun, false);
  assert.equal(posted(humanCancelled.calls).length, 0);

  // Stale scheduled run (newer scheduled run already exists) must not be re-run.
  const stale = await runNightlyMain({
    annotations: {
      9005: [{ annotation_level: "failure", message: "GitHub Actions has encountered an internal error when running your job." }],
    },
    scheduleRuns: [
      { id: 50000001002, conclusion: null },
      { id: 50000001001, conclusion: "failure" },
    ],
  });
  assert.equal(stale.decision.rerun, false);
  assert.match(stale.decision.reason, /newer scheduled Release run/);
  assert.equal(posted(stale.calls).length, 0);
});

test("Release workflow rejects non-scheduled events, non-master refs, and attempt > 1 before reading jobs", async () => {
  for (const [runOverrides, expected] of [
    [{ event: "workflow_dispatch" }, /event is workflow_dispatch, not schedule/],
    [{ event: "push" }, /event is push, not schedule/],
    [{ event: "release" }, /event is release, not schedule/],
    [{ head_branch: "v2026.1215.0" }, /head branch v2026\.1215\.0 is not master/],
    [{ run_attempt: 2 }, /attempt 2/],
  ]) {
    const { decision, calls } = await runNightlyMain({ runOverrides });
    assert.equal(decision.rerun, false);
    assert.match(decision.reason, expected);
    assert.deepEqual(calls.map((call) => call.path), ["/repos/paperclipai/paperclip/actions/runs/50000001001"]);
  }
  assert.equal(logShowsInternalError("2026-12-15T09:00:00Z ##[error]GitHub Actions has encountered an internal error when running your job.\n"), true);
  assert.equal(logShowsInternalError("2026-12-15T09:00:00Z expected 'Internal server error'\n"), false);
});
