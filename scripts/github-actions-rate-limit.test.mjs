import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createActionsReader } from "./github-actions-reader.mjs";

function fixture(responses, options = {}) {
  let clock = Date.UTC(2000, 0, 1);
  const calls = [], waits = [], logs = [];
  const api = createActionsReader({
    token: "fixture-secret", tokenSource: "github.token", now: () => clock,
    sleep: async ms => { waits.push(ms); clock += ms; },
    log: message => logs.push(message),
    fetchImpl: async () => {
      calls.push(clock);
      const next = responses.shift();
      assert.ok(next, "Unexpected extra API request");
      return new Response(JSON.stringify({ message: "fixture-private-body", ok: true }), next);
    }, ...options,
  });
  return { api, calls, waits, logs };
}

const reset = String(Date.UTC(2000, 0, 1) / 1000 + 120);

test("primary throttling waits for the real reset and emits only safe quota diagnostics", async () => {
  const f = fixture([{ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "1000", "x-ratelimit-reset": reset,
    "x-ratelimit-resource": "core" } }, { status: 200 }]);
  await f.api("/repos/example/repo/actions/runs");
  assert.deepEqual(f.waits, [121_000]);
  assert.equal(f.calls[1] - f.calls[0], 121_000);
  assert.match(f.logs[0], /credential: github.token.*resource: core.*limit: 1000.*remaining: 0.*reset: 2000-01-01T00:02:00.000Z/);
  assert.doesNotMatch(f.logs.join(""), /fixture-secret|fixture-private-body|example\/repo/);
});

