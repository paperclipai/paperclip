import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { workflowJobBlocks } from '../../../scripts/application-node-policy.mjs';

// Soatrix: production runs linux/amd64 on EasyPanel/Docker, and upstream-only
// automation (merge queue, bots, hosted publishing) is retired to
// .github/retired-workflows/. An upstream merge re-adds a retired workflow
// when it resolves a modify/delete conflict by keeping upstream's file. These
// checks fail the `ci / policy` job when that happens.
// See .github/retired-workflows/README.md and doc/SOATRIX-FORK-INVENTORY.md.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const activeDir = path.join(repoRoot, '.github', 'workflows');
const retiredDir = path.join(repoRoot, '.github', 'retired-workflows');
const isWorkflow = (name) => /\.ya?ml$/.test(name);
const active = readdirSync(activeDir).filter(isWorkflow);
const upstreamOnly = /github\.repository == 'paperclipai\/paperclip'/;

test('no retired workflow is active again', () => {
  const retired = readdirSync(retiredDir).filter(isWorkflow);
  assert.ok(retired.length > 0, 'retired-workflows must hold the retired snapshots');
  const back = retired.filter((name) => existsSync(path.join(activeDir, name)));
  assert.deepEqual(
    back,
    [],
    `retired workflows reappeared in .github/workflows: ${back.join(', ')}. ` +
      'Apply upstream edits to the copy in .github/retired-workflows/ and delete the active file.',
  );
});

test('active workflows run only on Linux x64 in this fork', () => {
  const offending = [];
  for (const name of active) {
    const source = readFileSync(path.join(activeDir, name), 'utf8');
    for (const [job, body] of workflowJobBlocks(source)) {
      // Jobs gated to the upstream repository never run here.
      const jobIf = /^    if: (.+)$/m.exec(body)?.[1] ?? '';
      if (upstreamOnly.test(jobIf) && !/\|\|/.test(jobIf)) continue;
      for (const match of body.matchAll(/^\s*(?:-\s*)?(?:runs-on|runner|host):\s*["']?([\w.-]+)/gm)) {
        if (/^(macos|windows)-|-arm$/.test(match[1])) offending.push(`${name} ${job}: ${match[1]}`);
      }
    }
  }
  assert.deepEqual(
    offending,
    [],
    'macOS, Windows and arm64 runners are retired in this fork (production is linux/amd64). ' +
      'Move the workflow to .github/retired-workflows/ or drop the leg.',
  );
});
