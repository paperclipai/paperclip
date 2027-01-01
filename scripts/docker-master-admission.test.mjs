import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import YAML from "yaml";
import {
  admitJobName,
  admitMasterDockerBuild,
  defaultMasterMaxInFlight,
  defaultMasterStaggerSeconds,
  isAdmittedMasterRun,
} from "./docker-master-admission.mjs";

const repository = { id: 1170821064, full_name: "paperclipai/paperclip" };
const workflow = { id: 21, path: ".github/workflows/docker.yml" };
const baseTime = Date.parse("2026-12-15T12:00:00Z");

function iso(offsetMs) {
  return new Date(baseTime + offsetMs).toISOString();
}

function makeRun(id, overrides = {}) {
  return {
    id,
    workflow_id: workflow.id,
    path: workflow.path,
    repository,
    head_repository: repository,
    head_branch: "master",
    event: "push",
    status: "in_progress",
    run_attempt: 1,
    created_at: iso(0),
    run_started_at: iso(0),
    ...overrides,
  };
}

function makeJob(run, name, overrides = {}) {
  return {
    id: run.id * 100 + 1,
    run_id: run.id,
    run_attempt: run.run_attempt,
    name,
    status: "completed",
    conclusion: "success",
    completed_at: iso(0),
    html_url: `https://github.com/paperclipai/paperclip/actions/runs/${run.id}/job/${run.id * 100 + 1}`,
    ...overrides,
  };
}

function createFixture({ runs = [], jobsByRunId = {} } = {}) {
  const calls = [];
  const state = { runs, jobsByRunId };
  const api = async (path) => {
    calls.push(path);
    if (path.endsWith("/workflows/docker.yml")) return workflow;
    if (path.includes(`/workflows/${workflow.id}/runs?`)) {
      const status = new URL(path, "https://api.github.com").searchParams.get("status");
      const matching = status ? state.runs.filter(run => run.status === status) : state.runs;
      return { total_count: matching.length, workflow_runs: matching };
    }
    const jobMatch = path.match(/\/runs\/(\d+)\/attempts\/(\d+)\/jobs\?/);
    if (jobMatch) {
      const id = Number(jobMatch[1]);
      const jobs = state.jobsByRunId[id] ?? [];
      return { total_count: jobs.length, jobs };
    }
    throw new Error(`Unexpected API path: ${path}`);
  };
  return { api, calls, state };
}

describe("isAdmittedMasterRun", () => {
  test("counts a run whose admit job completed with success and uses completed_at", () => {
    const run = makeRun(10, { run_started_at: iso(0) });
    const jobs = [makeJob(run, admitJobName, { status: "completed", conclusion: "success", completed_at: iso(30_000) })];
    assert.deepEqual(isAdmittedMasterRun(run, jobs), { admitted: true, admittedAt: baseTime + 30_000 });
  });

  test("falls back to run_started_at or created_at when admit completed_at is missing", () => {
    const run = makeRun(11, { run_started_at: iso(10_000), created_at: iso(5_000) });
    const jobs = [makeJob(run, admitJobName, { status: "completed", conclusion: "success", completed_at: null })];
    assert.deepEqual(isAdmittedMasterRun(run, jobs), { admitted: true, admittedAt: baseTime + 10_000 });
  });

  test("does not count a run still waiting in the admit job", () => {
    const run = makeRun(12);
    for (const [status, conclusion] of [["queued", null], ["in_progress", null], ["completed", "cancelled"], ["completed", "failure"]]) {
      const jobs = [makeJob(run, admitJobName, { status, conclusion, completed_at: null })];
      assert.deepEqual(isAdmittedMasterRun(run, jobs), { admitted: false, admittedAt: null });
    }
  });

  test("counts a legacy in-flight run with no admit job once a job is in_progress or completed", () => {
    const run = makeRun(13, { run_started_at: iso(15_000) });
    assert.deepEqual(isAdmittedMasterRun(run, [makeJob(run, "build-and-push", { status: "in_progress", conclusion: null })]), {
      admitted: true,
      admittedAt: baseTime + 15_000,
    });
    assert.deepEqual(isAdmittedMasterRun(run, [makeJob(run, "build-and-push", { status: "queued", conclusion: null })]), {
      admitted: false,
      admittedAt: null,
    });
  });

  test("ignores external Check Runs attached to the check suite", () => {
    const run = makeRun(14);
    const externalCheck = {
      id: 999999,
      run_id: run.id,
      run_attempt: run.run_attempt,
      name: "Core source verification",
      status: "in_progress",
      conclusion: null,
      html_url: "https://github.com/paperclipai/paperclip/runs/999999",
    };
    assert.deepEqual(isAdmittedMasterRun(run, [externalCheck]), { admitted: false, admittedAt: null });
  });
});

