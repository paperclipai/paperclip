import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { reuseCanaryImage } from "./reuse-canary-image.mjs";

const sha = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
const verifiedSource = async source => ({ sha: source, runId: 1, attempt: 1, jobId: 2 });

test("reuses only an exact-source, source-verified, master-signed multi-platform image by digest", async () => {
  const calls = [];
  const reused = await reuseCanaryImage(sha, {
    resolve: async source => { assert.equal(source, sha); return digest; },
    verifySource: async source => { assert.equal(source, sha); return verifiedSource(source); },
    run: async (...args) => calls.push(args),
  });
  assert.equal(reused, true);
  assert.deepEqual(calls, [
    ["gh", ["attestation", "verify", `oci://ghcr.io/paperclipai/paperclip@${digest}`,
      "--repo", "paperclipai/paperclip", "--bundle-from-oci",
      "--signer-workflow", "paperclipai/paperclip/.github/workflows/docker.yml",
      "--source-ref", "refs/heads/master", "--source-digest", sha,
      "--signer-digest", sha, "--deny-self-hosted-runners"]],
    ["docker", ["buildx", "imagetools", "create", "-t",
      "ghcr.io/paperclipai/paperclip:sha-aaaaaaa", `ghcr.io/paperclipai/paperclip@${digest}`]],
  ]);
});

test("a missing master image enables the fallback without checking source proof or retagging", async () => {
  assert.equal(await reuseCanaryImage(sha, {
    resolve: async () => null,
    verifySource: () => assert.fail("A missing image does not reuse an early master publish"),
    run: () => assert.fail("A missing image must not be promoted"),
  }), false);
});

test("rejects an attested early-published master sha-<sha> image whose Cloud source verification is pending or failed", async () => {
  await assert.rejects(reuseCanaryImage(sha, {
    resolve: async () => digest,
    verifySource: async () => undefined,
    run: () => assert.fail("An unverified sha-<sha> image must never be promoted"),
  }), /Cloud source verification has not passed/);

  await assert.rejects(reuseCanaryImage(sha, {
    resolve: async () => digest,
    verifySource: async () => { throw new Error("Cloud source verification failed: General tests (failure)."); },
    run: () => assert.fail("A failed-verification sha-<sha> image must never be promoted"),
  }), /Cloud source verification failed/);
});

test("registry and provenance failures stop promotion rather than bypass verification", async () => {
  await assert.rejects(reuseCanaryImage(sha, {
    resolve: async () => { throw new Error("HTTP 403"); },
    verifySource: verifiedSource,
    run: () => assert.fail("A registry failure must not be promoted"),
  }), /HTTP 403/);
  let commands = 0;
  await assert.rejects(reuseCanaryImage(sha, {
    resolve: async () => digest,
    verifySource: verifiedSource,
    run: command => {
      assert.equal(command, "gh");
      commands++;
      throw new Error("Untrusted source or signature");
    },
  }), /Untrusted source/);
  assert.equal(commands, 1);
});

test("invalid source refs and digests cannot reach external commands", async () => {
  for (const invalid of ["master", "a".repeat(7), "a".repeat(40) + "\n"]) {
    await assert.rejects(reuseCanaryImage(invalid, {
      resolve: () => assert.fail("Invalid source accepted"),
    }));
  }
  await assert.rejects(reuseCanaryImage(sha, {
    resolve: async () => "mutable:tag",
    verifySource: () => assert.fail("Invalid digest accepted"),
    run: () => assert.fail("Invalid digest accepted"),
  }));
});

test("canary reuse gates both native builds, carries actions:read for source-proof checks, and still runs convergent promotion", () => {
  const workflow = readFileSync(new URL("../.github/workflows/docker.yml", import.meta.url), "utf8");
  const reuse = workflow.split("  reuse_canary_image:\n")[1].split("  build-and-push:\n")[0];
  assert.match(reuse, /github.repository_id == '1170821064'.*startsWith\(github.ref, 'refs\/tags\/canary\/v'\)/);
  assert.match(reuse, /^      actions: read$/m);
  assert.match(reuse, /node scripts\/reuse-canary-image.mjs/);
  const build = workflow.split("  build-and-push:\n")[1].split("  merge-and-push:\n")[0];
  const dependencies = build.match(/^    needs: \[([^\]]+)\]/m)[1].split(", ").sort();
  for (const dependency of ["reuse_canary_image", "runner_image", "macos_runner_runtime"]) assert.ok(dependencies.includes(dependency));
  assert.match(build, /!cancelled\(\).*result == 'skipped'.*result == 'success'.*outputs.reused == 'false'/);
  const expression = build.match(/^    if: \$\{\{ (.+) \}\}$/m)[1];
  for (const [admit, mac, reuse, reused, expected] of [
    ["skipped", "success", "skipped", undefined, true], ["success", "success", "skipped", undefined, true],
    ["skipped", "success", "success", "false", true], ["skipped", "success", "success", "true", false],
    ["skipped", "success", "failure", undefined, false], ["skipped", "failure", "skipped", undefined, false],
    ["skipped", "cancelled", "success", "false", false], ["skipped", "skipped", "skipped", undefined, false],
    ["failure", "success", "skipped", undefined, false], ["cancelled", "success", "skipped", undefined, false],
  ]) {
    assert.equal(runInNewContext(expression, { cancelled: () => false, needs: {
      admit: { result: admit }, macos_runner_runtime: { result: mac }, reuse_canary_image: { result: reuse, outputs: { reused } },
    } }), expected);
  }
  assert.match(build, /platform: linux\/amd64/);
  assert.match(build, /platform: linux\/arm64/);
  const promotion = workflow.split("  promote_canary_channel:\n")[1];
  assert.match(promotion, /!cancelled\(\).*needs.merge-and-push.result == 'success'.*outputs.reused == 'true'/);
});
