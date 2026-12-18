import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Soatrix: an upstream integration once deleted a fork test to get CI green and
// silently dropped the behavior it protected. These checks fail when a guarded
// test file or a guarded fork test disappears. See doc/SOATRIX-FORK-INVENTORY.md.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const inventoryPath = path.join(repoRoot, 'doc', 'SOATRIX-FORK-INVENTORY.md');

export function fencedBlockAfter(markdown, heading) {
  const start = markdown.indexOf(`\n${heading}\n`);
  assert.notEqual(start, -1, `inventory must have a "${heading}" section`);
  const open = markdown.indexOf('```text\n', start);
  assert.notEqual(open, -1, `"${heading}" must contain a text block`);
  const close = markdown.indexOf('\n```', open + 8);
  assert.notEqual(close, -1, `"${heading}" text block must be closed`);
  return markdown
    .slice(open + 8, close)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export function parseGuardedTests(lines) {
  return lines.map((line) => {
    const separator = line.indexOf(' :: ');
    assert.notEqual(separator, -1, `guarded test line must be "path :: name": ${line}`);
    return { file: line.slice(0, separator), name: line.slice(separator + 4) };
  });
}

const inventory = readFileSync(inventoryPath, 'utf8');

test('every guarded fork test file exists and still declares tests', () => {
  const files = fencedBlockAfter(inventory, '## Guarded test files');
  assert.ok(files.length > 0);
  const missing = [];
  for (const file of files) {
    const absolute = path.join(repoRoot, file);
    if (!existsSync(absolute)) {
      missing.push(`${file} (deleted)`);
      continue;
    }
    const source = readFileSync(absolute, 'utf8');
    const declaresTests = file.endsWith('.rs')
      ? /#\[test\]|#\[tokio::test/.test(source)
      : /\b(?:it|test|describe)(?:\.\w+(?:\([^)]*\))?)*\s*\(/.test(source);
    if (!declaresTests) missing.push(`${file} (no tests)`);
  }
  assert.deepEqual(missing, [], 'guarded Soatrix test files were removed or emptied; restore them or retire them in doc/SOATRIX-FORK-INVENTORY.md');
});

test('every guarded fork test is still present by name', () => {
  const guarded = parseGuardedTests(fencedBlockAfter(inventory, '## Guarded fork tests'));
  assert.ok(guarded.length > 0);
  const missing = guarded
    .filter(({ file, name }) => {
      const absolute = path.join(repoRoot, file);
      return !existsSync(absolute) || !readFileSync(absolute, 'utf8').includes(name);
    })
    .map(({ file, name }) => `${file} :: ${name}`);
  assert.deepEqual(missing, [], 'guarded Soatrix tests were removed; restore them or retire them in doc/SOATRIX-FORK-INVENTORY.md');
});

test('the guard reports a deleted test by name', () => {
  const lines = ['server/src/example.test.ts :: keeps the fork behavior'];
  const [entry] = parseGuardedTests(lines);
  assert.deepEqual(entry, { file: 'server/src/example.test.ts', name: 'keeps the fork behavior' });
  assert.throws(() => parseGuardedTests(['no separator here']), /path :: name/);
});
