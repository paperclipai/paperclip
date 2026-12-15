import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyReportProof, verifySdkPins } from '../check-refresh-report-proof.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const base = Buffer.from('base\n');
const head = Buffer.from('head\n');
const patch = Buffer.from('diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n--- a/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n@@ -1 +1 @@\n-base\n+head\n');
const proof = (input, output, correction) => Buffer.from(JSON.stringify({ inputSha256: hash(input), outputSha256: hash(output), patchSha256: hash(correction) }));
const prior = proof(base, base, Buffer.alloc(0));
const input = () => ({ baseLock: base, headLock: head, baseProof: prior, headProof: proof(base, head, patch),
  basePatch: Buffer.alloc(0), headPatch: patch });

test('a regenerated proof must reproduce the exact age-checked head from protected base bytes', () => {
  assert.equal(verifyReportProof(input()), 'verified-refresh-proof');
});

test('an already-reviewed correction can remain unchanged after its output reached master', () => {
  const existing = proof(base, head, patch);
  assert.equal(verifyReportProof({ ...input(), baseLock: head, baseProof: existing, headProof: existing, basePatch: patch }), 'trusted-existing-proof');
});

test('renewing a trusted merged lock with no correction is accepted', () => {
  const empty = Buffer.alloc(0);
  assert.equal(verifyReportProof({ ...input(), baseLock: head, headPatch: empty, headProof: proof(head, head, empty) }), 'verified-refresh-proof');
});

test('a self-consistent forged proof cannot install bytes outside the exact head lockfile', () => {
  const attacker = Buffer.from('malicious dependency\n');
  const attackPatch = Buffer.from(patch.toString().replace('+head', '+malicious dependency'));
  assert.throws(() => verifyReportProof({ ...input(), headLock: base, headPatch: attackPatch,
    headProof: proof(base, attacker, attackPatch) }), /output does not match/);
});

test('a claimed head hash cannot conceal a different patch result', () => {
  const attackPatch = Buffer.from(patch.toString().replace('+head', '+malicious dependency'));
  assert.throws(() => verifyReportProof({ ...input(), headPatch: attackPatch,
    headProof: proof(base, head, attackPatch) }), /does not reproduce/);
});

test('another input baseline, unknown unchanged head, and invalid hashes fail closed', () => {
  assert.throws(() => verifyReportProof({ ...input(), headProof: proof(head, head, patch) }), /input does not match/);
  assert.throws(() => verifyReportProof({ ...input(), headProof: prior, headPatch: Buffer.alloc(0) }), /does not cover/);
  assert.throws(() => verifyReportProof({ ...input(), headProof: Buffer.from('{}') }), /Invalid reporting proof hash/);
});

test('a patch that changes another file is rejected before application', () => {
  const extra = Buffer.from(`${patch}diff --git a/other.txt b/other.txt\nnew file mode 100644\n--- /dev/null\n+++ b/other.txt\n@@ -0,0 +1 @@\n+unsafe\n`);
  assert.throws(() => verifyReportProof({ ...input(), headPatch: extra, headProof: proof(base, head, extra) }), /change only the lockfile/);
});

test('required CI executes the protected reporting-proof checker and requires its verdict', () => {
  const workflow = readFileSync(new URL('../../workflows/pr-trusted.yml', import.meta.url), 'utf8');
  const step = workflow.split('      - name: Verify refresh reporting-lock proof\n')[1]?.split('      - name:')[0];
  assert.ok(step);
  assert.match(step, /if: steps\.lockfile_writer\.outputs\.writer == 'refresh-bot'/);
  assert.match(step, /git show "\$trusted_base:\.github\/scripts\/check-refresh-report-proof\.mjs"/);
  assert.match(step, /--base "\$trusted_base" --head "\$HEAD_SHA"/);
  assert.match(step, /git show "\$trusted_base:tests\/runner-e2e\/source-sdk-public-inputs\.mjs"/);
  assert.match(step, /--sdk-checker "\$sdk_checker"/);
  assert.match(step, /grep -qx 'verified=true'/);
});

test('SDK refreshes retain protected runtime identities and use exact head source and lock pins', () => {
  const expectedInputs = { 'pnpm-lock.yaml': 'a'.repeat(40) };
  const baseRegistry = Buffer.from(JSON.stringify({ compiler: 'reviewed', inputs: {}, lockSha256: hash(base) }));
  const registry = { compiler: 'reviewed', inputs: expectedInputs, lockSha256: hash(head) };
  const check = (changed = {}) => verifySdkPins({ baseRegistry, headRegistry: Buffer.from(JSON.stringify({ ...registry, ...changed })), expectedInputs, lockSha256: hash(head) });
  assert.equal(check(), 'verified-sdk-pins');
  assert.throws(() => check({ compiler: 'unreviewed' }), /SDK refresh pins/);
  assert.throws(() => check({ inputs: { 'pnpm-lock.yaml': 'b'.repeat(40) } }), /SDK refresh pins/);
  assert.throws(() => check({ lockSha256: hash(base) }), /SDK refresh pins/);
});
