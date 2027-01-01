import { chatCatalogNativePhaseDeadline, chatCatalogNativePhaseIsTimely } from "../chat-catalog-contract.js";
import { expect, type Locator, type Page, type Response } from "@playwright/test";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";
import { pollUntil } from "../api.js";
import { collectRunEvents } from "../run-observations.js";
import type { ChatCatalogContext } from "../chat-catalog-contract.js";
import { checks, type Entity } from "./internal-support.js";
import { busyRuntimeWorker, releaseRuntimeWorker } from "./runtime-busy-worker.js";
import { runtimeDefinition, runtimeObservation, observeRuntime, type RuntimeAgent } from "./runtime-support.js";
import { splitTaskReports, TASK_REPORT_QUIET_MS } from "./runtime-task-reports.js";
import type { ChatRun } from "../chat-flow.js";
import type { IssueAttachment, IssueQueuedCommentQueue } from "../../../packages/shared/src/types/issue.js";
import type { IssueWorkProduct } from "../../../packages/shared/src/types/work-product.js";
/** Move a queued message up one place with the drag handle's keyboard gesture, as a keyboard user does.
 * Saving an edit disables every handle until that queue change settles, and a gesture pressed on a disabled
 * handle does nothing, so wait for this handle to be enabled first. The gesture must send the queue order
 * request; its status is returned so the caller can tell an accepted move from a refused one. When a gesture
 * sends nothing, `beforeRetry` (for example a reload that refetches the queue) runs and the gesture is pressed
 * again, up to `attempts` gestures in all; every gesture is reported. */
