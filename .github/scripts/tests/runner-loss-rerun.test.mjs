import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  classifyJob, createGithubClient, decide, logShowsInternalError, logShowsRunnerLoss, main,
  publishNightlyStepStarted, renderSummary,
} from "../runner-loss-rerun.mjs";

// Trimmed attempt-1 snapshots of real PR runs: jobs, check-run annotations for
// each failed job, and the error lines of job logs whose only annotation is
// "The operation was canceled.".
const fixture = (runId) => JSON.parse(readFileSync(
  new URL(`./fixtures/runner-loss-rerun/run-${runId}.json`, import.meta.url), "utf8",
));
const MIXED = 42271918832; // six lost runners, four shutdowns in the log, one real test timeout
const REAL = 42264785415; // a real assertion failure
const ALL_LOST = 42272083862; // one lost runner
const LOG_ONLY = 42277969418; // shutdown signals visible only in the job logs
const CANCELLED_RUN = 43285064435;
const NOISY_LOST = 43325855069;
const CANCELLED_MESSAGE = "The operation was canceled.";
const workflow = readFileSync(new URL("../../workflows/ci-runner-loss-rerun.yml", import.meta.url), "utf8");
const releaseWorkflow = readFileSync(new URL("../../workflows/release.yml", import.meta.url), "utf8");

const json = (body, headers = {}) => new Response(JSON.stringify(body), {
  status: 200, headers: { "content-type": "application/json", ...headers },
});

/**
 * Serves a fixture as the GitHub REST API. By default the run is the latest
 * CI for an open PR's current head.
 */
function fakeGithub(data, {
  jobsPageSize = 100, pulls, prRuns, mutateRun = (run) => run,
} = {}) {
  const calls = [];
  const run = mutateRun(structuredClone(data.run));
  const openPr = {
    number: 1, state: "open",
    base: { repo: { id: data.run.repository.id } },
    head: { sha: data.run.head_sha, repo: { id: data.run.head_repository.id } },
  };
  const fetcher = async (href, init) => {
    const url = new URL(href);
    calls.push({ method: init.method, path: url.pathname, query: url.search, auth: init.headers.Authorization });
    const base = `/repos/paperclipai/paperclip`;
    const route = url.pathname.slice(base.length);
    if (init.method === "POST" && route === `/actions/runs/${run.id}/rerun-failed-jobs`) {
      return new Response(null, { status: 201 });
    }
    if (route === `/actions/runs/${run.id}`) return json(run);
    if (route === `/actions/runs/${run.id}/attempts/1/jobs`) {
      const page = Number(url.searchParams.get("page") ?? 1);
      const jobs = data.jobs.slice((page - 1) * jobsPageSize, page * jobsPageSize);
      const last = page * jobsPageSize >= data.jobs.length;
      const next = new URL(url);
      next.searchParams.set("page", String(page + 1));
      return json({ total_count: data.total_count, jobs }, last ? {} : { link: `<${next.href}>; rel="next"` });
    }
    let match = route.match(/^\/check-runs\/(\d+)\/annotations$/);
    if (match) return json(data.annotations[match[1]] ?? []);
    match = route.match(/^\/actions\/jobs\/(\d+)\/logs$/);
    if (match) return new Response(data.logs[match[1]] ?? "", { status: 200 });
    if (route === `/commits/${run.head_sha}/pulls`) return json((typeof pulls === "function" ? pulls(calls) : pulls) ?? [openPr]);
    if (route === "/actions/workflows/pr.yml/runs") {
      const runs = prRuns ?? [{ id: run.id, conclusion: "failure" }];
      return json({ total_count: runs.length, workflow_runs: runs });
    }
    return new Response("not found", { status: 404 });
  };
  return { calls, fetcher, run, client: createGithubClient({ token: "test-token", fetcher }) };
}

const posted = (calls) => calls.filter((call) => call.method === "POST");

