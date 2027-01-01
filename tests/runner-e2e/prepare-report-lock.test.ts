import { mkdtemp, mkdir, readFile, writeFile, copyFile, realpath, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { prepareReportLock, refreshReportLock } from './prepare-report-lock.mjs';

const pendingDependabotLock = process.env.PAPERCLIP_CI_PR_AUTHOR === 'dependabot[bot]';

async function checkFrozenWorkspace(
  source: string,
  root: string,
  reviewed?: {
    patchedDependencies?: Record<string, { path?: string }>;
    overrides?: Record<string, string>;
    snapshots?: Record<string, Record<string, Record<string, string>> | null>;
    importers?: Record<string, Record<string, Record<string, { specifier?: string; version?: string }>>>;
  },
  addedUiDependencies: string[] = [],
) {
  const files = execFileSync('git', [
    'ls-files', '-z', '--', '.npmrc', 'pnpm-workspace.yaml', ':(glob)**/package.json', 'patches/**',
  ], { cwd: source, encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const file of files) {
    const dest = path.join(root, file);
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(path.join(source, file), dest);
  }
  // Manifest-only PRs cannot commit pnpm-lock.yaml (CI owns lock refreshes), so
  // non-UI manifest edits, UI devDependency edits, and new patchedDependencies
  // lag the committed lockfile until post-merge refresh. Keep ui/package.json
  // runtime `dependencies` and UI overrides verbatim from source while aligning
  // non-UI importers, UI dev/optional sections, non-UI overrides, and
  // patchedDependencies in the isolated copy to the reviewed lockfile.
  if (reviewed) {
    const touchesUi = await uiSelectorTest(source, reviewed);
    await alignNonUiOverrides(root, reviewed.overrides ?? {}, touchesUi);
    if (reviewed.patchedDependencies) {
      const lockPath = path.join(root, 'pnpm-lock.yaml');
      const lockDoc = parse(await readFile(lockPath, 'utf8'));
      for (const key of Object.keys(lockDoc?.patchedDependencies ?? {})) {
        if (!touchesUi(key)) delete lockDoc.patchedDependencies[key];
      }
      await writeFile(lockPath, stringify(lockDoc));
      const lockedPatches = Object.fromEntries(
        Object.entries(reviewed.patchedDependencies)
          .filter(([key, meta]) => typeof meta?.path === 'string' && touchesUi(key))
          .map(([key, meta]) => [key, meta.path!]),
      );
      const workspacePath = path.join(root, 'pnpm-workspace.yaml');
      const workspaceDoc = parse(await readFile(workspacePath, 'utf8'));
      if (workspaceDoc && typeof workspaceDoc === 'object' && 'patchedDependencies' in workspaceDoc) {
        workspaceDoc.patchedDependencies = lockedPatches;
        await writeFile(workspacePath, stringify(workspaceDoc));
      }
      const rootPkgPath = path.join(root, 'package.json');
      const rootPkg = JSON.parse(await readFile(rootPkgPath, 'utf8'));
      if (rootPkg?.pnpm?.patchedDependencies) {
        rootPkg.pnpm.patchedDependencies = lockedPatches;
        await writeFile(rootPkgPath, JSON.stringify(rootPkg, null, 2));
      }
    }
    if (reviewed.importers) {
      const workspaceImporterKeys = new Set(Object.keys(reviewed.importers));
      for (const file of files) {
        if (!file.endsWith('package.json')) continue;
        const dir = path.dirname(file);
        const importerKey = dir === '.' ? '.' : dir.split(path.sep).join('/');
        workspaceImporterKeys.add(importerKey);
      }
      for (const importerKey of workspaceImporterKeys) {
        const sections = reviewed.importers[importerKey];
        const pkgPath = path.join(root, importerKey === '.' ? 'package.json' : path.join(importerKey, 'package.json'));
        let pkg: Record<string, unknown>;
        try {
          pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
        } catch {
          continue;
        }
        let changed = false;
        const sectionsToAlign = importerKey === 'ui'
          ? (['devDependencies', 'optionalDependencies'] as const)
          : (['dependencies', 'devDependencies', 'optionalDependencies'] as const);
        for (const section of sectionsToAlign) {
          const lockedSection = sections?.[section];
          if (!lockedSection && !(section in pkg)) continue;
          const nextSection = lockedSection
            ? Object.fromEntries(
                Object.entries(lockedSection)
                  .filter(([, entry]) => typeof entry?.specifier === 'string')
                  .map(([dep, entry]) => [dep, entry.specifier!]),
              )
            : undefined;
          if (JSON.stringify(pkg[section]) !== JSON.stringify(nextSection)) {
            if (nextSection && Object.keys(nextSection).length > 0) pkg[section] = nextSection;
            else delete pkg[section];
            changed = true;
          }
        }
        if (changed) await writeFile(pkgPath, JSON.stringify(pkg, null, 2));
      }
    }
  }
  if (addedUiDependencies.length > 0) {
    const uiPath = path.join(root, 'ui/package.json');
    const ui = JSON.parse(await readFile(uiPath, 'utf8'));
    for (const name of addedUiDependencies) delete ui.dependencies[name];
    await writeFile(uiPath, JSON.stringify(ui, null, 2));
  }
  const result = spawnSync('pnpm', [
    'install', '--lockfile-only', '--frozen-lockfile', '--ignore-scripts', '--offline',
    '--store-dir', path.join(root, 'store'),
  ], { cwd: root, env: { ...process.env, CI: 'true' }, timeout: 25_000, encoding: 'utf8' });
  if (result.error) throw result.error;
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

function overridePackageNames(selector: string) {
  return selector.split('>').map(part => part.replace(/(?<=.)@.*$/, ''));
}

async function uiSelectorTest(source: string, reviewed: {
  snapshots?: Record<string, Record<string, Record<string, string>> | null>;
  importers?: Record<string, Record<string, Record<string, { version?: string }>>>;
}) {
  const ui = JSON.parse(await readFile(path.join(source, 'ui/package.json'), 'utf8'));
  const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
  const uiNames = new Set(sections.flatMap(section => Object.keys(ui[section] ?? {})));
  const pending = sections.flatMap(section => Object.entries(reviewed.importers?.ui?.[section] ?? {})
    .map(([name, entry]) => [name, entry?.version ?? ''] as const));
  const visited = new Set<string>();
  while (pending.length > 0) {
    const [name, version] = pending.pop()!;
    uiNames.add(name);
    const key = `${name}@${version}`;
    if (version.startsWith('link:') || visited.has(key)) continue;
    visited.add(key);
    const snapshot = reviewed.snapshots?.[key];
    for (const section of ['dependencies', 'optionalDependencies']) {
      for (const [dep, depVersion] of Object.entries(snapshot?.[section] ?? {})) pending.push([dep, depVersion]);
    }
  }
  return (selector: string) => overridePackageNames(selector).some(name => uiNames.has(name));
}

async function alignNonUiOverrides(root: string, reviewed: Record<string, string>, touchesUi: (selector: string) => boolean) {
  const align = (declared: Record<string, string>) => {
    const next: Record<string, string> = {};
    for (const [selector, value] of Object.entries(declared)) {
      if (touchesUi(selector)) next[selector] = value;
    }
    for (const [selector, value] of Object.entries(reviewed)) {
      if (!touchesUi(selector)) next[selector] = value;
    }
    return next;
  };
  const workspacePath = path.join(root, 'pnpm-workspace.yaml');
  const workspaceDoc = parse(await readFile(workspacePath, 'utf8'));
  if (workspaceDoc && typeof workspaceDoc === 'object' && workspaceDoc.overrides) {
    workspaceDoc.overrides = align(workspaceDoc.overrides);
    await writeFile(workspacePath, stringify(workspaceDoc));
  }
  const rootPkgPath = path.join(root, 'package.json');
  const rootPkg = JSON.parse(await readFile(rootPkgPath, 'utf8'));
  if (rootPkg?.pnpm?.overrides) {
    rootPkg.pnpm.overrides = align(rootPkg.pnpm.overrides);
    await writeFile(rootPkgPath, JSON.stringify(rootPkg, null, 2));
  }
}

async function checkReviewedUiDependencies(source: string, root: string, lockBytes: string) {
  const reviewed = parse(lockBytes);
  let installed: typeof reviewed;
  const addedDependencies: string[] = [];
  const ui = JSON.parse(await readFile(path.join(source, 'ui/package.json'), 'utf8'));
  let hasRewrittenSpecifier = false;
  for (const [name, specifier] of Object.entries(ui.dependencies)) {
    let lock = reviewed;
    let entry = lock.importers.ui.dependencies[name];
    if (!entry) {
      installed ??= parse(await readFile(path.join(source, 'pnpm-lock.yaml'), 'utf8'));
      lock = installed;
      entry = lock.importers.ui.dependencies[name];
      expect(entry?.specifier, `${name} is resolved by the workspace install`).toBe(specifier);
      addedDependencies.push(name);
    }
    if (entry.version.startsWith('link:')) {
      expect(entry.specifier, name).toBe(specifier);
      continue;
    }
    hasRewrittenSpecifier ||= entry.specifier !== specifier;
    expect(lock.packages, name).toHaveProperty(`${name}@${entry.version.split('(')[0]}`);
    expect(lock.snapshots, name).toHaveProperty(`${name}@${entry.version}`);
  }
  // The report proof can lag manifest-only PRs until the trusted refresh.
  // Equal UI specifiers keep their existing coverage during that window.
  // Any rewritten specifier must pass pnpm against the source workspace.
  if (hasRewrittenSpecifier) await checkFrozenWorkspace(source, root, reviewed, addedDependencies);
}

it('requires frozen workspace validation when a reviewed UI specifier is rewritten', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'eval-report-lock-override-'));
  const source = path.join(directory, 'source');
  const report = path.join(directory, 'report');
  const manifest = (override: string, runtime = '1.0.0', transitive = '6.0.3') => JSON.stringify({
    pnpm: { overrides: { 'is-number': override, 'bridge@1.0.0>runtime': runtime, 'kind-of': transitive } },
  });
  const lock = `lockfileVersion: '9.0'
settings:
  autoInstallPeers: false
  excludeLinksFromLockfile: false
overrides:
  is-number: 7.0.0
  bridge@1.0.0>runtime: 1.0.0
  kind-of: 6.0.3
importers:
  .: {}
  ui:
    dependencies:
      is-number:
        specifier: 7.0.0
        version: 7.0.0
packages:
  is-number@7.0.0: {resolution: {integrity: fixture}}
  kind-of@6.0.3: {resolution: {integrity: fixture-kind-of}}
snapshots:
  is-number@7.0.0:
    dependencies:
      kind-of: 6.0.3
  kind-of@6.0.3: {}
`;
  try {
    await mkdir(path.join(source, 'ui'), { recursive: true });
    await mkdir(report);
    await writeFile(path.join(source, '.npmrc'), 'auto-install-peers=false\n');
    await writeFile(path.join(source, 'pnpm-workspace.yaml'), 'packages: [ui]\n');
    await writeFile(path.join(source, 'ui/package.json'), JSON.stringify({ dependencies: { 'is-number': '^6.0.0' } }));
    await writeFile(path.join(source, 'package.json'), manifest('7.0.0'));
    await writeFile(path.join(report, 'pnpm-lock.yaml'), lock);
    execFileSync('git', ['init', '-q'], { cwd: source });
    execFileSync('git', ['add', '.'], { cwd: source });

    await checkReviewedUiDependencies(source, report, lock);
    await writeFile(path.join(source, 'package.json'), manifest('7.0.0', '2.0.0'));
    await checkReviewedUiDependencies(source, report, lock);
    await writeFile(path.join(source, 'package.json'), manifest('7.0.0', '2.0.0', '6.0.2'));
    await expect(checkReviewedUiDependencies(source, report, lock))
      .rejects.toThrow('ERR_PNPM_LOCKFILE_CONFIG_MISMATCH');
    await writeFile(path.join(source, 'package.json'), manifest('6.0.0', '2.0.0'));
    await expect(checkReviewedUiDependencies(source, report, lock))
      .rejects.toThrow('ERR_PNPM_LOCKFILE_CONFIG_MISMATCH');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(pendingDependabotLock).each(['valid', 'unknown-lock', 'changed-patch', 'wrong-output'])(
  'installs only the reviewed dependency correction: %s', async variant => {
    const root = await mkdtemp(path.join(tmpdir(), 'eval-report-lock-test-'));
    const here = import.meta.dirname, relative = path.join(root, 'tests/runner-e2e');
    try {
      await mkdir(relative, { recursive: true });
      for (const file of ['report-lock.json', 'report-lock.patch']) await copyFile(path.join(here, file), path.join(relative, file));
      const committed = execFileSync('git', ['show', 'HEAD:pnpm-lock.yaml'], { cwd: path.resolve(here, '../..') });
      const policy = JSON.parse(await readFile(path.join(relative, 'report-lock.json'), 'utf8'));
      const committedHash = createHash('sha256').update(committed).digest('hex');
      expect([policy.inputSha256, policy.outputSha256]).toContain(committedHash);
      const lock = path.join(root, 'pnpm-lock.yaml');
      await writeFile(lock, committed);
      if (variant === 'valid') {
        expect(await prepareReportLock(root)).toBe(committedHash === policy.outputSha256 ? 'already-reviewed' : 'reviewed-correction');
        expect(createHash('sha256').update(await readFile(lock)).digest('hex')).toBe(policy.outputSha256);
        await writeFile(lock, committed);
      }
      const needsCorrection = policy.inputSha256 !== policy.outputSha256;
      if (committedHash === policy.outputSha256 && needsCorrection) {
        execFileSync('git', ['apply', '--reverse', path.join(relative, 'report-lock.patch')], { cwd: root });
      }
      const input = await readFile(lock);
      expect(createHash('sha256').update(input).digest('hex')).toBe(policy.inputSha256);
      await writeFile(lock, variant === 'unknown-lock' ? 'unknown\n' : input);
      if (variant === 'changed-patch') await writeFile(path.join(relative, 'report-lock.patch'), 'changed');
      if (variant === 'wrong-output') { policy.outputSha256 = '0'.repeat(64); await writeFile(path.join(relative, 'report-lock.json'), JSON.stringify(policy)); }
      if (variant === 'valid') {
        expect(await prepareReportLock(root)).toBe(needsCorrection ? 'reviewed-correction' : 'already-reviewed');
        expect(createHash('sha256').update(await readFile(lock)).digest('hex')).toBe(policy.outputSha256);
        expect(await prepareReportLock(root)).toBe('already-reviewed');
        await checkReviewedUiDependencies(path.resolve(here, '../..'), root, await readFile(lock, 'utf8'));
      } else {
        await expect(prepareReportLock(root)).rejects.toThrow();
        expect(await readFile(lock)).toEqual(variant === 'unknown-lock' ? Buffer.from('unknown\n') : input);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  },
);


it.each(['input', 'output', 'unknown'])('refreshes dependency proof only from a %s committed lock', async variant => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'eval-report-lock-refresh-')));
  const relative = path.join(root, 'tests/runner-e2e');
  const original = "lockfileVersion: '9.0'\nimporters: {}\npackages:\n  old@1.0.0: {resolution: {integrity: fixture-old}}\n";
  const resolved = "lockfileVersion: '9.0'\nimporters:\n  ui: {}\npackages:\n  added@2.0.0: {resolution: {integrity: fixture-new}}\n";
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  try {
    await mkdir(relative, { recursive: true });
    await writeFile(path.join(root, 'pnpm-lock.yaml'), original);
    const initial = { inputSha256: variant === 'input' ? hash(original) : '0'.repeat(64),
      outputSha256: variant === 'output' ? hash(original) : '1'.repeat(64), patchSha256: hash('historical') };
    await writeFile(path.join(relative, 'report-lock.json'), JSON.stringify(initial));
    await writeFile(path.join(relative, 'report-lock.patch'), 'historical');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], { cwd: root });
    await writeFile(path.join(root, 'pnpm-lock.yaml'), resolved);
    if (variant === 'unknown') {
      await expect(refreshReportLock(root)).rejects.toThrow('not reviewed');
      expect(await readFile(path.join(relative, 'report-lock.patch'), 'utf8')).toBe('historical');
      expect(JSON.parse(await readFile(path.join(relative, 'report-lock.json'), 'utf8'))).toEqual(initial);
      expect(await readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8')).toBe(resolved);
      return;
    }
    if (variant === 'output') {
      const cli = path.join(relative, 'prepare-report-lock.mjs');
      await copyFile(path.join(import.meta.dirname, 'prepare-report-lock.mjs'), cli);
      expect(execFileSync(process.execPath, [cli, '--refresh'], { cwd: root, encoding: 'utf8' }).trim()).toBe('refreshed');
    } else {
      expect(await refreshReportLock(root)).toBe('refreshed');
    }
    const policy = JSON.parse(await readFile(path.join(relative, 'report-lock.json'), 'utf8'));
    const patch = await readFile(path.join(relative, 'report-lock.patch'), 'utf8');
    expect(policy).toMatchObject({ inputSha256: hash(original), outputSha256: hash(resolved), patchSha256: hash(patch) });
    await writeFile(path.join(root, 'pnpm-lock.yaml'), original);
    expect(await prepareReportLock(root)).toBe('reviewed-correction');
    expect(await readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8')).toBe(resolved);
    expect(parse(await readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8')).packages).toEqual(parse(resolved).packages);
    expect(await prepareReportLock(root)).toBe('already-reviewed');
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'refresh'], { cwd: root });
    expect(await refreshReportLock(root)).toBe('unchanged');
    expect(await readFile(path.join(relative, 'report-lock.patch'), 'utf8')).toBe(patch);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function trustedLockFixture(variant: string, callback: (root: string, relative: string, hash: (value: string) => string,
  original: string, resolved: string, initial: object) => Promise<void>) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), `eval-report-lock-${variant}-`)));
  const relative = path.join(root, 'tests/runner-e2e');
  const original = "lockfileVersion: '9.0'\nimporters: {}\npackages:\n  dependabot@2.0.0: {resolution: {integrity: fixture-bot}}\n";
  const resolved = "lockfileVersion: '9.0'\nimporters:\n  ui: {}\npackages:\n  dependabot@2.0.0: {resolution: {integrity: fixture-bot}}\n";
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const initial = { inputSha256: '0'.repeat(64), outputSha256: '1'.repeat(64), patchSha256: hash('historical') };
  try {
    await mkdir(relative, { recursive: true });
    await writeFile(path.join(root, 'pnpm-lock.yaml'), original);
    await writeFile(path.join(relative, 'report-lock.json'), JSON.stringify(initial));
    await writeFile(path.join(relative, 'report-lock.patch'), 'historical');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], { cwd: root });
    await callback(root, relative, hash, original, resolved, initial);
  } finally { await rm(root, { recursive: true, force: true }); }
}

