import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createActionsReader, readSourceVerification } from "./cloud-source-verification.mjs";
import { resolveStandardImageDigest } from "./standard-image-contract.mjs";

function defaultVerifySource(sha, env = process.env) {
  const token = env.GITHUB_READ_TOKEN || env.GH_TOKEN || env.GITHUB_TOKEN;
  assert.ok(token, "GH_TOKEN or GITHUB_TOKEN with Actions read access is required");
  const timeoutMs = 2 * 60_000;
  const deadline = Date.now() + timeoutMs;
  const api = createActionsReader({
    token,
    tokenSource: env.GITHUB_TOKEN_SOURCE || "github.token",
    deadlineAt: () => deadline,
    maxRetryAfterMs: timeoutMs,
  });
  return readSourceVerification(sha, api, { failFast: true });
}

export async function reuseCanaryImage(sha, {
  resolve = source => resolveStandardImageDigest(source, fetch, { missing: "return-null" }),
  verifySource = defaultVerifySource,
  run = (command, args) => execFileSync(command, args, { stdio: "inherit" }),
} = {}) {
  assert.match(sha ?? "", /^[a-f0-9]{40}$/);
  const digest = await resolve(sha);
  if (digest === null) return false;
  assert.match(digest, /^sha256:[a-f0-9]{64}$/);
  const proof = await verifySource(sha);
  assert.ok(proof?.sha === sha, `Cloud source verification has not passed for ${sha}`);
  const image = `ghcr.io/paperclipai/paperclip@${digest}`;
  await run("gh", ["attestation", "verify", `oci://${image}`,
    "--repo", "paperclipai/paperclip", "--bundle-from-oci",
    "--signer-workflow", "paperclipai/paperclip/.github/workflows/docker.yml",
    "--source-ref", "refs/heads/master", "--source-digest", sha,
    "--signer-digest", sha, "--deny-self-hosted-runners"]);
  await run("docker", ["buildx", "imagetools", "create", "-t",
    `ghcr.io/paperclipai/paperclip:sha-${sha.slice(0, 7)}`, image]);
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reused = await reuseCanaryImage(process.env.GITHUB_SHA);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `reused=${reused}\n`);
  const summary = reused
    ? "Reused the signed multi-platform master image. Skipped both image builds and the manifest merge."
    : "No full-SHA master image exists. Building both platforms for this canary.";
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
}
