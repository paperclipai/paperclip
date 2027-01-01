import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildTrace, normalizeChecks, pendingChecks, traceUrl } from "../../../scripts/ci-profile/trace.mjs";
import { createEtagPaginatedClient, fetchAttemptJobs, ghWithRetry, resolveHoneycombConfig, runJobsPageSize, sendEvents, settledChecks } from "../../../scripts/ci-profile/export.mjs";
import { buildProfileStepSummary } from "../../../scripts/ci-profile/initialize.mjs";
import { associatedOwnerPr, associatedProfilePr, ciOwners, exportMode, sampleRate, trustedOwnerIds } from "../../../scripts/ci-profile/authorize.mjs";

const at = (seconds) => new Date(1_800_000_000_000 + seconds * 1000).toISOString();
const run = {
  id: 42, run_attempt: 1, run_number: 7, status: "completed", conclusion: "failure",
  repository: { id: 1170821064, full_name: "paperclipai/paperclip" }, head_repository: { id: 99 },
  actor: { id: 123, type: "User" }, triggering_actor: { id: 123, type: "User" },
  head_sha: "abc", head_branch: "branch", created_at: at(0), run_started_at: at(0),
  html_url: "https://github.com/paperclipai/paperclip/actions/runs/42",
};
const job = (id, name, start, end) => ({
  id, run_id: 42, run_attempt: 1, name: `ci / ${name}`, status: "completed",
  conclusion: "success", created_at: at(1), started_at: at(start), completed_at: at(end),
  labels: ["ubuntu-latest"], steps: [
    { number: 1, name: "Initialize CI profile", started_at: at(start), completed_at: at(start + 1), conclusion: "success" },
    { number: 2, name: "Tests", started_at: at(start + 1), completed_at: at(end), conclusion: "success" },
  ],
});
const jobs = [job(1, "first", 2, 12), job(2, "second", 3, 20)];
const record = (fields) => ({ version: 1, runId: "42", attempt: "1", invocation: "invocation", job: "first", framework: "vitest", ...fields });

test("one wall-clock trace includes parallel jobs, wait, and every step", () => {
  const trace = buildTrace(run, jobs);
  assert.equal(trace.wallMs, 20000);
  assert.equal(trace.events[0].data.duration_ms, 20000);
  assert.equal(trace.events.filter((event) => event.data["ci.kind"] === "job").length, 2);
  assert.equal(trace.events.filter((event) => event.data["ci.kind"] === "step").length, 4);
  assert.equal(trace.events.filter((event) => event.data["ci.kind"] === "wait").length, 2);
  assert.equal(new Set(trace.events.map((event) => event.data["trace.trace_id"])).size, 1);
  assert.equal(trace.events.find((event) => event.data.name === "ci / second").data["ci.finishes_last"], true);
  assert.equal(trace.events[0].data.error, true);
});

test("file/test hierarchy keeps runner timestamps and rejects unrelated artifact data", () => {
  const records = [
    record({ kind: "job" }), record({ kind: "job", job: "second" }),
    record({ kind: "start" }), record({ kind: "end" }),
    record({ kind: "file", id: "file", name: "a.test.ts", file: "a.test.ts", start: Date.parse(at(4)), duration: 6000, status: "passed" }),
    record({ kind: "test", id: "case", parent: "file", name: "runs", file: "a.test.ts", start: Date.parse(at(5)), duration: 100, status: "passed", secret: "must not leave artifact" }),
    record({ kind: "test", id: "foreign", runId: "41", name: "wrong run" }),
  ];
  const trace = buildTrace(run, jobs, records);
  const file = trace.events.find((event) => event.data.name === "a.test.ts");
  const entry = trace.events.find((event) => event.data.name === "runs");
  assert.equal(entry.time, at(5));
  assert.equal(entry.data["trace.parent_id"], file.data["trace.span_id"]);
  assert.equal(file.data["trace.parent_id"], trace.events.find((event) => event.data.name === "Tests").data["trace.span_id"]);
  assert.equal(trace.events.some((event) => event.data.name === "wrong run"), false);
  assert.doesNotMatch(JSON.stringify(trace), /must not leave artifact/);
  assert.equal(trace.events[0].data["ci.profile_complete"], false);
  assert.match(trace.warnings.join(), /1 invalid/);
});

test("short files belong to the latest containing step despite second-precision boundaries", () => {
  const records = [record({ kind: "file", id: "file", name: "short.test.ts", file: "short.test.ts",
    start: Date.parse(at(3)) + 100, duration: 50, status: "passed" })];
  const trace = buildTrace(run, jobs, records);
  const file = trace.events.find((event) => event.data.name === "short.test.ts");
  const step = trace.events.find((event) => event.data.name === "Tests");
  assert.equal(file.data["trace.parent_id"], step.data["trace.span_id"]);
});

test("cancelled reporters and missing shards remain explicit", () => {
  const trace = buildTrace({ ...run, conclusion: "cancelled" }, jobs, [record({ kind: "job" }), record({ kind: "start" })]);
  assert.equal(trace.events[0].data["ci.profile_complete"], false);
  assert.match(trace.warnings.join(), /Missing timing artifacts for 1 jobs/);
  assert.match(trace.warnings.join(), /1 test invocations/);
});

test("a completely absent reporter invocation cannot hide behind a successful sibling", () => {
  const records = [
    record({ kind: "job" }), record({ kind: "job", job: "second" }),
    record({ kind: "expected" }), record({ kind: "start" }), record({ kind: "end" }),
    record({ kind: "file", id: "file", name: "a.test.ts", file: "a.test.ts", start: Date.parse(at(4)), duration: 100, status: "passed" }),
    record({ kind: "expected", invocation: "reporter-never-loaded" }),
  ];
  const trace = buildTrace(run, jobs, records);
  assert.equal(trace.events[0].data["ci.profile_complete"], false);
  assert.equal(trace.events[0].data["ci.expected_invocations"], 2);
  assert.equal(trace.events[0].data["ci.reported_invocations"], 1);
  assert.match(trace.warnings.join(), /1 test invocations/);
});

