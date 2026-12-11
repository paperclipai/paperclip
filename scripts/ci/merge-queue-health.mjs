import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createActionsReader, readSourceVerification, SourceVerificationDeferred } from "../cloud-source-verification.mjs";

const repository = "paperclipai/paperclip";
const fullSha = /^[a-f0-9]{40}$/;

export function mergeGroupIdentity(event, env) {
  const group = event?.merge_group;
  assert.equal(env.GITHUB_EVENT_NAME, "merge_group", "Master admission requires a merge-group event");
  assert.equal(env.GITHUB_REPOSITORY, repository, "Unexpected merge-group repository");
  assert.equal(event?.repository?.full_name, repository, "Unexpected event repository");
  assert.equal(event?.repository?.id, 1170821064, "Unexpected event repository ID");
  assert.equal(event?.action, "checks_requested", "Unexpected merge-group action");
  assert.equal(group?.base_ref, "refs/heads/master", "Only the master queue may use this gate");
  assert.match(group?.base_sha ?? "", fullSha, "Missing merge-group base SHA");
  assert.match(group?.head_sha ?? "", fullSha, "Missing merge-group head SHA");
  assert.equal(group.head_sha, env.GITHUB_SHA, "Merge-group head does not match the workflow");
  assert.match(group?.head_ref ?? "", /^refs\/heads\/gh-readonly-queue\/master\/.+/, "Unexpected queue ref");
  assert.equal(group.head_ref, env.GITHUB_REF, "Merge-group ref does not match the workflow");
  return { baseSha: group.base_sha, headSha: group.head_sha, headRef: group.head_ref };
}

export async function currentQueueBase({ baseSha, headSha, headRef, api }) {
  assert.match(baseSha ?? "", fullSha);
  assert.match(headSha ?? "", fullSha);
  assert.match(headRef ?? "", /^refs\/heads\/gh-readonly-queue\/master\/.+/);
  const candidate = await api(`/repos/${repository}/git/ref/${headRef.slice(5)}`);
  assert.equal(candidate.ref, headRef, "Queue candidate ref changed");
  assert.equal(candidate.object?.sha, headSha, "Queue candidate was replaced");
  const ref = await api(`/repos/${repository}/git/ref/heads/master`);
  assert.equal(ref.ref, "refs/heads/master", "Unexpected master ref response");
  assert.match(ref.object?.sha ?? "", fullSha);
  const current = ref.object.sha;
  if (current !== baseSha) {
    const advancement = await api(`/repos/${repository}/compare/${baseSha}...${current}`);
    const candidatePrefix = await api(`/repos/${repository}/compare/${current}...${headSha}`);
    assert.ok(["ahead", "behind", "identical"].includes(advancement.status) &&
      ["ahead", "identical"].includes(candidatePrefix.status),
    "Master moved outside this queue candidate; it must be rebuilt");
  }
  return current;
}

export async function waitForHealthyMaster({ baseSha, headSha, headRef, api, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  timeoutMs = 15 * 60_000, intervalMs = 30_000 }) {
  assert.match(baseSha ?? "", fullSha);
  const deadline = now() + timeoutMs;
  const currentBase = () => currentQueueBase({ baseSha, headSha, headRef, api });
  while (now() < deadline) {
    const current = await currentBase();
    try {
      const proof = await readSourceVerification(current, api, { failFast: true });
      if (proof) {
        if (await currentBase() === current) return proof;
      }
    } catch (error) {
      if (!(error instanceof SourceVerificationDeferred)) throw error;
    }
    await sleep(Math.min(intervalMs, Math.max(0, deadline - now())));
  }
  throw new Error("Master source qualification is not ready. Keep the queue paused until it passes, then requeue.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const identity = mergeGroupIdentity(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")), process.env);
    assert.ok(process.env.GITHUB_TOKEN, "Actions read access is required for master admission");
    const deadline = Date.now() + 15 * 60_000;
    const api = createActionsReader({ token: process.env.GITHUB_TOKEN, tokenSource: "github.token", deadlineAt: () => deadline });
    if (process.argv.includes("--candidate-only")) {
      await currentQueueBase({ ...identity, api });
      console.log("Queue candidate is current.");
    } else {
      const proof = await waitForHealthyMaster({ ...identity, api });
      console.log(`Master ${proof.sha} qualified by run ${proof.runId}, attempt ${proof.attempt}.`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
