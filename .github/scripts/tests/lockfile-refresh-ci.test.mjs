import test from 'node:test';
import assert from 'node:assert/strict';
import { retryEligiblePolicy } from '../lockfile-refresh-ci.mjs';

const repository = 'paperclipai/paperclip';
const headSha = 'a'.repeat(40);
const branch = 'chore/refresh-lockfile';
const prUrl = `https://github.com/${repository}/pull/123`;
const run = { id: 101, run_attempt: 2, path: '.github/workflows/pr.yml', event: 'pull_request',
  repository: { full_name: repository }, head_repository: { full_name: repository },
  head_sha: headSha, head_branch: branch, status: 'completed', conclusion: 'failure' };
const job = { id: 202, run_id: run.id, run_attempt: run.run_attempt, head_sha: headSha,
  name: 'ci / policy', status: 'completed', conclusion: 'failure',
  steps: [{ name: 'Recheck refresh package ages', conclusion: 'failure' }] };
const pr = { state: 'open', user: { login: 'paperclip-lockfile-bot[bot]' },
  head: { sha: headSha, ref: branch, repo: { full_name: repository } },
  base: { ref: 'master', repo: { full_name: repository } } };

function fixture({ runs = [run], jobs = [job], currentRun = run, currentPr = pr, readError } = {}) {
  const reads = [];
  const writes = [];
  const read = (endpoint, pages = false) => {
    reads.push({ endpoint, pages });
    if (readError) throw readError;
    if (endpoint.includes('/workflows/pr.yml/runs?')) return [{ workflow_runs: [] }, { workflow_runs: runs }];
    if (endpoint.includes('/jobs?filter=all')) return [{ jobs: [] }, { jobs }];
    if (endpoint.endsWith(`/runs/${run.id}`)) return currentRun;
    if (endpoint.endsWith('/pulls/123')) return currentPr;
    throw new Error(`Unexpected endpoint ${endpoint}`);
  };
  return { reads, writes, execute: (options = {}) => retryEligiblePolicy({ repository, headSha, prUrl,
    eligible: true, reused: true, read, rerun: (endpoint) => writes.push(endpoint), ...options }) };
}

test('a held refresh is not retried until the generator finds the unchanged head eligible', () => {
  const f = fixture();
  assert.equal(f.execute({ eligible: false }).rerun, false);
  assert.equal(f.reads.length, 0);
  assert.deepEqual(f.execute(), { rerun: true, jobId: job.id });
  assert.deepEqual(f.writes, [`repos/${repository}/actions/jobs/${job.id}/rerun`]);
  assert.ok(f.reads.some((call) => call.endpoint.includes('/jobs?filter=all') && call.pages));
});

test('an inherited age failure can be retried after an unrelated job was rerun', () => {
  const f = fixture({ jobs: [{ ...job, run_attempt: 1 }] });
  assert.equal(f.execute().rerun, true);
  assert.deepEqual(f.writes, [`repos/${repository}/actions/jobs/${job.id}/rerun`]);
});

test('a newer policy result supersedes an older failed age check', () => {
  const f = fixture({ jobs: [{ ...job, run_attempt: 1 }, { ...job, id: 203, conclusion: 'success', steps: [] }] });
  assert.equal(f.execute().rerun, false);
  assert.equal(f.writes.length, 0);
});

test('new heads leave their fresh CI alone', () => {
  const f = fixture();
  assert.equal(f.execute({ reused: false }).rerun, false);
  assert.equal(f.reads.length, 0);
});

test('a newer active or successful run prevents retrying an older failure', () => {
  for (const latest of [
    { ...run, id: 102, status: 'in_progress', conclusion: null },
    { ...run, id: 102, conclusion: 'success' },
  ]) {
    const f = fixture({ runs: [run, latest] });
    assert.equal(f.execute().rerun, false);
    assert.equal(f.writes.length, 0);
    assert.equal(f.reads.length, 1);
  }
});