test("a reset or Retry-After outside the budget stops without an early retry", async () => {
  for (const headers of [{ "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }, { "retry-after": "3600" }]) {
    const f = fixture([{ status: 403, headers }], { maxRetryAfterMs: 60_000 });
    await assert.rejects(f.api("/repos/x"), /GitHub API rate limited/);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.waits, []);
  }
});

test("the caller deadline accounts for the entire server wait", async () => {
  const f = fixture([{ status: 429, headers: { "retry-after": "120" } }], { deadlineAt: () => Date.UTC(2000, 0, 1) + 60_000 });
  await assert.rejects(f.api("/repos/x"), /GitHub API rate limited/);
  assert.deepEqual(f.waits, []);
  assert.equal(f.calls.length, 1);
});

test("secondary throttling without a reset backs off for at least a minute", async () => {
  const f = fixture([{ status: 429 }, { status: 429 }, { status: 200 }]);
  await f.api("/repos/x");
  assert.deepEqual(f.waits, [60_000, 120_000]);
});

test("Retry-After dates and a later primary reset are both respected", async () => {
  const f = fixture([{ status: 429, headers: { "retry-after": "Sat, 01 Jan 2000 00:03:00 GMT", "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } }, { status: 200 }]);
  await f.api("/repos/x");
  assert.deepEqual(f.waits, [180_000]);
});

test("quota errors stay explicit when attempts are exhausted and do not guess a token source", async () => {
  const f = fixture([{ status: 429, headers: { "x-ratelimit-resource": "fixture-private-body", "x-ratelimit-limit": "unsafe-value" } }],
    { attempts: 1, tokenSource: "fixture-secret" });
  await assert.rejects(f.api("/repos/x"), error => {
    assert.equal(error.name, "GitHubActionsRateLimitError");
    assert.match(error.message, /HTTP 429; credential: configured credential/);
    assert.doesNotMatch(error.message, /fixture-secret|fixture-private-body|unsafe-value|github.token/);
    return true;
  });
});

test("an ordinary forbidden response is still an immediate permission failure", async () => {
  const f = fixture([{ status: 403, headers: { "x-ratelimit-remaining": "999" } }]);
  await assert.rejects(f.api("/repos/x"), /GitHub Actions read failed \(HTTP 403\)/);
  assert.deepEqual(f.waits, []);
});

test("transient service failures honor Retry-After seconds and dates", async () => {
  for (const retryAfter of ["30", "Sat, 01 Jan 2000 00:00:30 GMT"]) {
    const f = fixture([{ status: 503, headers: { "retry-after": retryAfter } }, { status: 200 }]);
    await f.api("/repos/x");
    assert.deepEqual(f.waits, [30_000]);
    assert.equal(f.calls[1] - f.calls[0], 30_000);
  }
});

test("transient Retry-After waits outside either budget fail without an early retry", async () => {
  for (const options of [{ maxRetryAfterMs: 20_000 }, { deadlineAt: () => Date.UTC(2000, 0, 1) + 20_000 }]) {
    const f = fixture([{ status: 503, headers: { "retry-after": "30" } }], options);
    await assert.rejects(f.api("/repos/x"), /GitHub Actions read failed \(HTTP 503\)/);
    assert.deepEqual(f.waits, []);
    assert.equal(f.calls.length, 1);
  }
});


test("the release CLI reports safe quota evidence and cannot publish proof or cancel work", () => {
  const dir = mkdtempSync(join(tmpdir(), "github-quota-cli-"));
  try {
    const mock = join(dir, "fetch.mjs"), output = join(dir, "outputs");
    writeFileSync(mock, `globalThis.fetch = async (_url, init) => {
      if (init?.method && init.method !== "GET") throw new Error("Unexpected mutation");
      return new Response(JSON.stringify({ message: "fixture-private-body" }), { status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "1000", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 7200) } });
    };`);
    for (const args of [[], ["--require-proof"], ["--check-proof"]]) {
      writeFileSync(output, "");
      const result = spawnSync(process.execPath, ["--import", mock, new URL("./watch-release-source.mjs", import.meta.url).pathname, ...args], {
        encoding: "utf8", timeout: 5000, env: { ...process.env, GITHUB_TOKEN: "fixture-secret", GITHUB_TOKEN_SOURCE: "github.token",
          GITHUB_REPOSITORY: "paperclipai/paperclip", GITHUB_REF: "refs/heads/master", GITHUB_SHA: "a".repeat(40),
          GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", GITHUB_OUTPUT: output },
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /::error title=GitHub API rate limited::GitHub API rate limited.*credential: github.token.*limit: 1000.*remaining: 0.*reset:/);
      assert.doesNotMatch(result.stderr + result.stdout, /fixture-secret|fixture-private-body|Unexpected mutation/);
      assert.equal(readFileSync(output, "utf8"), "");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("release-ci-reader token source is reported safely and falls back once on HTTP 401", async () => {
  const seenAuth = [];
  const logs = [];
  let clock = Date.UTC(2000, 0, 1);
  const responses = [
    { status: 401 },
    { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "1000", "x-ratelimit-reset": reset } },
    { status: 200 },
  ];
  const api = createActionsReader({
    token: "app-read-secret",
    tokenSource: "release-ci-reader",
    fallbackToken: "job-fallback-secret",
    fallbackTokenSource: "github.token",
    now: () => clock,
    sleep: async ms => { clock += ms; },
    log: message => logs.push(message),
    fetchImpl: async (_url, init) => {
      seenAuth.push(init.headers.Authorization);
      const next = responses.shift();
      return new Response(JSON.stringify({ ok: true }), next);
    },
  });
  await api("/repos/paperclipai/paperclip/actions/runs");
  assert.deepEqual(seenAuth, ["Bearer app-read-secret", "Bearer job-fallback-secret", "Bearer job-fallback-secret"]);
  assert.match(logs[0], /read token expired \(HTTP 401\); falling back to job token/);
  assert.match(logs[1], /credential: github\.token/);
  assert.doesNotMatch(logs.join(""), /app-read-secret|job-fallback-secret/);

  // A direct rate limit on the app token reports credential: release-ci-reader.
  const appLimited = fixture([{ status: 429, headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0" } }],
    { attempts: 1, tokenSource: "release-ci-reader" });
  await assert.rejects(appLimited.api("/repos/x"), /HTTP 429; credential: release-ci-reader; limit: 5000; remaining: 0/);

  // If the fallback token also returns 401, fail immediately without looping.
  const doubleExpired = fixture([{ status: 401 }, { status: 401 }], {
    token: "app-read-secret",
    fallbackToken: "job-fallback-secret",
  });
  await assert.rejects(doubleExpired.api("/repos/x"), /GitHub Actions read failed \(HTTP 401\)/);
  assert.equal(doubleExpired.calls.length, 2);
});

test("watch-release-source separates GITHUB_READ_TOKEN for GET reads from GITHUB_TOKEN for writes", () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-release-token-split-"));
  try {
    const mock = join(dir, "fetch.mjs");
    const authLog = join(dir, "auth.jsonl");
    const sha = "a".repeat(40);
    writeFileSync(mock, `import { appendFileSync } from "node:fs";
const sha = ${JSON.stringify(sha)};
const logPath = ${JSON.stringify(authLog)};
globalThis.fetch = async (url, init) => {
  const method = init?.method ?? "GET";
  appendFileSync(logPath, JSON.stringify({ method, url: String(url), auth: init?.headers?.Authorization }) + "\\n");
  const path = new URL(url).pathname;
  if (method === "GET") {
    if (path.endsWith("/actions/workflows/cloud-migrator-artifacts.yml")) return Response.json({ id: 2, path: ".github/workflows/cloud-migrator-artifacts.yml" });
    if (path.endsWith("/actions/workflows/2/runs")) return Response.json({ total_count: 0, workflow_runs: [] });
    if (path.endsWith("/actions/runs/10/attempts/1/jobs")) return Response.json({ total_count: 0, jobs: [] });
    if (path.endsWith("/actions/workflows/cloud-readiness.yml")) return Response.json({ id: 1, path: ".github/workflows/cloud-readiness.yml" });
    if (path.endsWith("/actions/workflows/1/runs")) return Response.json({
      total_count: 1,
      workflow_runs: [{
        id: 50, workflow_id: 1, path: ".github/workflows/cloud-readiness.yml",
        head_sha: sha, head_branch: "master", event: "push", run_attempt: 1, status: "in_progress",
        repository: { id: 1170821064, full_name: "paperclipai/paperclip" },
        head_repository: { id: 1170821064, full_name: "paperclipai/paperclip" },
      }],
    });
    if (path.endsWith("/actions/runs/50/attempts/1/jobs")) return Response.json({
      total_count: 1,
      jobs: [{
        id: 501, name: "ci / verify", status: "completed", conclusion: "failure",
        head_sha: sha, run_id: 50, run_attempt: 1,
        html_url: "https://github.com/paperclipai/paperclip/actions/runs/50/job/501",
      }],
    });
    if (path.endsWith("/actions/runs/50")) return Response.json({
      id: 50, workflow_id: 1, path: ".github/workflows/cloud-readiness.yml",
      head_sha: sha, head_branch: "master", event: "push", run_attempt: 1, status: "in_progress",
      repository: { id: 1170821064, full_name: "paperclipai/paperclip" },
      head_repository: { id: 1170821064, full_name: "paperclipai/paperclip" },
    });
    if (path.endsWith("/check-runs/501/annotations")) return Response.json([{ message: "Test assertion failed" }]);
    if (path.endsWith("/actions/runs/10")) return Response.json({
      id: 10, run_attempt: 1, head_sha: sha, head_branch: "master", event: "push",
      path: ".github/workflows/docker.yml", status: "in_progress",
      repository: { id: 1170821064, full_name: "paperclipai/paperclip" },
      head_repository: { id: 1170821064, full_name: "paperclipai/paperclip" },
    });
  }
  if (method === "POST" && (path.endsWith("/actions/runs/50/cancel") || path.endsWith("/actions/runs/10/cancel"))) {
    return new Response(null, { status: 202 });
  }
  return new Response("unexpected " + method + " " + path, { status: 500 });
};`);
    const result = spawnSync(process.execPath, ["--import", mock, new URL("./watch-release-source.mjs", import.meta.url).pathname], {
      encoding: "utf8",
      timeout: 5000,
      env: {
        ...process.env,
        GITHUB_TOKEN: "job-write-token",
        GITHUB_READ_TOKEN: "app-read-token",
        GITHUB_TOKEN_SOURCE: "release-ci-reader",
        GITHUB_REPOSITORY: "paperclipai/paperclip",
        GITHUB_REF: "refs/heads/master",
        GITHUB_SHA: sha,
        GITHUB_RUN_ID: "10",
        GITHUB_RUN_ATTEMPT: "1",
      },
    });
    assert.equal(result.status, 1, result.stderr);
    const records = readFileSync(authLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const reads = records.filter(r => r.method === "GET");
    const writes = records.filter(r => r.method === "POST");
    assert.ok(reads.length > 0, "expected GET reads");
    assert.equal(writes.length, 2, "expected cancel POSTs for readiness and image runs");
    assert.ok(reads.every(r => r.auth === "Bearer app-read-token"), `all GETs must use GITHUB_READ_TOKEN: ${JSON.stringify(reads)}`);
    assert.ok(writes.every(r => r.auth === "Bearer job-write-token"), `all POSTs must use GITHUB_TOKEN: ${JSON.stringify(writes)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("readSourceVerification caches static workflow metadata per reader instance", async () => {
  const { readSourceVerification } = await import("./cloud-source-verification.mjs");
  const sha = "a".repeat(40);
  let workflowLookups = 0;
  const api = async (path) => {
    if (path.endsWith("/actions/workflows/cloud-readiness.yml")) {
      workflowLookups += 1;
      return { id: 42, path: ".github/workflows/cloud-readiness.yml" };
    }
    if (path.includes("/actions/workflows/42/runs")) {
      return { total_count: 0, workflow_runs: [] };
    }
    throw new Error(`unexpected path: ${path}`);
  };
  await readSourceVerification(sha, api);
  await readSourceVerification(sha, api);
  await readSourceVerification(sha, api);
  assert.equal(workflowLookups, 1);
});

test("listRunnerImageRuns uses provided ETag-capable actions reader", async () => {
  const { listRunnerImageRuns } = await import("./runner-image-resolve.mjs");
  const sha = "b".repeat(40);
  const seen = [];
  const api = createActionsReader({
    token: "app-read-token",
    fetchImpl: async (_url, init) => {
      seen.push(init.headers["If-None-Match"]);
      if (seen.length === 1) {
        return new Response(JSON.stringify({ workflow_runs: [{ id: 7 }] }), {
          status: 200,
          headers: { etag: 'W/"runner-runs-1"' },
        });
      }
      return new Response(null, { status: 304 });
    },
  });
  assert.deepEqual(await listRunnerImageRuns(sha, { api }), [{ id: 7 }]);
  assert.deepEqual(await listRunnerImageRuns(sha, { api }), [{ id: 7 }]);
  assert.deepEqual(seen, [undefined, 'W/"runner-runs-1"']);
});

test("listAttemptJobs enforces total_count consistency, steps down on 502/504, and surfaces terminal errors", async () => {
  const { listAttemptJobs } = await import("./github-actions-reader.mjs");
  const allJobs = Array.from({ length: 12 }, (_, idx) => ({ id: idx + 1 }));
  const seenPerPages = [];
  const jobs = await listAttemptJobs({
    repository: "paperclipai/paperclip",
    runId: 42,
    attempt: 3,
    requireTotal: true,
    api: async (path) => {
      const params = new URL(`https://api.github.com${path}`).searchParams;
      const perPage = Number(params.get("per_page"));
      const page = Number(params.get("page"));
      seenPerPages.push(`${perPage}:${page}`);
      if (perPage === 25) throw Object.assign(new Error("GitHub Actions read failed (HTTP 504)."), { status: 504 });
      if (perPage === 10 && page === 2) throw Object.assign(new Error("GitHub Actions read failed (HTTP 502)."), { status: 502 });
      return { total_count: allJobs.length, jobs: allJobs.slice((page - 1) * perPage, page * perPage) };
    },
  });
  assert.equal(jobs.length, 12);
  assert.deepEqual(seenPerPages, ["25:1", "10:1", "10:2", "5:1", "5:2", "5:3"]);

  await assert.rejects(listAttemptJobs({
    repository: "paperclipai/paperclip",
    runId: 42,
    attempt: 3,
    requireTotal: true,
    api: async () => { throw Object.assign(new Error("GitHub Actions read failed (HTTP 403)."), { status: 403 }); },
  }), /HTTP 403/);

  await assert.rejects(listAttemptJobs({
    repository: "paperclipai/paperclip",
    runId: 42,
    attempt: 3,
    requireTotal: true,
    perPages: [5],
    sleep: async () => {},
    api: async (path) => {
      const page = Number(new URL(`https://api.github.com${path}`).searchParams.get("page"));
      return { total_count: page === 1 ? 8 : 9, jobs: allJobs.slice((page - 1) * 5, page * 5) };
    },
  }), /Job listing is incomplete/);
});

test("listAttemptJobs retries transient total_count / jobs.length snapshot skew with cache bypass", async () => {
  const { listAttemptJobs } = await import("./github-actions-reader.mjs");
  const allJobs = Array.from({ length: 8 }, (_, idx) => ({ id: idx + 1 }));
  let attemptCount = 0;
  const sleeps = [];
  const bypassFlags = [];
  const jobs = await listAttemptJobs({
    repository: "paperclipai/paperclip",
    runId: 42,
    attempt: 1,
    requireTotal: true,
    sleep: async (ms) => { sleeps.push(ms); },
    api: async (_path, options) => {
      attemptCount += 1;
      bypassFlags.push(Boolean(options?.bypassCache));
      if (attemptCount === 1) {
        // Reproduces GitHub Actions job materialization skew on page 1:
        // total_count reflects newly created jobs before jobs[] catches up.
        return { total_count: 8, jobs: allJobs.slice(0, 6) };
      }
      return { total_count: 8, jobs: allJobs };
    },
  });
  assert.equal(jobs.length, 8);
  assert.equal(attemptCount, 2);
  assert.equal(sleeps.length, 1);
  assert.deepEqual(bypassFlags, [false, true]);
});

test("createActionsReader bypasses If-None-Match when bypassCache is requested", async () => {
  const seen = [];
  let version = 1;
  const api = createActionsReader({
    token: "app-read-token",
    fetchImpl: async (_url, init) => {
      seen.push(init.headers["If-None-Match"] ?? null);
      if (init.headers["If-None-Match"] === '"v1"') {
        return new Response(null, { status: 304 });
      }
      version += 1;
      const etag = `"v${version - 1}"`;
      return new Response(JSON.stringify({ total_count: version, jobs: Array.from({ length: version }, (_, i) => ({ id: i })) }), {
        status: 200,
        headers: { etag },
      });
    },
  });
  const first = await api("/repos/paperclipai/paperclip/actions/runs/1/attempts/1/jobs?per_page=25&page=1");
  assert.equal(first.total_count, 2);
  const cached = await api("/repos/paperclipai/paperclip/actions/runs/1/attempts/1/jobs?per_page=25&page=1");
  assert.equal(cached.total_count, 2);
  const bypassed = await api("/repos/paperclipai/paperclip/actions/runs/1/attempts/1/jobs?per_page=25&page=1", { bypassCache: true });
  assert.equal(bypassed.total_count, 3);
  assert.deepEqual(seen, [null, '"v1"', null]);
});
