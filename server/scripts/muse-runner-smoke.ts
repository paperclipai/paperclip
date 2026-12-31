/** Opt-in deterministic operator smoke against an isolated loopback server.
 * This scripts a synthetic external worker through production HTTP/native Runner
 * surfaces. It is not a registered Product E2E campaign or live Muse qualification.
 * pnpm --filter @paperclipai/server exec tsx scripts/muse-runner-smoke.ts --run --base http://127.0.0.1:3311 \
 *   --auth-file /private/path/operator.json --company <uuid> --agent <uuid> \
 *   --instance <instance-id> --server-source-sha <40-char-sha> --evidence-dir /private/path/evidence
 * Add --bidirectional to start the same two-turn task at the receiver and
 * verify an unassigned Todo and comment before board assignment.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { digestPaperclipSemanticContent } from "../src/vendor/paperclip-runner/index.js";

type Json = Record<string, unknown>;
function object(value: unknown): Json {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "Expected an object");
  return value as Json;
}
function string(value: unknown): string { assert.equal(typeof value, "string"); return value as string; }
function rows(value: unknown): Json[] { assert.ok(Array.isArray(value)); return value.map(object); }
function option(name: string): string {
  const index = process.argv.indexOf(name);
  assert.ok(index >= 0 && process.argv[index + 1], `Missing ${name}`);
  return process.argv[index + 1];
}
if (process.argv.includes("--help")) {
  console.log("Synthetic Muse smoke: --run [--bidirectional] --base <loopback-url> --auth-file <private-json> --company <uuid> --agent <uuid> --instance <instance-id> --server-source-sha <sha> --evidence-dir <private-dir>");
  process.exit(0);
}
assert.ok(process.argv.includes("--run"), "Pass --run for this bounded synthetic smoke");
const base = new URL(option("--base"));
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(base.hostname), "Use an isolated loopback server");
assert.ok(["http:", "https:"].includes(base.protocol) && !base.username && !base.password && base.pathname === "/");
const authFile = option("--auth-file"), companyId = option("--company"), agentId = option("--agent");
const serverSourceSha = option("--server-source-sha"), instanceId = option("--instance");
assert.match(serverSourceSha, /^[a-f0-9]{40}$/);
assert.match(companyId, /^[a-f0-9-]{36}$/); assert.match(agentId, /^[a-f0-9-]{36}$/);
const evidenceDirectory = resolve(option("--evidence-dir"));
await mkdir(evidenceDirectory, { recursive: true, mode: 0o700 });
const operator = object(JSON.parse(await readFile(authFile, "utf8")));
const cookie = string(operator.cookie);
assert.equal(operator.base, base.origin, "The private operator session must belong to this target");
assert.equal(operator.companyId, companyId, "Use the authorized isolated company");
const startedAt = new Date().toISOString(), deadline = Date.now() + 5 * 60_000;
const marker = `synthetic-muse-${randomUUID()}`;
const workflowPickup = process.argv.includes("--bidirectional");
const bindingPath = `/api/companies/${companyId}/agents/${agentId}/muse-binding`;
const evidence: Json = {
  schema: "paperclip.synthetic-muse-smoke.v1", synthetic: true,
  registeredCampaign: false, liveMuseQualification: false, browserVerified: false,
  sourceSha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), serverSourceSha,
  scriptSha256: createHash("sha256").update(await readFile(fileURLToPath(import.meta.url))).digest("hex"),
  target: base.origin, companyId, agentId, marker, startedAt,
  worker: "scripted HTTP peer; no real Muse, model, or hooks installation",
  profile: { provider: "muse", driver: "muse_external", bridgeRevision: "muse-v1", expectedTurns: workflowPickup ? 3 : 2 },
  accounting: { providerCalls: 0, usage: null, cost: null, coverage: "unavailable" },
  assertions: [], steps: [], operations: [], cleanup: {},
};
let stage = "preflight", credentials: Json | undefined, detectorTimer: NodeJS.Timeout | undefined;
let detectorRequests = 0, detectorError = false, issueId: string | undefined, createdBindingId: string | undefined;
let directChatIssueId: string | undefined;
let detectorFlight: Promise<void> | undefined, cleanupDeadline: number | undefined;
let assignmentMailboxCursor = 0, assignmentMailboxStartCursor = 0, assignmentReadCount = 0, inlinePickupCount = 0;
const pendingAssignmentItems: Array<{ item: Json; offer?: unknown; inlineEligible: boolean }> = [];
const runIds: string[] = [], operationEvidence: Json[] = [];
// The installed Python client owns the durable mailbox and operation journals.
// Only this loopback HTTP peer sees the synthetic OAuth token. Its narrow pipe
// carries the same request/response objects the worker exchanges with authd.
const workerHome = workflowPickup ? await mkdtemp(join(tmpdir(), "muse-worker-")) : undefined;
async function workerStep(stage: string, input: Json = {}): Promise<Json> {
  assert.ok(workerHome && credentials && createdBindingId);
  const child = spawn("python3", ["-I", "-B", fileURLToPath(new URL("muse-workflow-client.py", import.meta.url))], {
    env: { PATH: process.env.PATH, HOME: workerHome }, stdio: ["pipe", "pipe", "inherit"],
    timeout: Math.max(1, deadline - Date.now()),
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  let result: Json | undefined;
  const commands: string[] = [];
  try {
    child.stdin.write(JSON.stringify({ stage, binding: createdBindingId, observed: operationEvidence.map(op => op.requestId), ...input }) + "\n");
    for await (const line of lines) {
      const message = object(JSON.parse(line));
      if (message.result) { result = object(message.result); continue; }
      const request = object(message.request);
      assert.equal(request.version, 1);
      const mutation = typeof request.command === "string";
      if (mutation) {
        assert.equal(request.assignmentId, input.assignmentId);
        const expected = stage === "accept" ? ["accept"] : stage === "complete" ? ["tool", "finish"] : [];
        assert.equal(request.command, expected[commands.length]);
        if (request.command === "tool") assert.equal(request.name, "paperclip_finish");
        commands.push(string(request.command));
      } else {
        assert.ok(["identify", "mailbox", "operation.receipt"].includes(string(request.query)));
      }
      const response = object(await http(mutation ? "/api/muse/v1/commands" : "/api/muse/v1/queries",
        "POST", request, string(credentials.accessToken)));
      if (mutation) operationEvidence.push({ requestId: request.requestId, command: request.command,
        ...(request.name ? { tool: request.name } : {}), status: response.status });
      if (request.query === "operation.receipt") {
        const observed = operationEvidence.find(op => op.requestId === request.requestId);
        if (observed) observed.status = response.status;
      }
      child.stdin.write(JSON.stringify(response) + "\n");
    }
    assert.equal((await exited)[0], 0, `Client 10 failed at ${stage}`);
    assert.ok(result);
    if (stage === "complete") assert.deepEqual(commands, ["tool", "finish"]);
    return result;
  } finally {
    child.stdin.end();
    if (child.exitCode === null) child.kill();
    await exited;
  }
}
function step(name: string, details: Json = {}) {
  stage = name; (evidence.steps as Json[]).push({ stage: name, at: new Date().toISOString(), ...details });
  console.log(JSON.stringify({ synthetic: true, stage: name, ...details }));
}
async function http(path: string, method = "GET", body?: Json, token?: string, board = false, headers: Record<string, string> = {}): Promise<unknown> {
  const requestDeadline = cleanupDeadline ?? deadline;
  assert.ok(Date.now() < requestDeadline, "Smoke deadline exceeded");
  const response = await fetch(new URL(path, base), {
    method, headers: { ...(board ? { Cookie: cookie, Origin: base.origin } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(Math.max(1, Math.min(15000, requestDeadline - Date.now()))), redirect: "error",
  });
  // Never print transport bodies: pairing responses contain private credentials.
  assert.ok(response.ok, `HTTP ${response.status} at ${method} ${path}`);
  return response.status === 204 ? null : response.json();
}
const board = (path: string, method = "GET", body?: Json) => http(path, method, body, undefined, true);
const query = async (body: Json) => object(await http("/api/muse/v1/queries", "POST", { version: 1, ...body }, string(credentials?.accessToken)));
async function command(body: Json): Promise<Json> {
  const requestId = typeof body.requestId === "string" ? body.requestId : randomUUID();
  let outcome = object(await http("/api/muse/v1/commands", "POST", { version: 1, ...body, requestId }, string(credentials?.accessToken)));
  while (["pending", "reserved", "dispatched"].includes(String(outcome.status))
    && !(body.command === "request_user_input" && outcome.requestId === body.nativeRequestId)) {
    assert.equal(typeof body.assignmentId, "string", "Only assigned operations may return pending");
    await delay(150);
    outcome = await query({ query: "operation.receipt", assignmentId: body.assignmentId, requestId });
  }
  assert.ok(!["unknown", "rejected"].includes(String(outcome.status)), "An uncertain/rejected operation cannot be retried with a new ID");
  assert.notEqual(outcome.isError, true, `Native ${String(body.name ?? body.command)} failed`);
  operationEvidence.push({ requestId, command: body.command, ...(body.name ? { tool: body.name } : {}), status: outcome.status });
  evidence.operations = operationEvidence;
  return outcome;
}
async function until<T>(name: string, read: () => Promise<T>, predicate: (value: T) => boolean, intervalMs = 250): Promise<T> {
  while (Date.now() < deadline) {
    const value = await read(); if (predicate(value)) return value;
    await delay(intervalMs);
  }
  throw new Error(`Deadline while waiting for ${name}`);
}
async function signal() {
  await http("/api/muse/v1/signal", "GET", undefined, undefined, false,
    { "X-Paperclip-Muse-Binding": string(credentials?.bindingId) });
  detectorRequests++;
}
async function createTask() {
  const title = `Synthetic Muse native smoke ${marker}`;
  const description = "A deterministic two-turn operator smoke. Write the synthetic report, ask its native question, finish, then apply the synthetic follow-up.";
  if (!process.argv.includes("--bidirectional")) {
    const created = object(await board(`/api/companies/${companyId}/issues`, "POST", {
      title, description, status: "todo", assigneeAgentId: agentId, responsibleUserId: operator.userId, reviewPolicy: null, priority: "low",
    }));
    return string(created.id);
  }
  step("receiver-intake");
  const create = { command: "task.create", requestId: randomUUID(), title, description };
  const receipt = await command(create);
  assert.equal(receipt.status, "created");
  assert.deepEqual(await command(create), receipt);
  const id = string(receipt.issueId);
  const comment = { command: "task.comment", requestId: randomUUID(), issueId: id, body: `Incoming note · ${marker} ✓` };
  const posted = await command(comment);
  assert.equal(posted.status, "commented");
  assert.deepEqual(await command(comment), posted);
  const task = object(await board(`/api/issues/${id}`));
  assert.equal(task.title, title);
  assert.equal(task.status, "todo");
  assert.equal(task.assigneeAgentId, null);
  assert.equal(task.assigneeUserId, null);
  assert.equal(task.createdByAgentId, agentId);
  assert.equal(task.responsibleUserId, operator.userId);
  const comments = rows(await board(`/api/issues/${id}/comments`)).filter(row => row.body === comment.body);
  assert.equal(comments.length, 1);
  assert.equal(comments[0]!.id, posted.commentId);
  assert.equal(comments[0]!.authorAgentId, agentId);
  const history = await query({ query: "task.history", issueId: id });
  assert.equal(rows(history.comments).filter(row => row.id === posted.commentId && row.body === comment.body).length, 1);
  step("receiver-intake-verified");
  const assigned = object(await board(`/api/issues/${id}`, "PATCH", { assigneeAgentId: agentId }));
  assert.equal(assigned.id, id);
  assert.equal(assigned.assigneeAgentId, agentId);
  return id;
}
async function assignment(forIssueId: string | undefined = issueId): Promise<Json> {
  assert.ok(forIssueId, "An issue is required to find an assignment");
  return until<Json>("an offered assignment", async () => {
    const runs = rows(await board(`/api/companies/${companyId}/heartbeat-runs?agentId=${agentId}&limit=100`));
    let pickupDirectReply: unknown, pickupDirectReplyBytes: unknown, pickupFullBytes: unknown, pickupBriefBytes: unknown;
    const terminal = runs.find(run => !runIds.includes(string(run.id))
      && (run.issueId === forIssueId || run.nativeIssueId === forIssueId || object(run.contextSnapshot ?? {}).issueId === forIssueId)
      && ["failed", "cancelled", "timed_out"].includes(String(run.status)));
    if (terminal) {
      const run = object(await board(`/api/heartbeat-runs/${string(terminal.id)}`));
      evidence.nativeStartupFailure = { runId: run.id, status: run.status, runtimeMode: run.runtimeMode,
        driverKind: run.driverKind, nativePhase: run.nativePhase, errorCode: run.errorCode, error: run.error,
        createdAt: run.createdAt, startedAt: run.startedAt, finishedAt: run.finishedAt };
      step("native-startup-failed", { runId: run.id, status: run.status });
      throw new Error(`Native run ${string(run.id)} ended before an offered assignment; inspect nativeStartupFailure`);
    }
    if (pendingAssignmentItems.length === 0) {
      const pickup = workflowPickup ? await workerStep("pickup") : null;
      pickupFullBytes = pickup?.fullBytes;
      pickupBriefBytes = pickup?.briefBytes;
      const mailbox = pickup ? object(pickup.page) : await query({ query: "mailbox", after: assignmentMailboxCursor });
      const items = rows(mailbox.items);
      const nextCursor = mailbox.nextCursor;
      assert.equal(typeof nextCursor, "number", "Mailbox must return its durable cursor");
      assert.ok(Number.isSafeInteger(nextCursor) && (nextCursor as number) >= assignmentMailboxCursor, "Mailbox cursor must advance monotonically");
      assignmentMailboxCursor = nextCursor as number;
      const candidates = items.filter(row => row.kind === "assignment"
        && !runIds.includes(string(object(row.references).runId)));
      if (mailbox.offer !== undefined) {
        assert.equal(items.length, 1, "Inline offer must not accompany a mixed mailbox batch");
        assert.equal(candidates.length, 1, "Inline offer must identify the sole fresh assignment");
        assert.ok(pickup && Number(pickup.briefBytes) < Number(pickup.fullBytes));
        const directGuide = pickup?.directReply;
        if (directGuide !== undefined) {
          assert.ok(directGuide && typeof directGuide === "object" && !Array.isArray(directGuide));
          const guide = object(directGuide);
          for (const key of ["instructions", "accept", "complete"]) assert.ok(guide[key], `Direct reply guide is missing ${key}`);
          pickupDirectReply = directGuide;
          pickupDirectReplyBytes = pickup?.directReplyBytes;
        }
        step("client-pickup", { turn: runIds.length + 1, fullBytes: pickup.fullBytes, briefBytes: pickup.briefBytes,
          ...(directGuide !== undefined ? { directReplyBytes: pickup.directReplyBytes } : {}) });
      }
      pendingAssignmentItems.push(...candidates.map(item => ({ item, offer: mailbox.offer,
        inlineEligible: items.length === 1 && candidates.length === 1 })));
    }
    const pending = pendingAssignmentItems.shift();
    if (!pending) return {};
    const { item, offer: inline, inlineEligible } = pending;
    const references = object(item.references);
    const assignmentId = string(references.assignmentId);
    if (workflowPickup && inlineEligible && inline !== undefined) {
      const offer = object(inline);
      verifyMailboxOffer(offer, item);
      inlinePickupCount++;
      return { ...offer, ...(pickupDirectReply !== undefined
        ? { smokeDirectReply: pickupDirectReply, smokeDirectReplyBytes: pickupDirectReplyBytes,
          smokePickupFullBytes: pickupFullBytes, smokePickupBriefBytes: pickupBriefBytes } : {}) };
    }
    assignmentReadCount++;
    const read = object(await query({ query: "assignment.read", assignmentId }));
    verifyMailboxOffer(read, item);
    return read;
  }, value => typeof value.assignmentId === "string" && value.status === "offered");
}

function verifyMailboxOffer(offer: Json, item: Json): void {
  const references = object(item.references);
  assert.equal(typeof offer.assignmentId, "string");
  assert.equal(typeof offer.revision, "number");
  assert.equal(typeof offer.status, "string");
  assert.equal(offer.assignmentId, references.assignmentId);
  assert.equal(offer.revision, references.revision);
  assert.equal(string(item.assignmentId), offer.assignmentId);
  assert.equal(string(references.runId), object(offer.binding).runId);
  assert.equal(string(item.bindingId), credentials?.bindingId);
  assert.equal(item.bindingGeneration, credentials?.generation);
  assert.equal(string(item.companyId), companyId);
  const binding = object(offer.binding);
  assert.equal(binding.companyId, companyId);
  assert.equal(binding.agentId, agentId);
  assert.equal(binding.bindingId, credentials?.bindingId);
  assert.equal(binding.bindingGeneration, credentials?.generation);
  assert.equal(binding.assignmentRevision, offer.revision);
}
async function accept(work: Json, directReply?: unknown): Promise<unknown> {
  const ref = object(work.binding), runId = string(ref.runId);
  runIds.push(runId); assert.ok(runIds.length <= (workflowPickup ? 3 : 2), "Only the authorized native turns are allowed");
  let completionToolBytes: unknown;
  if (workflowPickup) {
    const repeat = await query({ query: "assignment.read", assignmentId: work.assignmentId });
    assert.equal(repeat.status, "already_presented");
    assert.equal(repeat.assignmentId, work.assignmentId);
    assert.equal(repeat.revision, work.revision);
    assert.deepEqual(Object.keys(repeat).sort(), ["assignmentId", "instructions", "revision", "status"]);
    assert.match(string(repeat.instructions), /recoverRevision/);
    step("duplicate-read-verified", { turn: runIds.length, revision: repeat.revision, status: repeat.status });
    const receipt = await workerStep("accept", { assignmentId: work.assignmentId, cursor: assignmentMailboxCursor,
      ...(directReply ? { directReply } : {}) });
    assert.equal(receipt.status, "accepted");
    completionToolBytes = receipt.completionToolBytes;
  } else await command({ command: "accept", assignmentId: work.assignmentId });
  const run = object(await board(`/api/heartbeat-runs/${runId}`));
  assert.equal(run.runtimeMode, "native"); assert.equal(run.driverKind, "muse_external");
  assert.equal(run.status, "running");
  const profile = object(object(run.runnerProfileJson).nativeExecutionInput);
  assert.equal(profile.schema, "paperclip.native-execution-input.v8");
  assert.equal(object(profile.workspace).access, "none");
  step("native-accepted", { turn: runIds.length, runId,
    ...(directReply ? { directReply: true, completionToolBytes } : {}) });
  return completionToolBytes;
}
async function finish(work: Json, summary: string, directReply = false, targetIssueId = issueId): Promise<void> {
  assert.ok(targetIssueId);
  const contract = object(work.completionContract);
  const result = { reportedWorkDisposition: "completed", summary,
    completionClaim: { contractRevision: string(contract.revision), objectiveSatisfied: true,
      criteria: (contract.criterionIds as unknown[]).map(id => ({ criterionId: string(id), status: "passed", evidenceRefs: [] })), remainingWork: [] },
    evidence: [], verification: [{ commandOrCheck: directReply ? "Independent arithmetic check: 17 + 25 = 42" : "Independent board document readback", status: "pass" }] };
  const canonical = workflowPickup
    ? object((await workerStep("complete", { assignmentId: work.assignmentId, arguments: result,
        consumed: object(evidence.question).nativeRequestId, correction: object(evidence.followUp ?? {}).activeCommentId })).report)
    : object(object((await command({ command: "tool", assignmentId: work.assignmentId, name: "paperclip_finish", arguments: result })).result).completionReport);
  assert.equal(canonical.schema, "paperclip.run_result.v1"); assert.equal(canonical.reportedWorkDisposition, "done");
  if (workflowPickup) {
    assignmentMailboxCursor = Number((await workerStep("drain")).cursor);
    step("client-completed", { turn: runIds.length, duplicateInvocationSentNoCommands: true });
  } else await command({ command: "finish", assignmentId: work.assignmentId, result: canonical });
  const runId = string(object(work.binding).runId);
  const run = await until("server native finalization", async () => object(await board(`/api/heartbeat-runs/${runId}`)), value =>
    value.status === "succeeded" && object(value.resultJson).finalizationPhase === "committed");
  if (directReply || process.argv.includes("--bidirectional")) {
    const events = rows(await board(`/api/heartbeat-runs/${runId}/events?view=conversation&afterSeq=0&limit=1000`));
    const finals = events.filter(row => row.eventType === "item.completed")
      .map(row => object(object(object(row.payload).prpEvent ?? {}).payload ?? {}))
      .filter(item => item.kind === "agentMessage" && item.channel === "final");
    assert.deepEqual(finals.map(item => item.text), [summary], "Expected exactly one readable final reply in the persisted event stream");
    step("final-reply-verified", { turn: runIds.length, directReply, finalCount: finals.length });
  }
  if (directReply) {
    // The board publishes the comment asynchronously after native commit.
    const readbackStarted = Date.now();
    const savedReplies = await until("same-chat reply publication",
      async () => rows(await board(`/api/issues/${targetIssueId}/comments`)).filter(comment => comment.body === summary),
      matches => matches.length > 0);
    assert.equal(savedReplies.length, 1, "Expected exactly one persisted reply by this agent in the same chat");
    const [reply] = savedReplies;
    assert.ok(reply && reply.authorType === "agent" && reply.authorAgentId === agentId && reply.authorUserId === null);
    evidence.directReplyReadbackMs = Date.now() - readbackStarted;
    step("same-chat-agent-comment-reloaded", { turn: runIds.length, commentId: reply.id, elapsedMs: evidence.directReplyReadbackMs });
  }
  const issue = object(await board(`/api/issues/${targetIssueId}`));
  if (!directReply) { assert.equal(issue.status, "done"); assert.equal(issue.executionRunId, null); }
  await until("released Muse assignment", async () => object(object(await board(bindingPath)).binding), value =>
    value.liveAssignments === 0 && value.uncertainOperations === 0 && object(value.stop).status === "none");
  (evidence.assertions as Json[]).push({ assertion: "native-server-finalization", runId, status: run.status,
    finishedAt: run.finishedAt, nativePhase: run.nativePhase, finalizationPhase: object(run.resultJson).finalizationPhase,
    issueStatus: issue.status, canonicalReportSchema: canonical.schema, ...(directReply ? { directReply: true } : {}) });
  step("server-finalized", { turn: runIds.length, runId });
}
try {
  const health = object(await board("/api/health")); assert.equal(health.status, "ok"); assert.equal(health.authReady, true);
  assert.equal(health.commit, serverSourceSha, "Use the stable isolated checkout SHA for this smoke");
  if (health.devServer && typeof object(health.devServer).restartRequired === "boolean") assert.equal(object(health.devServer).restartRequired, false, "Restart the isolated dev server before this smoke");
  const settings = object(await board("/api/instance/settings/experimental"));
  assert.equal(settings.enableMuse, true); assert.equal(settings.enableNativeRunner, true);
  assert.equal(settings.enableWorktreeRunExecution, true, "Activate isolated worktree execution before creating this issue");
  assert.equal(settings.worktreeRunExecutionActivationInstanceId, instanceId, "Activation must match the isolated instance");
  const cutoff = string(settings.worktreeRunExecutionActivatedAt);
  assert.ok(Number.isFinite(Date.parse(cutoff)) && Date.parse(cutoff) <= Date.now(), "Execution cutoff must be armed");
  const initial = object(await board(bindingPath)); assert.equal(initial.enabled, true);
  const publicOrigin = new URL(string(initial.publicOrigin));
  assert.equal(publicOrigin.protocol, "https:", "Configure the synthetic public setup origin before pairing");
  assert.ok(!publicOrigin.username && !publicOrigin.password && publicOrigin.pathname === "/" && !publicOrigin.search && !publicOrigin.hash);
  evidence.preflight = { instanceId, armedWorktreeExecution: true, executionCutoff: cutoff, publicOrigin: publicOrigin.origin,
    observedCurrentCheckoutSha: health.commit, processStartedAt: object(health.serverInfo).processStartedAt, normalBoardOrigin: base.origin };
  if (initial.binding) {
    const existing = object(initial.binding);
    assert.equal(existing.liveAssignments, 0, "Do not replace active work");
    assert.equal(existing.uncertainOperations, 0, "Resolve previous native effects before this smoke");
    assert.equal(object(existing.stop).status, "none", "Resolve previous worker uncertainty before this smoke");
  }
  step("pairing");
  const previous = initial.binding ? object(initial.binding) : undefined;
  const pairing = object(await board(bindingPath, "POST", previous && previous.status !== "revoked"
    ? { replaceBindingId: previous.id, expectedRevision: previous.revision } : {}));
  createdBindingId = string(pairing.bindingId);
  // Synthetic peer exercises the production public-client OAuth flow. Tokens
  // stay in this process; actual Muse uses Secure Vault/authd instead.
  const redirectUri = "https://synthetic-muse.example/oauth/callback";
  const client = object(await http("/api/muse/v1/oauth/register", "POST", {
    client_name: "Bounded synthetic Muse smoke", redirect_uris: [redirectUri],
    token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
  }));
  const verifier = randomUUID() + randomUUID(), state = randomUUID();
  const authorization = new URL("/api/muse/v1/oauth/authorize", base);
  authorization.search = new URLSearchParams({ client_id: string(client.client_id), redirect_uri: redirectUri,
    response_type: "code", scope: "paperclip:agent offline_access", state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    pairing_ticket: string(pairing.ticket) }).toString();
  const authorized = await fetch(authorization, { redirect: "manual", signal: AbortSignal.timeout(15000) });
  assert.equal(authorized.status, 303, "Muse pairing must use the dedicated PKCE authorization flow");
  const callback = new URL(string(authorized.headers.get("location")));
  assert.equal(callback.origin + callback.pathname, redirectUri);
  assert.equal(callback.searchParams.get("state"), state);
  const tokens = object(await http("/api/muse/v1/oauth/token", "POST", {
    grant_type: "authorization_code", client_id: client.client_id, redirect_uri: redirectUri,
    code: string(callback.searchParams.get("code")), code_verifier: verifier,
  }));
  assert.equal(tokens.expires_in, 900);
  credentials = { bindingId: pairing.bindingId, generation: pairing.generation, accessToken: string(tokens.access_token) };
  const identified = await query({ query: "identify" });
  assert.equal(identified.companyId, companyId); assert.equal(identified.agentId, agentId);
  evidence.authentication = "synthetic DCR + single-use pairing ticket + S256 PKCE; tokens only in memory";
  evidence.signalMode = "public_binding_header";
  evidence.liveMuseDetectorCompatible = evidence.signalMode === "public_binding_header";
  await signal(); detectorTimer = setInterval(() => {
    if (detectorFlight) return;
    detectorFlight = signal().catch(() => { detectorError = true; }).finally(() => { detectorFlight = undefined; });
  }, 5000);
  const challenge = await until("persisted detector contact and challenge", async () => {
    const mailbox = await query({ query: "mailbox", after: 0 });
    return rows(mailbox.items).find(row => row.kind === "readiness_challenge") ?? {};
  }, value => typeof object(value.references ?? {}).nonce === "string");
  await command({ command: "challenge.confirm", nonce: object(challenge.references).nonce });
  const ready = object(object(await board(bindingPath)).binding);
  assert.equal(ready.status, "ready"); assert.equal(ready.receiverDetected, true); assert.equal(ready.backgroundReplyVerified, true);
  step("synthetic-readiness-verified");
  // The challenge commits a lifecycle recheck. A verified receiver may
  // still be waiting on the hire before ordinary operator actions can run.
  const active = await until("Muse agent setup", async () => object(await board(bindingPath)), value =>
    value.agentLifecycleState === "ready" && value.agentStatus === "idle"
      && value.canConfigureConnection === true && value.enabled === true, 1000);
  const binding = object(active.binding);
  assert.equal(binding.id, createdBindingId);
  assert.equal(binding.generation, pairing.generation);
  assert.equal(binding.status, "ready");
  assert.equal(binding.credentialState, "active");
  const workerStatus = await query({ query: "identify" });
  assert.equal(workerStatus.bindingId, createdBindingId);
  assert.equal(workerStatus.generation, pairing.generation);
  assert.equal(workerStatus.backgroundReplyVerified, true);
  assert.equal(workerStatus.setupComplete, true);
  step("agent-ready", { status: active.agentStatus, lifecycleState: active.agentLifecycleState, workerConfirmed: true });
  if (workflowPickup) {
    const history = await workerStep("configure", { challenge: object(challenge.references).nonce,
      scope: { companyId, agentId, companyName: "Disposable workflow", agentName: "Local Muse qualification" } });
    const registered = object(object(await board(bindingPath)).binding);
    assert.equal(registered.id, createdBindingId);
    assert.equal(registered.generation, pairing.generation);
    assert.equal(registered.clientVersion, "10", "The board must record the packaged v10 client before pickup");
    step("client-registered", { clientVersion: registered.clientVersion });
    assert.equal(typeof history.cursor, "number", "Mailbox baseline must return its durable cursor");
    assignmentMailboxCursor = assignmentMailboxStartCursor = history.cursor as number;
    evidence.worker = "Client 10 with scripted decisions and loopback HTTP transport. No real Muse, model or hooks.";
    evidence.assignmentPickup = { startCursor: assignmentMailboxStartCursor, assignmentReads: 0, inlineOffers: 0 };
  }
  issueId = await createTask(); evidence.issueId = issueId;
  const first = await assignment(); await accept(first);
  const documentBody = `# Synthetic Muse report\n\nMarker: ${marker}\n\n17 + 25 = 42.\n`;
  await command({ command: "tool", assignmentId: first.assignmentId, name: "write_document", arguments: {
    key: "report", title: "Synthetic Muse report", body: documentBody, baseRevisionId: null, idempotencyKey: randomUUID() } });
  const document = object(await board(`/api/issues/${issueId}/documents/report`)); assert.equal(document.body, documentBody);
  step("native-document-written", { runId: runIds[0], canonicalBody: true });
  const nativeRequestId = `smoke-question-${randomUUID()}`;
  await command({ command: "request_user_input", assignmentId: first.assignmentId, nativeRequestId,
    questionSet: { schema: "paperclip.question_set.v1", questions: [{ id: "environment", prompt: "Which synthetic environment?", required: true,
      answerMode: "single_select", options: [{ id: "test", label: "Test" }, { id: "production", label: "Production" }] }] } });
  const interaction = await until("actual pending native question", async () =>
    rows(await board(`/api/issues/${issueId}/interactions`)).find(row => row.kind === "ask_user_questions" && object(row.payload).runtimeRequestId === nativeRequestId) ?? {}, value => value.status === "pending");
  assert.equal(interaction.sourceRunId, runIds[0]);
  const pendingEvent = await until("durable runtime_request.created v2", async () =>
    rows(await board(`/api/heartbeat-runs/${runIds[0]}/events?limit=1000`)).find(row => {
      if (row.eventType !== "runtime_request.created") return false;
      const event = object(object(row.payload).prpEvent ?? {});
      return event.eventType === "runtime_request.created" && object(object(event.payload).request).requestId === nativeRequestId;
    }) ?? {}, value => typeof value.id === "number");
  const nativeRequest = object(object(object(object(pendingEvent.payload).prpEvent).payload).request);
  assert.equal(nativeRequest.schema, "paperclip.runtime_request.v2"); assert.equal(nativeRequest.status, "pending");
  step("native-question-pending", { runId: runIds[0], interactionId: interaction.id, nativeRequestId });
  const answered = object(await board(`/api/issues/${issueId}/interactions/${interaction.id}/respond`, "POST", {
    answers: [{ questionId: "environment", optionIds: ["test"] }] })); assert.equal(answered.status, "answered");
  const input = await until("durable answer input", () => query({ query: "input.pending", assignmentId: first.assignmentId, nativeRequestId }), value => typeof value.inputDigest === "string");
  assert.equal(input.requestId, nativeRequestId); assert.equal(input.turnId, object(first.binding).turnId);
  assert.equal(input.inputDigest, digestPaperclipSemanticContent({ requestId: nativeRequestId, turnId: input.turnId, response: input.response }));
  const resolvedEvent = await until("durable native answer resolution", async () =>
    rows(await board(`/api/heartbeat-runs/${runIds[0]}/events?limit=1000`)).find(row => {
      if (row.eventType !== "runtime_request.resolved") return false;
      const event = object(object(row.payload).prpEvent ?? {});
      return event.eventType === "runtime_request.resolved" && object(event.payload).requestId === nativeRequestId;
    }) ?? {}, value => typeof value.id === "number");
  const resolvedPayload = object(object(object(resolvedEvent.payload).prpEvent).payload);
  assert.equal(resolvedPayload.turnId, input.turnId); assert.equal(resolvedPayload.action, "submit");
  const continuationReceiptId = randomUUID(), continuationFile = join(evidenceDirectory, `continuation-${continuationReceiptId}.json`);
  await writeFile(continuationFile, JSON.stringify({ synthetic: true, continuationReceiptId, requestId: nativeRequestId,
    turnId: input.turnId, inputDigest: input.inputDigest, response: input.response }), { mode: 0o600, flag: "wx" });
  assert.equal(object(JSON.parse(await readFile(continuationFile, "utf8"))).inputDigest, input.inputDigest);
  await command({ command: "consume_input", assignmentId: first.assignmentId, nativeRequestId, inputDigest: input.inputDigest,
    continuationReceiptId, continuationPersisted: true });
  const consumed = await query({ query: "input.pending", assignmentId: first.assignmentId, nativeRequestId }); assert.equal(consumed.consumed, true);
  evidence.question = { interactionId: interaction.id, nativeRequestId, questionCommandId: `question_${interaction.id}`,
    pendingNative: true, nativeEventId: pendingEvent.id, resolvedNativeEventId: resolvedEvent.id, resolvedNativeRequestId: resolvedPayload.requestId, nativeRequestSchema: nativeRequest.schema, answeredStatus: answered.status, inputDigest: input.inputDigest, continuationReceiptId, continuationPersisted: true, consumed: true };
  step("native-question-consumed");
  await finish(first, "Saved the synthetic report and consumed the selected test environment.");
  const reopen = object(await board(`/api/issues/${issueId}/comments`, "POST", { body: `${marker}: revise the report after completed work.`, reopen: true, clientRequestId: randomUUID() }));
  const second = await assignment(); await accept(second);
  const followUp = object(await board(`/api/issues/${issueId}/comments`, "POST", { body: `${marker}: add follow-up acknowledged.`, clientRequestId: randomUUID() }));
  const mailbox = await until("active native follow-up reference", () => query({ query: "mailbox", after: 0 }), value =>
    rows(value.items).some(row => row.kind === "follow_up" && object(row.references).commentId === followUp.id));
  assert.ok(rows(mailbox.items).some(row => object(row.references).assignmentId === second.assignmentId && object(row.references).commentId === followUp.id));
  const history = await command({ command: "tool", assignmentId: second.assignmentId, name: "get_task_history", arguments: {} });
  assert.ok(rows(object(history.result).comments).some(comment => comment.id === followUp.id));
  const latest = object(await board(`/api/issues/${issueId}/documents/report`));
  const revised = `${documentBody}\nFollow-up acknowledged.\n`;
  await command({ command: "tool", assignmentId: second.assignmentId, name: "write_document", arguments: {
    key: "report", title: "Synthetic Muse report", body: revised, baseRevisionId: latest.latestRevisionId, idempotencyKey: randomUUID() } });
  assert.equal(object(await board(`/api/issues/${issueId}/documents/report`)).body, revised);
  evidence.followUp = { reopenCommentId: reopen.id, activeCommentId: followUp.id, mailboxReference: true, successfulHistoryReceipt: true, reportRevised: true };
  await finish(second, "Applied the synthetic follow-up to the report.");
  if (workflowPickup) {
    const directChat = object(await board(`/api/companies/${companyId}/chats/${agentId}`, "POST"));
    const directChatId = string(directChat.id);
    directChatIssueId = directChatId;
    assert.equal(directChat.conversationAgentId, agentId);
    assert.equal(directChat.conversationUserId, operator.userId);
    step("direct-chat-opened", { issueId: directChatId });
    const directPrompt = "What is 17 + 25? Reply with only the exact answer.";
    const directMessage = object(await board(`/api/issues/${directChatId}/comments`, "POST", {
      body: directPrompt, clientRequestId: randomUUID(),
    }));
    assert.equal(directMessage.authorUserId, operator.userId);
    assert.equal(directMessage.body, directPrompt);
    step("direct-chat-message-sent", { commentId: directMessage.id });
    const directWork = await assignment(directChatId);
    assert.ok(string(directWork.text).includes(directPrompt), "The entire operator question must reach the brief preview");
    const directGuide = object(directWork.smokeDirectReply);
    assert.ok(directGuide.instructions && directGuide.accept && directGuide.complete,
      "A verified direct text chat must include its client reply guide");
    assert.equal(object(directWork.directChatReply).sender, "pairing_operator");
    assert.equal(object(directWork.directChatReply).destination, "same_paperclip_chat");
    step("direct-chat-offer-verified", { assignmentId: directWork.assignmentId,
      directReplyBytes: directWork.smokeDirectReplyBytes, fullBytes: directWork.smokePickupFullBytes,
      briefBytes: directWork.smokePickupBriefBytes, mailboxCursor: assignmentMailboxCursor });
    const completionToolBytes = await accept(directWork, directGuide);
    await finish(directWork, "42", true, directChatId);
    evidence.directChat = { issueId: directChatId, commentId: directMessage.id, prompt: directPrompt,
      answer: "42", directReplyGuideBytes: directWork.smokeDirectReplyBytes,
      pickupFullBytes: directWork.smokePickupFullBytes, pickupBriefBytes: directWork.smokePickupBriefBytes,
      completionToolBytes, runId: object(directWork.binding).runId,
      directOfferAcknowledgedDuringAcceptance: true, noIntermediateIncorporation: true,
      completionReloadsPersistedFinalOnce: true };
  }
  await delay(1500);
  const allRuns = rows(await board(`/api/companies/${companyId}/heartbeat-runs?agentId=${agentId}&limit=100`));
  const runsFor = (id: string) => allRuns.filter(run =>
    run.issueId === id || run.nativeIssueId === id || object(run.contextSnapshot ?? {}).issueId === id);
  const runs = runsFor(string(issueId));
  const chatRuns = directChatIssueId ? runsFor(directChatIssueId) : [];
  assert.equal(runs.length, 2, "Unread follow-up must not create a third run"); assert.ok(runs.every(run => run.status === "succeeded"));
  if (workflowPickup) {
    assert.equal(chatRuns.length, 1, "One direct chat message must create exactly one native run");
    assert.equal(chatRuns[0]!.status, "succeeded");
    assert.equal(inlinePickupCount, 3, "Workflow must exercise both task pickups and one direct chat pickup");
    evidence.assignmentPickup = { startCursor: assignmentMailboxStartCursor, endCursor: assignmentMailboxCursor, assignmentReads: assignmentReadCount,
      inlineOffers: inlinePickupCount, totalPickups: runIds.length, assignmentReadsSkipped: inlinePickupCount };
    (evidence.assertions as Json[]).push({ assertion: "one-direct-chat-run", issueId: directChatIssueId,
      runId: chatRuns[0]!.id, count: chatRuns.length, status: chatRuns[0]!.status });
  }
  const completedRuns = await Promise.all([...runs, ...chatRuns].map(async run => object(await board(`/api/heartbeat-runs/${string(run.id)}`))));
  evidence.runs = completedRuns.map(run => ({ id: run.id, status: run.status, runtimeMode: run.runtimeMode, driverKind: run.driverKind,
    createdAt: run.createdAt, startedAt: run.startedAt, finishedAt: run.finishedAt,
    nativeInputSchema: object(object(run.runnerProfileJson).nativeExecutionInput).schema,
    finalizationPhase: object(run.resultJson ?? {}).finalizationPhase }));
  assert.equal(detectorError, false); evidence.detector = { syntheticContacts: detectorRequests, cadenceMs: 5000,
    signalMode: evidence.signalMode, secretUsed: false,
    realHooksInstalled: false, liveMuseCompatible: evidence.liveMuseDetectorCompatible };
  evidence.passed = true; step("passed", { nativeTurns: runIds.length, directChatReply: workflowPickup });
} catch (error) {
  evidence.passed = false; evidence.failure = { stage, observed: error instanceof Error ? error.message : "Unknown failure", classification: "requires diagnosis" };
  process.exitCode = 1;
} finally {
  if (detectorTimer) clearInterval(detectorTimer);
  await detectorFlight;
  cleanupDeadline = Date.now() + 30_000;
  const cleanup: Json = {};
  try {
    for (const runId of runIds) {
      const run = object(await board(`/api/heartbeat-runs/${runId}`));
      if (["queued", "running"].includes(String(run.status))) await board(`/api/heartbeat-runs/${runId}/cancel`, "POST", { cancellationRequestId: randomUUID() });
    }
    if (createdBindingId) {
      const connection = object(await board(bindingPath)), binding = connection.binding ? object(connection.binding) : undefined;
      assert.equal(binding?.id, createdBindingId, "Never revoke an unrelated connection during cleanup");
      if (binding && binding.status !== "revoked") await board(`${bindingPath}/revoke`, "POST", { bindingId: binding.id, generation: binding.generation, expectedRevision: binding.revision });
    } else cleanup.noAuthorityCreated = true;
    // Revocation deliberately removes all OAuth authority. The synthetic
    // detector is stopped locally; no post-revocation acknowledgement is forged.
    cleanup.authenticatedRemoteCleanup = "unconfirmed after strict revocation";
    cleanup.normalAuthorityRevoked = true; cleanup.syntheticDetectorStopped = true;
    if (createdBindingId) {
      const after = object(object(await board(bindingPath)).binding);
      assert.equal(after.id, createdBindingId);
      const stop = object(after.stop);
      cleanup.stopStatus = stop.status; cleanup.nativeEffectsUnknown = stop.nativeEffectsUnknown;
      if (stop.status !== "none" || after.uncertainOperations !== 0) cleanup.requiresOperatorReview = true;
    }
  } catch { cleanup.completed = false; cleanup.requiresOperatorReview = true; }
  if (workerHome) await rm(workerHome, { recursive: true, force: true });
  evidence.cleanup = cleanup; evidence.completedAt = new Date().toISOString();
  await writeFile(join(evidenceDirectory, "evidence.json"), JSON.stringify(evidence, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ synthetic: true, passed: evidence.passed === true, stage, evidence: join(evidenceDirectory, "evidence.json"), cleanup }));
}