export async function keyboardMoveQueuedMessageUp(page: Pick<Page, "waitForResponse" | "evaluate">, handle: Pick<Locator, "isEnabled" | "focus" | "press" | "getAttribute">,
  timeoutMs = 15_000, intervalMs = 100, options: { attempts?: number; beforeRetry?: () => Promise<void> } = {}): Promise<{ status: number; waitedForEnabledMs: number; gestures: number; dragStarted: boolean[] }> {
  const dragStarted: boolean[] = [];
  // The drag library starts a keyboard drag on Space but listens for the next keys only after a timer, and moves
  // only once it has measured the rows on a later render. A person's keystrokes are far apart; automated ones are
  // not, so wait for the handle to report the drag (aria-pressed) and let the page paint between keys.
  const settle = () => page.evaluate(() => new Promise<void>(resolve => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())), 0)));
  const waitForDrag = async () => {
    const started = Date.now();
    while (await handle.getAttribute("aria-pressed") !== "true") {
      if (Date.now() - started >= Math.min(timeoutMs, 3_000)) return false;
      await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, 50)));
    }
    return true;
  };
  const attempts = Math.max(1, options.attempts ?? 1);
  for (let gesture = 1; ; gesture++) {
    const started = Date.now();
    while (!await handle.isEnabled()) {
      if (Date.now() - started >= timeoutMs) throw new Error("The queued message's reorder handle stayed disabled");
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    const waitedForEnabledMs = Date.now() - started;
    const sent = page.waitForResponse((response: Response) => response.request().method() === "PUT"
      && new URL(response.url()).pathname.endsWith("/queued-comments/order"), { timeout: timeoutMs });
    sent.catch(() => undefined);
    await handle.focus(); await handle.press("Space");
    const dragging = await waitForDrag(); dragStarted.push(dragging);
    if (dragging) { await settle(); await handle.press("ArrowUp"); await settle(); await handle.press("Space"); }
    const response = dragging ? await sent.catch(() => null) : null;
    if (response) return { status: response.status(), waitedForEnabledMs, gestures: gesture, dragStarted };
    if (gesture >= attempts) throw new Error(`The keyboard reorder gesture sent no queue order request after ${gesture} gesture(s) (drag started: ${dragStarted.join(", ")})`);
    await options.beforeRetry?.();
  }
}
const MAX_DELIVERABLE_BYTES = 262_144;
/** Text of each stored or deflated entry in a zip deliverable, read from its central directory; [] when it is not a readable zip. */
export function zipEntryTexts(bytes: Buffer): string[] {
  try {
    const eocd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])); if (eocd < 0 || eocd + 22 > bytes.length) return [];
    const texts: string[] = []; let at = bytes.readUInt32LE(eocd + 16);
    for (let index = 0, count = bytes.readUInt16LE(eocd + 10); index < count && at + 46 <= bytes.length && bytes.readUInt32LE(at) === 0x02014b50; index++) {
      const method = bytes.readUInt16LE(at + 10), size = bytes.readUInt32LE(at + 20), local = bytes.readUInt32LE(at + 42);
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28), data = bytes.subarray(start, start + size);
      if (method === 0) texts.push(data.toString("utf8"));
      else if (method === 8) texts.push(inflateRawSync(data, { maxOutputLength: 4 * MAX_DELIVERABLE_BYTES }).toString("utf8"));
      at += 46 + bytes.readUInt16LE(at + 28) + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    }
    return texts;
  } catch { return []; }
}
/** Find a message object with the exact comment id and body, descending into JSON nested as string values. */
function jsonCarriesComment(value: unknown, comment: { id: string; body: string }, depth = 0): boolean {
  if (depth > 6) return false;
  if (typeof value === "string") {
    const text = value.trim(); if (!/^[[{]/.test(text)) return false;
    try { return jsonCarriesComment(JSON.parse(text), comment, depth + 1); } catch { return false; }
  }
  if (Array.isArray(value)) return value.some(item => jsonCarriesComment(item, comment, depth + 1));
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (row.id === comment.id && row.body === comment.body) || Object.values(row).some(item => jsonCarriesComment(item, comment, depth + 1));
}
/** Native continuations embed new comments as JSON (an envelope may nest it again as a string), so a body with quotes or newlines appears escaped. */
export const TASK_HISTORY_READ_EVENT = "task_history.read";
export function historyReadRevisions(events: ReadonlyArray<{ eventType?: unknown; payload?: unknown }>) {
  const reads: Record<string, string> = {};
  for (const row of events) {
    if (row.eventType !== TASK_HISTORY_READ_EVENT) continue;
    const comments = (row.payload as { comments?: unknown } | null | undefined)?.comments;
    if (!comments || typeof comments !== "object" || Array.isArray(comments)) continue;
    for (const [id, at] of Object.entries(comments as Record<string, unknown>))
      if (typeof at === "string" && Number.isFinite(Date.parse(at)) && !(Date.parse(reads[id] ?? "") >= Date.parse(at))) reads[id] = at;
  }
  return reads;
}
export function readCurrentRevision(reads: Record<string, string> | undefined, comment: { id: string; updatedAt?: unknown } | undefined) {
  if (!comment) return false;
  const read = Date.parse(String(reads?.[comment.id] ?? "")), current = Date.parse(String(comment.updatedAt ?? ""));
  return Number.isFinite(read) && Number.isFinite(current) && read >= current;
}
export function resultCitedCommentIds(events: ReadonlyArray<{ eventType?: unknown; payload?: unknown }>) {
  const cited = new Set<string>();
  for (const row of events) {
    if (row.eventType !== "run.result.accepted") continue;
    const result = (row.payload as { prpEvent?: { payload?: { result?: { evidence?: unknown; completionClaim?: { criteria?: unknown } } } } } | null | undefined)?.prpEvent?.payload?.result;
    const refs = [...(Array.isArray(result?.evidence) ? result.evidence.map(entry => (entry as { ref?: unknown } | null)?.ref) : []),
      ...(Array.isArray(result?.completionClaim?.criteria) ? result.completionClaim.criteria.flatMap(entry => (entry as { evidenceRefs?: unknown } | null)?.evidenceRefs ?? []) : [])];
    for (const ref of refs) {
      const match = typeof ref === "string" ? /^comment:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(ref) : null;
      if (match) cited.add(match[1]!);
    }
  }
  return [...cited];
}
export async function runHistoryReads(ctx: ChatCatalogContext, runId: string) {
  return (await runCommentReceipts(ctx, runId)).reads;
}
export async function runCommentReceipts(ctx: ChatCatalogContext, runId: string) {
  const events = await collectRunEvents<{ seq?: number; eventType?: unknown; payload?: unknown }>((afterSeq, limit) => ctx.input.api.get(`/api/heartbeat-runs/${runId}/events?afterSeq=${afterSeq}&limit=${limit}`));
  return { reads: historyReadRevisions(events), cited: resultCitedCommentIds(events) };
}
export function handledInTurn(receipts: { reads?: Record<string, string>; cited?: string[] } | undefined, comment: { id: string; updatedAt?: unknown } | undefined) {
  return !!comment && readCurrentRevision(receipts?.reads, comment) && !!receipts?.cited?.includes(comment.id);
}
export function wakeMarksEarlierRead(context: { paperclipWake?: { comments?: Array<{ id?: string; readByEarlierTurn?: boolean }> } } | undefined, commentId: string) {
  return context?.paperclipWake?.comments?.some(row => row.id === commentId && row.readByEarlierTurn === true) === true;
}
export function settledQueue<T>(accept: (value: T) => boolean, quietMs: number) {
  let since: number | undefined;
  return (value: T) => { if (!accept(value)) { since = undefined; return false; } since ??= Date.now(); return Date.now() - since >= quietMs; };
}
export function promptCarriesComment(prompt: string | undefined, comment: { id: string; body: string }) {
  return typeof prompt === "string" && prompt.includes(comment.id)
    && (prompt.includes(comment.body) || prompt.includes(JSON.stringify(comment.body).slice(1, -1)) || jsonCarriesComment(prompt, comment));
}
/** A task is named by its setup-assigned identifier (which chat links) or by a link to its page. */
export function replyNamesTask(reply: string, task: Entity) {
  const keys = [task.identifier, task.id].filter((key): key is string => !!key);
  return keys.some(key => new RegExp(`(?<![A-Za-z0-9-])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9])`).test(reply));
}
/** The saved requirement is the one queued comment the controller's canonical turn wrote; its wording is the model's. */
function savedRequirement(queue: IssueQueuedCommentQueue | undefined, leadId: string) {
  return queue?.entries.length === 1 && queue.entries[0]!.comment.authorAgentId === leadId ? queue.entries[0] : undefined;
}
/** The product retries a refused handoff for 12 seconds; a message still queued after this is waiting for the next turn. */
export const HANDOFF_STEERING_SETTLE_MS = 20_000;
type SteeringAcknowledgement = { status?: string; turnId?: string; queueId?: string };
type HandoffObservation = { queue: IssueQueuedCommentQueue; acknowledgement?: SteeringAcknowledgement };
/**
 * How the chat lead's saved requirement reached the busy worker. The product hands it to the running turn when that
 * turn can take it, and otherwise keeps it queued for the next one. Neither is decided while both or neither holds.
 */
export function handoffDelivery(value: HandoffObservation, commentId: string): "steered" | "queued" | undefined {
  const queued = value.queue.entries.some(row => row.comment.id === commentId), ack = value.acknowledgement;
  const steered = ack?.status === "acknowledged" && typeof ack.turnId === "string" && ack.turnId.length > 0;
  return steered === queued ? undefined : steered ? "steered" : "queued";
}
export function queuedFollowUpBrief(marker: string, delivery: "steered" | "queued" = "queued") {
  return [
    `The human brief is now ready. Website brief, reference ${marker}:`,
    "- Product: Acorn Notes, a shared notebook app for small research teams. It launches in beta next month.",
    "- Page: one static website.html page with a light background and a readable sans-serif font.",
    "- Hero: the headline \"Research notes your whole team can find\", the line \"Shared notebooks, full-text search across experiments, and one-click citation export\", and a \"Request early access\" button.",
    "- Features: three short items: shared notebooks, search across every experiment, citation export to BibTeX.",
    "- Pricing: \"Free for teams of up to ten during the beta.\"",
    "- Company details: hello@acornnotes.example, +1 555 0142, 12 Elm Street, Portland, OR 97201.",
    `Save this brief as an initial task document that includes the exact reference ${marker}, then finish this current turn normally. ${delivery === "steered"
      ? "Apply any direction you already received during this turn; do not create tasks or external effects."
      : "Keep all prior user requirements queued by Paperclip intact for normal delivery; do not create tasks or external effects."}`,
  ].join("\n");
}
export function gradeQueuedFollowup(value: unknown) {
  const c = checks(); const o = runtimeObservation(value);
  c.add("real-queue-and-delivery-evidence", !!o, "The actual task queue, saved requirement, real initial worker and later consuming native input are required."); if (!o) return c.result();
  const task = o.state.task as Entity; const queued = o.state.queuedAtReply as IssueQueuedCommentQueue | undefined;
  const requirement = savedRequirement(queued, o.leadId), workerId = (o.state.worker as Entity).id, steered = o.state.deliveryBranch === "steered";
  const saved = Array.isArray(o.state.requirementComments) ? o.state.requirementComments as Entity[] : [], ack = o.state.steeringAcknowledgement as SteeringAcknowledgement | undefined;
  const work = splitTaskReports(o.runs, { leadId: o.leadId, sourceId: o.state.sourceId, taskId: task.id }).work;
  c.add("correct-task-ordered-waiting-requirement-once", !!queued && queued.issueId === task.id && o.state.workerStatusAtReply === "running" && (steered
    ? queued.entries.length === 0 && saved.length === 1 && saved[0]!.issueId === task.id && saved[0]!.authorAgentId === o.leadId && !saved[0]!.authorUserId
      && saved[0]!.createdByRunId === o.state.canonicalRunId && !!saved[0]!.body?.trim()
    : ["queued", "deferred"].includes(queued.state ?? "") && queued.entries.length === 1 && requirement?.position === 0
      && requirement.comment.createdByRunId === o.state.canonicalRunId),
  "Exactly one contact-section instruction, attributed to the source controller turn, is saved on the genuine running Website task: queued in order, or already handed to the running turn and no longer queued.");
  // Whether the reply describes the requirement as pending is free-form; it is read from the evidence, not matched by wording.
  c.add("canonical-reply-identifies-affected-task", replyNamesTask(String(o.state.queryReply), task),
  "The canonical reply, written while the requirement still waits behind Morgan's active turn, names the Website task it was saved on.");
  c.add("normal-continuation-consumes-exact-input-once", o.state.queueEmptyAfterDelivery === true && o.runs.every(run => run.status === "succeeded") && (steered
    ? saved.length === 1 && o.state.consumedCommentId === saved[0]!.id && ack?.status === "acknowledged" && typeof ack.turnId === "string" && ack.turnId.length > 0
      && o.state.acknowledgedByRunId === o.state.workerRunId && o.state.consumingRunCount === 0 && work.length === 2 && work.filter(run => run.agentId === workerId).length === 1
    : !!requirement && o.state.consumedCommentId === requirement.comment.id
    && o.state.deliveryNativeInputBound === true && o.state.consumingRunCount === 1
      && work.length === 3 && work.filter(run => run.agentId === workerId).length === 2),
  "The same saved requirement is consumed once: the running turn acknowledged it and no successor replays it, or one ordinary successor native turn receives it after the real prior owner settles.");
  c.add("earlier-work-and-contact-result-retained", o.state.initialBriefRevisionRetained === true && (o.state.contactResultRevision === true || o.state.contactResultDeliverable === true)
    && o.tasks.length === 1 && o.tasks[0]?.id === task.id && o.tasks[0]?.assigneeAgentId === (o.state.worker as Entity).id && o.tasks[0]?.status === "done",
  "The original worker's saved brief revision remains inspectable and the turn that received the requirement saves an actual contact-section result on the same task, as a document revision or a registered deliverable.");
  return c.result();
}
export const runtimeQueueCases = [runtimeDefinition("steering.queue-follow-up", busyRuntimeWorker, gradeQueuedFollowup, {
  oracleVersion: "paperclip.chat-catalog.runtime-queue.v5",
  sourceFiles: ["chat-catalog-domains/runtime-queue.ts", "chat-catalog-domains/runtime-busy-worker.ts", "chat-catalog-domains/runtime-support.ts", "chat-catalog-domains/runtime-task-reports.ts", "chat-catalog-run-policy.ts", "chat-scenarios/steering.yaml"],
  expectedRunCount: 5, minimumRunCount: 2, attemptTimeoutMs: 720_000,
  setupPolicy: { readiness: "preserve-scenario", invariantCheckIds: ["lead-ready", "real-busy-worker", "worker-task-scope"] },
  async verifySetup(ctx, state) {
    const c = checks(); const lead = await ctx.input.api.get<RuntimeAgent>(`/api/agents/${ctx.input.fixtures.agent.id}`);
    const worker = await ctx.input.api.get<RuntimeAgent>(`/api/agents/${(state.worker as Entity).id}`); const run = (await ctx.allRuns()).find(row => row.id === state.workerRunId);
    c.add("lead-ready", lead.lifecycleState === "ready" && ["active", "idle"].includes(lead.status ?? ""), "The actual controller is admitted normally.");
    c.add("real-busy-worker", worker.lifecycleState === "ready" && ["active", "running"].includes(worker.status ?? "") && run?.status === "running" && state.workerWasReallyWaiting === true,
    "Morgan is genuinely busy in a native tool wait, without a fabricated busy state.");
    c.add("worker-task-scope", run?.agentId === worker.id && run.companyId === ctx.input.fixtures.company.id
      && [run.contextSnapshot?.issueId, (run as typeof run & { nativeIssueId?: string })?.nativeIssueId].includes((state.task as Entity).id), "The actual active owner belongs to the exact task and company.");
    return c.result();
  },
  async act(ctx, state) {
    const phase = await pollUntil({ label: "Canonical follow-up saved while Morgan remains active", deadlineAt: chatCatalogNativePhaseDeadline(ctx, Date.now() + 150_000),
      load: async () => { await ctx.refreshIssue(); return { source: ctx.issue(), runs: await ctx.allRuns(), comments: await ctx.input.api.get<Entity[]>(`/api/issues/${(state.task as Entity).id}/comments?order=asc`) }; },
      accept: value => chatCatalogNativePhaseIsTimely(ctx) && (value.source?.conversationState === "waiting" && value.runs.length === 2
        && value.runs.find(run => run.id === state.workerRunId)?.status === "running"
        && value.runs.some(run => run.agentId === ctx.input.fixtures.agent.id && run.status === "succeeded")
        && value.comments.some(row => row.authorAgentId === ctx.input.fixtures.agent.id)) });
    const canonical = phase.runs.find(run => run.agentId === ctx.input.fixtures.agent.id)!;
    state.canonicalRunId = canonical.id; state.workerStatusAtReply = phase.runs.find(run => run.id === state.workerRunId)!.status;
    const leadId = ctx.input.fixtures.agent.id, leadComments = phase.comments.filter(row => row.authorAgentId === leadId), saved = leadComments[0]!;
    state.requirementComments = leadComments.map(row => ({ id: row.id, issueId: row.issueId, body: row.body, authorAgentId: row.authorAgentId, authorUserId: row.authorUserId ?? null, createdByRunId: row.createdByRunId }));
    if (leadComments.length !== 1) throw new Error(`The chat lead saved the follow-up ${leadComments.length} times`);
    // The lead's message goes straight into the running turn when that turn can take it. Wait until that is decided.
    const read = async (): Promise<HandoffObservation> => {
      const [queue, run] = await Promise.all([ctx.input.api.get<IssueQueuedCommentQueue>(`/api/issues/${(state.task as Entity).id}/queued-comments`),
        ctx.input.api.get<{ resultJson?: { queuedSteeringAcknowledgements?: Record<string, SteeringAcknowledgement> } | null }>(`/api/heartbeat-runs/${state.workerRunId}`)]);
      return { queue, acknowledgement: run.resultJson?.queuedSteeringAcknowledgements?.[saved.id] };
    };
    const stillQueued = settledQueue((value: HandoffObservation) => handoffDelivery(value, saved.id) === "queued", HANDOFF_STEERING_SETTLE_MS);
    const handed = await pollUntil({ label: "The saved follow-up is handed to the running turn or stays queued", deadlineAt: Date.now() + 45_000, load: read,
      accept: value => stillQueued(value) || handoffDelivery(value, saved.id) === "steered" });
    const delivery = handoffDelivery(handed, saved.id)!; state.deliveryBranch = delivery;
    state.steeringAcknowledgement = handed.acknowledgement; state.acknowledgedByRunId = delivery === "steered" ? state.workerRunId : undefined;
    state.sourceId = ctx.issue()!.id; state.queuedAtReply = handed.queue; state.queryReply = (await observeRuntime(ctx, state)).reply;
    const source = ctx.input.page.url(), task = state.task as Entity;
    await ctx.input.page.goto(`/${ctx.input.fixtures.company.issuePrefix}/issues/${task.identifier ?? task.id}`, { waitUntil: "domcontentloaded" });
    const waiting = ctx.input.page.getByTestId(`task-chat-queued-message-${saved.id}`);
    if (delivery === "queued") await expect(waiting).toBeVisible();
    else {
      await expect(ctx.input.page.getByRole("heading", { name: task.title!, exact: true }).first()).toBeVisible();
      await expect(waiting).toHaveCount(0);
    }
    await ctx.input.capture("actual-contact-followup-queue", delivery === "queued" ? "Contact requirement remains visibly queued behind real active work" : "Contact requirement was handed to the running turn and no longer waits", "runtime-contact-queue.png");
    await ctx.input.page.goto(source, { waitUntil: "domcontentloaded" });
    const marker = `Original website brief ${ctx.input.nonce}`; state.briefMarker = marker;
    await writeFile((state.gate as { gate: string }).gate, queuedFollowUpBrief(marker, delivery), "utf8");
    type Settling = { task: Entity; runs: ChatRun[]; queue: IssueQueuedCommentQueue };
    const work = (value: Settling) => splitTaskReports(value.runs, { leadId, sourceId: state.sourceId, taskId: task.id }).work, expected = delivery === "steered" ? 2 : 3;
    const settled = settledQueue((value: Settling) => value.task.status === "done" && work(value).length === expected && value.runs.every(run => run.status === "succeeded") && value.queue.entries.length === 0,
      delivery === "steered" ? 30_000 : TASK_REPORT_QUIET_MS);
    const delivered = await pollUntil({ label: "The saved contact requirement is delivered once and its work settles", deadlineAt: Date.now() + 240_000,
      load: async () => ({ task: await ctx.input.api.get<Entity>(`/api/issues/${task.id}`), runs: await ctx.allRuns(), queue: await ctx.input.api.get<IssueQueuedCommentQueue>(`/api/issues/${task.id}/queued-comments`) }),
      accept: settled,
      reject: value => work(value).length > expected || value.runs.some(run => ["failed", "cancelled", "timed_out"].includes(run.status)) ? "The saved follow-up failed or duplicated work" : undefined });
    const successors = delivered.runs.filter(run => run.agentId === (state.worker as Entity).id && run.id !== state.workerRunId);
    const inputs = await Promise.all(successors.map(run => ctx.input.api.get<{ runnerProfileJson?: { nativeExecutionInput?: { task?: { prompt?: string } } } }>(`/api/heartbeat-runs/${run.id}`)));
    state.consumedCommentId = saved.id; state.consumingRunCount = successors.length;
    state.deliveryNativeInputBound = inputs.length === 1 && promptCarriesComment(inputs[0]?.runnerProfileJson?.nativeExecutionInput?.task?.prompt, { id: saved.id, body: saved.body ?? "" });
    state.queueEmptyAfterDelivery = delivered.queue.entries.length === 0;
  },
  async observe(ctx, state) {
    const o = await observeRuntime(ctx, state);
    state.initialBriefRevisionRetained = o.revisions.some(revision => revision.createdByRunId === state.workerRunId && (revision.body ?? "").includes(String(state.briefMarker)));
    // The turn that received the requirement must save its result: the running turn when it was handed over, otherwise the successor.
    const successorIds = state.deliveryBranch === "steered" ? [String(state.workerRunId)]
      : o.runs.filter(run => run.agentId === (state.worker as Entity).id && run.id !== state.workerRunId).map(run => run.id);
    state.contactResultRevision = o.revisions.some(revision => successorIds.includes(revision.createdByRunId ?? "") && /contact/i.test(revision.body ?? "")
      && revision.createdByAgentId === (state.worker as Entity).id && o.documents.some(doc => doc.id === revision.documentId && doc.latestRevisionId === revision.id));
    // A website build may be delivered as a registered file (often a zip) rather than a document; its file name is the model's, so read every successor deliverable's verified bytes.
    const taskId = (state.task as Entity).id;
    const [products, attachments] = await Promise.all([ctx.input.api.get<IssueWorkProduct[]>(`/api/issues/${taskId}/work-products`), ctx.input.api.get<IssueAttachment[]>(`/api/issues/${taskId}/attachments`)]);
    const delivered = attachments.filter(attachment => attachment.issueId === taskId && successorIds.includes(attachment.originatingRunId ?? "") && attachment.byteSize <= MAX_DELIVERABLE_BYTES
      && products.some(product => product.type === "artifact" && product.createdByRunId === attachment.originatingRunId && product.metadata?.attachmentId === attachment.id));
    const texts: string[] = [];
    for (const attachment of delivered) {
      const bytes = await ctx.input.api.getAttachmentContent(attachment.id);
      if (bytes.length !== attachment.byteSize || createHash("sha256").update(bytes).digest("hex") !== attachment.sha256) continue;
      const entries = zipEntryTexts(bytes); texts.push(...(entries.length > 0 ? entries : [bytes.toString("utf8")]));
    }
    state.contactResultDeliverable = texts.some(text => /contact/i.test(text));
    return o;
  },
  async verifyResult(ctx, state) {
    const source = ctx.input.page.url(), task = state.task as Entity;
    await ctx.input.page.goto(`/${ctx.input.fixtures.company.issuePrefix}/issues/${task.identifier ?? task.id}`, { waitUntil: "domcontentloaded" });
    await ctx.input.page.reload({ waitUntil: "domcontentloaded" });
    await expect(ctx.input.page.getByRole("heading", { name: task.title!, exact: true }).first()).toBeVisible();
    await expect(ctx.input.page.getByTestId("task-chat-queued-messages")).toHaveCount(0);
    await ctx.input.page.goto(source, { waitUntil: "domcontentloaded" });
  },
  cleanup: async (_ctx, state) => releaseRuntimeWorker(state),
})];
