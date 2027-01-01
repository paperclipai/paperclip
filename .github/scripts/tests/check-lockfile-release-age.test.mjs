import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  addedPackageVersions,
  addedPackageVersionsAcross,
  checkReleaseAge,
  formatReport,
  parseLockfilePackages,
} from '../check-lockfile-release-age.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const now = new Date('2026-10-30T00:00:00Z');
const daysAgo = days => new Date(now.getTime() - days * DAY_MS);

const REGISTRY = '{integrity: sha512-x}';

// Each entry is a key, or [key, resolution] for a non-registry resolution.
const lockfile = entries => [
  "lockfileVersion: '9.0'",
  '',
  'importers:',
  '',
  '  .:',
  '    dependencies:',
  '      left-pad:',
  '        specifier: ^1.3.0',
  '        version: 1.3.0',
  '',
  'packages:',
  '',
  ...entries.flatMap(entry => {
    const [key, resolution] = Array.isArray(entry) ? entry : [entry, REGISTRY];
    return [`  ${key}:`, `    resolution: ${resolution}`, '    engines: {node: \'>=18\'}', ''];
  }),
  'snapshots:',
  '',
  '  snapshot-only@9.9.9:',
  '    dependencies: {}',
  '',
].join('\n');

const timesFrom = table => async (name, version) => {
  const value = table[`${name}@${version}`];
  if (value instanceof Error) throw value;
  return value ?? null;
};

test('parses plain, quoted and scoped package keys from the packages section only', () => {
  const packages = parseLockfilePackages(lockfile([
    "'@scope/pkg@2.0.0'",
    'left-pad@1.3.0',
    ['gitdep@https://codeload.github.com/o/r/tar.gz/abc', '{tarball: https://codeload.github.com/o/r/tar.gz/abc}'],
  ]));
  assert.deepEqual([...packages].sort(), [
    ['@scope/pkg@2.0.0', REGISTRY],
    ['gitdep@https://codeload.github.com/o/r/tar.gz/abc', '{tarball: https://codeload.github.com/o/r/tar.gz/abc}'],
    ['left-pad@1.3.0', REGISTRY],
  ]);
});

test('lists only package versions the refresh adds', () => {
  const base = lockfile(['left-pad@1.3.0', 'old@1.0.0']);
  const head = lockfile(['left-pad@1.3.0', 'old@1.1.0', "'@scope/new@0.1.0'"]);
  assert.deepEqual(addedPackageVersions(base, head), [
    { key: '@scope/new@0.1.0', name: '@scope/new', version: '0.1.0', resolution: REGISTRY },
    { key: 'old@1.1.0', name: 'old', version: '1.1.0', resolution: REGISTRY },
  ]);
});

test('lists the versions each lockfile adds, once', () => {
  const pairs = [
    [lockfile(['left-pad@1.3.0']), lockfile(['left-pad@1.3.0', 'shared@2.0.0', 'root-only@1.0.0'])],
    [lockfile([]), lockfile(['shared@2.0.0', 'provider-only@3.0.0'])],
  ];
  assert.deepEqual(addedPackageVersionsAcross(pairs).map(entry => entry.key), ['provider-only@3.0.0', 'root-only@1.0.0', 'shared@2.0.0']);
});

