import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { publishRefresh } from '../lockfile-refresh-pr.mjs';

const repository = 'paperclipai/paperclip';
const prepared = 'a'.repeat(40);
const previous = 'b'.repeat(40);
const branch = 'refs/heads/chore/refresh-lockfile';
const url = 'https://github.com/paperclipai/paperclip/pull/123';
const pull = (overrides = {}) => ({ url, author: { login: 'paperclip-lockfile-bot[bot]' },
  headRepositoryOwner: { login: 'paperclipai' }, isCrossRepository: false, headRefOid: previous,
  autoMergeRequest: { enabledAt: '2020-01-01' }, ...overrides });
const apiPull = (pr) => ({ html_url: pr.url, user: pr.author, auto_merge: pr.autoMergeRequest,
  head: { ref: 'chore/refresh-lockfile', sha: pr.headRefOid, repo: { full_name: `${pr.headRepositoryOwner.login}/paperclip` } },
  base: { ref: 'master', repo: { full_name: repository } } });

function fixture({ prs = [], remoteHead = prs[0]?.headRefOid ?? '', changed = false,
  files = [{ path: 'pnpm-lock.yaml' }], changedFiles = files.length, snapshotHead = remoteHead,
  diffStatus = 1, pushError, createdUrl = url } = {}) {
  const calls = [];
  const gh = (args) => {
    calls.push(['gh', ...args]);
    if (args[0] === 'api') return JSON.stringify([prs.map(apiPull)]);
    if (args[1] === 'view') return JSON.stringify({ headRefOid: snapshotHead, files, changedFiles });
    if (args[1] === 'create') return createdUrl;
    return '';
  };
  const git = (args) => {
    calls.push(['git', ...args]);
    if (args[0] === 'rev-parse') return prepared;
    if (args[0] === 'ls-remote') return remoteHead ? `${remoteHead}\t${branch}` : '';
    if (args[0] === 'diff' && changed) throw Object.assign(new Error('diff'), { status: diffStatus });
    if (args[0] === 'push' && pushError) throw pushError;
    return '';
  };
  return { calls, run: (overrides = {}) => publishRefresh({ repository, headSha: prepared,
    bodyFile: '/body.md', gh, git, ...overrides }) };
}

test('publishes a new refresh with a branch lease and leaves merging to the age gate', () => {
  const f = fixture();
  assert.deepEqual(f.run(), { prUrl: url, headSha: prepared, reused: false });
  assert.deepEqual(f.calls.find((args) => args[1] === 'push'),
    ['git', 'push', `--force-with-lease=${branch}:`, 'origin', `${prepared}:${branch}`]);
  assert.equal(f.calls.some((args) => args[0] === 'gh' && args[2] === 'merge'), false);
});

test('preserves running CI when a later master push produces the same refresh files', () => {
  const f = fixture({ prs: [pull()] });
  assert.deepEqual(f.run(), { prUrl: url, headSha: previous, reused: true });
  assert.equal(f.calls.some((args) => args[1] === 'push'), false);
  assert.ok(f.calls.some((args) => args.includes('--disable-auto')));
});

test('disables a prior auto-merge before replacing its head, then guards the observed branch', () => {
  const f = fixture({ prs: [pull()], changed: true });
  assert.equal(f.run().headSha, prepared);
  const disable = f.calls.findIndex((args) => args.includes('--disable-auto'));
  const push = f.calls.findIndex((args) => args[1] === 'push');
  assert.ok(disable >= 0 && disable < push);
  assert.ok(f.calls[push].includes(`--force-with-lease=${branch}:${previous}`));
});

test('stops an obsolete auto-merge when master no longer needs a refresh', () => {
  const f = fixture({ prs: [pull()] });
  assert.deepEqual(f.run({ headSha: '' }), { prUrl: '', headSha: '', reused: false });
  assert.equal(f.calls.some((args) => args[0] === 'git'), false);
  assert.ok(f.calls.some((args) => args.includes('--disable-auto')));
});

test('a fork with the same branch name is not reused or modified', () => {
  const f = fixture({ prs: [pull({ isCrossRepository: true, headRepositoryOwner: { login: 'someone' } })], remoteHead: '' });
  assert.equal(f.run().reused, false);
  assert.ok(f.calls.some((args) => args[0] === 'gh' && args[2] === 'create'));
  assert.equal(f.calls.some((args) => args.includes('--disable-auto')), false);
});

test('replaces an identical legacy PR once so App-authenticated creation starts CI', () => {
  const createdUrl = 'https://github.com/paperclipai/paperclip/pull/124';
  for (const headRefOid of [previous, prepared]) {
    const f = fixture({ prs: [pull({ author: { login: 'github-actions[bot]' }, autoMergeRequest: null, headRefOid })], createdUrl });
    assert.deepEqual(f.run(), { prUrl: createdUrl, headSha: prepared, reused: false });
    const close = f.calls.findIndex((args) => args[0] === 'gh' && args[2] === 'close');
    const push = f.calls.findIndex((args) => args[0] === 'git' && args[1] === 'push');
    const create = f.calls.findIndex((args) => args[0] === 'gh' && args[2] === 'create');
    assert.ok(close >= 0 && close < push && push < create);
    assert.equal(f.calls[close][3], url);
    assert.equal(f.calls.some((args) => args[0] === 'gh' && args[2] === 'edit'), false);
  }
});