async function runMain(data, options = {}, eventRun = {}) {
  const github = fakeGithub(data, options);
  const directory = mkdtempSync(path.join(tmpdir(), "runner-loss-rerun-"));
  try {
    const eventPath = path.join(directory, "event.json");
    const summaryPath = path.join(directory, "summary.md");
    writeFileSync(eventPath, JSON.stringify({ workflow_run: { id: data.run.id, run_attempt: 1, ...eventRun } }));
    writeFileSync(summaryPath, "");
    const decision = await main({
      env: { GITHUB_TOKEN: "test-token", GITHUB_EVENT_PATH: eventPath, GITHUB_STEP_SUMMARY: summaryPath },
      argv: [], fetcher: github.fetcher, log: () => {},
    });
    return { decision, calls: github.calls, summary: readFileSync(summaryPath, "utf8") };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("all failed jobs lost their runner: re-runs failed jobs once", async () => {
  const { decision, calls, summary } = await runMain(fixture(ALL_LOST));
  assert.equal(decision.rerun, true);
  assert.deepEqual(decision.jobs.map((job) => [job.name, job.lost]), [["ci / General tests (server (3/12))", true]]);
  assert.deepEqual(posted(calls).map((call) => call.path),
    [`/repos/paperclipai/paperclip/actions/runs/${ALL_LOST}/rerun-failed-jobs`]);
  assert.ok(calls.every((call) => call.auth === "Bearer test-token"));
  // `ci / verify` failed too, but only because its dependency failed.
  assert.equal(calls.some((call) => call.path.endsWith("/check-runs/128088995071/annotations")), false);
  assert.match(summary, /\*\*Re-ran failed jobs\*\*/);
  assert.match(summary, /\| ci \/ General tests \(server \(3\/12\)\) \| yes \| The self-hosted runner lost communication/);
});

test("a shutdown signal found only in the job log counts as runner loss", async () => {
  const data = fixture(LOG_ONLY);
  assert.deepEqual(data.annotations["128101016102"].map((annotation) => annotation.message), ["The operation was canceled."]);
  const { decision, calls } = await runMain(data);
  assert.equal(decision.rerun, true);
  assert.equal(decision.jobs.length, 11);
  assert.ok(decision.jobs.every((job) => job.lost && /job log/.test(job.evidence)));
  assert.ok(calls.some((call) => call.path.endsWith("/actions/jobs/128101016102/logs")));
  assert.equal(posted(calls).length, 1);
});

test("a cancelled run whose cancelled job lost its runner is re-run once", async () => {
  const data = fixture(CANCELLED_RUN);
  assert.equal(data.run.conclusion, "cancelled");
  const { decision, calls } = await runMain(data, {}, { conclusion: "cancelled" });
  assert.equal(decision.rerun, true);
  assert.deepEqual(decision.jobs.map((job) => [job.name, job.lost]), [["ci / General tests (server (8/12))", true]]);
  assert.match(decision.jobs[0].evidence, /job log/);
  assert.deepEqual(posted(calls).map((call) => call.path),
    [`/repos/paperclipai/paperclip/actions/runs/${CANCELLED_RUN}/rerun-failed-jobs`]);
});

test("runner loss in the log wins over error annotations the workload printed", async () => {
  const data = fixture(NOISY_LOST);
  const suite = data.jobs.find((job) => job.name === "ci / Runner support suite");
  assert.ok(data.annotations[suite.id].some((annotation) => annotation.message === "gateway_indexing_incomplete"));
  const { decision, calls } = await runMain(data);
  assert.equal(decision.rerun, true);
  assert.deepEqual(decision.jobs.map((job) => [job.name, job.lost]), [
    ["ci / Runner support suite", true],
    ["ci / General tests (server (2/12))", true],
  ]);
  assert.equal(posted(calls).length, 1);
});

function cancelEverything(data, { log = `2026-11-12T19:03:32.0000000Z ##[error]${CANCELLED_MESSAGE}\n` } = {}) {
  data.annotations = {};
  data.logs = {};
  for (const [index, job] of data.jobs.entries()) {
    if (job.name.startsWith("ci / gate / ")) continue;
    job.conclusion = "cancelled";
    if (index % 4 === 3) continue;
    data.annotations[job.id] = [{ annotation_level: "failure", message: CANCELLED_MESSAGE }];
    data.logs[job.id] = log;
  }
  return data;
}

test("a run superseded by a new push is not re-run, and no job is classified", async () => {
  const data = cancelEverything(fixture(CANCELLED_RUN));
  assert.ok(data.jobs.filter((job) => job.conclusion === "cancelled").length >= 40);
  const { decision, calls } = await runMain(data, {
    pulls: [{ state: "open", base: { repo: { id: 1170821064 } }, head: { sha: "0".repeat(40), repo: { id: 1170821064 } } }],
  }, { conclusion: "cancelled" });
  assert.equal(decision.rerun, false);
  assert.match(decision.reason, /no open pull request/);
  assert.equal(calls.some((call) => call.path.includes("/check-runs/") || call.path.endsWith("/logs")), false);
  assert.equal(posted(calls).length, 0);
});

test("a push while job logs are read stops the re-run", async () => {
  const data = fixture(CANCELLED_RUN);
  const moved = [{ state: "open", base: { repo: { id: 1170821064 } }, head: { sha: "0".repeat(40), repo: { id: 1170821064 } } }];
  const { decision, calls } = await runMain(data, {
    pulls: (seen) => (seen.some((call) => call.path.endsWith("/logs")) ? moved : undefined),
  }, { conclusion: "cancelled" });
  assert.equal(decision.rerun, false);
  assert.match(decision.reason, /no open pull request/);
  assert.equal(decision.jobs[0].lost, true);
  assert.equal(calls.filter((call) => call.path.endsWith("/pulls")).length, 2);
  assert.equal(posted(calls).length, 0);
});

test("a run a person cancelled is not re-run", async () => {
  const data = cancelEverything(fixture(CANCELLED_RUN));
  const { decision, calls } = await runMain(data, {}, { conclusion: "cancelled" });
  assert.equal(decision.rerun, false);
  assert.ok(decision.jobs.length >= 40);
  assert.equal(decision.jobs.some((job) => job.lost), false);
  assert.match(decision.reason, /failed jobs did not lose their runner/);
  assert.equal(posted(calls).length, 0);
});

test("a cancelled run with one lost job and one real test failure is not re-run", async () => {
  const data = fixture(CANCELLED_RUN);
  const failing = data.jobs.find((job) => job.name === "ci / General tests (server (1/12))");
  failing.conclusion = "failure";
  data.annotations[failing.id] = [
    { annotation_level: "failure", message: "AssertionError: expected 'queued' to be 'running'" },
    { annotation_level: "failure", message: "Process completed with exit code 1." },
  ];
  const { decision, calls } = await runMain(data, {}, { conclusion: "cancelled" });
  assert.equal(decision.rerun, false);
  assert.deepEqual(decision.jobs.map((job) => [job.name, job.lost]), [
    ["ci / General tests (server (1/12))", false],
    ["ci / General tests (server (8/12))", true],
  ]);
  assert.match(decision.reason, /1 of 2 failed jobs did not lose their runner/);
  assert.equal(posted(calls).length, 0);
});

test("a cancelled run is re-run at most once", async () => {
  const { decision, calls } = await runMain(fixture(CANCELLED_RUN), {
    mutateRun: (run) => ({ ...run, run_attempt: 2 }),
  }, { conclusion: "cancelled" });
  assert.equal(decision.rerun, false);
  assert.match(decision.reason, /attempt 2/);
  assert.deepEqual(calls.map((call) => call.path), [`/repos/paperclipai/paperclip/actions/runs/${CANCELLED_RUN}`]);
});

test("a cancelled routing gate is left for a human re-run", async () => {
  const data = fixture(CANCELLED_RUN);
  const gate = data.jobs.find((job) => job.name === "ci / gate / Select trusted runner");
  gate.conclusion = "cancelled";
  data.annotations[gate.id] = [{ annotation_level: "failure", message: CANCELLED_MESSAGE }];
  data.logs[gate.id] = data.logs[Object.keys(data.logs)[0]];
  const { decision, calls } = await runMain(data, {}, { conclusion: "cancelled" });
  assert.equal(decision.rerun, false);
  assert.match(decision.jobs.find((job) => job.id === gate.id).evidence, /routing gate/);
  assert.equal(posted(calls).length, 0);
});

test("mixed runner loss and a real test failure: no re-run", async () => {
  const { decision, calls, summary } = await runMain(fixture(MIXED));
  assert.equal(decision.rerun, false);
  assert.equal(decision.jobs.length, 11);
  assert.deepEqual(decision.jobs.filter((job) => !job.lost).map((job) => job.name), ["ci / General tests (workspaces-a (1/2))"]);
  assert.equal(decision.jobs.find((job) => job.name === "ci / Verify Paperclip Runner (vitest package)").lost, true);
  assert.equal(posted(calls).length, 0);
  assert.match(decision.reason, /1 of 11 failed jobs did not lose their runner/);
  assert.match(summary, /\*\*No automatic re-run\*\*/);
});

test("real test failures: no re-run", async () => {
  const { decision, calls } = await runMain(fixture(REAL));
  assert.equal(decision.rerun, false);
  assert.deepEqual(decision.jobs.map((job) => [job.name, job.lost]), [["ci / General tests (server (4/12))", false]]);
  assert.equal(posted(calls).length, 0);
});

test("only the verify and e2e aggregates failed: no re-run", async () => {
  const data = fixture(ALL_LOST);
  data.jobs = data.jobs.map((job) => job.name.startsWith("ci / General tests") ? { ...job, conclusion: "success" } : job);
  const { decision, calls } = await runMain(data);
  assert.equal(decision.rerun, false);
  assert.match(decision.reason, /no failed jobs other than the verify\/e2e aggregates/);
  assert.equal(calls.some((call) => call.path.includes("/check-runs/")), false);
  assert.equal(posted(calls).length, 0);
});

test("attempt 2 or later is never re-run automatically", async () => {
  // The event was for attempt 1, but someone re-ran the run before this job started.
  const { decision, calls } = await runMain(fixture(ALL_LOST), { mutateRun: (run) => ({ ...run, run_attempt: 2 }) });
  assert.equal(decision.rerun, false);
  assert.match(decision.reason, /attempt 2/);
  assert.deepEqual(calls.map((call) => call.path), [`/repos/paperclipai/paperclip/actions/runs/${ALL_LOST}`]);
});

test("a failed routing gate is left for a human re-run", async () => {
  const data = fixture(ALL_LOST);
  const gate = data.jobs.find((job) => job.name === "ci / gate / Select trusted runner");
  gate.conclusion = "failure";
  data.annotations[gate.id] = [{ annotation_level: "failure", message: "The self-hosted runner lost communication with the server." }];
  const { decision, calls } = await runMain(data);
  assert.equal(decision.rerun, false);
  assert.match(decision.jobs.find((job) => job.id === gate.id).evidence, /routing gate/);
  assert.equal(posted(calls).length, 0);
});

test("runs that are no longer the PR's latest CI are not re-run", async () => {
  const data = fixture(ALL_LOST);
  const moved = await decide(fakeGithub(data, {
    pulls: [{ state: "open", base: { repo: { id: 1170821064 } }, head: { sha: "0".repeat(40), repo: { id: 1170821064 } } }],
  }).client, data.run);
  assert.equal(moved.rerun, false);
  assert.match(moved.reason, /no open pull request/);

  const merged = await decide(fakeGithub(data, {
    pulls: [{ state: "closed", base: { repo: { id: 1170821064 } }, head: { sha: data.run.head_sha, repo: { id: 1170821064 } } }],
  }).client, data.run);
  assert.equal(merged.rerun, false);

  // A later full-ci label run on the same head shares the PR concurrency group;
  // re-running the older run would cancel it.
  const newer = await decide(fakeGithub(data, {
    prRuns: [{ id: data.run.id + 1, conclusion: null }, { id: data.run.id, conclusion: "failure" }],
  }).client, data.run);
  assert.equal(newer.rerun, false);
  assert.match(newer.reason, /newer PR run/);

  // A later label event that did not request CI skips its only job; it is not CI.
  const skipped = await decide(fakeGithub(data, {
    prRuns: [{ id: data.run.id + 1, conclusion: "skipped" }, { id: data.run.id, conclusion: "failure" }],
  }).client, data.run);
  assert.equal(skipped.rerun, true);
});

test("ineligible runs are rejected before any job is read", async () => {
  const data = fixture(ALL_LOST);
  for (const [change, reason] of [
    [{ event: "push" }, /event is push/],
    [{ path: ".github/workflows/other.yml" }, /workflow is/],
    [{ conclusion: "success" }, /completed\/success/],
    [{ repository: { id: 1, full_name: "someone/paperclip" } }, /canonical repository/],
  ]) {
    const github = fakeGithub(data);
    const decision = await decide(github.client, { ...data.run, ...change });
    assert.equal(decision.rerun, false);
    assert.match(decision.reason, reason);
    assert.equal(github.calls.length, 0);
  }
});

test("job listing follows Link pagination across pages", async () => {
  const data = fixture(MIXED);
  const github = fakeGithub(data, { jobsPageSize: 20 });
  const decision = await decide(github.client, data.run);
  const pages = github.calls.filter((call) => call.path.endsWith("/attempts/1/jobs"));
  assert.deepEqual(pages.map((call) => new URLSearchParams(call.query).get("page")), [null, "2", "3"]);
  // Failed jobs on pages 2 and 3 are all classified.
  assert.equal(decision.jobs.length, 11);
  assert.equal(decision.rerun, false);
});

test("an incomplete job listing fails instead of deciding on partial data", async () => {
  const data = fixture(ALL_LOST);
  data.total_count += 1;
  const github = fakeGithub(data);
  await assert.rejects(decide(github.client, data.run), /Incomplete listing/);
  assert.equal(posted(github.calls).length, 0);
});

test("the client refuses to follow pagination to another host", async () => {
  const client = createGithubClient({
    token: "test-token",
    fetcher: async () => json([], { link: '<https://example.com/steal?page=2>; rel="next"' }),
  });
  await assert.rejects(client.paginate("/repos/paperclipai/paperclip/commits/x/pulls"), /Refusing to call https:\/\/example.com/);
});

test("a step cancelled as \"A task was canceled.\" counts as lost only with shutdown evidence", async () => {
  const annotations = [{ annotation_level: "failure", message: "A task was canceled." }];
  const lost = await classifyJob({ id: 1 }, {
    annotations,
    readLog: async () => "##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.\n##[error]A task was canceled.\n",
  });
  assert.equal(lost.lost, true);
  const noSignal = await classifyJob({ id: 1 }, { annotations, readLog: async () => "##[error]A task was canceled.\n" });
  assert.equal(noSignal.lost, false);
  assert.match(noSignal.evidence, /A task was canceled\./);
});

test("classification is conservative about cancelled jobs", async () => {
  const cancelled = [{ annotation_level: "failure", message: "The operation was canceled." }];
  const noSignal = await classifyJob({ id: 1 }, { annotations: cancelled, readLog: async () => "##[error]The operation was canceled.\n" });
  assert.equal(noSignal.lost, false);
  // A job timeout also cancels the step, but adds its own failure annotation.
  const timedOut = await classifyJob({ id: 1 }, {
    annotations: [{ annotation_level: "failure", message: "The job has exceeded the maximum execution time of 30m0s" }, ...cancelled],
    readLog: async () => "##[error]The job has exceeded the maximum execution time of 30m0s\n##[error]The operation was canceled.\n",
  });
  assert.equal(timedOut.lost, false);
  assert.match(timedOut.evidence, /maximum execution time/);
  const notStarted = await classifyJob({ id: 1, conclusion: "cancelled" }, {
    annotations: [],
    readLog: async () => { throw new Error("log must not be read"); },
  });
  assert.equal(notStarted.lost, false);
  const exitOnly = await classifyJob({ id: 1 }, {
    annotations: [{ annotation_level: "failure", message: "Process completed with exit code 1." }],
    readLog: async () => { throw new Error("log must not be read"); },
  });
  assert.equal(exitOnly.lost, false);
  // Notices and warnings are not failure evidence.
  const warning = await classifyJob({ id: 1 }, {
    annotations: [{ annotation_level: "warning", message: "The self-hosted runner lost communication with the server." }],
    readLog: async () => "",
  });
  assert.equal(warning.lost, false);
  // Test output that merely prints the phrase is not a runner error line.
  assert.equal(logShowsRunnerLoss("2026-11-06T00:00:00Z expected 'received a shutdown signal'\n"), false);
  assert.equal(logShowsRunnerLoss(fixture(MIXED).logs["128078674151"]), true);
});

test("runner-loss evidence wins over other failure annotations in the same job", async () => {
  const lostMessage = "The self-hosted runner lost communication with the server. Verify the machine is running.";
  const noLog = async () => { throw new Error("log must not be read"); };
  // A test fails, then the runner is lost during an always() upload step.
  const testThenLost = await classifyJob({ id: 1 }, {
    annotations: [
      { annotation_level: "failure", message: "Error: Test timed out in 15000ms." },
      { annotation_level: "failure", message: "Process completed with exit code 1." },
      { annotation_level: "failure", message: lostMessage },
    ],
    readLog: noLog,
  });
  assert.equal(testThenLost.lost, true);
  assert.match(testThenLost.evidence, /lost communication/);
  // The order of the annotations does not matter.
  const lostThenExit = await classifyJob({ id: 1 }, {
    annotations: [
      { annotation_level: "failure", message: lostMessage },
      { annotation_level: "failure", message: "Process completed with exit code 1." },
    ],
    readLog: noLog,
  });
  assert.equal(lostThenExit.lost, true);
  const noisy = [
    { annotation_level: "failure", message: "gateway_indexing_incomplete" },
    { annotation_level: "failure", message: CANCELLED_MESSAGE },
  ];
  const noisyLost = await classifyJob({ id: 1 }, {
    annotations: noisy,
    readLog: async () => "##[error]gateway_indexing_incomplete\n##[error]The runner has received a shutdown signal.\n",
  });
  assert.equal(noisyLost.lost, true);
  const noisyCancelled = await classifyJob({ id: 1 }, {
    annotations: noisy,
    readLog: async () => "##[error]gateway_indexing_incomplete\n##[error]The operation was canceled.\n",
  });
  assert.equal(noisyCancelled.lost, false);
  assert.match(noisyCancelled.evidence, /gateway_indexing_incomplete/);
  // Runner loss with a cancellation only is still runner loss.
  const lostAndCancelled = await classifyJob({ id: 1 }, {
    annotations: [
      { annotation_level: "failure", message: lostMessage },
      { annotation_level: "failure", message: "The operation was canceled." },
    ],
    readLog: noLog,
  });
  assert.equal(lostAndCancelled.lost, true);
});

test("summary cells cannot break the table", () => {
  const summary = renderSummary({
    runId: 1, attempt: 1, rerun: false, reason: "test",
    jobs: [{ name: "ci / a|b", lost: false, evidence: "line one\nline | two" }],
  });
  assert.match(summary, /\| ci \/ a\\\|b \| no \| line one line \\\| two \|/);
});

test("workflow acts only on failed or cancelled first attempts of the canonical PR, merge-queue, and scheduled Release workflows", () => {
  assert.match(workflow, /^on:\n {2}workflow_run:\n {4}workflows: \[PR, Merge queue checks, Release\]\n {4}types: \[completed\]$/m);
  assert.match(workflow, /^permissions: \{\}$/m);
  assert.match(workflow, /^ {2}group: ci-runner-loss-rerun-\$\{\{ github\.event\.workflow_run\.id \}\}$/m);

  const [rerunJob, restAfterRerun] = workflow.split(/^ {2}requeue:\n/m);
  const [requeueJob, nightlyJob] = restAfterRerun.split(/^ {2}rerun_nightly:\n/m);
  const rerunCondition = rerunJob.match(/^ {4}if: >-\n((?: {6}.+\n)+)/m)?.[1].replace(/\s+/g, " ").trim();
  assert.equal(rerunCondition, [
    "github.repository == 'paperclipai/paperclip' &&",
    "github.repository_id == '1170821064' &&",
    "github.event.workflow_run.event == 'pull_request' &&",
    "github.event.workflow_run.path == '.github/workflows/pr.yml' &&",
    "(github.event.workflow_run.conclusion == 'failure' ||",
    "github.event.workflow_run.conclusion == 'cancelled') &&",
    "github.event.workflow_run.run_attempt == 1",
  ].join(" "));
  const rerunPermissions = rerunJob.match(/^ {4}permissions:\n((?: {6}.+\n)+)/m)[1]
    .split("\n").filter((line) => /^ {6}[a-z-]+:/.test(line)).map((line) => line.trim());
  assert.deepEqual(rerunPermissions, ["actions: write", "checks: read", "contents: read", "pull-requests: read"]);

  const requeueCondition = requeueJob.match(/^ {4}if: >-\n((?: {6}.+\n)+)/m)?.[1].replace(/\s+/g, " ").trim();
  assert.equal(requeueCondition, [
    "github.repository == 'paperclipai/paperclip' &&",
    "github.repository_id == '1170821064' &&",
    "github.event.workflow_run.event == 'merge_group' &&",
    "github.event.workflow_run.path == '.github/workflows/merge-queue-checks.yml' &&",
    "github.event.workflow_run.conclusion == 'failure' &&",
    "github.event.workflow_run.run_attempt == 1",
  ].join(" "));
  const requeuePermissions = requeueJob.match(/^ {4}permissions:\n((?: {6}.+\n)+)/m)[1]
    .split("\n").filter((line) => /^ {6}[a-z-]+:/.test(line)).map((line) => line.trim());
  assert.deepEqual(requeuePermissions, ["actions: read", "checks: read", "contents: write", "pull-requests: write"]);

  const nightlyCondition = nightlyJob.match(/^ {4}if: >-\n((?: {6}.+\n)+)/m)?.[1].replace(/\s+/g, " ").trim();
  assert.equal(nightlyCondition, [
    "github.repository == 'paperclipai/paperclip' &&",
    "github.repository_id == '1170821064' &&",
    "github.event_name == 'workflow_run' &&",
    "github.event.workflow_run.event == 'schedule' &&",
    "github.event.workflow_run.path == '.github/workflows/release.yml' &&",
    "(github.event.workflow_run.conclusion == 'failure' ||",
    "github.event.workflow_run.conclusion == 'cancelled') &&",
    "github.event.workflow_run.run_attempt == 1",
  ].join(" "));
  const nightlyPermissions = nightlyJob.match(/^ {4}permissions:\n((?: {6}.+\n)+)/m)[1]
    .split("\n").filter((line) => /^ {6}[a-z-]+:/.test(line)).map((line) => line.trim());
  assert.deepEqual(nightlyPermissions, ["actions: write", "checks: read", "contents: read"]);
});

test("workflow runs only trusted default-branch code", () => {
  assert.equal([...workflow.matchAll(/ref: \$\{\{ github\.sha \}\}\n {10}persist-credentials: false\n {10}sparse-checkout: \.github\/scripts\n/g)].length, 3);
  assert.doesNotMatch(workflow, /head_sha|head_branch|download-artifact|secrets\.|pull_request_target/);
  assert.equal([...workflow.matchAll(/uses: /g)].length, 3);
  assert.equal([...workflow.matchAll(/runs-on: ubuntu-latest/g)].length, 3);
});

test("release.yml keeps the publish_nightly job and Publish nightly step names guarded by the rerun script", () => {
  const publishNightlyBlock = releaseWorkflow.split(/^ {2}publish_nightly:\n/m)[1]?.split(/^ {2}[a-z_]+:\n/m)[0] ?? "";
  assert.ok(publishNightlyBlock.length > 0, "publish_nightly job must exist in release.yml");
  assert.doesNotMatch(publishNightlyBlock, /^ {4}name:/m, "publish_nightly must not rename its job without updating PUBLISH_NIGHTLY_JOB_NAME");
  assert.match(publishNightlyBlock, /^ {6}- name: Publish nightly$/m);
});

function fakeMergeQueueGithub(data, {
  prState = {},
  queueRuns,
  mutateRun = (run) => run,
} = {}) {
  const calls = [];
  const headOid = "d".repeat(40);
  const run = mutateRun({
    ...structuredClone(data.run),
    event: "merge_group",
    path: ".github/workflows/merge-queue-checks.yml",
    head_branch: `gh-readonly-queue/master/pr-24542-${"e".repeat(40)}`,
    created_at: "2026-12-11T18:59:33Z",
  });
  const basePr = {
    id: "PR_node_24542",
    number: 24542,
    state: "OPEN",
    isDraft: false,
    baseRefName: "master",
    headRefOid: headOid,
    mergeQueueEntry: null,
    autoMergeRequest: null,
    timelineItems: {
      pageInfo: { hasPreviousPage: false },
      nodes: [
        { __typename: "PullRequestCommit", commit: { oid: headOid, committedDate: "2026-12-11T18:00:00Z" } },
        { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-11T18:59:14Z", actor: { login: "cryppadotta" } },
        { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-11T19:03:20Z", reason: "failed_checks" },
      ],
    },
  };
  let graphqlReads = 0;
  const fetcher = async (href, init) => {
    const url = new URL(href);
    const parsedBody = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: url.pathname, body: parsedBody });
    if (url.pathname === "/graphql") {
      if (parsedBody.query.includes("enablePullRequestAutoMerge")) {
        return json({
          data: {
            enablePullRequestAutoMerge: {
              pullRequest: { number: basePr.number, mergeQueueEntry: { id: "MQE_new" }, autoMergeRequest: { enabledAt: "2026-12-11T19:03:25Z" } },
            },
          },
        });
      }
      graphqlReads += 1;
      const resolved = typeof prState === "function" ? prState(graphqlReads, structuredClone(basePr)) : { ...basePr, ...prState };
      return json({ data: { repository: { pullRequest: resolved } } });
    }
    const base = "/repos/paperclipai/paperclip";
    const route = url.pathname.slice(base.length);
    if (route === `/actions/runs/${run.id}`) return json(run);
    if (route === `/actions/runs/${run.id}/attempts/1/jobs`) return json({ total_count: data.total_count, jobs: data.jobs });
    if (route === "/actions/workflows/merge-queue-checks.yml/runs") {
      const runs = queueRuns ?? [{ id: run.id, conclusion: "failure", head_branch: run.head_branch }];
      return json({ total_count: runs.length, workflow_runs: runs });
    }
    let match = route.match(/^\/check-runs\/(\d+)\/annotations$/);
    if (match) return json(data.annotations[match[1]] ?? []);
    match = route.match(/^\/actions\/jobs\/(\d+)\/logs$/);
    if (match) return new Response(data.logs[match[1]] ?? "", { status: 200 });
    return new Response("not found", { status: 404 });
  };
  return { calls, fetcher, run, headOid };
}

async function runQueueMain(data, options = {}) {
  const github = fakeMergeQueueGithub(data, options);
  const directory = mkdtempSync(path.join(tmpdir(), "runner-loss-requeue-"));
  try {
    const eventPath = path.join(directory, "event.json");
    const summaryPath = path.join(directory, "summary.md");
    writeFileSync(eventPath, JSON.stringify({ workflow_run: { id: github.run.id, run_attempt: 1 } }));
    writeFileSync(summaryPath, "");
    const decision = await main({
      env: { GITHUB_TOKEN: "test-token", GITHUB_EVENT_PATH: eventPath, GITHUB_STEP_SUMMARY: summaryPath },
      argv: [],
      fetcher: github.fetcher,
      log: () => {},
      settleDelayMs: 1,
    });
    return { decision, calls: github.calls, summary: readFileSync(summaryPath, "utf8"), headOid: github.headOid };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("merge_group: re-enqueues evicted PR when every failed job lost its runner", async () => {
  const { decision, calls, summary, headOid } = await runQueueMain(fixture(ALL_LOST));
  assert.equal(decision.mode, "requeue");
  assert.equal(decision.requeue, true);
  assert.equal(decision.rerun, false);
  const mutations = calls.filter((call) => call.path === "/graphql" && call.body?.query?.includes("enablePullRequestAutoMerge"));
  assert.equal(mutations.length, 1);
  assert.deepEqual(mutations[0].body.variables, { pullRequestId: "PR_node_24542", expectedHeadOid: headOid });
  assert.match(summary, /\*\*Re-enqueued PR #24542\*\*/);
});

test("merge_group: does not re-enqueue on real test failures, cancelled runs, manual removals, or retry cap", async () => {
  const mixed = await runQueueMain(fixture(MIXED));
  assert.equal(mixed.decision.requeue, false);
  assert.equal(mixed.calls.filter((c) => c.body?.query?.includes("enablePullRequestAutoMerge")).length, 0);

  const cancelled = await runQueueMain(fixture(ALL_LOST), { mutateRun: (r) => ({ ...r, conclusion: "cancelled" }) });
  assert.equal(cancelled.decision.requeue, false);
  assert.match(cancelled.decision.reason, /not completed\/failure/);

  const manual = await runQueueMain(fixture(ALL_LOST), {
    prState: {
      timelineItems: {
        nodes: [
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-11T18:59:14Z", actor: { login: "cryppadotta" } },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-11T19:03:20Z", reason: "manually_removed" },
        ],
      },
    },
  });
  assert.equal(manual.decision.requeue, false);
  assert.match(manual.decision.reason, /manually_removed/);

  const alreadyQueued = await runQueueMain(fixture(ALL_LOST), {
    prState: { mergeQueueEntry: { id: "MQE_existing", state: "AWAITING_CHECKS" } },
  });
  assert.equal(alreadyQueued.decision.requeue, false);
  assert.match(alreadyQueued.decision.reason, /already in the merge queue/);

  const capped = await runQueueMain(fixture(ALL_LOST), {
    prState: {
      timelineItems: {
        pageInfo: { hasPreviousPage: false },
        nodes: [
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-11T18:50:00Z", actor: { login: "cryppadotta" } },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-11T18:52:00Z", reason: "failed_checks" },
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-11T18:53:00Z", actor: { login: "github-actions" } },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-11T18:56:00Z", reason: "failed_checks" },
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-11T18:57:00Z", actor: { login: "github-actions[bot]" } },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-11T19:03:20Z", reason: "failed_checks" },
        ],
      },
    },
  });
  assert.equal(capped.decision.requeue, false);
  assert.match(capped.decision.reason, /re-enqueue limit/);

  // Newer queue attempt or newer commit after this run started must not be retried by old runner-loss evidence
  const newerEnqueue = await runQueueMain(fixture(ALL_LOST), {
    prState: {
      timelineItems: {
        pageInfo: { hasPreviousPage: false },
        nodes: [
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-11T18:59:14Z", actor: { login: "cryppadotta" } },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-11T19:01:00Z", reason: "failed_checks" },
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-11T19:02:00Z", actor: { login: "cryppadotta" } },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-11T19:05:00Z", reason: "failed_checks" },
        ],
      },
    },
  });
  assert.equal(newerEnqueue.decision.requeue, false);
  assert.match(newerEnqueue.decision.reason, /re-enqueued after run/);

  const newerCommit = await runQueueMain(fixture(ALL_LOST), {
    prState: {
      timelineItems: {
        pageInfo: { hasPreviousPage: false },
        nodes: [
          { __typename: "PullRequestCommit", commit: { oid: "f".repeat(40), committedDate: "2026-12-11T19:01:00Z" } },
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-11T19:02:00Z", actor: { login: "cryppadotta" } },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-11T19:05:00Z", reason: "failed_checks" },
        ],
      },
    },
  });
  assert.equal(newerCommit.decision.requeue, false);
  assert.match(newerCommit.decision.reason, /newer commit or force-push/);

  const newerRun = await runQueueMain(fixture(ALL_LOST), {
    queueRuns: [
      { id: ALL_LOST + 100, conclusion: "failure", head_branch: `gh-readonly-queue/master/pr-24542-${"f".repeat(40)}` },
      { id: ALL_LOST, conclusion: "failure", head_branch: `gh-readonly-queue/master/pr-24542-${"e".repeat(40)}` },
    ],
  });
  assert.equal(newerRun.decision.requeue, false);
  assert.match(newerRun.decision.reason, /newer merge-queue run/);

  const truncatedTimeline = await runQueueMain(fixture(ALL_LOST), {
    prState: {
      timelineItems: {
        pageInfo: { hasPreviousPage: true },
        nodes: [
          { __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-11T18:59:14Z", actor: { login: "cryppadotta" } },
          { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-11T19:03:20Z", reason: "failed_checks" },
        ],
      },
    },
  });
  assert.equal(truncatedTimeline.decision.requeue, false);
  assert.match(truncatedTimeline.decision.reason, /timeline history is incomplete/);
});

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

  const zeroLog404 = await runNightlyMain({
    jobs: [
      { id: 9004, name: "smoke_nightly / Release onboarding smoke", conclusion: "success", steps: [] },
      { id: 9005, name: "publish_nightly", conclusion: "failure", steps: [] },
    ],
    annotations: { 9005: [] },
    logStatus: { 9005: 404 },
  });
  assert.equal(zeroLog404.decision.rerun, true);
  assert.match(zeroLog404.decision.jobs[0].evidence, /infrastructure abort/);
  assert.equal(posted(zeroLog404.calls).length, 1);

  const emptyLog = await runNightlyMain({
    jobs: [
      { id: 9004, name: "smoke_nightly / Release onboarding smoke", conclusion: "success", steps: [] },
      { id: 9005, name: "publish_nightly", conclusion: "failure", steps: [] },
    ],
    annotations: { 9005: [] },
    logs: { 9005: "   \n" },
  });
  assert.equal(emptyLog.decision.rerun, true);
  assert.equal(posted(emptyLog.calls).length, 1);
});

test("scheduled Release: refuses to re-run when Publish nightly step already started or step metadata is missing", async () => {
  const publishFailed = await runNightlyMain({
    jobs: [
      { id: 9004, name: "smoke_nightly / Release onboarding smoke", conclusion: "success", steps: [] },
      {
        id: 9005,
        name: "publish_nightly",
        conclusion: "failure",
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

  const missingSteps = await runNightlyMain({
    jobs: [{ id: 9005, name: "publish_nightly", conclusion: "failure" }],
    annotations: {
      9005: [{ annotation_level: "failure", message: "GitHub Actions has encountered an internal error when running your job." }],
    },
  });
  assert.equal(missingSteps.decision.rerun, false);
  assert.equal(posted(missingSteps.calls).length, 0);
  assert.equal(publishNightlyStepStarted({ name: "publish_nightly" }), true);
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
    jobs: [{ id: 9005, name: "publish_nightly", conclusion: "cancelled", steps: [] }],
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