test("coverage is conservative after failures and does not merge framework invocation IDs", () => {
  const records = [
    record({ kind: "job" }), record({ kind: "job", job: "second" }),
    record({ kind: "expected" }), record({ kind: "start" }), record({ kind: "end" }),
  ];
  assert.equal(buildTrace({ ...run, conclusion: "success" }, jobs, records).events[0].data["ci.profile_complete"], true);
  assert.equal(buildTrace(run, jobs, records).events[0].data["ci.profile_complete"], false);
  const trace = buildTrace({ ...run, conclusion: "success" }, jobs, [
    ...records, record({ framework: "node", kind: "expected" }),
  ]);
  assert.equal(trace.events[0].data["ci.profile_complete"], false);
  assert.equal(trace.events[0].data["ci.expected_invocations"], 2);
  assert.equal(trace.events[0].data["ci.reported_invocations"], 1);
});

test("complete reporter pairs count without launcher intent, and long test names remain timed", () => {
  const records = [
    record({ kind: "job" }), record({ kind: "job", job: "second" }),
    record({ framework: "node", kind: "start" }), record({ framework: "node", kind: "end" }),
    record({ kind: "test", id: "long", parent: "file", name: "x".repeat(5000),
      file: "a.test.ts", start: Date.parse(at(4)), duration: 100, status: "passed" }),
    record({ kind: "file", id: "file", name: "a.test.ts", file: "a.test.ts",
      start: Date.parse(at(4)), duration: 100, status: "passed" }),
  ];
  const trace = buildTrace({ ...run, conclusion: "success" }, jobs, records);
  assert.equal(trace.events[0].data["ci.profile_complete"], true);
  assert.equal(trace.events[0].data["ci.test_count"], 1);
  assert.equal(trace.events.find((event) => event.data["ci.kind"] === "test").data.name.length, 256);
});

