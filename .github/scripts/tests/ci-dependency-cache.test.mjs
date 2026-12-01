import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEPENDENCY_SCRIPT_INPUTS, cachePlan, runtimeScope } from "../../../scripts/ci-dependency-cache.mjs";
import { findWorkspacePostinstallScripts, replayWorkspacePostinstalls } from "../../../scripts/replay-workspace-postinstall.mjs";

const entries = {
  "package.json": '{"scripts":{"postinstall":"node scripts/link-plugin-dev-sdk.mjs"}}',
  "server/package.json": '{"dependencies":{"external":"1.0.0"}}',
  "packages/shared/package.json": '{}',
  "packages/plugins/sdk/package.json": '{}',
  "pnpm-lock.yaml": 'lockfile',
  "pnpm-workspace.yaml": 'workspace',
  ".npmrc": 'auto-install-peers=false',
  "patches/external.patch": 'patch',
  "scripts/link-plugin-dev-sdk.mjs": 'postinstall',
  "scripts/ci-dependency-cache.mjs": 'cache schema',
  "scripts/ensure-plugin-build-deps.mjs": 'build verifier',
  "tsconfig.base.json": '{}',
  "packages/shared/src/index.ts": 'shared API',
  "packages/plugins/sdk/src/index.ts": 'SDK API',
  "server/src/server.ts": 'server',
};
const scope = { node: 'v24.19.0', root: '/work/paperclip', arch: 'x64', libc: '2.39', pnpm: '9.15.4', store: '/store' };
const plan = (files = entries, runtime = scope) => cachePlan({
  files: Object.keys(files), read: (file) => files[file] === null ? null : Buffer.from(files[file]), scope: runtime,
  packageDirs: ['.', 'packages/plugins/sdk', 'packages/shared', 'server'],
});

test('dependency identity includes manifests, resolution, patches, installer and runtime boundaries', () => {
  const original = plan();
  for (const file of Object.keys(entries).filter((file) =>
    /package\.json$/.test(file) || /^(pnpm-|\.npmrc|patches\/|scripts\/(link-plugin-dev-sdk|ci-dependency-cache))/.test(file))) {
    for (const value of [file.endsWith('package.json') ? '{"changed":true}' : 'changed', null]) {
      const changed = plan({ ...entries, [file]: value });
      assert.notEqual(changed.dependencyKey, original.dependencyKey, file);
      assert.notEqual(changed.buildKey, original.buildKey, file);
    }
  }
  assert.notEqual(plan({ ...entries, 'packages/new/package.json': '{}' }).dependencyKey, original.dependencyKey);
  for (const key of Object.keys(scope)) {
    assert.notEqual(plan(entries, { ...scope, [key]: 'different' }).dependencyKey, original.dependencyKey, key);
  }
});

test('shared and SDK source changes invalidate dependent builds without reinstalling packages', () => {
  const original = plan();
  for (const file of ['packages/shared/src/index.ts', 'packages/plugins/sdk/src/index.ts',
    'tsconfig.base.json']) {
    const changed = plan({ ...entries, [file]: 'changed' });
    assert.equal(changed.dependencyKey, original.dependencyKey, file);
    assert.notEqual(changed.buildKey, original.buildKey, file);
  }
  assert.deepEqual(plan({ ...entries, 'server/src/server.ts': 'different' }), original);
  assert.deepEqual(plan(Object.fromEntries(Object.entries(entries).reverse())), original);
  assert.deepEqual(original.dependencyPaths, ['node_modules', 'packages/plugins/sdk/node_modules',
    'packages/shared/node_modules', 'server/node_modules']);
  assert.deepEqual(plan({ ...entries, 'tests/fixtures/app/package.json': '{}' }).dependencyPaths, original.dependencyPaths);
  for (const directory of ['/outside', '../outside', 'server/../../outside']) {
    assert.throws(() => cachePlan({ files: [], read: () => null, scope, packageDirs: [directory] }));
  }
});

test('unmodelled workspace lifecycle scripts disable materialized reuse', () => {
  assert.equal(plan().cacheable, true);
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
    assert.equal(plan({ ...entries, 'server/package.json': JSON.stringify({ scripts: { [hook]: 'node custom.mjs' } }) }).cacheable, false);
  }
  assert.equal(plan({ ...entries, 'package.json': '{"scripts":{"postinstall":"node other.mjs"}}' }).cacheable, false);
  assert.notEqual(plan({ ...entries, '.pnpmfile.cjs': 'changed' }).dependencyKey, plan().dependencyKey);

  const buildOnly = plan({ ...entries, 'scripts/ensure-plugin-build-deps.mjs': 'changed' });
  assert.equal(buildOnly.dependencyKey, plan().dependencyKey);
  assert.notEqual(buildOnly.buildKey, plan().buildKey);

  for (const file of [
    'scripts/general-server-shard-durations.json',
    'scripts/ci-typecheck-lane.mjs',
    'server/scripts/typecheck-layers.mjs',
    'packages/paperclip-runner/scripts/run-check-static.mjs',
  ]) {
    assert.deepEqual(plan({ ...entries, [file]: 'changed' }), plan(), file);
  }
});