it('admits a verified trusted lock that already resolves without a correction', async () => {
  await trustedLockFixture('trusted-resolved', async (root, relative, hash, original) => {
    expect(await refreshReportLock(root, { trustedLockSha256: hash(original) })).toBe('refreshed');
    const policy = JSON.parse(await readFile(path.join(relative, 'report-lock.json'), 'utf8'));
    expect(policy).toMatchObject({ inputSha256: hash(original), outputSha256: hash(original), patchSha256: hash('') });
    expect(await readFile(path.join(relative, 'report-lock.patch'), 'utf8')).toBe('');
    expect(await prepareReportLock(root)).toBe('already-reviewed');
    await writeFile(path.join(relative, 'report-lock.patch'), 'changed');
    await expect(prepareReportLock(root)).rejects.toThrow('patch changed');
    await writeFile(path.join(relative, 'report-lock.patch'), '');
    await writeFile(path.join(root, 'pnpm-lock.yaml'), 'unknown\n');
    await expect(prepareReportLock(root)).rejects.toThrow('Reporting lock changed');
    await writeFile(path.join(root, 'pnpm-lock.yaml'), original);
    await writeFile(path.join(relative, 'report-lock.json'), JSON.stringify({ ...policy, outputSha256: '0'.repeat(64) }));
    await expect(prepareReportLock(root)).rejects.toThrow();
  });
});

