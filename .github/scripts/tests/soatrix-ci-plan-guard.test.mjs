// Soatrix: guards the fork's PR CI wiring. Large PRs (upstream merges) produce a
// routing plan above Linux's 128 KB per-environment-string limit, which made every
// CI job fail to start. The `gate` job in pr-trusted.yml republishes the plan, or
// an empty plan (full suite) when it is too large.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const workflow = (name) => readFileSync(new URL(`../../workflows/${name}`, import.meta.url), "utf8");

test("PR CI runs the fork's own trusted workflow from master", () => {
  assert.match(workflow("pr.yml"), /^\s+uses: Soatrix\/paperclip\/\.github\/workflows\/pr-trusted\.yml@master$/m);
  assert.doesNotMatch(workflow("pr.yml"), /uses: paperclipai\//);
});

function gateBlock() {
  const source = workflow("pr-trusted.yml");
  const block = source.split("\n  gate:\n")[1]?.split(/\n  [a-z0-9_]+:\n/)[0];
  assert.ok(block, "pr-trusted.yml must define a gate job");
  return block;
}

test("gate re-exports every routing output", () => {
  const block = gateBlock();
  for (const name of ["runner", "full_ci", "profile_ci"]) {
    assert.match(block, new RegExp(`^ {6}${name}: \\$\\{\\{ needs\\.routing\\.outputs\\.${name} \\}\\}$`, "m"), name);
  }
  assert.match(block, /^ {6}plan: \$\{\{ steps\.plan\.outputs\.plan \}\}$/m);
});

function runGuard(planJson) {
  const block = gateBlock();
  const limit = block.match(/PLAN_LIMIT_BYTES: '(\d+)'/)?.[1];
  assert.ok(limit, "gate must declare PLAN_LIMIT_BYTES");
  const lines = block.split("\n");
  const start = lines.findIndex((line) => line === "        run: |");
  assert.ok(start >= 0, "gate must have a run script");
  const script = lines.slice(start + 1).filter((line) => line.startsWith("          ") || line === "")
    .map((line) => line.slice(10)).join("\n")
    .replace("${{ needs.routing.outputs.plan }}", () => planJson);
  const dir = mkdtempSync(path.join(tmpdir(), "ci-plan-guard-"));
  try {
    const output = path.join(dir, "output");
    writeFileSync(output, "");
    writeFileSync(path.join(dir, "guard.sh"), script);
    execFileSync("bash", [path.join(dir, "guard.sh")], {
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, PLAN_LIMIT_BYTES: limit },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { limit: Number(limit), output: readFileSync(output, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("gate passes a normal plan through unchanged", () => {
  const plan = JSON.stringify({ version: 1, mode: "enabled", forceReason: null, changed: ["a b.ts", "it's.md", "$(x)`y`"], jobs: {} });
  assert.equal(runGuard(plan).output, `plan=${plan}\n`);
});

test("gate publishes an empty plan when it is too large for an environment variable", () => {
  const changed = Array.from({ length: 6000 }, (_, i) => `packages/example/src/file-${i}.test.ts`);
  const plan = JSON.stringify({ version: 1, mode: "enabled", forceReason: "Global CI input changed", changed, jobs: {} });
  const { limit, output } = runGuard(plan);
  assert.ok(Buffer.byteLength(plan) > 131072 && limit < 131072);
  assert.equal(output, "plan=\n");
});

test("gate publishes an empty plan when routing produced none", () => {
  assert.equal(runGuard("").output, "plan=\n");
});
