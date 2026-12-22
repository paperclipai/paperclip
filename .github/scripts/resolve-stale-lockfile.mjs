import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const STALE_LOCKFILE_ERROR_PATTERN = /\b(ERR_PNPM_OUTDATED_LOCKFILE|ERR_PNPM_LOCKFILE_CONFIG_MISMATCH)\b/;

function defaultRun(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
}

/**
 * Parses `git status --porcelain -z` output into exact repository-relative paths.
 */
export function parsePorcelainZPaths(output) {
  if (!output) return [];
  const tokens = output.split('\0');
  const paths = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '') continue;
    if (token.length < 4 || token[2] !== ' ') {
      throw new Error(`Unexpected git status --porcelain -z record: ${JSON.stringify(token)}`);
    }
    const xy = token.slice(0, 2);
    paths.push(token.slice(3));
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const origPath = tokens[i + 1];
      if (!origPath) {
        throw new Error(`Missing original path in rename/copy git status record: ${JSON.stringify(token)}`);
      }
      paths.push(origPath);
      i += 1;
    }
  }
  return paths;
}

/**
 * Resolves `pnpm-lock.yaml` in place only when an offline frozen-lockfile check
 * reports a stale lockfile or patchedDependencies config mismatch, and fails
 * closed if any unexpected file is modified or untracked afterwards.
 */
export function resolveStaleLockfile({
  cwd = process.cwd(),
  allowedPaths = ['pnpm-lock.yaml'],
  run = defaultRun,
  log = (msg) => console.log(msg),
} = {}) {
  const check = run(
    'pnpm',
    ['install', '--frozen-lockfile', '--lockfile-only', '--offline', '--ignore-scripts'],
    { cwd },
  );
  if (check.error) throw check.error;
  if (check.status === 0) {
    log('pnpm-lock.yaml matches workspace manifests.');
    return { resolved: false, reason: 'current', changedPaths: [] };
  }

  const checkOutput = `${check.stdout ?? ''}\n${check.stderr ?? ''}`;
  const match = STALE_LOCKFILE_ERROR_PATTERN.exec(checkOutput);
  if (!match) {
    throw new Error(
      `Offline frozen-lockfile check failed with non-stale error (exit ${check.status}):\n${checkOutput.trim()}`,
    );
  }

  log(`Detected ${match[1]}; resolving pnpm-lock.yaml without running lifecycle scripts.`);
  const resolve = run(
    'pnpm',
    ['install', '--resolution-only', '--ignore-scripts', '--no-frozen-lockfile'],
    { cwd },
  );
  if (resolve.error) throw resolve.error;
  if (resolve.status !== 0) {
    const resolveOutput = `${resolve.stdout ?? ''}\n${resolve.stderr ?? ''}`;
    throw new Error(`Lockfile resolution failed (exit ${resolve.status}):\n${resolveOutput.trim()}`);
  }

  const status = run('git', ['status', '--porcelain', '-z'], { cwd });
  if (status.error) throw status.error;
  if (status.status !== 0) {
    throw new Error(`git status --porcelain -z failed (exit ${status.status}): ${status.stderr ?? ''}`);
  }

  const allowed = new Set(allowedPaths);
  const changedPaths = parsePorcelainZPaths(status.stdout);
  const unexpected = changedPaths.filter((file) => !allowed.has(file));
  if (unexpected.length > 0) {
    throw new Error(`Unexpected files changed during lockfile resolution: ${unexpected.join(', ')}`);
  }

  return { resolved: true, reason: match[1], changedPaths };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  resolveStaleLockfile();
}