test("trusted policy commands work with both current and pre-profile checkouts", () => {
  const source = readFileSync(new URL("../../workflows/pr-trusted.yml", import.meta.url), "utf8");
  const block = source.split("      - name: Select compatible Node test command\n")[1].split("\n      - name:")[0];
  const script = block.split("        run: |\n")[1].split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
  const directory = mkdtempSync(path.join(tmpdir(), "ci-profile-legacy-"));
  try {
    writeFileSync(path.join(directory, "probe.test.cjs"), 'require("node:test")("old checkout works", () => {});');
    for (const current of [false, true]) {
      if (current) {
        mkdirSync(path.join(directory, "scripts"));
        symlinkSync(fileURLToPath(new URL("../../../scripts/ci-profile", import.meta.url)), path.join(directory, "scripts/ci-profile"));
      }
      const env = { ...process.env, GITHUB_ENV: path.join(directory, "env"), PAPERCLIP_CI_PROFILE: "false" };
      delete env.NODE_TEST_CONTEXT;
      const result = spawnSync("bash", ["-c", `${script}\nsource "$GITHUB_ENV"\nnode "$CI_NODE_TEST" probe.test.cjs`], {
        cwd: directory, env, encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(readFileSync(env.GITHUB_ENV, "utf8"), current ? /CI_NODE_TEST=scripts\/ci-profile\/node-test.mjs/ : /CI_NODE_TEST=--test/);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("reruns use separate IDs and clocks and cannot mix job attempts", () => {
  const rerun = { ...run, run_attempt: 2, run_started_at: at(2) };
  assert.throws(() => buildTrace(rerun, jobs), /another run or attempt/);
  const trace = buildTrace(rerun, jobs.map((entry) => ({ ...entry, run_attempt: 2 })));
  assert.equal(trace.wallMs, 18000);
  assert.notEqual(trace.traceId, buildTrace(run, jobs).traceId);
  assert.equal(trace.events[0].data["ci.partial_rerun"], true);
  assert.throws(() => buildTrace({ ...run, status: "in_progress" }, jobs), /complete/);
});

test("partial reruns exclude old jobs that GitHub relabels with the new attempt number", () => {
  const rerun = { ...run, run_attempt: 2, run_started_at: at(30) };
  const inventory = [
    { ...job(1, "carried build", 2, 12), run_attempt: 2 },
    { ...job(3, "retried tests", 32, 50), run_attempt: 2, created_at: at(31) },
  ];
  const trace = buildTrace(rerun, inventory);
  assert.equal(trace.wallMs, 20000);
  assert.equal(trace.jobCount, 1);
  assert.equal(trace.events[0].data["ci.carried_job_count"], 1);
  assert.equal(trace.events.some((event) => event.data.name === "ci / carried build"), false);
  assert.equal(trace.events[0].data["ci.profile_complete"], false);
  assert.match(trace.warnings.join(), /1 completed jobs carried over/);
  assert.throws(() => buildTrace(rerun, inventory.slice(0, 1)), /No jobs executed/);
});

test("label alone cannot authorize outsiders, bots, stale revisions or outsider reruns", () => {
  const pr = { user: { id: 123, type: "User" }, base: { repo: run.repository }, head: { repo: { id: 99 }, sha: "abc" }, labels: [{ name: "profile-ci" }] };
  assert.equal(associatedProfilePr(run, [pr], [123]), pr);
  for (const changed of [
    { ...pr, labels: [] },
    { ...pr, head: { ...pr.head, sha: "next" } },
    { ...pr, head: { ...pr.head, repo: { id: 100 } } },
    { ...pr, user: { id: 999, type: "User" } },
    { ...pr, user: { id: 123, type: "Bot" } },
    { ...pr, base: { repo: { ...run.repository, id: 100 } } },
  ]) assert.equal(associatedProfilePr(run, [changed], [123]), undefined);
  assert.equal(associatedProfilePr({ ...run, actor: { id: 999, type: "User" } }, [pr], [123]), undefined);
  assert.equal(associatedProfilePr({ ...run, triggering_actor: { id: 999, type: "User" } }, [pr], [123]), undefined);
  assert.equal(associatedProfilePr({ ...run, repository: { ...run.repository, id: 100 } }, [pr], [123]), undefined);
  assert.equal(associatedProfilePr(run, [pr], []), undefined);
});

test("always-on export samples whole CODEOWNER runs and never needs the label", () => {
  const pr = { user: { id: 123, type: "User" }, base: { repo: run.repository }, head: { repo: { id: 99 }, sha: "abc" }, labels: [] };
  assert.equal(sampleRate, 10);
  assert.equal(exportMode({ ...run, run_number: 64800, display_title: "fix: something" }), "sampled");
  for (const number of [64801, 64805, 64809, 0, undefined, "64800"]) {
    assert.equal(exportMode({ ...run, run_number: number, display_title: "fix: something" }), undefined);
  }
  assert.equal(exportMode({ ...run, run_number: 64801, display_title: "CI profile · PR #5" }), "label");
  assert.equal(associatedOwnerPr(run, [pr], [123]), pr);
  assert.equal(associatedProfilePr(run, [pr], [123]), undefined);
  for (const changed of [
    { ...pr, user: { id: 999, type: "User" } },
    { ...pr, user: { id: 123, type: "Bot" } },
    { ...pr, head: { ...pr.head, sha: "next" } },
    { ...pr, head: { ...pr.head, repo: { id: 100 } } },
    { ...pr, head: { ...pr.head, repo: null } },
    { ...pr, base: { repo: { ...run.repository, id: 100 } } },
  ]) assert.equal(associatedOwnerPr(run, [changed], [123]), undefined);
  assert.equal(associatedOwnerPr({ ...run, actor: { id: 999, type: "User" } }, [pr], [123]), undefined);
  assert.equal(associatedOwnerPr({ ...run, triggering_actor: { id: 41898282, type: "Bot" } }, [pr], [123]), undefined);
  assert.equal(associatedOwnerPr(run, [pr], []), undefined);

  const trace = buildTrace({ ...run, conclusion: "success" }, jobs, [], { sampleRate, testDetail: false });
  assert.deepEqual([...new Set(trace.events.map((event) => event.samplerate))], [10]);
  assert.equal(trace.events[0].data["ci.sample_rate"], 10);
  assert.deepEqual(trace.warnings, ["Job/step timings only; no test reporter collection steps were present"]);
  assert.equal(buildTrace(run, jobs).events[0].samplerate, 1);
  for (const invalid of [0, 1.5, -1, "10"]) assert.throws(() => buildTrace(run, jobs, [], { sampleRate: invalid }), /sample rate/);
});

test("outside checks are spans on the run's clock, with elapsed time to the last one", () => {
  const head = { ...run, conclusion: "success", path: ".github/workflows/pr.yml" };
  const checks = normalizeChecks(head, {
    checkRuns: [
      { app: { slug: "greptile-apps" }, name: "Greptile Review", status: "completed", conclusion: "success", started_at: at(1), completed_at: at(90), output: { text: "must not leave GitHub" } },
      { app: { slug: "github-actions" }, name: "ci / first", status: "completed", conclusion: "success", started_at: at(2), completed_at: at(12) },
      { app: { slug: "scanner" }, name: "Scan", status: "in_progress", conclusion: null, started_at: at(1), completed_at: null },
      { app: { slug: "scanner" }, name: "Skipped", status: "completed", conclusion: "skipped", started_at: at(9), completed_at: at(1) },
      { app: { slug: "old" }, name: "Before this run", status: "completed", conclusion: "success", started_at: at(-600), completed_at: at(-500) },
      { name: "no app", status: "completed", started_at: at(1), completed_at: at(2) },
    ],
    statuses: [
      { context: "security/scan", state: "success", created_at: at(15) },
      { context: "security/scan", state: "pending", created_at: at(0) },
      { context: "slow/status", state: "pending", created_at: at(0) },
      { context: "broken/status", state: "error", created_at: at(4) },
      { context: "broken/status", state: "pending", created_at: at(1) },
    ],
    workflowRuns: [
      { id: 42, path: ".github/workflows/pr.yml", head_sha: "abc", event: "pull_request", name: "PR", status: "completed", created_at: at(0), updated_at: at(20) },
      { id: 50, path: ".github/workflows/review.yml", head_sha: "abc", event: "pull_request_target", name: "Review", status: "completed", conclusion: "success", run_attempt: 1, created_at: at(0), updated_at: at(40) },
      { id: 51, path: ".github/workflows/review.yml", head_sha: "abc", event: "pull_request_target", name: "Review", status: "completed", conclusion: "failure", run_attempt: 1, created_at: at(5), updated_at: at(60) },
      { id: 52, path: ".github/workflows/other.yml", head_sha: "other", event: "pull_request", name: "Other commit", status: "completed", created_at: at(0), updated_at: at(9) },
      { id: 53, path: ".github/workflows/ci-profile.yml", head_sha: "abc", event: "workflow_run", name: "CI profile", status: "completed", created_at: at(0), updated_at: at(9) },
    ],
  });
  assert.deepEqual(checks.map((check) => check.name).sort(),
    ["Before this run", "Greptile Review", "Review", "Scan", "Skipped", "broken/status", "security/scan", "slow/status"]);
  assert.deepEqual(pendingChecks(head, checks).map((check) => check.name), ["Scan", "slow/status"]);

  const trace = buildTrace(head, jobs, [], { checks });
  const spans = trace.events.filter((event) => /_check$/.test(event.data["ci.kind"]));
  assert.deepEqual(spans.map((event) => [event.data.name, event.data["ci.kind"], event.data.duration_ms, event.data["ci.status"]]), [
    ["Greptile Review", "external_check", 89000, "success"],
    ["security/scan", "external_check", 15000, "success"],
    ["broken/status", "external_check", 3000, "error"],
    ["Review", "workflow_check", 55000, "failure"],
  ]);
  assert.deepEqual(spans.map((event) => event.data.error), [false, false, true, true]);
  const root = trace.events[0].data;
  assert.ok(spans.every((event) => event.data["trace.parent_id"] === root["trace.span_id"]));
  assert.equal(spans[0].data["ci.finishes_after_workflow"], true);
  assert.equal(spans[1].data["ci.finishes_after_workflow"], false);
  assert.equal(root.duration_ms, 20000);
  assert.equal(root["ci.workflow_ms"], 20000);
  assert.equal(root["ci.all_checks_ms"], 90000);
  assert.equal(root["ci.last_to_finish"], "Greptile Review");
  assert.equal(root["ci.slowest_check"], "Greptile Review");
  assert.equal(root["ci.slowest_check_ms"], 89000);
  assert.equal(root["ci.check_count"], 4);
  assert.equal(root["ci.pending_check_count"], 2);
  assert.equal(root["ci.pending_checks"], "Scan, slow/status");
  assert.equal(root["ci.earlier_check_count"], 1);
  assert.equal(root["ci.profile_complete"], false);
  assert.match(trace.warnings.join(), /2 outside checks were still running/);
  assert.doesNotMatch(JSON.stringify(trace), /must not leave GitHub/);
  assert.match(traceUrl("team", "test", "paperclip-ci", trace), /trace_end_ts=1800000090$/);

  const alone = buildTrace(head, jobs).events[0].data;
  assert.equal(alone["ci.all_checks_ms"], 20000);
  assert.equal(alone["ci.last_to_finish"], "PR workflow");
  assert.equal("ci.slowest_check" in alone, false);
  // A rerun repeats jobs only; the push's outside checks are not its elapsed time.
  const rerun = buildTrace({ ...head, run_attempt: 2, run_started_at: at(0) }, jobs.map((entry) => ({ ...entry, run_attempt: 2 })), [], { checks });
  assert.equal(rerun.events[0].data["ci.check_count"], 0);
  assert.equal(rerun.events[0].data["ci.all_checks_ms"], 20000);
});

test("export waits a bounded time for outside checks, never for other workflows", async () => {
  const head = { ...run, path: ".github/workflows/pr.yml" };
  const check = (completed) => ({ kind: "external_check", app: "greptile-apps", name: "Greptile Review", startedAt: at(1), completedAt: completed ? at(90) : null });
  const pauses = [];
  let clock = 0;
  const now = () => clock;
  const pause = async (ms) => { pauses.push(ms); clock += ms; };
  let loads = 0;
  const settled = await settledChecks(head, () => [check(++loads >= 3)], { pause, now });
  assert.equal(settled[0].completedAt, at(90));
  assert.deepEqual(pauses, [30_000, 30_000]);

  pauses.length = 0;
  const stuck = await settledChecks(head, () => [check(false)], { pause, now, waitMs: 90_000 });
  assert.equal(stuck[0].completedAt, null);
  assert.deepEqual(pauses, [30_000, 30_000, 30_000]);

  // Slow GitHub responses count against the same deadline as the pauses.
  pauses.length = 0;
  loads = 0;
  await settledChecks(head, () => { clock += 20_000; loads += 1; return [check(false)]; }, { pause, now, waitMs: 90_000 });
  assert.deepEqual(pauses, [30_000, 20_000]);
  assert.equal(loads, 3);

  pauses.length = 0;
  await settledChecks(head, () => [{ ...check(false), kind: "workflow_check" }], { pause, now });
  await settledChecks(head, () => [{ ...check(false), startedAt: at(-600) }], { pause, now });
  await settledChecks({ ...head, run_attempt: 2, run_started_at: at(0) }, () => [check(false)], { pause, now });
  await settledChecks(head, () => [check(false)], { pause, now, waitMs: 0 });
  assert.deepEqual(pauses, []);
});

test("profiling uses only infrastructure CODEOWNERS resolved at trusted master", () => {
  const source = '.github/** @owner @second\ndoc/** @outsider\n';
  assert.deepEqual(ciOwners(source), ["owner", "second"]);
  for (const invalid of ['', '.github/**', '.github/** @org/team', '.github/** @owner\n/.github/** @other']) {
    assert.throws(() => ciOwners(invalid), /CODEOWNERS/);
  }
  const endpoints = [];
  const sha = "a".repeat(40);
  assert.deepEqual(trustedOwnerIds((endpoint) => {
    endpoints.push(endpoint);
    if (endpoint.endsWith('git/ref/heads/master')) return { object: { sha } };
    if (endpoint.endsWith(`CODEOWNERS?ref=${sha}`)) return { encoding: 'base64', content: Buffer.from(source).toString('base64') };
    return { id: endpoint === '/users/owner' ? 123 : 456, type: 'User' };
  }), [123, 456]);
  assert.deepEqual(endpoints, [
    '/repos/paperclipai/paperclip/git/ref/heads/master',
    `/repos/paperclipai/paperclip/contents/.github/CODEOWNERS?ref=${sha}`, '/users/owner', '/users/second',
  ]);
});

test("CODEOWNERS resolve in two queries and fall back to REST without weakening checks", () => {
  const sha = "a".repeat(40);
  const people = { owner: 123, second: 456 };
  const answer = (overrides = {}) => {
    const calls = [];
    const query = (text, variables) => {
      calls.push(variables);
      if (variables.expression) {
        return { repository: overrides.source ?? {
          databaseId: 1170821064, object: { text: ".github/** @owner @second\n", isTruncated: false },
        } };
      }
      return Object.fromEntries(Object.entries(variables).map(([key, login]) => [key,
        overrides.user ? overrides.user(login) : { __typename: "User", databaseId: people[login], login }]));
    };
    return { calls, query };
  };
  const restCalls = [];
  const rest = (endpoint) => {
    restCalls.push(endpoint);
    if (endpoint.includes("CODEOWNERS")) return { encoding: "base64", content: Buffer.from(".github/** @owner\n").toString("base64") };
    return { id: 789, type: "User" };
  };
  const primary = answer();
  assert.deepEqual(trustedOwnerIds(rest, sha, primary.query), [123, 456]);
  assert.deepEqual(primary.calls, [{ expression: `${sha}:.github/CODEOWNERS` }, { u0: "owner", u1: "second" }]);
  assert.deepEqual(restCalls, []);

  const rejected = [
    { source: { databaseId: 999, object: { text: ".github/** @owner\n", isTruncated: false } } },
    { source: { databaseId: 1170821064, object: null } },
    { source: { databaseId: 1170821064, object: { text: ".github/** @owner\n", isTruncated: true } } },
    { source: { databaseId: 1170821064, object: { text: ".github/** @org/team\n", isTruncated: false } } },
    { user: () => null },
    { user: (login) => ({ __typename: "Bot", databaseId: 1, login }) },
    { user: () => ({ __typename: "User", databaseId: 1, login: "someone-else" }) },
    { user: (login) => ({ __typename: "User", databaseId: 0, login }) },
  ];
  for (const overrides of rejected) {
    assert.deepEqual(trustedOwnerIds(rest, sha, answer(overrides).query), [789], JSON.stringify(overrides));
    assert.throws(() => trustedOwnerIds(() => { throw new Error("REST quota exhausted"); }, sha, answer(overrides).query));
  }
});

test("export paces batches and retries only rejected transient events", async () => {
  const events = Array.from({ length: 501 }, () => ({ data: {} }));
  const sizes = [];
  const pauses = [];
  await sendEvents(events, "test-only", "paperclip-ci", async (url, options) => {
    assert.equal(url, "https://api.honeycomb.io/1/batch/paperclip-ci");
    assert.equal(options.redirect, "error");
    const size = JSON.parse(options.body).length;
    sizes.push(size);
    return { ok: true, json: async () => Array.from({ length: size }, () => ({ status: 202 })) };
  }, async (ms) => { pauses.push(ms); });
  assert.deepEqual(sizes, [250, 250, 1]);
  assert.deepEqual(pauses, [1000, 1000]);
  let calls = 0;
  const retried = [];
  await sendEvents([{ data: { id: 1 } }, { data: { id: 2 } }], "test-only", "paperclip-ci", async (_url, options) => {
    const batch = JSON.parse(options.body);
    retried.push(batch.map((event) => event.data.id));
    calls += 1;
    return { ok: true, json: async () => calls === 1 ? [{ status: 202 }, { status: 429 }] : [{ status: 202 }] };
  }, async (ms) => { pauses.push(ms); });
  assert.deepEqual(retried, [[1, 2], [2]]);
  assert.equal(pauses.at(-1), 1000);
  await assert.rejects(sendEvents([events[0]], "test-only", "paperclip-ci", async () => ({ ok: true, json: async () => [{ status: 400 }] })), /status 400/);
  await assert.rejects(sendEvents([events[0]], "test-only", ""), /HONEYCOMB_CI_DATASET is not configured/);
  assert.throws(() => resolveHoneycombConfig({}, { dryRun: false }), /HONEYCOMB_CI_DATASET is not configured/);
  assert.deepEqual(resolveHoneycombConfig({}, { dryRun: true }), { dataset: "", team: "", environment: "" });
  assert.deepEqual(
    resolveHoneycombConfig({ HONEYCOMB_CI_DATASET: "ds", HONEYCOMB_TEAM: "org", HONEYCOMB_ENVIRONMENT: "prod" }),
    { dataset: "ds", team: "org", environment: "prod" },
  );
  const envSummary = buildProfileStepSummary({
    GITHUB_REPOSITORY: "example/repo", GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1",
    HONEYCOMB_TEAM: "org", HONEYCOMB_ENVIRONMENT: "staging", HONEYCOMB_CI_DATASET: "ci-ds",
  }, 1_800_000_000);
  assert.match(envSummary, /https:\/\/ui\.honeycomb\.io\/org\/environments\/staging\/datasets\/ci-ds\/trace\?/);
  const fallbackSummary = buildProfileStepSummary({
    GITHUB_REPOSITORY: "example/repo", GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1",
  }, 1_800_000_000);
  assert.doesNotMatch(fallbackSummary, /ui\.honeycomb\.io/);
  assert.match(fallbackSummary, /Trace ID: `[a-f0-9]{32}`/);
});

function secretReference(text, includeQuoted = false) {
  for (const line of text.split(/[\r\n\u2028\u2029]/)) {
    const start = line.indexOf("HONEYCOMB");
    if (start >= 0 && line.indexOf("KEY", start + "HONEYCOMB".length) >= 0) return true;
  }
  let offset = 0;
  while (offset < text.length) {
    const start = text.indexOf("${{", offset);
    if (start < 0) return false;
    offset = start + 3;
    let quoted = false;
    let expression = "";
    while (offset < text.length) {
      const char = text[offset];
      if (char === "'") {
        if (quoted && text[offset + 1] === "'") {
          offset += 2;
          continue;
        }
        quoted = !quoted;
        expression += includeQuoted ? char : " ";
      } else if (!quoted) {
        if (char === "}" && text[offset + 1] === "}") {
          offset += 2;
          break;
        }
        expression += char;
      } else if (includeQuoted) {
        expression += char;
      }
      offset += 1;
    }
    if (/\bsecrets\b/.test(expression)) return true;
  }
  return false;
}

function assertNoPrWorkflowCredentials(source) {
  assert.equal(secretReference(source, true), false);
}

test("PR credential guard permits filenames but rejects secret expressions", () => {
  assertNoPrWorkflowCredentials("run: node --test scripts/docker-compose-secrets.test.mjs");
  assertNoPrWorkflowCredentials("if: ${{ always() }}\nrun: node --test scripts/docker-compose-secrets.test.mjs");
  assertNoPrWorkflowCredentials("if: ${{ startsWith(github.ref, 'ref') }}\nrun: 'node --test scripts/docker-compose-secrets.test.mjs'");
  for (const source of ["env: ${{ secrets.EXAMPLE }}", "env: ${{ secrets['EXAMPLE'] }}", "env: ${{ toJSON(secrets) }}", "env: ${{ format('}}', secrets.EXAMPLE) }}",
    "# Expressions start with '${{'.\nTOKEN: ${{ secrets.PR_TOKEN }}",
    "name: Example # Expressions start with '${{'.\nTOKEN: ${{ secrets.PR_TOKEN }}"]) {
    assert.throws(() => assertNoPrWorkflowCredentials(source));
  }
  for (const source of [
    "${{secrets.EXAMPLE_TOKEN}}", '${{ secrets["EXAMPLE_TOKEN"] }}',
    "${{ failure() && secrets.EXAMPLE_TOKEN }}", "${{\n secrets.EXAMPLE_TOKEN\n}}",
    "${{ format('{0}', secrets.EXAMPLE_TOKEN) }}", "HONEYCOMB_CI_API_KEY",
  ]) assert.throws(() => assertNoPrWorkflowCredentials(source));
  assert.throws(() => assertNoPrWorkflowCredentials("HONEYCOMB_API_KEY: example"));
  assert.throws(() => assertNoPrWorkflowCredentials("${{ format('secrets.EXAMPLE', 'literal') }}"));
});

test("workflow exporter runs trusted code and keeps keys out of the PR jobs", () => {
  const workflow = readFileSync(new URL("../../workflows/ci-profile.yml", import.meta.url), "utf8");
  assert.match(workflow, /ref: \$\{\{ github.sha \}\}/);
  assert.match(workflow, /startsWith\(github.event.workflow_run.display_title/);
  // The job condition keeps outside contributors' runs from starting a runner
  // or entering the environment, and matches the exporter's sample rule.
  const condition = workflow.split("    if: >-\n")[1].split("\n    runs-on:")[0];
  for (const required of [
    "github.repository_id == '1170821064'",
    "github.event.workflow_run.event == 'pull_request'",
    "github.event.workflow_run.path == '.github/workflows/pr.yml'",
    "github.event.workflow_run.head_repository.full_name == 'paperclipai/paperclip'",
    "contains(vars.AWS_CI_ROUTING_USER_IDS, format('|{0}|', github.event.workflow_run.actor.id))",
    "contains(vars.AWS_CI_ROUTING_USER_IDS, format('|{0}|', github.event.workflow_run.triggering_actor.id))",
    "endsWith(format('{0}', github.event.workflow_run.run_number), '0')",
  ]) assert.ok(condition.includes(required), required);
  assert.equal(condition.match(/\|\|/g).length, 1, "only label-or-sample may be an alternative");
  assert.equal(workflow.match(/^  [a-z_]+:$/gm).filter((line) => !["  workflow_run:", "  export:"].includes(line)).length, 0);
  assert.equal(workflow.match(/environment:/g).length, 1);
  assert.match(workflow, /environment: ci-profiling/);
  assert.doesNotMatch(workflow, /head_sha|secrets: inherit|contents: write|pull-requests: write|pnpm install/);
  const pr = readFileSync(new URL("../../workflows/pr-trusted.yml", import.meta.url), "utf8");
  assert.equal(secretReference("run: node --test scripts/docker-compose-secrets.test.mjs"), false);
  for (const lookup of ["${{ secrets.PR_TOKEN }}", "${{ secrets['PR_TOKEN'] }}", "${{\n secrets.PR_TOKEN\n }}", "${{ toJSON(secrets) }}", "${{ secrets.HONEYCOMB_API_KEY }}"]) {
    assert.equal(secretReference(lookup), true);
  }
  for (const lookup of [
    "${{ format('Bearer {0}', secrets.PR_TOKEN) }}",
    "${{ format('{0}', toJSON(secrets)) }}",
    "${{ format('{{Bearer}} {0}', secrets['PR_TOKEN']) }}",
    "${{ format('it''s {0}',\n secrets.PR_TOKEN) }}",
  ]) {
    assert.equal(secretReference(lookup), true);
  }
  for (const nonSecret of [
    "${{ format('secrets.PR_TOKEN', 'literal') }}",
    "${{ github.sha }}\nrun: node --test scripts/docker-compose-secrets.test.mjs",
  ]) {
    assert.equal(secretReference(nonSecret), false);
  }
  const escapedExpressions = [28, 10_000].flatMap(count => {
    const expression = "${{ format('" + "it''s ".repeat(count) + "{0}', github.sha) }}";
    return [expression, expression.replace("github.sha", "secrets.PR_TOKEN"), expression.replace("github.sha", "toJSON(secrets)")];
  });
  const boundedScan = spawnSync(process.execPath, ["-e", `const fs=require('node:fs');const scan=${secretReference.toString()};process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(0,'utf8')).map(value=>[scan(value),scan(value,true)])));`], {
    input: JSON.stringify(escapedExpressions),
    encoding: "utf8", timeout: 2_000,
  });
  assert.equal(boundedScan.status, 0, boundedScan.error?.message);
  assert.deepEqual(JSON.parse(boundedScan.stdout), [[false, false], [true, true], [true, true], [false, false], [true, true], [true, true]]);
  assert.equal(secretReference(pr), false);
  assertNoPrWorkflowCredentials(pr);
  assert.match(pr, /if: always\(\) && env.PAPERCLIP_CI_PROFILE == 'true'/);
  assert.doesNotMatch(pr, /PAPERCLIP_CI_PROFILE:.*labels/);
  assert.equal(pr.match(/PAPERCLIP_CI_PROFILE: \$\{\{ needs.gate.outputs.profile_ci \}\}/g).length, 11);
  // upload-artifact excludes files inside dot-directories by default. Keep
  // this opt-in scoped to timing NDJSON, never the workspace or other secrets.
  assert.equal(pr.match(/path: \.ci-profile\/\*\.ndjson\n {10}include-hidden-files: true/g).length, 11);
  const routing = readFileSync(new URL("../../workflows/ci-routing.yml", import.meta.url), "utf8");
  assert.match(routing, /PROFILE_CI: \$\{\{ steps.profile.outputs.profile_ci \}\}/);
  assert.match(routing, /\/git\/ref\/heads\/master/);
  assert.match(routing, /authorize\.mjs\?ref=\$TRUSTED_PROFILE_SHA/);
});

test("artifact parsing never extracts paths or executes files and rejects oversized records", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ci-artifact-test-"));
  const archive = path.join(directory, "artifact.zip");
  const reader = fileURLToPath(new URL("../../../scripts/ci-profile/read-artifact.py", import.meta.url));
  try {
    execFileSync("python3", ["-c", "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('../escape.ndjson', '{\"kind\":\"test\"}\\n'); z.close()", archive]);
    const result = execFileSync("python3", [reader, archive], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(result), { kind: "test" });
    assert.equal(existsSync(path.join(directory, "escape.ndjson")), false);
    execFileSync("python3", ["-c", "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('large.ndjson', 'x'*33000); z.close()", archive]);
    assert.notEqual(spawnSync("python3", [reader, archive]).status, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("createEtagPaginatedClient reuses cached bodies on 304 and backs off on rate limits", async () => {
  const seen = [];
  const waits = [];
  let clock = 1_000_000;
  let calls = 0;
  const fetchImpl = async (url, init) => {
    seen.push({ url, ifNoneMatch: init.headers["If-None-Match"] });
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ check_runs: [{ id: 1 }] }), {
        status: 200,
        headers: { etag: 'W/"etag-1"' },
      });
    }
    if (calls === 2) {
      return new Response(null, { status: 304 });
    }
    if (calls === 3) {
      return new Response("", {
        status: 429,
        headers: { "retry-after": "5" },
      });
    }
    return new Response(JSON.stringify({ check_runs: [{ id: 2 }] }), {
      status: 200,
      headers: { etag: 'W/"etag-2"' },
    });
  };
  const fetchPages = createEtagPaginatedClient({
    token: "test-token",
    fetchImpl,
    pause: async (ms) => { waits.push(ms); clock += ms; },
    now: () => clock,
  });
  assert.deepEqual(await fetchPages("/repos/paperclipai/paperclip/commits/abc/check-runs?per_page=100", "check_runs"), [{ id: 1 }]);
  assert.deepEqual(await fetchPages("/repos/paperclipai/paperclip/commits/abc/check-runs?per_page=100", "check_runs"), [{ id: 1 }]);
  assert.deepEqual(await fetchPages("/repos/paperclipai/paperclip/commits/abc/check-runs?per_page=100", "check_runs"), [{ id: 2 }]);
  assert.equal(seen[1].ifNoneMatch, 'W/"etag-1"');
  assert.equal(seen[2].ifNoneMatch, 'W/"etag-1"');
  assert.deepEqual(waits, [5000]);
});

test("createEtagPaginatedClient uses minute-based backoff for headerless 429 and honors caller deadline", async () => {
  const waits = [];
  let clock = 1_000_000;
  let calls = 0;
  const fetchPages = createEtagPaginatedClient({
    token: "test-token",
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Response("", { status: 429 });
      return new Response(JSON.stringify({ check_runs: [{ id: 9 }] }), { status: 200 });
    },
    pause: async (ms) => { waits.push(ms); clock += ms; },
    now: () => clock,
    deadlineAt: () => 1_000_000 + 200_000,
  });
  assert.deepEqual(await fetchPages("/repos/paperclipai/paperclip/commits/abc/check-runs?per_page=100", "check_runs"), [{ id: 9 }]);
  assert.deepEqual(waits, [60_000]);

  const boundedWaits = [];
  let boundedClock = 1_000_000;
  const bounded = createEtagPaginatedClient({
    token: "test-token",
    fetchImpl: async () => new Response("", { status: 429 }),
    pause: async (ms) => { boundedWaits.push(ms); boundedClock += ms; },
    now: () => boundedClock,
    deadlineAt: () => 1_000_000 + 30_000,
  });
  await assert.rejects(
    bounded("/repos/paperclipai/paperclip/commits/abc/check-runs?per_page=100", "check_runs"),
    /HTTP 429/,
  );
  assert.deepEqual(boundedWaits, []);

  const crossOrigin = createEtagPaginatedClient({
    token: "test-token",
    fetchImpl: async () => new Response(JSON.stringify({ check_runs: [{ id: 1 }] }), {
      status: 200,
      headers: { link: '<https://evil.example/repos/paperclipai/paperclip/commits/abc/check-runs?page=2>; rel="next"' },
    }),
  });
  await assert.rejects(
    crossOrigin("/repos/paperclipai/paperclip/commits/abc/check-runs?per_page=100", "check_runs"),
    /Refusing unexpected pagination URL/,
  );
});

test("createEtagPaginatedClient follows canonical /repositories/1170821064/ Link pagination and rejects foreign repositories", async () => {
  const requestedUrls = [];
  const paginated = createEtagPaginatedClient({
    token: "test-token",
    fetchImpl: async (url) => {
      requestedUrls.push(url);
      if (requestedUrls.length === 1) {
        return new Response(JSON.stringify({ check_runs: [{ id: 1 }] }), {
          status: 200,
          headers: {
            link: '<https://api.github.com/repositories/1170821064/commits/abc/check-runs?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/1170821064/commits/abc/check-runs?per_page=100&page=3>; rel="last"',
          },
        });
      }
      if (requestedUrls.length === 2) {
        return new Response(JSON.stringify({ check_runs: [{ id: 2 }] }), {
          status: 200,
          headers: {
            link: '<https://api.github.com/repositories/1170821064/commits/abc/check-runs?per_page=100&page=1>; rel="prev", <https://api.github.com/repos/paperclipai/paperclip/commits/abc/check-runs?per_page=100&page=3>; rel="next"',
          },
        });
      }
      return new Response(JSON.stringify({ check_runs: [{ id: 3 }] }), { status: 200 });
    },
  });
  assert.deepEqual(
    await paginated("/repos/paperclipai/paperclip/commits/abc/check-runs?per_page=100", "check_runs"),
    [{ id: 1 }, { id: 2 }, { id: 3 }],
  );
  assert.deepEqual(requestedUrls, [
    "https://api.github.com/repos/paperclipai/paperclip/commits/abc/check-runs?per_page=100",
    "https://api.github.com/repositories/1170821064/commits/abc/check-runs?per_page=100&page=2",
    "https://api.github.com/repos/paperclipai/paperclip/commits/abc/check-runs?per_page=100&page=3",
  ]);

  for (const untrustedNext of [
    "https://api.github.com/repositories/999/commits/abc/check-runs?per_page=100&page=2",
    "https://api.github.com/repositories/11708210649/commits/abc/check-runs?per_page=100&page=2",
    "https://api.github.com/repositories/1170821064/../999/commits/abc/check-runs?per_page=100&page=2",
    "https://api.github.com/repos/paperclipai/other-repo/commits/abc/check-runs?per_page=100&page=2",
  ]) {
    const client = createEtagPaginatedClient({
      token: "test-token",
      fetchImpl: async () => new Response(JSON.stringify({ check_runs: [{ id: 1 }] }), {
        status: 200,
        headers: { link: `<${untrustedNext}>; rel="next"` },
      }),
    });
    await assert.rejects(
      client("/repos/paperclipai/paperclip/commits/abc/check-runs?per_page=100", "check_runs"),
      /Refusing unexpected pagination URL/,
      untrustedNext,
    );
  }

  const looping = createEtagPaginatedClient({
    token: "test-token",
    maxPages: 3,
    fetchImpl: async () => new Response(JSON.stringify({ check_runs: [{ id: 1 }] }), {
      status: 200,
      headers: {
        link: '<https://api.github.com/repositories/1170821064/commits/abc/check-runs?per_page=100&page=2>; rel="next"',
      },
    }),
  });
  await assert.rejects(
    looping("/repos/paperclipai/paperclip/commits/abc/check-runs?per_page=100", "check_runs"),
    /Refusing excessive pagination/,
  );
});

test("ghWithRetry retries transient 5xx gh api failures and fetchAttemptJobs paginates in 30-job pages", () => {
  assert.equal(runJobsPageSize, 30);
  const allJobs = Array.from({ length: 85 }, (_, index) => ({ id: index + 1 }));
  const seenEndpoints = [];
  const fetched = fetchAttemptJobs(52422321427, 2, (endpoint) => {
    seenEndpoints.push(endpoint);
    assert.doesNotMatch(endpoint, /per_page=(?:50|100)\b/);
    const page = Number(new URL(`https://api.github.com${endpoint}`).searchParams.get("page"));
    return { jobs: allJobs.slice((page - 1) * 30, page * 30) };
  });
  assert.equal(fetched.length, 85);
  assert.deepEqual(seenEndpoints, [
    "/repos/paperclipai/paperclip/actions/runs/52422321427/attempts/2/jobs?per_page=30&page=1",
    "/repos/paperclipai/paperclip/actions/runs/52422321427/attempts/2/jobs?per_page=30&page=2",
    "/repos/paperclipai/paperclip/actions/runs/52422321427/attempts/2/jobs?per_page=30&page=3",
  ]);

  const sleeps = [];
  let attempts = 0;
  const recovered = ghWithRetry(["/repos/paperclipai/paperclip/actions/runs/1/attempts/1/jobs?per_page=30&page=1"], {
    run: () => {
      attempts += 1;
      if (attempts < 3) {
        throw Object.assign(new Error("Command failed: gh api"), {
          status: 1,
          stderr: Buffer.from("gh: Server Error (HTTP 502)\n"),
        });
      }
      return Buffer.from('{"jobs":[]}');
    },
    sleep: (ms) => sleeps.push(ms),
    baseDelayMs: 50,
  });
  assert.equal(recovered.toString(), '{"jobs":[]}');
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [50, 100]);

  for (const permanent of [
    Object.assign(new Error("Command failed: gh api"), { status: 1, stderr: Buffer.from("gh: Not Found (HTTP 404)\n") }),
    Object.assign(new Error("timed out"), { code: "ETIMEDOUT", signal: "SIGTERM", killed: true, stderr: "" }),
  ]) {
    let count = 0;
    assert.throws(() => ghWithRetry(["/repos/paperclipai/paperclip/actions/runs/999"], {
      run: () => { count += 1; throw permanent; },
      sleep: () => { throw new Error("must not sleep on permanent or killed error"); },
    }));
    assert.equal(count, 1);
  }

  const exportSource = readFileSync(new URL("../../../scripts/ci-profile/export.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(exportSource, /\/jobs\?per_page=(?:50|100)\b/);
});
