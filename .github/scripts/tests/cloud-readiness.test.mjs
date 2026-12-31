import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { imageMetadata } from "../../../scripts/docker-image-metadata.mjs";

const workflow = readFileSync(new URL("../../workflows/cloud-readiness.yml", import.meta.url), "utf8");

test("retirement preserves exact-source verification without issuing legacy deployment readiness", () => {
  assert.match(workflow, /push:\s*\n\s*branches: \[master\]/);
  assert.match(workflow, /uses: \.\/\.github\/workflows\/release-verify.yml\s+with:\s+ref: \$\{\{ github.sha \}\}/);
  const proof = workflow.split("  source_verified:")[1];
  assert.ok(proof);
  assert.match(proof, /name: Cloud source verified v1/);
  assert.match(proof, /needs: \[admission, verify\]/);
  assert.match(proof, /github\.repository == 'paperclipai\/paperclip'/);
  assert.match(proof, /github\.repository_id == '1170821064'/);
  assert.match(proof, /github\.ref == 'refs\/heads\/master'/);
  assert.match(proof, /needs\.verify\.result == 'success' \|\|\s*\(needs\.verify\.result == 'skipped' &&\s*github\.event_name == 'push' &&\s*needs\.admission\.outputs\.merge_group_verified == 'true'\)/);
  assert.match(proof, /run: node scripts\/cloud-merge-group-receipt\.mjs --require/);
  assert.doesNotMatch(proof, /^\s*(?:if:.*always\(|continue-on-error:)/m);
  assert.doesNotMatch(workflow, /Cloud deployable v1|docker-cloud.yml|cloud-readiness.mjs|^  (image|artifacts|ready):/m);
  assert.doesNotMatch(workflow, /packages: write|secrets: inherit|id-token: write|actions: write|checks: write|uses: .*@v\d\b/);
  assert.equal(existsSync(new URL("../../workflows/docker-cloud.yml", import.meta.url)), false);
});

// Owner decision (2026-11-12): the Runner chaos evals run on every admitted
// master commit and report, but are not a prerequisite of the source proof
// that image publication and Cloud discovery wait for.
test("Runner chaos evals still run but stay out of the publication gate", async () => {
  const { runnerChaosEvalsJob } = await import("../../../scripts/cloud-source-verification.mjs");
  const jobs = Object.fromEntries([...workflow.split(/^jobs:\n/m)[1].matchAll(/^  ([a-z_]+):\n([\s\S]*?)(?=^  [a-z_]+:\n|(?![\s\S]))/gm)]
    .map(([, name, body]) => [name, body]));
  assert.deepEqual(Object.keys(jobs), ["admission", "verify", "runner_chaos_evals", "source_verified"]);

  const chaos = jobs.runner_chaos_evals;
  assert.match(chaos, new RegExp(`^    name: ${runnerChaosEvalsJob.replace(/[()]/g, "\\$&")}$`, "m"));
  assert.match(chaos, /^    needs: admission$/m);
  assert.match(chaos, /needs\.admission\.outputs\.admitted == 'true'/);
  assert.match(chaos, /uses: \.\/\.github\/workflows\/runner-chaos-evals.yml\s+with:\s+ref: \$\{\{ github.sha \}\}/);
  assert.doesNotMatch(chaos, /continue-on-error/);

  // The proof needs admission + verify only; re-adding chaos must fail here.
  assert.deepEqual(jobs.source_verified.match(/^    needs: (.+)$/m)?.[1], "[admission, verify]");
  assert.match(jobs.verify, /runner_chaos_evals: false/);
  assert.match(jobs.verify, /needs\.admission\.outputs\.merge_group_verified != 'true'/);

  // Release callers keep the evals as a gate through the default.
  const releaseVerify = readFileSync(new URL("../../workflows/release-verify.yml", import.meta.url), "utf8");
  assert.match(releaseVerify, /runner_chaos_evals:\n\s+description: [^\n]+\n\s+required: false\n\s+default: true\n\s+type: boolean/);
  assert.match(releaseVerify, /^  runner_chaos_evals:\n(?:    #[^\n]*\n)*    if: \$\{\{ !inputs.runner_binaries_only && inputs.runner_chaos_evals \}\}$/m);
  for (const file of ["release.yml", "release-smoke.yml"]) {
    const caller = readFileSync(new URL(`../../workflows/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(caller, /runner_chaos_evals:\s*false/, file);
    assert.doesNotMatch(caller, /incremental_from_verified_parent:\s*true/, file);
  }
});

test("Cloud readiness wires verified-parent incremental scope only on master pushes and release-verify fails closed otherwise", async () => {
  const { runInNewContext } = await import("node:vm");
  const { encodeIncrementalSkipTokens } = await import("../../../scripts/cloud-merge-group-receipt.mjs");
  const jobs = Object.fromEntries([...workflow.split(/^jobs:\n/m)[1].matchAll(/^  ([a-z_]+):\n([\s\S]*?)(?=^  [a-z_]+:\n|(?![\s\S]))/gm)]
    .map(([, name, body]) => [name, body]));

  assert.match(jobs.admission, /incremental_active: \$\{\{ steps\.merge_group\.outputs\.incremental_active \}\}/);
  assert.match(jobs.admission, /incremental_plan: \$\{\{ steps\.merge_group\.outputs\.incremental_plan \}\}/);
  assert.match(jobs.admission, /incremental_skip_tokens: \$\{\{ steps\.merge_group\.outputs\.incremental_skip_tokens \}\}/);
  assert.match(jobs.admission, /GITHUB_REPO_READ_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(jobs.source_verified, /GITHUB_REPO_READ_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(jobs.verify, /incremental_from_verified_parent: \$\{\{ github\.event_name == 'push' && needs\.admission\.outputs\.incremental_active == 'true' \}\}/);
  assert.match(jobs.verify, /incremental_plan: \$\{\{ github\.event_name == 'push' && needs\.admission\.outputs\.incremental_active == 'true' && needs\.admission\.outputs\.incremental_plan \|\| '' \}\}/);
  assert.match(jobs.verify, /incremental_skip_tokens: \$\{\{ github\.event_name == 'push' && needs\.admission\.outputs\.incremental_active == 'true' && needs\.admission\.outputs\.incremental_skip_tokens \|\| '' \}\}/);

  const releaseVerify = readFileSync(new URL("../../workflows/release-verify.yml", import.meta.url), "utf8");
  assert.match(releaseVerify, /incremental_from_verified_parent:\n\s+description: [^\n]+\n\s+required: false\n\s+default: false\n\s+type: boolean/);
  assert.match(releaseVerify, /incremental_plan:\n\s+description: [^\n]+\n\s+required: false\n\s+default: ""\n\s+type: string/);
  assert.match(releaseVerify, /incremental_skip_tokens:\n\s+description: [^\n]+\n\s+required: false\n\s+default: ""\n\s+type: string/);
  assert.match(releaseVerify, /run: node scripts\/cloud-merge-group-receipt\.mjs --verify-incremental-inputs/);

  const sha = "a".repeat(40);
  const planObj = {
    version: 1,
    baseSha: "b".repeat(40),
    baseRunId: 8100,
    headSha: sha,
    changedCount: 1,
    typecheck: true,
    general_tests: true,
    general_groups: "|general-workspaces-a|",
    serialized_tests: false,
    runner_workflow_evals: false,
    verify_paperclip_runner: false,
    runner_rust: false,
    runner_package: false,
    build: true,
  };
  const planJson = JSON.stringify(planObj);
  const skipTokens = encodeIncrementalSkipTokens(planObj, sha);
  assert.ok(skipTokens.startsWith(`|v1|head:${sha}|`));

  const ghExprHelpers = {
    contains: (search, item) => String(search ?? "").includes(String(item)),
    format: (tpl, ...args) => String(tpl).replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? "")),
  };

  for (const [jobName, expectedWhenIncremental] of [
    ["typecheck", true],
    ["general_tests", true],
    ["serialized_tests", false],
    ["runner_workflow_evals", false],
    ["verify_paperclip_runner", false],
    ["build", true],
  ]) {
    const jobBody = releaseVerify.match(new RegExp(`^  ${jobName}:\\n([\\s\\S]*?)(?=^  [a-z_]+:\\n|(?![\\s\\S]))`, "m"))?.[1];
    assert.ok(jobBody, `missing ${jobName} in release-verify.yml`);
    const expr = jobBody.match(/^    if: \$\{\{ (.+) \}\}$/m)?.[1];
    assert.ok(expr, `missing single-line if expression on ${jobName}`);
    assert.doesNotMatch(expr, /\bfromJSON\s*\(|==\s*false\b|false\s*==/, `${jobName} must not use fromJSON or null==false coercion`);

    const evalIf = (githubOverrides = {}, inputOverrides = {}) => runInNewContext(expr, {
      ...ghExprHelpers,
      github: {
        repository: "paperclipai/paperclip",
        repository_id: "1170821064",
        event_name: "push",
        ref: "refs/heads/master",
        sha,
        ...githubOverrides,
      },
      inputs: {
        ref: sha,
        runner_binaries_only: false,
        incremental_from_verified_parent: true,
        incremental_plan: planJson,
        incremental_skip_tokens: skipTokens,
        ...inputOverrides,
      },
    });

    assert.equal(evalIf(), expectedWhenIncremental, `${jobName} canonical incremental push`);
    assert.equal(evalIf({}, { incremental_from_verified_parent: false, incremental_plan: "", incremental_skip_tokens: "" }), true, `${jobName} release.yml default`);
    assert.equal(evalIf({}, { incremental_skip_tokens: "" }), true, `${jobName} empty skip tokens fail closed to full run`);
    assert.equal(evalIf({}, { incremental_skip_tokens: "{malformed-json" }), true, `${jobName} malformed string fails closed without throwing`);
    assert.equal(evalIf({}, { incremental_skip_tokens: encodeIncrementalSkipTokens({ ...planObj, serialized_tests: null }, sha) }), true, `${jobName} null field fails closed to full run`);
    assert.equal(evalIf({ event_name: "workflow_dispatch" }), true, `${jobName} manual dispatch runs full suite`);
    assert.equal(evalIf({ repository: "fork/paperclip" }), true, `${jobName} fork runs full suite`);
    assert.equal(evalIf({ repository_id: "999" }), true, `${jobName} wrong repo id runs full suite`);
    assert.equal(evalIf({ ref: "refs/tags/v2026.1222.0" }), true, `${jobName} tag release runs full suite`);
    assert.equal(evalIf({}, { ref: "c".repeat(40) }), true, `${jobName} non-HEAD ref runs full suite`);
    assert.equal(evalIf({}, { incremental_skip_tokens: encodeIncrementalSkipTokens({ ...planObj, headSha: "c".repeat(40) }, "c".repeat(40)) }), true, `${jobName} mismatched plan headSha fails closed`);
    assert.equal(evalIf({}, { runner_binaries_only: true }), false, `${jobName} runner_binaries_only skips`);
  }

  // Cone-mode sparse-checkout in admission must accept only directory paths so git
  // sparse-checkout set succeeds and still materializes root files (e.g. turbo.json).
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const sparseMatch = jobs.admission.match(/sparse-checkout: \|\n((?: {12}[^\n]+\n)+)/);
  assert.ok(sparseMatch, "admission checkout must configure sparse-checkout");
  const sparsePaths = sparseMatch[1].trim().split("\n").map(line => line.trim());
  assert.deepEqual(sparsePaths, ["scripts", ".github"]);
  const tempRepo = mkdtempSync(join(tmpdir(), "cloud-readiness-sparse-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: tempRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tempRepo });
    execFileSync("git", ["config", "user.email", "test@paperclip.local"], { cwd: tempRepo });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: tempRepo });
    mkdirSync(join(tempRepo, "scripts"), { recursive: true });
    mkdirSync(join(tempRepo, ".github"), { recursive: true });
    mkdirSync(join(tempRepo, "ui"), { recursive: true });
    writeFileSync(join(tempRepo, "turbo.json"), "{}\n");
    writeFileSync(join(tempRepo, "scripts/a.mjs"), "\n");
    writeFileSync(join(tempRepo, ".github/a.yml"), "\n");
    writeFileSync(join(tempRepo, "ui/App.tsx"), "\n");
    execFileSync("git", ["add", "."], { cwd: tempRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: tempRepo });
    execFileSync("git", ["sparse-checkout", "init", "--cone"], { cwd: tempRepo });
    execFileSync("git", ["sparse-checkout", "set", ...sparsePaths], { cwd: tempRepo });
    assert.equal(existsSync(join(tempRepo, "turbo.json")), true, "cone mode must keep root turbo.json");
    assert.equal(existsSync(join(tempRepo, "scripts/a.mjs")), true);
    assert.equal(existsSync(join(tempRepo, ".github/a.yml")), true);
    assert.equal(existsSync(join(tempRepo, "ui/App.tsx")), false);
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }
});

test("standard image provenance and independent exact-source migrators remain available", () => {
  const docker = readFileSync(new URL("../../workflows/docker.yml", import.meta.url), "utf8");
  assert.match(docker, /target: production/);
  assert.equal(docker.match(/run: node scripts\/docker-image-metadata.mjs/g)?.length, 2);
  const sha = "a".repeat(40);
  const metadata = imageMetadata({ repository: "paperclipai/paperclip", sha, ref: "refs/heads/master", event: "push",
    lastMigration: "0000_fixture.sql", migrationCount: "1", created: "2000-01-01T00:00:00.000Z" });
  assert.ok(metadata.tags.includes(`ghcr.io/paperclipai/paperclip:sha-${sha}`));
  assert.match(docker, /run: node scripts\/standard-image-contract.mjs --resolve "\$GITHUB_SHA"/);
  assert.match(docker, /subject-digest: \$\{\{ steps.standard.outputs.digest \}\}/);
  const migrator = readFileSync(new URL("../../workflows/cloud-migrator-artifacts.yml", import.meta.url), "utf8");
  assert.match(migrator, /push:\s*\n\s*branches: \[master\]/);
  assert.match(migrator, /uses: actions\/attest@/);
  assert.doesNotMatch(docker, /build-and-push-cloud|docker-cloud.yml|canary-cloud/);
});
