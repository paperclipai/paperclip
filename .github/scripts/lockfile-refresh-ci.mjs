import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REFRESH_APP_PR_AUTHOR, REFRESH_BRANCH } from './lockfile-trust.mjs';

export const readActionsJson = (endpoint, pages = false, token = process.env.GH_TOKEN) => JSON.parse(execFileSync('gh',
  ['api', '--method', 'GET', endpoint, ...(pages ? ['--paginate', '--slurp'] : [])],
  { encoding: 'utf8', env: token ? { ...process.env, GH_TOKEN: token } : process.env }));
const rerunJob = (endpoint) => execFileSync('gh', ['api', '--method', 'POST', endpoint], { encoding: 'utf8' });
const positiveId = (value) => Number.isSafeInteger(value) && value > 0;
const POLICY_AGGREGATOR_JOBS = new Set(['ci / verify', 'ci / e2e']);
const PASSING_CONCLUSIONS = new Set(['success', 'skipped', 'neutral']);

export function matchesRefreshRun(run, repository, headSha) {
  return positiveId(run.id) && positiveId(run.run_attempt)
    && run.repository?.full_name === repository && run.head_repository?.full_name === repository
    && run.path === '.github/workflows/pr.yml' && run.event === 'pull_request'
    && run.head_sha === headSha && run.head_branch === REFRESH_BRANCH;
}

export function findLatestRefreshRun({ repository, headSha, read = readActionsJson }) {
  const runs = read(`repos/${repository}/actions/workflows/pr.yml/runs?event=pull_request&head_sha=${headSha}&branch=${encodeURIComponent(REFRESH_BRANCH)}&per_page=100`, true)
    .flatMap((page) => page.workflow_runs)
    .filter((run) => matchesRefreshRun(run, repository, headSha))
    .sort((a, b) => b.id - a.id);
  return runs[0];
}

export function inspectRefreshRunFailure({ repository, run, headSha, read = readActionsJson }) {
  const jobs = read(`repos/${repository}/actions/runs/${run.id}/jobs?filter=all&per_page=100`, true)
    .flatMap((page) => page.jobs);
  if (jobs.some((job) => !positiveId(job.id) || job.run_id !== run.id || job.head_sha !== headSha
    || !positiveId(job.run_attempt) || job.run_attempt > run.run_attempt)) {
    return { agePolicyOnly: false, policyJob: undefined, reason: 'Invalid policy attempt evidence' };
  }
  const latestByName = new Map();
  for (const job of jobs) {
    const existing = latestByName.get(job.name);
    if (!existing || job.run_attempt > existing[0].run_attempt) {
      latestByName.set(job.name, [job]);
    } else if (job.run_attempt === existing[0].run_attempt) {
      existing.push(job);
    }
  }
  const latestPolicy = latestByName.get('ci / policy') ?? [];
  const policyJob = latestPolicy.length === 1 && latestPolicy[0].status === 'completed' && latestPolicy[0].conclusion === 'failure'
    ? latestPolicy[0] : undefined;
  const failures = policyJob?.steps?.filter((step) => step.conclusion === 'failure') ?? [];
  if (failures.length !== 1 || failures[0].name !== 'Recheck refresh package ages') {
    return { agePolicyOnly: false, policyJob: undefined, reason: 'Policy did not fail only on package ages' };
  }
  for (const [name, latest] of latestByName.entries()) {
    if (name === 'ci / policy' || POLICY_AGGREGATOR_JOBS.has(name)) continue;
    if (latest.some((job) => job.status !== 'completed' || !PASSING_CONCLUSIONS.has(job.conclusion))) {
      return { agePolicyOnly: false, policyJob: undefined, reason: 'Another CI job failed alongside policy' };
    }
  }
  return { agePolicyOnly: true, policyJob, reason: '' };
}

export function shouldReuseRefreshHead({ repository, headSha, read = readActionsJson }) {
  const run = findLatestRefreshRun({ repository, headSha, read });
  if (!run || run.status !== 'completed') return true;
  if (PASSING_CONCLUSIONS.has(run.conclusion)) return true;
  if (run.conclusion !== 'failure') return false;
  return inspectRefreshRunFailure({ repository, run, headSha, read }).agePolicyOnly;
}

export function retryEligiblePolicy({ repository, headSha, prUrl, eligible, reused, read = readActionsJson, rerun = rerunJob }) {
  if (!eligible || !reused) return { rerun: false, reason: 'No eligible reused refresh' };
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(headSha)) throw new Error('Invalid refresh identity');
  const prefix = `https://github.com/${repository}/pull/`;
  if (!prUrl?.startsWith(prefix) || !/^[1-9]\d*$/.test(prUrl.slice(prefix.length))) throw new Error('Invalid refresh pull request');
  const pullPath = `repos/${repository}/pulls/${prUrl.slice(prefix.length)}`;
  const run = findLatestRefreshRun({ repository, headSha, read });
  if (!run || run.status !== 'completed' || run.conclusion !== 'failure') return { rerun: false, reason: 'No completed failed PR run' };
  const inspection = inspectRefreshRunFailure({ repository, run, headSha, read });
  if (!inspection.agePolicyOnly || !inspection.policyJob) return { rerun: false, reason: inspection.reason };

  const current = read(`repos/${repository}/actions/runs/${run.id}`);
  const pr = read(pullPath);
  if (!matchesRefreshRun(current, repository, headSha) || current.run_attempt !== run.run_attempt
    || current.status !== 'completed' || current.conclusion !== 'failure') {
    return { rerun: false, reason: 'The workflow attempt changed' };
  }
  if (pr.state !== 'open' || pr.user?.login !== REFRESH_APP_PR_AUTHOR || pr.head?.sha !== headSha
    || pr.head.ref !== REFRESH_BRANCH || pr.head.repo?.full_name !== repository
    || pr.base?.ref !== 'master' || pr.base.repo?.full_name !== repository) {
    return { rerun: false, reason: 'The refresh identity changed' };
  }
  rerun(`repos/${repository}/actions/jobs/${inspection.policyJob.id}/rerun`);
  return { rerun: true, jobId: inspection.policyJob.id };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = retryEligiblePolicy({ repository: process.env.GITHUB_REPOSITORY, headSha: process.env.HEAD_SHA,
    prUrl: process.env.PR_URL, eligible: process.env.AGE_ELIGIBLE === 'true', reused: process.env.REUSED_HEAD === 'true' });
  console.log(result.rerun ? `Retried age-policy job ${result.jobId} and its dependents.` : result.reason);
}
