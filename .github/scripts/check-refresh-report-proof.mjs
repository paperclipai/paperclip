import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function applyCorrection(baseLock, patch) {
  const root = mkdtempSync(path.join(tmpdir(), 'refresh-proof-'));
  try {
    const file = path.join(root, 'pnpm-lock.yaml');
    writeFileSync(file, baseLock);
    const changed = execFileSync('git', ['apply', '--numstat', '-'], { cwd: root, input: patch, encoding: 'utf8' });
    if (!/^\d+\s+\d+\s+pnpm-lock\.yaml\n$/.test(changed)) throw new Error('Reporting correction must change only the lockfile');
    execFileSync('git', ['apply', '-'], { cwd: root, input: patch });
    if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error('Reporting correction must retain a regular lockfile');
    return readFileSync(file);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function verifyReportProof({ baseLock, headLock, baseProof, headProof, basePatch, headPatch, apply = applyCorrection }) {
  const policy = JSON.parse(headProof);
  for (const key of ['inputSha256', 'outputSha256', 'patchSha256']) {
    if (!/^[a-f0-9]{64}$/.test(policy[key])) throw new Error('Invalid reporting proof hash');
  }
  if (policy.patchSha256 !== sha256(headPatch)) throw new Error('Reporting proof does not match its patch');
  const headHash = sha256(headLock);
  if (headProof.equals(baseProof) && headPatch.equals(basePatch)) {
    if (![policy.inputSha256, policy.outputSha256].includes(headHash)) throw new Error('Unchanged reporting proof does not cover the head lockfile');
    return 'trusted-existing-proof';
  }
  if (policy.inputSha256 !== sha256(baseLock)) throw new Error('Reporting proof input does not match the protected base lockfile');
  if (policy.outputSha256 !== headHash) throw new Error('Reporting proof output does not match the exact head lockfile');
  const corrected = headPatch.length ? apply(baseLock, headPatch) : baseLock;
  if (!corrected.equals(headLock)) throw new Error('Reporting correction does not reproduce the exact head lockfile');
  return 'verified-refresh-proof';
}

export function verifySdkPins({ baseRegistry, headRegistry, expectedInputs, lockSha256 }) {
  const baseRuntime = { ...JSON.parse(baseRegistry) };
  delete baseRuntime.inputs;
  delete baseRuntime.lockSha256;
  const { inputs, lockSha256: headLock, ...runtime } = JSON.parse(headRegistry);
  try {
    assert.deepEqual(runtime, baseRuntime);
    assert.deepEqual(inputs, expectedInputs);
    assert.equal(headLock, lockSha256);
  } catch {
    throw new Error('SDK refresh pins do not match protected runtime identities and exact head inputs');
  }
  return 'verified-sdk-pins';
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { base: { type: 'string' }, head: { type: 'string' }, 'sdk-checker': { type: 'string' } } });
  if (![values.base, values.head].every((ref) => /^[a-f0-9]{40}$/.test(ref))) throw new Error('Invalid reporting proof revision');
  const blob = (ref, file) => execFileSync('git', ['show', `${ref}:${file}`]);
  const result = verifyReportProof({
    baseLock: blob(values.base, 'pnpm-lock.yaml'), headLock: blob(values.head, 'pnpm-lock.yaml'),
    baseProof: blob(values.base, 'tests/runner-e2e/report-lock.json'), headProof: blob(values.head, 'tests/runner-e2e/report-lock.json'),
    basePatch: blob(values.base, 'tests/runner-e2e/report-lock.patch'), headPatch: blob(values.head, 'tests/runner-e2e/report-lock.patch'),
  });
  if (!values['sdk-checker']) throw new Error('A protected SDK input checker is required');
  const { isSdkPublicInput } = await import(pathToFileURL(path.resolve(values['sdk-checker'])).href);
  const entries = execFileSync('git', ['ls-tree', '-rz', values.head], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  const expectedInputs = {};
  for (const entry of entries) {
    const tab = entry.indexOf('\t');
    const file = entry.slice(tab + 1);
    if (!isSdkPublicInput(file)) continue;
    const metadata = /^(100644|100755) blob ([a-f0-9]{40})$/.exec(entry.slice(0, tab));
    if (!metadata || !/^[A-Za-z0-9._/-]+$/.test(file)) throw new Error('Invalid SDK source input');
    expectedInputs[file] = metadata[2];
  }
  const registry = 'tests/runner-e2e/source-sdk-public-inputs.json';
  verifySdkPins({ baseRegistry: blob(values.base, registry), headRegistry: blob(values.head, registry), expectedInputs,
    lockSha256: JSON.parse(blob(values.head, 'tests/runner-e2e/report-lock.json')).outputSha256 });
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'verified=true\n');
  console.log(result);
}