test('only the canonical PR workflow on this refresh head is eligible', () => {
  for (const change of [
    { id: -1 }, { run_attempt: 0 }, { path: '.github/workflows/other.yml' }, { event: 'push' },
    { head_sha: 'b'.repeat(40) }, { head_branch: 'other' },
    { repository: { full_name: 'someone/paperclip' } }, { head_repository: { full_name: 'someone/paperclip' } },
  ]) {
    const f = fixture({ runs: [{ ...run, ...change }] });
    assert.equal(f.execute().rerun, false, JSON.stringify(change));
    assert.equal(f.writes.length, 0);
  }
});

test('assertion failures, cancellations, and ambiguous policy evidence are not retried', () => {
  for (const jobs of [
    [{ ...job, steps: [{ name: 'Run workflow policy tests', conclusion: 'failure' }] }],
    [{ ...job, steps: [{ name: 'Verify refresh reporting-lock proof', conclusion: 'failure' }] }],
    [{ ...job, steps: [...job.steps, { name: 'Another check', conclusion: 'failure' }] }],
    [{ ...job, conclusion: 'cancelled' }], [{ ...job, head_sha: 'b'.repeat(40) }],
    [{ ...job, run_id: 999 }], [{ ...job, run_attempt: 3 }], [job, { ...job, id: 203 }], [],
  ]) {
    const f = fixture({ jobs });
    assert.equal(f.execute().rerun, false);
    assert.equal(f.writes.length, 0);
  }
});

test('an attempt that starts or changes after discovery cannot be retried twice', () => {
  for (const change of [
    { status: 'queued', conclusion: null }, { run_attempt: 3 },
    { conclusion: 'success' }, { head_sha: 'b'.repeat(40) },
  ]) {
    const f = fixture({ currentRun: { ...run, ...change } });
    assert.equal(f.execute().rerun, false);
    assert.equal(f.writes.length, 0);
  }
});

test('a closed, moved, or different-owner PR cannot authorize a retry', () => {
  for (const change of [
    { state: 'closed' }, { user: { login: 'someone' } },
    { head: { ...pr.head, sha: 'b'.repeat(40) } }, { head: { ...pr.head, ref: 'other' } },
    { head: { ...pr.head, repo: { full_name: 'someone/paperclip' } } },
    { base: { ...pr.base, ref: 'other' } },
  ]) {
    const f = fixture({ currentPr: { ...pr, ...change } });
    assert.equal(f.execute().rerun, false);
    assert.equal(f.writes.length, 0);
  }
});

test('invalid identities and API faults cannot issue a write', () => {
  for (const options of [
    { repository: '../other' }, { headSha: '--bad' }, { prUrl: 'https://github.com/someone/paperclip/pull/123' },
  ]) {
    const f = fixture();
    assert.throws(() => f.execute(options), /Invalid/);
    assert.equal(f.reads.length, 0);
    assert.equal(f.writes.length, 0);
  }
  const f = fixture({ readError: new Error('API unavailable') });
  assert.throws(() => f.execute(), /API unavailable/);
  assert.equal(f.writes.length, 0);
});

test('retryEligiblePolicy ignores policy aggregator failures but refuses when another suite failed', () => {
  const withAggregators = fixture({
    jobs: [
      job,
      { ...job, id: 204, name: 'ci / verify', conclusion: 'failure', steps: [] },
      { ...job, id: 205, name: 'ci / e2e', conclusion: 'failure', steps: [] },
      { ...job, id: 206, name: 'ci / Runner support suite (1/2)', conclusion: 'success', steps: [] },
    ],
  });
  assert.deepEqual(withAggregators.execute(), { rerun: true, jobId: job.id });
  assert.deepEqual(withAggregators.writes, [`repos/${repository}/actions/jobs/${job.id}/rerun`]);

  const withRealSuiteFailure = fixture({
    jobs: [
      job,
      { ...job, id: 206, name: 'ci / Runner support suite (1/2)', conclusion: 'failure', steps: [{ name: 'Run suite', conclusion: 'failure' }] },
    ],
  });
  assert.equal(withRealSuiteFailure.execute().rerun, false);
  assert.equal(withRealSuiteFailure.writes.length, 0);
});