test('the CLI rejects unpaired lockfiles before any registry lookup', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'release-age-cli-'));
  try {
    const file = path.join(root, 'pnpm-lock.yaml');
    writeFileSync(file, lockfile([]));
    const result = spawnSync(process.execPath, [
      path.resolve('.github/scripts/check-lockfile-release-age.mjs'),
      '--base', file, '--head', file, '--base', file, '--min-age-days', '3',
    ], { encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Usage/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('required-CI mode rejects a held refresh while generation can still report a hold', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'release-age-required-'));
  try {
    const base = path.join(root, 'base.yaml');
    const head = path.join(root, 'head.yaml');
    const output = path.join(root, 'output');
    writeFileSync(base, lockfile([]));
    writeFileSync(head, lockfile([['unsafe@1.0.0', '{tarball: https://example.invalid/unsafe.tgz}']]));
    const args = [path.resolve('.github/scripts/check-lockfile-release-age.mjs'),
      '--base', base, '--head', head, '--min-age-days', '3'];
    assert.equal(spawnSync(process.execPath, args, { encoding: 'utf8' }).status, 0);
    const held = spawnSync(process.execPath, [...args, '--require-eligible'], {
      encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output },
    });
    assert.equal(held.status, 1, held.stderr);
    assert.match(held.stdout, /not a registry resolution/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lists an existing version whose resolution changed', () => {
  const swapped = ['left-pad@1.3.0', '{tarball: https://example.com/left-pad-1.3.0.tgz}'];
  assert.deepEqual(addedPackageVersions(lockfile(['left-pad@1.3.0']), lockfile([swapped])), [
    { key: 'left-pad@1.3.0', name: 'left-pad', version: '1.3.0', resolution: swapped[1] },
  ]);
});

test('holds unquoted URL keys and registry-looking keys with non-registry resolutions', async () => {
  const entries = addedPackageVersions(lockfile([]), lockfile([
    ['gitdep@https://codeload.github.com/o/r/tar.gz/abc', '{tarball: https://codeload.github.com/o/r/tar.gz/abc}'],
    ['sneaky@1.0.0', '{integrity: sha512-x, tarball: https://example.com/sneaky.tgz}'],
  ]));
  const result = await checkReleaseAge(entries, {
    fetchPublishTime: timesFrom({ 'sneaky@1.0.0': daysAgo(400) }),
    now,
    minAgeMs: DAY_MS,
  });
  assert.equal(result.eligible, false);
  assert.equal(result.checked, 2);
  assert.deepEqual(
    Object.fromEntries(result.held.map(h => [h.name, h.reason])),
    {
      gitdep: 'not a registry version',
      sneaky: 'not a registry resolution: {integrity: sha512-x, tarball: https://example.com/sneaky.tgz}',
    },
  );
});

test('is eligible when every added version is old enough', async () => {
  const entries = addedPackageVersions(lockfile([]), lockfile(['a@1.0.0', "'@s/b@2.0.0'"]));
  const result = await checkReleaseAge(entries, {
    fetchPublishTime: timesFrom({ 'a@1.0.0': daysAgo(30), '@s/b@2.0.0': daysAgo(3.5) }),
    now,
    minAgeMs: 3 * DAY_MS,
  });
  assert.deepEqual(result, { eligible: true, checked: 2, held: [] });
});

test('is eligible when the refresh adds no package versions', async () => {
  const result = await checkReleaseAge([], { fetchPublishTime: timesFrom({}), now, minAgeMs: DAY_MS });
  assert.equal(result.eligible, true);
});

test('holds a version newer than the minimum age', async () => {
  const entries = addedPackageVersions(lockfile([]), lockfile(['old@1.0.0', 'fresh@1.0.1']));
  const result = await checkReleaseAge(entries, {
    fetchPublishTime: timesFrom({ 'old@1.0.0': daysAgo(30), 'fresh@1.0.1': daysAgo(0.5) }),
    now,
    minAgeMs: 3 * DAY_MS,
  });
  assert.equal(result.eligible, false);
  assert.deepEqual(result.held.map(h => h.key), ['fresh@1.0.1']);
  assert.match(result.held[0].reason, /0\.5 days ago/);
});

test('gives only named harness releases an exception to the minimum age', async () => {
  const harnessKeys = [
    '@agentclientprotocol/claude-agent-acp@0.73.0',
    '@agentclientprotocol/codex-acp@1.6.2',
    '@anthropic-ai/claude-agent-sdk@0.3.328',
    '@anthropic-ai/claude-agent-sdk-linux-x64-musl@0.3.328',
    '@github/copilot-darwin-arm64@1.0.88',
    '@github/copilot-linux-arm64@1.0.88',
    '@openai/codex@0.170.0',
    '@openai/codex@0.170.0-win32-arm64',
    'opencode-ai@1.18.34',
    'opencode-linux-x64-baseline-musl@1.18.34',
  ];
  const harnesses = addedPackageVersions(lockfile([]), lockfile(harnessKeys));
  const other = addedPackageVersions(lockfile([]), lockfile([
    '@agentclientprotocol/sdk@1.9.0',
    '@anthropic-ai/claude-agent-sdk-lookalike@1.0.0',
    'fresh@1.0.1',
  ]));
  const options = { fetchPublishTime: async () => daysAgo(0.5), now, minAgeMs: 3 * DAY_MS };

  const result = await checkReleaseAge(harnesses, options);
  assert.deepEqual(result, { eligible: true, checked: harnessKeys.length, held: [] });
  assert.match(formatReport(result, 3), /passed the release-age gate/);

  const mixed = await checkReleaseAge([...harnesses, ...other], options);
  assert.equal(mixed.eligible, false);
  assert.deepEqual(mixed.held.map(h => h.key), other.map(h => h.key));
});

test('still requires a verified npm release for allowlisted names', async () => {
  const entries = addedPackageVersions(lockfile([]), lockfile([
    '@openai/codex@0.170.0',
    '@openai/codex@0.171.0',
    ['@openai/codex@0.172.0', '{tarball: https://example.com/codex.tgz}'],
    '@openai/codex@https://example.com/codex.tgz',
  ]));
  const result = await checkReleaseAge(entries, {
    fetchPublishTime: timesFrom({ '@openai/codex@0.170.0': new Error('npm registry returned 503') }),
    now,
    minAgeMs: 3 * DAY_MS,
  });
  assert.equal(result.eligible, false);
  assert.deepEqual(result.held.map(h => h.reason), [
    'registry lookup failed: npm registry returned 503',
    'no publish time on npm',
    'not a registry resolution: {tarball: https://example.com/codex.tgz}',
    'not a registry version',
  ]);
});

test('fails closed on lookup errors, missing publish times and non-registry versions', async () => {
  const entries = addedPackageVersions(
    lockfile([]),
    lockfile(['broken@1.0.0', 'unpublished@1.0.0', "'gitdep@https://codeload.github.com/o/r/tar.gz/abc'"]),
  );
  const result = await checkReleaseAge(entries, {
    fetchPublishTime: timesFrom({ 'broken@1.0.0': new Error('npm registry returned 503') }),
    now,
    minAgeMs: DAY_MS,
  });
  assert.equal(result.eligible, false);
  assert.deepEqual(
    Object.fromEntries(result.held.map(h => [h.name, h.reason])),
    {
      broken: 'registry lookup failed: npm registry returned 503',
      gitdep: 'not a registry version',
      unpublished: 'no publish time on npm',
    },
  );
});

test('report lists held versions behind a stable marker', () => {
  const report = formatReport(
    { eligible: false, checked: 1, held: [{ key: 'fresh@1.0.1', reason: 'too new' }] },
    3,
  );
  assert.match(report, /^<!-- lockfile-release-age -->/);
  assert.match(report, /- `fresh@1\.0\.1`: too new/);
});