test('DEPENDENCY_SCRIPT_INPUTS covers the full local import closure of install/postinstall scripts', () => {
  const repoRoot = path.resolve(new URL('../../..', import.meta.url).pathname);
  const visited = new Set();
  const queue = [...DEPENDENCY_SCRIPT_INPUTS];
  const importPattern = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](\.[^"']+)["']/g;
  while (queue.length > 0) {
    const rel = queue.shift();
    if (visited.has(rel)) continue;
    visited.add(rel);
    assert.ok(DEPENDENCY_SCRIPT_INPUTS.has(rel), `missing transitive install helper from DEPENDENCY_SCRIPT_INPUTS: ${rel}`);
    const abs = path.join(repoRoot, rel);
    const source = readFileSync(abs, 'utf8');
    for (const match of source.matchAll(importPattern)) {
      const target = path.relative(repoRoot, path.resolve(path.dirname(abs), match[1])).split(path.sep).join('/');
      if (!visited.has(target)) queue.push(target);
    }
  }
  const action = readFileSync(new URL('../../actions/setup-ci-dependencies/action.yml', import.meta.url), 'utf8');
  assert.equal((action.match(/pnpm install --frozen-lockfile --prefer-offline/g) ?? []).length, 2);
});

test('known Copilot hooks permit caching, track their helpers, and still run on restore', () => {
  const files = { ...entries,
    'server/package.json': JSON.stringify({ scripts: { postinstall: 'node scripts/install-copilot-assets.mjs' } }),
    'packages/paperclip-runner/package.json': JSON.stringify({ scripts: { postinstall: 'node scripts/install-copilot-assets.mjs' } }),
    'server/scripts/install-copilot-assets.mjs': 'server bootstrap',
    'packages/paperclip-runner/scripts/install-copilot-assets.mjs': 'runner bootstrap',
    'packages/paperclip-runner/scripts/materialize-copilot-binary.mjs': 'native materializer',
    'packages/paperclip-runner/scripts/copilot-inner-distribution.mjs': 'closure pins',
  };
  const compute = (input) => cachePlan({ files: Object.keys(input),
    read: file => input[file] == null ? null : Buffer.from(input[file]), scope,
    packageDirs: ['.', 'server', 'packages/paperclip-runner'],
  });
  const original = compute(files);
  assert.equal(original.cacheable, true);
  for (const file of Object.keys(files).filter(file => /^(server|packages\/paperclip-runner)\/scripts\//.test(file))) {
    for (const replacement of ['changed', null]) {
      assert.notEqual(compute({ ...files, [file]: replacement }).dependencyKey, original.dependencyKey, file);
    }
  }
  assert.equal(cachePlan({ files: ['elsewhere/package.json'],
    read: () => Buffer.from(files['server/package.json']), scope, packageDirs: ['elsewhere'],
  }).cacheable, false, 'the command is allowed only in its reviewed owners');
  const action = readFileSync(new URL('../../actions/setup-ci-dependencies/action.yml', import.meta.url), 'utf8');
  const replay = action.split('    - name: Replay workspace install hooks after restore')[1].split('    - name:')[0];
  assert.match(replay, /if: steps\.installed\.outputs\.cache-hit == 'true'/);
  assert.match(replay, /node scripts\/replay-workspace-postinstall\.mjs/);
  assert.match(replay, /pnpm -r --if-present run postinstall\s+pnpm run postinstall/);
  assert.ok(action.indexOf('Replay workspace install hooks') < action.indexOf('Validate workspace links'));
});

test('replay-workspace-postinstall discovers repo hooks, runs workspace hooks before root, and fails closed', async () => {
  const discovered = findWorkspacePostinstallScripts();
  assert.deepEqual(
    discovered.workspaceHooks.map((hook) => hook.relDir),
    ['packages/paperclip-runner', 'server'],
  );
  assert.equal(discovered.rootHook?.relDir, '.');

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'replay-postinstall-'));
  try {
    const orderFile = path.join(tmp, 'order.log');
    mkdirSync(path.join(tmp, 'packages/alpha'), { recursive: true });
    mkdirSync(path.join(tmp, 'server'), { recursive: true });
    writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
      name: 'root',
      scripts: { postinstall: "node -e \"require('node:fs').appendFileSync(process.env.ORDER_FILE, 'root\\n')\"" },
    }));
    writeFileSync(path.join(tmp, 'packages/alpha/package.json'), JSON.stringify({
      name: '@test/alpha',
      scripts: { postinstall: "node -e \"require('node:fs').appendFileSync(process.env.ORDER_FILE, 'alpha\\n')\"" },
    }));
    writeFileSync(path.join(tmp, 'server/package.json'), JSON.stringify({
      name: '@test/server',
      scripts: { postinstall: "node -e \"require('node:fs').appendFileSync(process.env.ORDER_FILE, 'server\\n')\"" },
    }));

    const result = await replayWorkspacePostinstalls(tmp, { ...process.env, ORDER_FILE: orderFile });
    assert.deepEqual(result, { workspaceCount: 2, ranRoot: true });
    const lines = readFileSync(orderFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 3);
    assert.equal(lines[2], 'root', 'root postinstall must run after workspace postinstall hooks');
    assert.deepEqual(lines.slice(0, 2).sort(), ['alpha', 'server']);

    writeFileSync(path.join(tmp, 'server/package.json'), JSON.stringify({
      name: '@test/server',
      scripts: { postinstall: 'node -e "process.exit(3)"' },
    }));
    await assert.rejects(() => replayWorkspacePostinstalls(tmp, { ...process.env, ORDER_FILE: orderFile }), /postinstall in server exited with 3/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('cache restores are exact and only a frozen canonical master push can publish entries', () => {
  const action = readFileSync(new URL('../../actions/setup-ci-dependencies/action.yml', import.meta.url), 'utf8');
  const installed = action.slice(action.indexOf('    - name: Restore installed'), action.indexOf('    - name: Locate pnpm'));
  const builds = action.slice(action.indexOf('    - name: Restore certified'), action.indexOf('    - name: Validate workspace'));
  for (const restore of [installed, builds]) assert.doesNotMatch(restore, /restore-keys:/);
  for (const step of action.split('    - name: Save ').slice(1)) {
    assert.match(step, /inputs\.save-cache == 'true'/);
    assert.match(step, /github\.repository == 'paperclipai\/paperclip'/);
    assert.match(step, /github\.event_name == 'push'/);
    assert.match(step, /github\.ref == 'refs\/heads\/master'/);
    assert.match(step, /steps\.install\.outputs\.frozen == 'true'/);
  }
  const workflow = readFileSync(new URL('../../workflows/release-verify.yml', import.meta.url), 'utf8');
  assert.match(workflow, /save-cache: .*inputs\.ref == github\.sha/);
});


test('paired test timings remain available when lifecycle hooks disable materialized caching', () => {
  const workflow = readFileSync(new URL('../../workflows/ci-work-benchmark.yml', import.meta.url), 'utf8');
  const step = name => workflow.split(`      - name: ${name}\n`)[1].split('      - name:')[0];
  for (const name of ['Save PR-scoped qualification dependencies', 'Save PR-scoped qualification builds',
    'Remove materialized outputs before restore', 'Qualify a real warm restore',
    'Verify exact cache hits and record setup comparison']) {
    assert.match(step(name), /if: steps.qualification.outputs.cacheable == 'true'/);
  }
  assert.match(step('Explain disabled materialized reuse'), /cacheable != 'true'/);
  for (const name of ['Prepare unchanged baseline', 'Compare complete commands and executed case inventories']) {
    assert.match(step(name), /if: steps\.test_scope\.outputs\.run == 'true'/);
    assert.doesNotMatch(step(name), /if:.*cacheable/);
  }
  const scope = step('Select changed server test work');
  assert.match(scope, /git diff --name-only HEAD\^1 HEAD --/);
  for (const file of ['scripts/benchmark-ci-work.mjs', 'scripts/run-vitest-stable.mjs',
    'server/src/__tests__/setup-supertest.ts', 'server/src/__tests__/workspace-runtime.test.ts',
    'server/src/services/workspace-git-snapshot-streaming.test.ts']) assert.ok(scope.includes(file));
  assert.doesNotMatch(scope, /scripts\/ci-dependency-cache|\.github\/actions\/setup-ci-dependencies/);
  assert.match(step('Exercise restored dependencies for cache-only changes'), /pnpm exec vitest run --project @paperclipai\/shared/);
});

test('runtime scope shares the cache across Node patch releases but not across majors or ABIs', () => {
  // Post-merge (the only cache saver) and PR runners resolve `node-version: 24` to different
  // patch releases from their own tool caches, so a patch-exact key never matched on PRs.
  const runtime = (node, modules = '137') => runtimeScope({
    versions: { node, modules }, root: '/work/paperclip', platform: 'linux', arch: 'x64', libc: '2.39',
    pnpm: '9.15.4', store: '/store',
  });
  const key = (scope) => plan(entries, scope).dependencyKey;
  assert.equal(key(runtime('24.22.3')), key(runtime('24.23.0')));
  assert.notEqual(key(runtime('24.23.0')), key(runtime('26.0.0')));
  assert.notEqual(key(runtime('24.23.0')), key(runtime('24.23.0', '138')));
  for (const [field, value] of [['root', '/other'], ['platform', 'darwin'], ['arch', 'arm64'], ['libc', '2.40'], ['pnpm', '10.0.0'], ['store', '/other-store']]) {
    assert.notEqual(key({ ...runtime('24.23.0'), [field]: value }), key(runtime('24.23.0')), field);
  }
});
