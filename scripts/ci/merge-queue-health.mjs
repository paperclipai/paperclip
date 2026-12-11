import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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

async function tryReadReceipt(sha, api) {
  try {
    return await readSourceVerification(sha, api, { failFast: true });
  } catch (error) {
    if (!(error instanceof SourceVerificationDeferred)) throw error;
    return undefined;
  }
}

export async function resolveVerifiedQueueBase({ baseSha, headSha, headRef, api, maxCommits = 25 }) {
  assert.ok(Number.isSafeInteger(maxCommits) && maxCommits >= 1 && maxCommits <= 100, "Invalid master history window");
  const current = await currentQueueBase({ baseSha, headSha, headRef, api });
  const tipProof = await tryReadReceipt(current, api);
  if (tipProof) {
    assert.equal(await currentQueueBase({ baseSha, headSha, headRef, api }), current,
      "Master changed while resolving verified queue base");
    return { currentMaster: current, verifiedSha: tipProof.sha, proof: tipProof };
  }
  if (maxCommits === 1) {
    assert.equal(await currentQueueBase({ baseSha, headSha, headRef, api }), current,
      "Master changed while resolving verified queue base");
    return { currentMaster: current, verifiedSha: null, proof: null };
  }

  const listing = await api(`/repos/${repository}/commits?sha=${current}&per_page=${maxCommits}`);
  assert.ok(Array.isArray(listing), "Master commit history is unreadable");
  const bySha = new Map(
    listing
      .filter(entry => typeof entry?.sha === "string" && fullSha.test(entry.sha))
      .map(entry => [entry.sha, entry]),
  );

  const readParent = async sha => {
    const entry = bySha.get(sha) ?? await api(`/repos/${repository}/commits/${sha}`);
    assert.equal(entry?.sha, sha, "Master commit entry does not match expected SHA");
    const parent = entry.parents?.[0]?.sha;
    if (parent !== undefined) assert.match(parent, fullSha, "Invalid master parent SHA");
    return parent;
  };

  let cursor = await readParent(current);
  for (let depth = 1; depth < maxCommits && cursor; depth += 1) {
    const proof = await tryReadReceipt(cursor, api);
    if (proof) {
      assert.equal(await currentQueueBase({ baseSha, headSha, headRef, api }), current,
        "Master changed while resolving verified queue base");
      return { currentMaster: current, verifiedSha: proof.sha, proof };
    }
    cursor = await readParent(cursor);
  }

  assert.equal(await currentQueueBase({ baseSha, headSha, headRef, api }), current,
    "Master changed while resolving verified queue base");
  return { currentMaster: current, verifiedSha: null, proof: null };
}

export async function verifyQueueMasterAnchor({
  baseSha,
  headSha,
  headRef,
  api,
  fullCi,
  rawPlan,
  isAncestor = (older, newer) => spawnSync("git", ["merge-base", "--is-ancestor", older, newer], { stdio: "ignore" }).status === 0,
  maxCommits = 25,
}) {
  const anchor = await resolveVerifiedQueueBase({ baseSha, headSha, headRef, api, maxCommits });
  if (fullCi !== undefined) {
    assert.equal(fullCi, "true", "Merge-group runs require full_ci=true scope");
  }
  const trimmedPlan = typeof rawPlan === "string" ? rawPlan.trim() : "";
  if (!trimmedPlan) {
    return { ...anchor, mode: "full" };
  }
  const plan = JSON.parse(trimmedPlan);
  assert.equal(plan?.version, 1, "Unsupported task plan version");
  assert.ok(anchor.verifiedSha, "Diff-selected queue runs require a verified master receipt or full-suite fallback");
  assert.equal(plan.diff?.source, "git-queue-range", "Unexpected merge-group diff source");
  assert.equal(plan.diff?.head, headSha, "Planned merge-group head does not match candidate");
  assert.match(plan.diff?.base ?? "", fullSha, "Planned merge-group base SHA is invalid");
  if (plan.diff.base !== anchor.verifiedSha) {
    assert.ok(
      isAncestor(plan.diff.base, anchor.verifiedSha),
      "Planned diff base does not cover all unverified master commits",
    );
  }
  return { ...anchor, mode: "diff-anchored" };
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
    } else if (process.argv.includes("--print-verified-base")) {
      const anchor = await resolveVerifiedQueueBase({ ...identity, api });
      if (!anchor.verifiedSha) {
        console.error("No recent verified master receipt; falling back to full CI.");
        process.exitCode = 2;
      } else {
        process.stdout.write(`${anchor.verifiedSha}\n`);
      }
    } else if (process.argv.includes("--verify-master-anchor")) {
      const verified = await verifyQueueMasterAnchor({
        ...identity,
        api,
        fullCi: process.env.FULL_CI,
        rawPlan: process.env.CI_PLAN,
      });
      if (verified.mode === "full") {
        console.log(`Queue candidate running full CI against healthy master ${verified.currentMaster}.`);
      } else {
        console.log(`Queue candidate diff anchored to verified master ${verified.verifiedSha} (run ${verified.proof.runId}, attempt ${verified.proof.attempt}).`);
      }
    } else {
      const proof = await waitForHealthyMaster({ ...identity, api });
      console.log(`Master ${proof.sha} qualified by run ${proof.runId}, attempt ${proof.attempt}.`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
