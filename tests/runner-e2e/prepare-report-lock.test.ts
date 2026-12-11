import { mkdtemp, mkdir, readFile, writeFile, copyFile, realpath, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { prepareReportLock, refreshReportLock } from './prepare-report-lock.mjs';

const pendingDependabotLock = process.env.PAPERCLIP_CI_PR_AUTHOR === 'dependabot[bot]';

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
      if (committedHash === policy.outputSha256) {
        execFileSync('git', ['apply', '--reverse', path.join(relative, 'report-lock.patch')], { cwd: root });
      }
      const input = await readFile(lock);
      expect(createHash('sha256').update(input).digest('hex')).toBe(policy.inputSha256);
      await writeFile(lock, variant === 'unknown-lock' ? 'unknown\n' : input);
      if (variant === 'changed-patch') await writeFile(path.join(relative, 'report-lock.patch'), 'changed');
      if (variant === 'wrong-output') { policy.outputSha256 = '0'.repeat(64); await writeFile(path.join(relative, 'report-lock.json'), JSON.stringify(policy)); }
      if (variant === 'valid') {
        expect(await prepareReportLock(root)).toBe('reviewed-correction');
        expect(createHash('sha256').update(await readFile(lock)).digest('hex')).toBe(policy.outputSha256);
        expect(await prepareReportLock(root)).toBe('already-reviewed');
        const reviewed = parse(await readFile(lock, 'utf8'));
        const ui = JSON.parse(await readFile(path.resolve(here, '../../ui/package.json'), 'utf8'));
        const registryDependencies: Record<string, unknown> = { ...ui.dependencies };
        const lockedRegistryDependencies = { ...reviewed.importers.ui.dependencies };
        for (const [name, specifier] of Object.entries(ui.dependencies)) {
          const entry = reviewed.importers.ui.dependencies[name];
          if (entry.version.startsWith('link:')) {
            expect(entry.specifier).toBe(specifier);
            delete registryDependencies[name];
            delete lockedRegistryDependencies[name];
            continue;
          }
          expect(reviewed.packages, name).toHaveProperty(`${name}@${entry.version.split('(')[0]}`);
          expect(reviewed.snapshots, name).toHaveProperty(`${name}@${entry.version}`);
        }
        // Validate registry specifiers with pnpm's override handling. Workspace links
        // were checked above, so this fixture needs only the UI's registry importer.
        const { packageManager } = JSON.parse(await readFile(path.resolve(here, '../../package.json'), 'utf8'));
        const { lockfileVersion, settings, overrides, packages, snapshots } = reviewed;
        await writeFile(path.join(root, 'package.json'), JSON.stringify({
          packageManager, dependencies: registryDependencies, pnpm: { overrides },
        }));
        await writeFile(lock, stringify({
          lockfileVersion, settings, overrides, importers: { '.': { dependencies: lockedRegistryDependencies } },
          packages, snapshots,
        }));
        execFileSync('pnpm', [
          'install', '--lockfile-only', '--frozen-lockfile', '--offline', '--ignore-scripts',
          `--config.auto-install-peers=${settings.autoInstallPeers}`,
          `--config.exclude-links-from-lockfile=${settings.excludeLinksFromLockfile}`,
        ], { cwd: root, timeout: 10_000 });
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
