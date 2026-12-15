import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LOCKFILES } from '../lockfile-trust.mjs';

const workflow = readFileSync(new URL('../../workflows/pr-trusted.yml', import.meta.url), 'utf8');
const step = workflow.split('      - name: Recheck refresh package ages\n')[1]?.split('      - name:')[0];
const checkerPath = '.github/scripts/check-lockfile-release-age.mjs';
const checker = readFileSync(checkerPath, 'utf8');
const emptyLock = "lockfileVersion: '9.0'\npackages:\n\nsnapshots:\n";
const unsafeLock = "lockfileVersion: '9.0'\npackages:\n  unsafe@1.0.0:\n    resolution: {tarball: https://example.invalid/unsafe.tgz}\n\nsnapshots:\n";

function runPolicy({ changedLock, trustedChecker = checker } = {}) {
  assert.ok(step, 'required PR CI must recheck refresh package ages');
  const root = mkdtempSync(path.join(tmpdir(), 'refresh-age-policy-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const write = (file, contents) => {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), contents);
    };
    const commit = (message) => {
      git('add', '.');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q', '-b', 'master');
    for (const lock of LOCKFILES) write(lock, emptyLock);
    const staleBase = commit('base without the check');
    git('checkout', '-q', '-b', 'refresh');
    if (changedLock) write(changedLock, unsafeLock);
    write(checkerPath, 'process.exit(0);\n');
    const headSha = commit('later refresh head with a candidate check override');
    git('checkout', '-q', 'master');
    write(checkerPath, trustedChecker);
    commit('install protected check');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'merge', '-q', '--no-ff', '-X', 'theirs', '-m', 'CI merge', headSha);
    const githubSha = git('rev-parse', 'HEAD');
    assert.equal(readFileSync(path.join(root, checkerPath), 'utf8'), 'process.exit(0);\n');

    const realTemp = path.join(root, 'real-temp');
    const runnerTemp = path.join(root, 'runner-temp');
    mkdirSync(realTemp);
    symlinkSync(realTemp, runnerTemp);
    const script = step.split('        run: |\n')[1].split('\n').map((line) => line.slice(10)).join('\n');
    const result = spawnSync('bash', ['-e', '-c', script], { cwd: root, encoding: 'utf8',
      env: { ...process.env, RUNNER_TEMP: runnerTemp, GITHUB_SHA: githubSha, BASE_SHA: staleBase, HEAD_SHA: headSha },
    });
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('the package-age check is required only for refresh writers and reads protected code', () => {
  assert.match(step, /if: steps\.lockfile_writer\.outputs\.writer == 'refresh-bot'/);
  assert.match(step, /git show "\$trusted_base:\.github\/scripts\/check-lockfile-release-age\.mjs"/);
  assert.match(step, /--require-eligible/);
  assert.match(step, /grep -qx 'eligible=true'/);
  for (const lock of LOCKFILES) assert.ok(step.includes(lock));
});

test('a later un-gated head fails required CI for every managed lockfile', () => {
  for (const changedLock of LOCKFILES) {
    const result = runPolicy({ changedLock });
    assert.equal(result.status, 1, `${changedLock}: ${result.output}`);
    assert.match(result.output, /not a registry resolution/);
  }
});

test('a proof-only refresh passes through a symlinked runner temp directory', () => {
  const result = runPolicy();
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /All 0 added package versions passed/);
});

test('a silent check cannot produce a passing required policy job', () => {
  const result = runPolicy({ trustedChecker: 'process.exit(0);\n' });
  assert.notEqual(result.status, 0, result.output);
});
