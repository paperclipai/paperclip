import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { createActionsReader, readSourceVerification, SourceVerificationDeferred, SourceVerificationFailed } from "../cloud-source-verification.mjs";

const repository = "paperclipai/paperclip";
const name = "Core source verification";
const externalId = "core-source-verification-monitor-v1";

export async function sourceVerificationStatus(sha, api) {
  try {
    const proof = await readSourceVerification(sha, api, { failFast: true });
    if (!proof) return { state: "pending", title: "Source verification is pending", summary: "Source verification has not produced an exact-source receipt. Hold deployment." };
    const url = `https://github.com/${repository}/actions/runs/${proof.runId}/attempts/${proof.attempt}`;
    return { state: "verified", title: "Exact-source verification passed",
      summary: `Source ${sha} passed in run ${proof.runId}, attempt ${proof.attempt}, job ${proof.jobId}.`, url };
  } catch (error) {
    if (error instanceof SourceVerificationDeferred) return { state: "deferred", title: "Deferred: source tests have not run",
      summary: "Only release admission completed. A green admission workflow is not a source-verification receipt. Hold deployment until source tests run." };
    if (error instanceof SourceVerificationFailed) return { state: "failed", title: "Source verification failed",
      summary: "The latest canonical source-verification attempt did not pass. Hold deployment and inspect Cloud readiness." };
    throw error;
  }
}

export async function reportSourceVerification({ api, write }) {
  const ref = await api(`/repos/${repository}/git/ref/heads/master`);
  assert.equal(ref.ref, "refs/heads/master");
  const sha = ref.object?.sha;
  assert.match(sha ?? "", /^[a-f0-9]{40}$/);
  const status = await sourceVerificationStatus(sha, api);
  const latest = await api(`/repos/${repository}/git/ref/heads/master`);
  if (latest.object?.sha !== sha) return { state: "superseded" };
  const checks = await api(`/repos/${repository}/commits/${sha}/check-runs?check_name=${encodeURIComponent(name)}&filter=latest&per_page=100`);
  assert.ok(Array.isArray(checks.check_runs), "Source status check listing is unreadable");
  const existing = checks.check_runs.filter(check => check.name === name && check.external_id === externalId &&
    check.head_sha === sha && check.app?.id === 15368).sort((a, b) => b.id - a.id)[0];
  const pending = status.state === "pending";
  const conclusion = ({ verified: "success", failed: "failure", deferred: "neutral" })[status.state];
  const body = { name, head_sha: sha, external_id: externalId, status: pending ? "in_progress" : "completed",
    ...(conclusion ? { conclusion } : {}),
    details_url: status.url ?? `https://github.com/${repository}/actions/workflows/cloud-readiness.yml`,
    output: { title: status.title, summary: status.summary } };
  if (existing?.status === body.status && existing?.conclusion === (body.conclusion ?? null) &&
      existing?.output?.title === body.output.title && existing?.output?.summary === body.output.summary) return status;
  if (existing && !(pending && existing.status === "completed")) {
    assert.ok(Number.isSafeInteger(existing.id) && existing.id > 0);
    const { head_sha, ...update } = body;
    await write("PATCH", `/repos/${repository}/check-runs/${existing.id}`, update);
  } else await write("POST", `/repos/${repository}/check-runs`, body);
  return status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assert.equal(process.env.GITHUB_REPOSITORY, repository);
    assert.equal(process.env.GITHUB_REF, "refs/heads/master");
    const token = process.env.GITHUB_TOKEN;
    assert.ok(token, "Checks write access is required");
    const api = createActionsReader({ token, tokenSource: "github.token" });
    const write = async (method, path, body) => {
      assert.ok(["POST", "PATCH"].includes(method) && /^\/repos\/paperclipai\/paperclip\/check-runs(?:\/\d+)?$/.test(path));
      const response = await fetch(`https://api.github.com${path}`, { method, redirect: "error",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`Source verification status write failed: HTTP ${response.status}`);
    };
    const status = await reportSourceVerification({ api, write });
    console.log(`Core source verification: ${status.state}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