test('a legacy PR with no remaining refresh has its auto-merge disabled without replacement', () => {
  const f = fixture({ prs: [pull({ author: { login: 'github-actions[bot]' } })] });
  assert.equal(f.run({ headSha: '' }).prUrl, '');
  assert.ok(f.calls.some((args) => args.includes('--disable-auto')));
  assert.equal(f.calls.some((args) => args[0] === 'gh' && ['close', 'create'].includes(args[2])), false);
});

test('does not take over another author or ambiguous refresh pull requests', () => {
  for (const prs of [[pull({ author: { login: 'someone' } })], [pull(), pull()]]) {
    const f = fixture({ prs });
    assert.throws(() => f.run(), /unexpected author|More than one/);
    assert.equal(f.calls.length, 1);
  }
});

test('rejects extra or incomplete file evidence rather than reusing an altered refresh', () => {
  for (const author of ['paperclip-lockfile-bot[bot]', 'github-actions[bot]']) {
    for (const extra of [{ files: [{ path: 'server/src/index.ts' }] }, { changedFiles: 101 }]) {
      const f = fixture({ prs: [pull({ author: { login: author } })], ...extra });
      assert.throws(() => f.run(), /unexpected files/);
      assert.equal(f.calls.some((args) => args[1] === 'push' || args[2] === 'close'), false);
    }
  }
});

test('a moved branch, changed inspection, or failed comparison cannot publish', () => {
  for (const extra of [
    { remoteHead: prepared }, { snapshotHead: prepared }, { changed: true, diffStatus: 128 },
  ]) {
    const f = fixture({ prs: [pull()], ...extra });
    assert.throws(() => f.run(), /changed|diff/);
    assert.equal(f.calls.some((args) => args[1] === 'push'), false);
  }
});

test('a lease failure cannot create or edit a PR', () => {
  const f = fixture({ pushError: new Error('stale lease') });
  assert.throws(() => f.run(), /stale lease/);
  assert.equal(f.calls.some((args) => args[0] === 'gh' && ['create', 'edit'].includes(args[2])), false);
});