describe("admitMasterDockerBuild", () => {
  test("0 active builds admits immediately without sleeping", async () => {
    const selfRun = makeRun(100);
    const f = createFixture({ runs: [selfRun], jobsByRunId: {} });
    const sleeps = [];
    const result = await admitMasterDockerBuild({
      runId: 100,
      api: f.api,
      now: () => baseTime,
      sleep: async (ms) => sleeps.push(ms),
      log: () => {},
    });
    assert.deepEqual(result, { admitted: true, activeCount: 0, elapsedMs: null });
    assert.deepEqual(sleeps, []);
  });

  test("defaults allow up to 6 concurrent master builds with a 15s burst-coalescing stagger", async () => {
    assert.equal(defaultMasterMaxInFlight, 6);
    assert.equal(defaultMasterStaggerSeconds, 15);
    const activeRuns = Array.from({ length: 5 }, (_, index) => makeRun(100 + index));
    const jobsByRunId = Object.fromEntries(
      activeRuns.map((activeRun, index) => [
        activeRun.id,
        [makeJob(activeRun, admitJobName, { completed_at: iso(index * 15_000) })],
      ]),
    );
    const f = createFixture({
      runs: [...activeRuns, makeRun(200)],
      jobsByRunId,
    });
    // Newest of the 5 active builds was admitted at +60s; at +70s (10s elapsed < 15s stagger) we wait 5s, then admit #6.
    let clock = baseTime + 70_000;
    const sleeps = [];
    const result = await admitMasterDockerBuild({
      runId: 200,
      api: f.api,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      log: () => {},
    });
    assert.deepEqual(sleeps, [5_000]);
    assert.deepEqual(result, { admitted: true, activeCount: 5, elapsedMs: 15_000 });
  });

  test("1 active build < stagger waits until stagger elapses, then admits 2nd build without cancelling 1st", async () => {
    const active = makeRun(100);
    const selfRun = makeRun(101);
    const f = createFixture({
      runs: [active, selfRun],
      jobsByRunId: {
        100: [makeJob(active, admitJobName, { completed_at: iso(0) })],
      },
    });
    let clock = baseTime + 240_000; // 4m elapsed, stagger is 4m30s (270s)
    const sleeps = [];
    const result = await admitMasterDockerBuild({
      runId: 101,
      api: f.api,
      maxInFlight: 2,
      staggerMs: 270_000,
      pollMs: 15_000,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      log: () => {},
    });
    assert.deepEqual(result, { admitted: true, activeCount: 1, elapsedMs: 270_000 });
    assert.deepEqual(sleeps, [15_000, 15_000]);
  });

  test("1 active build >= stagger admits immediately (2 in flight)", async () => {
    const active = makeRun(100);
    const f = createFixture({
      runs: [active, makeRun(101)],
      jobsByRunId: {
        100: [makeJob(active, admitJobName, { completed_at: iso(0) })],
      },
    });
    const sleeps = [];
    const result = await admitMasterDockerBuild({
      runId: 101,
      api: f.api,
      maxInFlight: 2,
      staggerMs: 270_000,
      now: () => baseTime + 300_000,
      sleep: async (ms) => sleeps.push(ms),
      log: () => {},
    });
    assert.deepEqual(result, { admitted: true, activeCount: 1, elapsedMs: 300_000 });
    assert.deepEqual(sleeps, []);
  });

  test("2 active builds (>= maxInFlight) waits until one completes and remaining active build >= stagger", async () => {
    const first = makeRun(100);
    const second = makeRun(101);
    const f = createFixture({
      runs: [first, second, makeRun(102)],
      jobsByRunId: {
        100: [makeJob(first, admitJobName, { completed_at: iso(0) })],
        101: [makeJob(second, admitJobName, { completed_at: iso(270_000) })],
      },
    });
    let clock = baseTime + 500_000; // 230s since second admitted (40s short of 270s stagger)
    const sleeps = [];
    const result = await admitMasterDockerBuild({
      runId: 102,
      api: f.api,
      maxInFlight: 2,
      staggerMs: 270_000,
      pollMs: 20_000,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        // First build completes after 1 poll (at +520s), while second is only 250s old (< 270s).
        if (clock >= baseTime + 520_000) {
          f.state.runs = [second, makeRun(102)];
        }
      },
      log: () => {},
    });
    // Poll 1 (+500s): 2 active -> wait 20s
    // Poll 2 (+520s): 1 active (250s old < 270s) -> wait 20s
    // Poll 3 (+540s): 1 active (270s old >= 270s) -> admitted!
    assert.deepEqual(sleeps, [20_000, 20_000]);
    assert.deepEqual(result, { admitted: true, activeCount: 1, elapsedMs: 270_000 });
  });

  test("other run still waiting in admit is NOT counted as an active build", async () => {
    const waiting = makeRun(100);
    const f = createFixture({
      runs: [waiting, makeRun(101)],
      jobsByRunId: {
        100: [makeJob(waiting, admitJobName, { status: "in_progress", conclusion: null, completed_at: null })],
      },
    });
    const result = await admitMasterDockerBuild({
      runId: 101,
      api: f.api,
      maxInFlight: 1,
      staggerMs: 270_000,
      now: () => baseTime,
      sleep: async () => assert.fail("should not sleep"),
      log: () => {},
    });
    assert.deepEqual(result, { admitted: true, activeCount: 0, elapsedMs: null });
  });

  test("legacy run without admit job IS counted as an active build", async () => {
    const legacy = makeRun(100, { run_started_at: iso(0) });
    const f = createFixture({
      runs: [legacy, makeRun(101)],
      jobsByRunId: {
        100: [makeJob(legacy, "build-and-push", { status: "in_progress", conclusion: null })],
      },
    });
    let clock = baseTime + 255_000;
    const sleeps = [];
    const result = await admitMasterDockerBuild({
      runId: 101,
      api: f.api,
      maxInFlight: 2,
      staggerMs: 270_000,
      pollMs: 15_000,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      log: () => {},
    });
    assert.deepEqual(sleeps, [15_000]);
    assert.deepEqual(result, { admitted: true, activeCount: 1, elapsedMs: 270_000 });
  });

  test("maxInFlight=1 restores strict 1-at-a-time behavior regardless of elapsed time", async () => {
    const active = makeRun(100);
    const f = createFixture({
      runs: [active, makeRun(101)],
      jobsByRunId: {
        100: [makeJob(active, admitJobName, { completed_at: iso(0) })],
      },
    });
    let clock = baseTime + 600_000; // 10m elapsed, well past stagger
    const sleeps = [];
    const result = await admitMasterDockerBuild({
      runId: 101,
      api: f.api,
      maxInFlight: 1,
      staggerMs: 270_000,
      pollMs: 15_000,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        if (sleeps.length === 2) f.state.runs = [makeRun(101)];
      },
      log: () => {},
    });
    assert.deepEqual(sleeps, [15_000, 15_000]);
    assert.deepEqual(result, { admitted: true, activeCount: 0, elapsedMs: null });
  });

  test("timeout throws cleanly", async () => {
    const active = makeRun(100);
    const f = createFixture({
      runs: [active, makeRun(101)],
      jobsByRunId: {
        100: [makeJob(active, admitJobName, { completed_at: iso(0) })],
      },
    });
    let clock = baseTime;
    const sleeps = [];
    await assert.rejects(
      admitMasterDockerBuild({
        runId: 101,
        api: f.api,
        maxInFlight: 1,
        staggerMs: 270_000,
        pollMs: 15_000,
        waitMs: 35_000,
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
        log: () => {},
      }),
      /Timed out waiting for a staggered master docker\.yml build slot/,
    );
    assert.deepEqual(sleeps, [15_000, 15_000, 5_000]);
  });

  test("transient API errors retry with backoff and never fail open", async () => {
    let clock = baseTime;
    let attempts = 0;
    const sleeps = [];
    const f = createFixture({ runs: [makeRun(101)], jobsByRunId: {} });
    const api = async (path) => {
      if (path.includes("/runs?") && ++attempts <= 2) {
        throw new Error("GitHub Actions read failed (HTTP 502).");
      }
      return f.api(path);
    };
    const result = await admitMasterDockerBuild({
      runId: 101,
      api,
      pollMs: 10_000,
      waitMs: 120_000,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      log: () => {},
    });
    assert.deepEqual(result, { admitted: true, activeCount: 0, elapsedMs: null });
    assert.deepEqual(sleeps, [10_000, 20_000]);
  });

  test("counts an already-admitted build whose top-level status is momentarily queued toward maxInFlight", async () => {
    const run1 = makeRun(101, { status: "queued" });
    const run2 = makeRun(102, { status: "in_progress" });
    const f = createFixture({
      runs: [run1, run2, makeRun(103)],
      jobsByRunId: {
        101: [makeJob(run1, admitJobName, { completed_at: iso(0) })],
        102: [makeJob(run2, admitJobName, { completed_at: iso(270_000) })],
      },
    });
    let clock = baseTime + 600_000;
    const sleeps = [];
    const result = await admitMasterDockerBuild({
      runId: 103,
      api: f.api,
      maxInFlight: 2,
      staggerMs: 270_000,
      pollMs: 15_000,
      waitMs: 120_000,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        f.state.runs = [run2, makeRun(103)];
      },
      log: () => {},
    });
    assert.equal(result.admitted, true);
    assert.equal(result.activeCount, 1);
    assert.deepEqual(sleeps, [15_000]);
  });

  test("counts an older active rerun beyond the first 100 runs via status queries", async () => {
    const oldRerun = makeRun(5, { status: "in_progress", run_attempt: 2 });
    const recentRun = makeRun(201, { status: "in_progress" });
    const fillerCompleted = Array.from({ length: 99 }, (_, index) => makeRun(100 + index, { status: "completed" }));
    const allRuns = [recentRun, ...fillerCompleted, oldRerun];
    const jobsByRunId = {
      5: [makeJob(oldRerun, admitJobName, { completed_at: iso(0) })],
      201: [makeJob(recentRun, admitJobName, { completed_at: iso(270_000) })],
    };
    let released = false;
    const api = async (path) => {
      if (path.endsWith("/workflows/docker.yml")) return workflow;
      if (path.includes(`/workflows/${workflow.id}/runs?`)) {
        const status = new URL(path, "https://api.github.com").searchParams.get("status");
        const activeList = released ? allRuns.filter(run => run.id !== 5) : allRuns;
        if (!status) {
          return { total_count: activeList.length, workflow_runs: activeList.slice(0, 100) };
        }
        const matching = activeList.filter(run => run.status === status);
        return { total_count: matching.length, workflow_runs: matching };
      }
      const jobMatch = path.match(/\/runs\/(\d+)\/attempts\/(\d+)\/jobs\?/);
      if (jobMatch) {
        const jobs = jobsByRunId[Number(jobMatch[1])] ?? [];
        return { total_count: jobs.length, jobs };
      }
      throw new Error(`Unexpected API path: ${path}`);
    };
    let clock = baseTime + 600_000;
    const sleeps = [];
    const result = await admitMasterDockerBuild({
      runId: 202,
      api,
      maxInFlight: 2,
      staggerMs: 270_000,
      pollMs: 15_000,
      waitMs: 120_000,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        released = true;
      },
      log: () => {},
    });
    assert.equal(result.admitted, true);
    assert.equal(result.activeCount, 1);
    assert.deepEqual(sleeps, [15_000]);
  });

  test("docker.yml wires workflow concurrency and admit job before master build jobs", () => {
    const workflowYaml = YAML.parse(readFileSync(new URL("../.github/workflows/docker.yml", import.meta.url), "utf8"));
    assert.equal(
      workflowYaml.concurrency.group,
      "${{ github.event_name == 'push' && github.ref == 'refs/heads/master' && github.repository == 'paperclipai/paperclip' && github.repository_id == '1170821064' && format('docker-master-{0}', github.sha) || format('docker-{0}', github.ref) }}",
    );
    assert.equal(workflowYaml.concurrency["cancel-in-progress"], false);

    const admit = workflowYaml.jobs.admit;
    assert.equal(admit.name, admitJobName);
    assert.deepEqual(admit.concurrency, { group: "docker-master-admit", "cancel-in-progress": true });
    assert.equal(admit["runs-on"], "ubuntu-latest");
    assert.equal(admit["timeout-minutes"], 55);
    assert.deepEqual(admit.permissions, { contents: "read", actions: "read" });
    const admitWaitStep = admit.steps.find((step) => step.name === "Wait for staggered master build slot");
    assert.ok(admitWaitStep, "admit job must define Wait for staggered master build slot step");
    assert.equal(admitWaitStep.env.DOCKER_MASTER_MAX_IN_FLIGHT, "${{ vars.DOCKER_MASTER_MAX_IN_FLIGHT || '6' }}");
    assert.equal(admitWaitStep.env.DOCKER_MASTER_STAGGER_SECONDS, "${{ vars.DOCKER_MASTER_STAGGER_SECONDS || '15' }}");

    for (const jobName of ["macos_runner_runtime", "runner_image", "source_verification", "build-and-push"]) {
      const job = workflowYaml.jobs[jobName];
      assert.ok([job.needs].flat().includes("admit"), `${jobName} must depend on admit`);
      assert.match(job.if, /needs\.admit\.result == 'success' \|\| needs\.admit\.result == 'skipped'/);
    }
  });
});
