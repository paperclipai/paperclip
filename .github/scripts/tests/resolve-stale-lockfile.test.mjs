import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePorcelainZPaths, resolveStaleLockfile } from '../resolve-stale-lockfile.mjs';

function makeRunner(responses) {
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    if (responses.length === 0) {
      throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
    }
    return responses.shift();
  };
  return { calls, run };
}

test('parsePorcelainZPaths parses modified, untracked, spaced, and renamed paths', () => {
  assert.deepEqual(parsePorcelainZPaths(''), []);
  assert.deepEqual(
    parsePorcelainZPaths(' M pnpm-lock.yaml\0?? x pnpm-lock.yaml\0R  new.txt\0old.txt\0'),
    ['pnpm-lock.yaml', 'x pnpm-lock.yaml', 'new.txt', 'old.txt'],
  );
});

test('resolveStaleLockfile leaves a current lockfile untouched without network resolution', () => {
  const { calls, run } = makeRunner([
    { status: 0, stdout: 'Scope: all 36 workspace projects\n', stderr: '' },
  ]);

  const result = resolveStaleLockfile({ cwd: '/repo', run });

  assert.deepEqual(result, { resolved: false, reason: 'current', changedPaths: [] });
  assert.deepEqual(calls.map((c) => [c.command, c.args]), [
    ['pnpm', ['install', '--frozen-lockfile', '--lockfile-only', '--offline', '--ignore-scripts']],
  ]);
});

for (const errorCode of ['ERR_PNPM_OUTDATED_LOCKFILE', 'ERR_PNPM_LOCKFILE_CONFIG_MISMATCH']) {
  test(`resolveStaleLockfile resolves ${errorCode} when only pnpm-lock.yaml changes`, () => {
    const { calls, run } = makeRunner([
      { status: 1, stdout: '', stderr: `${errorCode} Cannot proceed` },
      { status: 0, stdout: 'Done\n', stderr: '' },
      { status: 0, stdout: ' M pnpm-lock.yaml\0', stderr: '' },
    ]);

    const result = resolveStaleLockfile({ cwd: '/repo', run });

    assert.deepEqual(result, {
      resolved: true,
      reason: errorCode,
      changedPaths: ['pnpm-lock.yaml'],
    });
    assert.deepEqual(calls.map((c) => [c.command, c.args]), [
      ['pnpm', ['install', '--frozen-lockfile', '--lockfile-only', '--offline', '--ignore-scripts']],
      ['pnpm', ['install', '--resolution-only', '--ignore-scripts', '--no-frozen-lockfile']],
      ['git', ['status', '--porcelain', '-z']],
    ]);
  });
}

test('resolveStaleLockfile fails closed on non-stale offline lockfile errors', () => {
  const { calls, run } = makeRunner([
    { status: 1, stdout: '', stderr: 'ERR_PNPM_UNEXPECTED_STORE corrupt workspace' },
  ]);

  assert.throws(
    () => resolveStaleLockfile({ cwd: '/repo', run }),
    /Offline frozen-lockfile check failed with non-stale error/,
  );
  assert.equal(calls.length, 1);
});

test('resolveStaleLockfile rejects unexpected changed files including substring-matching names', () => {
  const { run } = makeRunner([
    { status: 1, stdout: '', stderr: 'ERR_PNPM_OUTDATED_LOCKFILE stale' },
    { status: 0, stdout: '', stderr: '' },
    { status: 0, stdout: ' M pnpm-lock.yaml\0?? x pnpm-lock.yaml\0', stderr: '' },
  ]);

  assert.throws(
    () => resolveStaleLockfile({ cwd: '/repo', run }),
    /Unexpected files changed during lockfile resolution: x pnpm-lock\.yaml/,
  );
});