test('real git reuses identical files across different base commits and pushes changed lock content', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'refresh-publish-'));
  try {
    const checkout = path.join(root, 'checkout');
    const remote = path.join(root, 'remote.git');
    mkdirSync(checkout);
    const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const commit = (message) => {
      git('add', '.');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q');
    git('init', '--bare', '-q', remote);
    git('remote', 'add', 'origin', remote);
    writeFileSync(path.join(checkout, 'pnpm-lock.yaml'), 'old\n');
    const base = commit('base');
    writeFileSync(path.join(checkout, 'pnpm-lock.yaml'), 'new\n');
    const oldHead = commit('refresh');
    git('push', '-q', 'origin', `HEAD:${branch}`);
    git('checkout', '-q', '--detach', base);
    writeFileSync(path.join(checkout, 'README.md'), 'advanced master\n');
    commit('master advance');
    writeFileSync(path.join(checkout, 'pnpm-lock.yaml'), 'new\n');
    const newHead = commit('same refresh');
    const execute = (headSha) => publishRefresh({ repository, headSha, bodyFile: '/body.md', gh: (args) => {
      if (args[1] === 'view') return JSON.stringify({ headRefOid: oldHead, changedFiles: 1, files: [{ path: 'pnpm-lock.yaml' }] });
      return args[0] === 'api' ? JSON.stringify([[apiPull(pull({ headRefOid: oldHead }))]]) : '';
    }, git: (args) => git(...args) });
    assert.equal(execute(newHead).headSha, oldHead);
    assert.equal(git('ls-remote', 'origin', branch).split(/\s+/)[0], oldHead);
    writeFileSync(path.join(checkout, 'pnpm-lock.yaml'), 'newer\n');
    const changedHead = commit('changed refresh');
    assert.equal(execute(changedHead).headSha, changedHead);
    assert.equal(git('ls-remote', 'origin', branch).split(/\s+/)[0], changedHead);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function actionsFixture({ runOverrides = {}, jobs = [], extraRuns = [] } = {}) {
  const run = {
    id: 101,
    run_attempt: 1,
    path: '.github/workflows/pr.yml',
    event: 'pull_request',
    head_sha: previous,
    head_branch: 'chore/refresh-lockfile',
    status: 'completed',
    conclusion: 'failure',
    repository: { full_name: repository },
    head_repository: { full_name: repository },
    ...runOverrides,
  };
  const runs = [run, ...extraRuns];
  return (endpoint) => {
    if (endpoint.includes('/actions/workflows/pr.yml/runs')) return [{ workflow_runs: runs }];
    if (endpoint.includes(`/actions/runs/${run.id}/jobs`)) return [{ jobs }];
    throw new Error(`Unexpected Actions endpoint: ${endpoint}`);
  };
}

test('replaces a wedged refresh PR whose latest CI run failed outside the age-policy check', () => {
  const f = fixture({ prs: [pull()] });
  const readActions = actionsFixture({
    jobs: [
      { id: 1, run_id: 101, run_attempt: 1, head_sha: previous, name: 'ci / policy', status: 'completed', conclusion: 'success', steps: [] },
      { id: 2, run_id: 101, run_attempt: 1, head_sha: previous, name: 'ci / Runner support suite (1/2)', status: 'completed', conclusion: 'failure', steps: [{ name: 'Run the Runner support suite', conclusion: 'failure' }] },
      { id: 3, run_id: 101, run_attempt: 1, head_sha: previous, name: 'ci / verify', status: 'completed', conclusion: 'failure', steps: [] },
    ],
  });
  assert.deepEqual(f.run({ readActions }), { prUrl: url, headSha: prepared, reused: false });
  assert.ok(f.calls.some((args) => args[1] === 'push' && args.includes(`${prepared}:${branch}`)));
});

test('replaces a cancelled or timed-out refresh PR even when refresh files are unchanged', () => {
  for (const conclusion of ['cancelled', 'timed_out']) {
    const f = fixture({ prs: [pull()] });
    const readActions = actionsFixture({ runOverrides: { conclusion } });
    assert.deepEqual(f.run({ readActions }), { prUrl: url, headSha: prepared, reused: false });
    assert.ok(f.calls.some((args) => args[1] === 'push' && args.includes(`${prepared}:${branch}`)));
  }
});

test('preserves an open refresh PR that failed only on the release-age gate and its aggregators', () => {
  const f = fixture({ prs: [pull()] });
  const readActions = actionsFixture({
    jobs: [
      { id: 1, run_id: 101, run_attempt: 1, head_sha: previous, name: 'ci / policy', status: 'completed', conclusion: 'failure', steps: [{ name: 'Recheck refresh package ages', conclusion: 'failure' }] },
      { id: 2, run_id: 101, run_attempt: 1, head_sha: previous, name: 'ci / Runner support suite (1/2)', status: 'completed', conclusion: 'success', steps: [] },
      { id: 3, run_id: 101, run_attempt: 1, head_sha: previous, name: 'ci / verify', status: 'completed', conclusion: 'failure', steps: [] },
      { id: 4, run_id: 101, run_attempt: 1, head_sha: previous, name: 'ci / e2e', status: 'completed', conclusion: 'failure', steps: [] },
    ],
  });
  assert.deepEqual(f.run({ readActions }), { prUrl: url, headSha: previous, reused: true });
  assert.equal(f.calls.some((args) => args[1] === 'push'), false);
});

test('replaces a refresh PR when both age-policy and another suite failed', () => {
  const f = fixture({ prs: [pull()] });
  const readActions = actionsFixture({
    jobs: [
      { id: 1, run_id: 101, run_attempt: 1, head_sha: previous, name: 'ci / policy', status: 'completed', conclusion: 'failure', steps: [{ name: 'Recheck refresh package ages', conclusion: 'failure' }] },
      { id: 2, run_id: 101, run_attempt: 1, head_sha: previous, name: 'ci / Runner support suite (1/2)', status: 'completed', conclusion: 'failure', steps: [{ name: 'Run the Runner support suite', conclusion: 'failure' }] },
    ],
  });
  assert.deepEqual(f.run({ readActions }), { prUrl: url, headSha: prepared, reused: false });
  assert.ok(f.calls.some((args) => args[1] === 'push'));
});

test('preserves a refresh PR whose latest CI run is still running, passed, or supersedes an older failure', () => {
  for (const readActions of [
    actionsFixture({ runOverrides: { status: 'in_progress', conclusion: null } }),
    actionsFixture({ runOverrides: { conclusion: 'success' } }),
    actionsFixture({
      runOverrides: { id: 100, conclusion: 'failure' },
      extraRuns: [{
        id: 102, run_attempt: 1, path: '.github/workflows/pr.yml', event: 'pull_request',
        head_sha: previous, head_branch: 'chore/refresh-lockfile', status: 'in_progress', conclusion: null,
        repository: { full_name: repository }, head_repository: { full_name: repository },
      }],
    }),
    () => [{ workflow_runs: [] }],
  ]) {
    const f = fixture({ prs: [pull()] });
    assert.deepEqual(f.run({ readActions }), { prUrl: url, headSha: previous, reused: true });
    assert.equal(f.calls.some((args) => args[1] === 'push'), false);
  }
});

test('propagates Actions API errors (even exit status 1) without replacing the head', () => {
  const f = fixture({ prs: [pull()] });
  const readActions = () => {
    throw Object.assign(new Error('gh api failed'), { status: 1 });
  };
  assert.throws(() => f.run({ readActions }), /gh api failed/);
  assert.equal(f.calls.some((args) => args[1] === 'push'), false);
});
