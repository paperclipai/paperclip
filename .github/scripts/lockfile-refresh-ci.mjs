import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REFRESH_APP_PR_AUTHOR, REFRESH_BRANCH } from './lockfile-trust.mjs';

const readJson = (endpoint, pages = false) => JSON.parse(execFileSync('gh',
  ['api', '--method', 'GET', endpoint, ...(pages ? ['--paginate', '--slurp'] : [])], { encoding: 'utf8' }));
const rerunJob = (endpoint) => execFileSync('gh', ['api', '--method', 'POST', endpoint], { encoding: 'utf8' });
const positiveId = (value) => Number.isSafeInteger(value) && value > 0;

export function retryEligiblePolicy({ repository, headSha, prUrl, eligible, reused, read = readJson, rerun = rerunJob }) {
  if (!eligible || !reused) return { rerun: false, reason: 'No eligible reused refresh' };
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(headSha)) throw new Error('Invalid refresh identity');
  const prefix = `https://github.com/${repository}/pull/`;
  if (!prUrl?.startsWith(prefix) || !/^[1-9]\d*$/.test(prUrl.slice(prefix.length))) throw new Error('Invalid refresh pull request');
  const pullPath = `repos/${repository}/pulls/${prUrl.slice(prefix.length)}`;
  const runMatches = (run) => positiveId(run.id) && positiveId(run.run_attempt)
    && run.repository?.full_name === repository && run.head_repository?.full_name === repository
    && run.path === '.github/workflows/pr.yml' && run.event === 'pull_request'
    && run.head_sha === headSha && run.head_branch === REFRESH_BRANCH;
  const runs = read(`repos/${repository}/actions/workflows/pr.yml/runs?event=pull_request&head_sha=${headSha}&branch=${encodeURIComponent(REFRESH_BRANCH)}&per_page=100`, true)
    .flatMap((page) => page.workflow_runs).filter(runMatches).sort((a, b) => b.id - a.id);
  const run = runs[0];
  if (!run || run.status !== 'completed' || run.conclusion !== 'failure') return { rerun: false, reason: 'No completed failed PR run' };
  const jobs = read(`repos/${repository}/actions/runs/${run.id}/jobs?filter=all&per_page=100`, true)
    .flatMap((page) => page.jobs);
  const candidates = jobs.filter((job) => job.name === 'ci / policy');
  if (candidates.some((job) => !positiveId(job.id) || job.run_id !== run.id || job.head_sha !== headSha
    || !positiveId(job.run_attempt) || job.run_attempt > run.run_attempt)) {
    return { rerun: false, reason: 'Invalid policy attempt evidence' };
  }
  candidates.sort((a, b) => b.run_attempt - a.run_attempt);
  const latest = candidates.filter((job) => job.run_attempt === candidates[0]?.run_attempt);
  const job = latest.length === 1 && latest[0].status === 'completed' && latest[0].conclusion === 'failure' ? latest[0] : undefined;
  const failures = job?.steps?.filter((step) => step.conclusion === 'failure') ?? [];
  if (failures.length !== 1 || failures[0].name !== 'Recheck refresh package ages') return { rerun: false, reason: 'Policy did not fail only on package ages' };

  const current = read(`repos/${repository}/actions/runs/${run.id}`);
  const pr = read(pullPath);
  if (!runMatches(current) || current.run_attempt !== run.run_attempt || current.status !== 'completed' || current.conclusion !== 'failure') {
    return { rerun: false, reason: 'The workflow attempt changed' };
  }
  if (pr.state !== 'open' || pr.user?.login !== REFRESH_APP_PR_AUTHOR || pr.head?.sha !== headSha
    || pr.head.ref !== REFRESH_BRANCH || pr.head.repo?.full_name !== repository
    || pr.base?.ref !== 'master' || pr.base.repo?.full_name !== repository) {
    return { rerun: false, reason: 'The refresh identity changed' };
  }
  rerun(`repos/${repository}/actions/jobs/${job.id}/rerun`);
  return { rerun: true, jobId: job.id };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = retryEligiblePolicy({ repository: process.env.GITHUB_REPOSITORY, headSha: process.env.HEAD_SHA,
    prUrl: process.env.PR_URL, eligible: process.env.AGE_ELIGIBLE === 'true', reused: process.env.REUSED_HEAD === 'true' });
  console.log(result.rerun ? `Retried age-policy job ${result.jobId} and its dependents.` : result.reason);
}