it('records the correction for a verified trusted lock that resolves differently', async () => {
  await trustedLockFixture('trusted-corrected', async (root, relative, hash, original, resolved) => {
    await writeFile(path.join(root, 'pnpm-lock.yaml'), resolved);
    const cli = path.join(relative, 'prepare-report-lock.mjs');
    await copyFile(path.join(import.meta.dirname, 'prepare-report-lock.mjs'), cli);
    expect(execFileSync(process.execPath, [cli, '--refresh', '--trusted-lock-sha256', hash(original)], { cwd: root, encoding: 'utf8' }).trim())
      .toBe('refreshed');
    const policy = JSON.parse(await readFile(path.join(relative, 'report-lock.json'), 'utf8'));
    expect(policy).toMatchObject({ inputSha256: hash(original), outputSha256: hash(resolved) });
    await writeFile(path.join(root, 'pnpm-lock.yaml'), original);
    expect(await prepareReportLock(root)).toBe('reviewed-correction');
    expect(await readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8')).toBe(resolved);
  });
});

it('refuses a trusted hash that does not name the committed lock', async () => {
  await trustedLockFixture('trusted-mismatch', async (root, relative, hash, original, resolved, initial) => {
    await expect(refreshReportLock(root, { trustedLockSha256: hash(resolved) })).rejects.toThrow('not reviewed');
    expect(JSON.parse(await readFile(path.join(relative, 'report-lock.json'), 'utf8'))).toEqual(initial);
    expect(await readFile(path.join(relative, 'report-lock.patch'), 'utf8')).toBe('historical');
    const cli = path.join(relative, 'prepare-report-lock.mjs');
    await copyFile(path.join(import.meta.dirname, 'prepare-report-lock.mjs'), cli);
    expect(() => execFileSync(process.execPath, [cli, '--refresh', '--trusted-lock-sha256', 'not-a-hash'], { cwd: root, stdio: 'pipe' }))
      .toThrow();
  });
});
