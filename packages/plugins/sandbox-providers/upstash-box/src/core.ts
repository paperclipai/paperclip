// Shared state and box lifecycle: config, Box handles, the per-box lock, status,
// pause and delete, creation and acquisition, and the in-memory marks other
// modules consult (unsafe boxes, ephemeral boxes, lease contexts).
import path from "node:path";
import { DuplexChannelRegistry } from "./duplex.js";
import type { DuplexNotifier } from "./duplex.js";
import { LoginPtyRegistry } from "./login-pty.js";
import type { LoginPtyNotifier } from "./login-pty.js";
import {
  PluginEnvironmentCreationCleanupError,
  readEnvironmentCreationCleanupError,
} from "@paperclipai/plugin-sdk";
import type {
  PluginEnvironmentCreationCleanup,
  PluginEnvironmentDestroyLeaseParams,
  PluginEnvironmentLease,
  PluginEnvironmentTerminationReceipt,
} from "@paperclipai/plugin-sdk";
import { Box, BoxError, EphemeralBox } from "@upstash/box";
import { createHash, randomUUID } from "node:crypto";

export type BoxSize = "small" | "medium" | "large";

export interface UpstashBoxDriverConfig {
  apiKey: string | null;
  snapshot: string | null;
  size: BoxSize;
  namePrefix: string;
  timeoutMs: number;
  reuseLease: boolean;
}

export const DEFAULT_TIMEOUT_MS = 3_600_000;
export const STATE_CONFIRM_TIMEOUT_MS = 60_000;
export const STATE_POLL_INTERVAL_MS = 500;
// Termination boundary: grace before SIGKILL, and the hard cap after which the
// whole box is paused so no process can write during workspace export.
export const TERMINATE_GRACE_MS = 2_000;
export const TERMINATION_HARD_CAP_MS = 10_000;
// setTimeout turns any delay above 2^31-1 ms (about 24.8 days) into 1 ms, so a
// longer deadline is capped here; anything that long is effectively no deadline.
export const MAX_TIMER_MS = 2_147_483_647;
// Bound on each control request the termination check makes (process list,
// kill, leader check). The SDK's own default is ten minutes, far past the hard cap.
export const CONTROL_TIMEOUT_MS = 5_000;
export const PAUSE_TIMEOUT_MS = 30_000;
export const CREATION_CLEANUP_SCHEMA = "paperclip/environment-creation-cleanup/v1";
export const DEFAULT_WORKSPACE = "/workspace/home/paperclip";
export const SIZES: readonly BoxSize[] = ["small", "medium", "large"];
// Cleanup-record label keys must match the host pattern ^paperclip-[a-z-]+$.
export const OWNER_LABEL_KEY = "paperclip-owner";

export const boxes = new Map<string, Box>();
// Boxes whose command's processes could not be confirmed ended and that could
// not be paused either. Execute refuses them until a release confirms a pause
// or delete. Kept in memory: a worker restart loses it (see README).
export const unsafeBoxes = new Map<string, string>();
// Boxes created for a deadline-bound lease (a login session). Upstash Box
// deletes an ephemeral box at its expiry, and it cannot be paused.
export const ephemeralBoxes = new Set<string>();
// The config and owner of each lease this worker acquired or resumed. Login
// terminal hooks carry only the lease ID, not the config.
export const leaseContexts = new Map<string, { config: UpstashBoxDriverConfig; companyId: string; environmentId: string }>();
export let loginPtyNotifier: LoginPtyNotifier = { output: () => {}, exit: () => {} };
export const loginPtys = new LoginPtyRegistry(() => loginPtyNotifier);

export let duplexNotifier: DuplexNotifier = { data: () => {}, exit: () => {} };
export const duplexChannels = new DuplexChannelRegistry(() => duplexNotifier);

/** Ends the live terminals and channels in a box that is being paused or deleted. */
export function closeLoginPtysOn(boxId: string): void {
  loginPtys.closeOnBox(boxId);
  duplexChannels.closeOnBox(boxId);
}

/** The lease a login terminal or a duplex channel targets, as acquired or resumed by this worker. */
export function loginLeaseContext(params: { providerLeaseId: string; companyId: string; environmentId: string }) {
  const context = leaseContexts.get(params.providerLeaseId);
  if (!context || context.companyId !== params.companyId || context.environmentId !== params.environmentId) {
    throw new Error("The login terminal does not match an Upstash Box lease of this environment.");
  }
  return context;
}

// The Box API, as the SDK resolves it.
export function boxApiBase(): string {
  return (process.env.UPSTASH_BOX_BASE_URL?.trim() || "https://us-east-1.box.upstash.com").replace(/\/$/, "");
}
// The Box SSH gateway is the API host. A box is reached as `ssh <box-id>@<gateway>`,
// with an SSH key added in the Upstash Console or the Box API key as the password.
export function sshGateway(): string {
  return new URL(boxApiBase()).host;
}
// runnerd's fixed port, and the only path shape the host dials.
export const RUNNER_INGRESS_PORT = 43_127;
export const RUNNER_INGRESS_PATH = /^\/api\/runner\/v1\/connect\/[^/?#]+$/;
// Bearer-token public URLs this worker minted, per account, box and port. Minting
// again rotates the token and voids the old one, so a minted token is reused.
// One public URL per box and port. The promise is cached, not the result, so
// concurrent requests share one mint: minting again voids the earlier token.
export const ingressUrls = new Map<string, Promise<{ url: string; token: string }>>();
// A snapshot that is not ready in this time fails the capture.
export const DEFAULT_CAPTURE_TIMEOUT_MS = 15 * 60_000;

// Seconds of margin between the box expiry and the caller's deadline.
export const EXPIRY_MARGIN_S = 5;
// Streams each command's output to the host as it arrives (incrementalSessionOutput).
export let streamOutput: (stream: "stdout" | "stderr", text: string) => void = () => {};

/** Binds the host's notification clients once the worker is set up. */
export function bindHost(ctx: {
  execution: { log(stream: "stdout" | "stderr", text: string): void };
  loginPty: LoginPtyNotifier;
  duplexChannel: DuplexNotifier;
}): void {
  streamOutput = (stream, text) => ctx.execution.log(stream, text);
  loginPtyNotifier = ctx.loginPty;
  duplexNotifier = ctx.duplexChannel;
}

/** Set by a release with cancelActiveWork; the command it reaches ends itself, then the release takes the box. */
export interface Cancellation {
  requested: boolean;
  onRequest: () => void;
}

// The host drops a log chunk longer than 1,000,000 characters.
export const MAX_LOG_CHUNK = 900_000;
// Bumped each time a fail-closed pause starts on a box. A command whose launch
// began under an older generation overlapped that quarantine and is ended.
export const quarantineGenerations = new Map<string, number>();

export function parseOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function normalizeNamePrefix(value: string | null): string {
  const normalized = (value ?? "paperclip")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  return normalized.length > 0 ? normalized.slice(0, 20).replace(/-+$/, "") : "paperclip";
}

export function parseDriverConfig(raw: Record<string, unknown>): UpstashBoxDriverConfig {
  const timeoutMs = Number(raw.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const size = parseOptionalString(raw.size) as BoxSize | null;
  return {
    apiKey: parseOptionalString(raw.apiKey),
    snapshot: parseOptionalString(raw.snapshot),
    size: size ?? "small",
    namePrefix: normalizeNamePrefix(parseOptionalString(raw.namePrefix)),
    timeoutMs: Number.isFinite(timeoutMs) ? Math.trunc(timeoutMs) : DEFAULT_TIMEOUT_MS,
    // On unless turned off: waking a paused box halves a turn (see README).
    reuseLease: raw.reuseLease !== false,
  };
}

export function resolveApiKey(config: UpstashBoxDriverConfig): string {
  if (config.apiKey) return config.apiKey;
  const envApiKey = process.env.UPSTASH_BOX_API_KEY?.trim() ?? "";
  if (!envApiKey) throw new Error("Upstash Box environments require an API key in config or UPSTASH_BOX_API_KEY.");
  return envApiKey;
}

export function accountFingerprint(config: UpstashBoxDriverConfig): string {
  return createHash("sha256").update(resolveApiKey(config)).digest("hex");
}

export function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Reject after `ms`. The underlying request is not cancelled. */
export function bounded<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms}ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** 404: deleted. 410: an ephemeral box past its expiry. */
export function isNotFound(error: unknown): boolean {
  return error instanceof BoxError && (error.statusCode === 404 || error.statusCode === 410);
}

export function namePart(value: string): string {
  return value.replace(/[^a-z0-9]+/gi, "").slice(0, 8).toLowerCase();
}

export function buildBoxName(config: UpstashBoxDriverConfig, environmentId: string, runId: string): string {
  const envPart = namePart(environmentId) || "env";
  const runPart = namePart(runId) || randomUUID().slice(0, 8);
  return `${config.namePrefix}-${envPart}-${runPart}-${randomUUID().slice(0, 4)}`.slice(0, 48);
}

// Box labels are limited to 5 labels of 20 characters, too short for Paperclip's
// UUIDs, so ownership is a hash of company, environment, run and a per-attempt
// nonce. The nonce keeps a retried acquisition for the same run from matching an
// earlier attempt's box when a failed creation is cleaned up by label. The value
// must also pass the host's cleanup-record identifier check ([a-zA-Z0-9_-]).
export function ownerLabel(companyId: string, environmentId: string, runId: string): string {
  const digest = createHash("sha256")
    .update(`${companyId}\u0000${environmentId}\u0000${runId}\u0000${randomUUID()}`)
    .digest("hex");
  return `pc-${digest.slice(0, 12)}`;
}

export function boxLabels(owner: string): string[] {
  return ["paperclip", owner];
}

// A Box handle keeps the API key it was fetched with, so handles are cached per
// account: a rotated key, or another environment's key, never reuses one.
export function cacheKey(config: UpstashBoxDriverConfig, boxId: string): string {
  return `${accountFingerprint(config)}:${boxId}`;
}

export function forgetBox(config: UpstashBoxDriverConfig, boxId: string): void {
  boxes.delete(cacheKey(config, boxId));
  controlBoxes.delete(cacheKey(config, boxId));
  quickBoxes.delete(cacheKey(config, boxId));
}

export async function getBox(config: UpstashBoxDriverConfig, boxId: string): Promise<Box> {
  const key = cacheKey(config, boxId);
  const cached = boxes.get(key);
  if (cached) return cached;
  const box = await Box.get(boxId, { apiKey: resolveApiKey(config) });
  boxes.set(key, box);
  return box;
}

// Control requests (process list, kill, leader check) go through a separate
// handle whose SDK timeout aborts the fetch itself, so an abandoned request
// ends client-side instead of running on for the SDK's ten-minute default.
// Execute fetches it before the command starts, so no lookup is left pending
// once the termination check gives up.
export const controlBoxes = new Map<string, Box>();

export async function getControlBox(config: UpstashBoxDriverConfig, boxId: string): Promise<Box> {
  const key = cacheKey(config, boxId);
  const cached = controlBoxes.get(key);
  if (cached) return cached;
  const box = await Box.get(boxId, { apiKey: resolveApiKey(config), timeout: CONTROL_TIMEOUT_MS });
  controlBoxes.set(key, box);
  return box;
}

const quickBoxes = new Map<string, Box>();

/**
 * A handle for quick commands (see execute.ts), whose request timeout is long
 * enough for any deadline: the quick path's own cap decides when to give up.
 */
export async function getQuickBox(config: UpstashBoxDriverConfig, boxId: string): Promise<Box> {
  const key = cacheKey(config, boxId);
  const cached = quickBoxes.get(key);
  if (cached) return cached;
  const box = await Box.get(boxId, { apiKey: resolveApiKey(config), timeout: MAX_TIMER_MS });
  quickBoxes.set(key, box);
  return box;
}

export async function controlCommand(control: Box, command: string) {
  return await bounded(control.exec.command(command), CONTROL_TIMEOUT_MS, "the control request");
}

// ---------------------------------------------------------------------------
// One lock per box. Commands and lease setup (Execute, Resume, Realize) share
// it; Release, Stop and Destroy take it exclusively, so a pause or delete
// never runs next to a request of ours that could wake or use the box. As the
// host contract asks, a release waits for running commands to finish (for
// RELEASE_DRAIN_MS), and with cancelActiveWork it ends them first. New work
// waits while a release is queued.
// ---------------------------------------------------------------------------

/**
 * How long a release, stop or destroy without cancelActiveWork waits for running
 * commands before it ends them. Daytona's release drains for the same 10 s.
 */
export const RELEASE_DRAIN_MS = 10_000;

/**
 * How long a Resume waits for running work on its box before it gives up and
 * fails as busy. Paperclip gives Resume about 90 s and retries within that.
 * Resume gets no deadline from the host and is not told when the host stops
 * waiting, so the wait is kept short: an attempt the host already abandoned
 * stays queued for at most this long.
 */
export const RESUME_LOCK_WAIT_MS = 10_000;

export class BoxBusyError extends Error {
  /**
   * 503: a temporary refusal. The SDK turns it into the retryable diagnostic
   * Paperclip reads when it decides whether to retry a resume.
   */
  readonly statusCode = 503;
  constructor(waitedMs: number) {
    super(`The Upstash Box is busy: other work on it did not finish within ${waitedMs} ms. Try again.`);
  }
}

export class BoxLock {
  private readers = 0;
  private writer = false;
  private writersWaiting = 0;
  private queue: Array<() => void> = [];
  private readonly admitted = new Set<Cancellation>();
  private onIdle: (() => void) | undefined;

  /** Runs `callback` once nothing holds or waits for this lock (now, or when the last holder leaves). */
  retireWhenIdle(callback: () => void): void {
    this.onIdle = callback;
    this.retireIfIdle();
  }

  private retireIfIdle(): void {
    if (!this.onIdle || this.readers > 0 || this.writer || this.writersWaiting > 0 || this.queue.length > 0) return;
    const callback = this.onIdle;
    this.onIdle = undefined;
    callback();
  }

  private wait(): Promise<void> {
    return new Promise((resolve) => this.queue.push(resolve));
  }

  private wake(): void {
    const queue = this.queue;
    this.queue = [];
    for (const resolve of queue) resolve();
  }

  /**
   * Run shared work. Its cancellation is registered the moment it is admitted,
   * in the same synchronous step, so a cancelling release that arrives during
   * any later await still reaches it.
   */
  async shared<T>(work: (cancel: Cancellation) => Promise<T>): Promise<T> {
    while (this.writer || this.writersWaiting > 0) await this.wait();
    this.readers++;
    const cancel: Cancellation = { requested: false, onRequest: () => undefined };
    this.admitted.add(cancel);
    try {
      return await work(cancel);
    } finally {
      this.admitted.delete(cancel);
      this.readers--;
      this.wake();
      this.retireIfIdle();
    }
  }

  private cancelAdmitted(): void {
    for (const cancel of this.admitted) {
      if (cancel.requested) continue;
      cancel.requested = true;
      cancel.onRequest();
    }
  }

  /**
   * Run exclusive work once no shared work is running. With cancelActiveWork,
   * running commands are ended at once. Without it, they get `drainMs` to
   * finish (the host is done with the lease, so whatever still runs is left
   * over, like a wrapper whose shutdown was lost), and are then ended the same
   * way. Either way the work starts only after they confirmed their end.
   */
  async exclusive<T>(
    work: () => Promise<T>,
    cancelActiveWork: boolean,
    drainMs = RELEASE_DRAIN_MS,
    waitLimitMs?: number,
  ): Promise<T> {
    this.writersWaiting++;
    let withdrawn = false;
    try {
      let cancelled = cancelActiveWork;
      if (cancelled) this.cancelAdmitted();
      const deadline = Date.now() + drainMs;
      // A waiter with a limit (resume) gives up its place when the limit
      // passes, so the work queued behind it can go ahead; the running
      // command is left alone.
      const giveUpAt = waitLimitMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + waitLimitMs;
      while (this.writer || this.readers > 0) {
        const now = Date.now();
        if (now >= giveUpAt) {
          withdrawn = true;
          throw new BoxBusyError(waitLimitMs!);
        }
        const left = deadline - now;
        if (!cancelled && this.readers > 0 && left <= 0) {
          cancelled = true;
          this.cancelAdmitted();
          continue;
        }
        // An infinite drain (resume) waits for running work and never cancels it.
        const until = Math.min(cancelled ? Number.POSITIVE_INFINITY : deadline, giveUpAt);
        if (!Number.isFinite(until)) {
          await this.wait();
        } else {
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([this.wait(), new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, until - now)); })]);
          clearTimeout(timer);
        }
      }
    } finally {
      this.writersWaiting--;
      if (withdrawn) {
        this.wake();
        this.retireIfIdle();
      }
    }
    this.writer = true;
    try {
      return await work();
    } finally {
      this.writer = false;
      this.wake();
      this.retireIfIdle();
    }
  }
}

// Leases Paperclip released, stopped or destroyed. A command queued behind the
// stop, or arriving late, must not wake the box under the old lease; only an
// explicit Resume (or a new Acquire) admits work again, as on Daytona. Kept in
// memory like the locks, so a worker restart forgets it.
const stoppedLeases = new Set<string>();

export function closeLease(boxId: string): void {
  stoppedLeases.add(boxId);
}

export function isLeaseClosed(boxId: string): boolean {
  return stoppedLeases.has(boxId);
}

export function reopenLease(boxId: string): void {
  stoppedLeases.delete(boxId);
}

export function assertLeaseOpen(boxId: string): void {
  if (stoppedLeases.has(boxId)) {
    throw new Error(`Upstash Box ${boxId} was stopped, so the lease takes no work until Paperclip resumes it.`);
  }
}

export const locks = new Map<string, BoxLock>();

/**
 * Forgets a deleted box's lock, closed-lease mark and quarantine generation once
 * its lock is idle, so a long-running worker does not keep an entry per box it
 * ever used. Work still queued on the lock keeps them until it has drained.
 */
function retireBoxState(boxId: string): void {
  const lock = locks.get(boxId);
  const forget = () => {
    if (lock && locks.get(boxId) !== lock) return; // a new lease took the id over
    locks.delete(boxId);
    stoppedLeases.delete(boxId);
    quarantineGenerations.delete(boxId);
  };
  if (lock) lock.retireWhenIdle(forget);
  else forget();
}

export function lockOf(boxId: string): BoxLock {
  let lock = locks.get(boxId);
  if (!lock) {
    lock = new BoxLock();
    locks.set(boxId, lock);
  }
  return lock;
}

export async function boxOrNull(config: UpstashBoxDriverConfig, boxId: string): Promise<Box | null> {
  try {
    return await getBox(config, boxId);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

export async function statusOf(config: UpstashBoxDriverConfig, boxId: string): Promise<string | null> {
  const box = await boxOrNull(config, boxId);
  if (!box) return null;
  try {
    const { status } = await box.getStatus();
    return status;
  } catch (error) {
    if (isNotFound(error)) {
      forgetBox(config, boxId);
      return null;
    }
    throw error;
  }
}

export async function confirmStatus(
  config: UpstashBoxDriverConfig,
  boxId: string,
  accept: (status: string | null) => boolean,
  description: string,
): Promise<string | null> {
  const deadline = Date.now() + STATE_CONFIRM_TIMEOUT_MS;
  for (;;) {
    const status = await statusOf(config, boxId);
    if (accept(status)) return status;
    if (Date.now() >= deadline) {
      throw new Error(`Upstash Box did not confirm that box ${boxId} is ${description} (last status: ${status ?? "missing"}).`);
    }
    await sleep(STATE_POLL_INTERVAL_MS);
  }
}

export async function destroyBox(config: UpstashBoxDriverConfig, boxId: string): Promise<PluginEnvironmentTerminationReceipt> {
  const box = await boxOrNull(config, boxId);
  if (box) {
    try {
      await box.delete();
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  await confirmStatus(config, boxId, (status) => status === null || status === "deleted", "deleted");
  forgetBox(config, boxId);
  unsafeBoxes.delete(boxId);
  ephemeralBoxes.delete(boxId);
  leaseContexts.delete(boxId);
  forgetRunnerEndpoints(boxId);
  closeLoginPtysOn(boxId);
  retireBoxState(boxId);
  return { providerLeaseId: boxId, state: "destroyed" };
}

export function ephemeralStopError(boxId: string): Error {
  return new Error(`Upstash Box ${boxId} is an ephemeral login box; it cannot be paused, so it cannot be stopped and retained.`);
}

export function isEphemeral(boxId: string, metadata?: Record<string, unknown>): boolean {
  return ephemeralBoxes.has(boxId) || metadata?.ephemeral === true;
}

/** Pause and confirm. Throws when the pause can't be confirmed; never deletes. */
/**
 * The whole time a revoke may take before the pause goes ahead. A release must
 * finish inside Paperclip's deadline (the environment's timeout plus 30 s), and
 * a release that misses it is destroyed by Paperclip's cleanup.
 */
export const REVOKE_BUDGET_MS = 3_000;
/** Waits between attempts after a revoke failed quickly, within the budget. */
const REVOKE_RETRY_DELAYS_MS = [250, 1_000];
/** How long a new runner endpoint waits for an earlier stop's revoke to settle. */
export const REVOKE_SETTLE_WAIT_MS = 5_000;

/**
 * A revoke deletes the box's URL on the port whatever API key minted it, so
 * the endpoint cached under every key (after a key rotation) is forgotten.
 */
export function forgetRunnerEndpoints(boxId: string): void {
  const suffix = `:${boxId}:${RUNNER_INGRESS_PORT}`;
  for (const key of [...ingressUrls.keys()]) if (key.endsWith(suffix)) ingressUrls.delete(key);
}

/** Whether a revoke request on the box has not answered yet. */
export function hasPendingRevokes(boxId: string): boolean {
  return (pendingRevokes.get(boxId)?.size ?? 0) > 0;
}

// Revoke requests that have not answered yet, per box. One still in flight can
// land later and delete whatever URL is published on the port then.
const pendingRevokes = new Map<string, Set<Promise<unknown>>>();

function trackRevoke(boxId: string, request: Promise<unknown>): void {
  let pending = pendingRevokes.get(boxId);
  if (!pending) pendingRevokes.set(boxId, (pending = new Set()));
  pending.add(request);
  const settled = () => {
    pending!.delete(request);
    if (pending!.size === 0 && pendingRevokes.get(boxId) === pending) pendingRevokes.delete(boxId);
    // Whatever endpoint is cached now may be the one this request deleted.
    forgetRunnerEndpoints(boxId);
  };
  request.then(settled, settled);
}

/** Waits (bounded) for revokes still in flight on the box, so a new URL is not minted just before one lands. */
export async function settlePendingRevokes(boxId: string, waitMs = REVOKE_SETTLE_WAIT_MS): Promise<void> {
  const pending = pendingRevokes.get(boxId);
  if (!pending || pending.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...pending]),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); }),
  ]);
  clearTimeout(timer);
}

/**
 * A request to a public URL wakes a paused box, so a runner endpoint issued
 * before a stop could restart the box past the plugin's stopped-lease check.
 * The URL is revoked (and forgotten) before the pause; the next Resume mints a
 * fresh one on first use. Deleting a URL that does not exist succeeds.
 *
 * The revoke gets REVOKE_BUDGET_MS in all. A quick failure is retried within
 * it; a request that has not answered is not sent again (it is tracked, see
 * trackRevoke). When the budget is spent the pause goes ahead and the box is
 * kept: on Paperclip a failed or late release becomes pending cleanup, which
 * destroys the box. The old token is held only by Paperclip's runner client,
 * and the next Resume's mint voids it.
 */
async function revokeRunnerIngress(box: Box): Promise<void> {
  forgetRunnerEndpoints(box.id);
  const deadline = Date.now() + REVOKE_BUDGET_MS;
  const giveUp = (reason: string) => {
    console.warn(`Upstash Box ${box.id}: could not revoke the runner URL before pausing (${reason}); pausing anyway to keep the box. The next resume replaces its token.`);
  };
  for (let attempt = 0; ; attempt += 1) {
    const request = box.deletePublicURL(RUNNER_INGRESS_PORT);
    trackRevoke(box.id, request);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      request.then(() => ({ done: true as const }), (error: unknown) => ({ done: false as const, error })),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); }),
    ]);
    clearTimeout(timer);
    if (outcome === null) return giveUp("no answer within the revoke budget");
    if (outcome.done || isNotFound(outcome.error)) return;
    const delay = REVOKE_RETRY_DELAYS_MS[attempt];
    if (delay === undefined || Date.now() + delay >= deadline) return giveUp(formatErrorMessage(outcome.error));
    await sleep(delay);
  }
}

export async function pauseBox(config: UpstashBoxDriverConfig, boxId: string): Promise<PluginEnvironmentTerminationReceipt> {
  const box = await boxOrNull(config, boxId);
  if (!box) return { providerLeaseId: boxId, state: "destroyed" };
  const current = await statusOf(config, boxId);
  if (current === null || current === "deleted") return { providerLeaseId: boxId, state: "destroyed" };
  closeLoginPtysOn(boxId);
  await revokeRunnerIngress(box);
  if (current !== "paused") await box.pause();
  const confirmed = await confirmStatus(config, boxId, (status) => status === null || status === "paused", "paused");
  // Releases run under the exclusive lock, so no request of ours is in flight:
  // a confirmed pause ended every process in the box.
  unsafeBoxes.delete(boxId);
  return { providerLeaseId: boxId, state: confirmed === "paused" ? "stopped" : "destroyed" };
}

export function creationCleanup(
  config: UpstashBoxDriverConfig,
  boxId: string,
  owner: { companyId: string; environmentId: string; runId: string },
  label: string,
): PluginEnvironmentCreationCleanup {
  return {
    providerLeaseId: boxId,
    companyId: owner.companyId,
    environmentId: owner.environmentId,
    runId: owner.runId,
    attemptId: randomUUID(),
    accountFingerprint: accountFingerprint(config),
    labels: { [OWNER_LABEL_KEY]: label },
  };
}

export async function checkFailedCreation(config: UpstashBoxDriverConfig, params: PluginEnvironmentDestroyLeaseParams): Promise<void> {
  const cleanup = readEnvironmentCreationCleanupError({
    data: { schema: CREATION_CLEANUP_SCHEMA, cleanup: params.leaseMetadata?.failedCreateCleanup },
  });
  const matches = cleanup !== null
    && cleanup.companyId === params.companyId
    && cleanup.environmentId === params.environmentId
    && cleanup.providerLeaseId === params.providerLeaseId
    && cleanup.accountFingerprint === accountFingerprint(config);
  if (!matches) throw new Error("The failed-creation cleanup does not match an Upstash Box that this environment created.");
  const box = await boxOrNull(config, cleanup.providerLeaseId);
  if (!box) return;
  const labels = await box.labels.list();
  const expected = cleanup.labels[OWNER_LABEL_KEY];
  if (!expected || !labels.includes(expected)) {
    throw new Error("The failed-creation cleanup does not match an Upstash Box that this environment created.");
  }
}

/**
 * A login-shell profile script, so it applies to agents too: adapters launch
 * them through a login shell (`sh -lc 'exec claude-agent-acp'`) with a HOME of
 * their own, where /etc/profile resets PATH and ~/.profile is never read.
 *
 * - Global npm installs go to /home/boxuser/.local (NPM_USER_PREFIX in
 *   execute.ts); this puts its bin directory on PATH.
 * - The `claude-agent-acp` that Paperclip installs in a sandbox bundles an
 *   older Claude Code than current models need (Paperclip's Daytona image pins
 *   a newer one at build time). Unless the agent sets its own,
 *   CLAUDE_CODE_EXECUTABLE points it at the Box image's Claude Code, which
 *   Upstash keeps current. This is the remedy Paperclip's ACP lane names for an
 *   outdated bundled Claude Code.
 * - Paperclip's Codex adapter, unlike its Claude adapter, does not install its
 *   ACP server (`codex-acp`) in a sandbox; it only looks for it on PATH. A
 *   placeholder at the end of PATH installs the version Paperclip pins on
 *   first use and hands over to it (CODEX_ACP_SHIM_PATH). The real one, in
 *   ~/.local/bin, comes first on PATH after that. Unless the agent sets its
 *   own, CODEX_PATH points `codex-acp` at the Box image's Codex instead of the
 *   older one it bundles.
 */
export const BOX_PROFILE_PATH = "/etc/profile.d/paperclip-box.sh";
export const BOX_CLAUDE_EXECUTABLE = "/opt/runner/bin/claude";
export const BOX_CODEX_EXECUTABLE = "/opt/runner/bin/codex";
const SHIM_DIR = "/home/boxuser/.local/share/paperclip/bin";
export const CODEX_ACP_SHIM_PATH = `${SHIM_DIR}/codex-acp`;
/** The `codex-acp` Paperclip's Codex adapter depends on (packages/adapters/codex-local). */
export const CODEX_ACP_PACKAGE = "@agentclientprotocol/codex-acp@1.6.2";
const BOX_PROFILE_LINES = [
  'case ":$PATH:" in *:/home/boxuser/.local/bin:*) ;; *) PATH="/home/boxuser/.local/bin:$PATH" ;; esac',
  `case ":$PATH:" in *:${SHIM_DIR}:*) ;; *) PATH="$PATH:${SHIM_DIR}" ;; esac`,
  `if [ -z "\${CLAUDE_CODE_EXECUTABLE:-}" ] && [ -x ${BOX_CLAUDE_EXECUTABLE} ]; then export CLAUDE_CODE_EXECUTABLE=${BOX_CLAUDE_EXECUTABLE}; fi`,
  `if [ -z "\${CODEX_PATH:-}" ] && [ -x ${BOX_CODEX_EXECUTABLE} ]; then export CODEX_PATH=${BOX_CODEX_EXECUTABLE}; fi`,
];
// codex-acp speaks ACP on stdin and stdout, so the install reads nothing from
// stdin and writes only to stderr. flock keeps two first launches from
// installing at once.
const CODEX_ACP_SHIM_LINES = [
  "#!/bin/sh",
  "# Written by the Upstash Box sandbox provider: installs codex-acp on first use.",
  "real=/home/boxuser/.local/bin/codex-acp",
  'if [ ! -x "$real" ]; then',
  `  install='[ -x "$0" ] || NPM_CONFIG_PREFIX=/home/boxuser/.local npm install -g --no-fund --no-audit ${CODEX_ACP_PACKAGE}'`,
  '  if command -v flock >/dev/null 2>&1; then flock /tmp/.paperclip-codex-acp.lock sh -c "$install" "$real"; else sh -c "$install" "$real"; fi </dev/null >&2 || exit 127',
  "fi",
  'exec "$real" "$@"',
];
// The file an earlier build of this plugin wrote; replaced by BOX_PROFILE_PATH.
const OLD_PROFILE_PATH = "/etc/profile.d/paperclip-user-bin.sh";

/**
 * Makes `file` hold exactly `lines`, rewriting it only when it differs, so a
 * box from an older build is updated too. Best effort: a custom snapshot
 * without sudo or a writable home keeps working, only without this.
 */
function ensureFileCommand(file: string, lines: string[], options: { sudo: boolean; mode?: string; after?: string }): string {
  const sudo = options.sudo ? "sudo -n " : "";
  const write = options.sudo
    ? `printf '%s\\n' "$want" | sudo -n tee ${file}`
    : `mkdir -p ${shellQuote(path.posix.dirname(file))} && printf '%s\\n' "$want" > ${file}.tmp && mv -f ${file}.tmp ${file}`;
  const mode = options.mode ? ` && ${sudo}chmod ${options.mode} ${file}` : "";
  const after = options.after ? ` && ${options.after}` : "";
  return `{ want=$(printf '%s\\n' ${lines.map(shellQuote).join(" ")}); [ "$(cat ${file} 2>/dev/null)" = "$want" ] || { ${write}${mode}${after}; }; } >/dev/null 2>&1 || true`;
}

function boxProfileCommand(): string {
  return [
    ensureFileCommand(BOX_PROFILE_PATH, BOX_PROFILE_LINES, { sudo: true, after: `sudo -n rm -f ${OLD_PROFILE_PATH}` }),
    ensureFileCommand(CODEX_ACP_SHIM_PATH, CODEX_ACP_SHIM_LINES, { sudo: false, mode: "755" }),
  ].join("; ");
}

/** Creates the workspace and returns its canonical path (null if the box did not report one). */
export async function ensureWorkspace(box: Box, remoteCwd: string): Promise<string | null> {
  const result = await box.exec.command(workspaceCommand(remoteCwd));
  if (result.exitCode !== 0) {
    throw new Error(`Failed to create ${remoteCwd} on Upstash Box ${box.id}: ${result.stderr.trim() || result.stdout.trim()}`);
  }
  const reported = result.stdout.trim().split("\n").pop() ?? "";
  return reported.startsWith("/") ? reported : null;
}

export function workspaceCommand(remoteCwd: string): string {
  return `mkdir -p ${shellQuote(remoteCwd)} || exit $?; ${boxProfileCommand()}; realpath -- ${shellQuote(remoteCwd)} 2>/dev/null || readlink -f -- ${shellQuote(remoteCwd)}`;
}

/**
 * The pin recorded when the lease was acquired. A lease without a complete
 * one (from an earlier build, which stored only the real path) is refused
 * rather than exported or resumed unconfined: Paperclip re-acquires it.
 */
export function requireWorkspacePin(metadata: Record<string, unknown> | null | undefined): { root: string; realpath: string } {
  const pin = workspacePinOf(metadata);
  if (!pin) throw new WorkspacePinMissingError();
  return pin;
}

export class WorkspacePinMissingError extends Error {
  constructor() {
    super("This Upstash Box lease has no workspace pin (workspaceRoot and workspaceRealpath), so its exports cannot be confined. Re-acquire the lease.");
  }
}

/** The pin recorded in lease metadata, or null when the lease has none (or only part of one). */
export function workspacePinOf(metadata: Record<string, unknown> | null | undefined): { root: string; realpath: string } | null {
  const root = parseOptionalString(metadata?.workspaceRoot);
  const realpath = parseOptionalString(metadata?.workspaceRealpath);
  return root && realpath ? { root, realpath } : null;
}

/**
 * Where an export's root must resolve. Paperclip may move the lease's remoteCwd
 * to a child of the root it was acquired with (a prepared managed workspace,
 * `<root>/.paperclip-workspaces/<id>`); the child must then resolve to the
 * pinned real path plus the same relative path, so neither the root nor any
 * directory below it can have been swapped for a link.
 */
export function exportRootRealpath(metadata: Record<string, unknown> | null | undefined, remoteCwd: string): string {
  const pin = requireWorkspacePin(metadata);
  const relative = path.posix.relative(path.posix.normalize(pin.root), path.posix.normalize(remoteCwd));
  if (relative === ".." || relative.startsWith("../") || path.posix.isAbsolute(relative)) {
    throw new Error(`The lease's workspace ${remoteCwd} is outside the workspace root ${pin.root} it was acquired with.`);
  }
  return relative ? path.posix.join(pin.realpath, relative) : pin.realpath;
}

export function leaseMetadata(input: {
  config: UpstashBoxDriverConfig;
  box: Box;
  remoteCwd: string;
  resumedLease: boolean;
  owner?: string;
  /**
   * The workspace path the lease was set up with, and where it resolved then.
   * Exports are pinned to them (see exportRootRealpath).
   */
  workspacePin?: { root: string; realpath: string } | null;
}): Record<string, unknown> {
  return {
    provider: "upstash-box",
    boxId: input.box.id,
    sandboxName: input.box.id,
    snapshot: input.config.snapshot,
    size: input.config.size,
    shellCommand: "bash",
    remoteCwd: input.remoteCwd,
    timeoutMs: input.config.timeoutMs,
    reuseLease: input.config.reuseLease,
    resumedLease: input.resumedLease,
    ...(input.owner ? { owner: input.owner } : {}),
    ...(input.workspacePin ? { workspaceRoot: input.workspacePin.root, workspaceRealpath: input.workspacePin.realpath } : {}),
  };
}

export class BoxCreationError extends Error {
  constructor(message: string, readonly orphanBoxId: string | null, readonly cause: unknown, readonly cleanupError?: unknown) {
    super(message);
  }
}

/**
 * Create a box. The SDK posts the box and then polls until it is ready, so it
 * can throw ("timed out", "failed", a network error) after the box exists. In
 * that case find the box by its unique owner label and delete it; if that
 * delete fails, report its ID so the caller can hand it to the host.
 */
export async function createBox(
  config: UpstashBoxDriverConfig,
  name: string,
  labels: string[],
  owner: string,
  ttlSeconds?: number,
): Promise<{ box: Box; expiresAtMs: number | null }> {
  const apiKey = resolveApiKey(config);
  try {
    if (ttlSeconds !== undefined) {
      const options = { apiKey, name, size: config.size, labels, ttl: ttlSeconds };
      const ephemeral = config.snapshot
        ? await EphemeralBox.fromSnapshot(config.snapshot, options)
        : await EphemeralBox.create({ ...options, runtime: "node" });
      ephemeralBoxes.add(ephemeral.id);
      // The rest of the plugin works on a regular handle to the same box.
      const box = await Box.get(ephemeral.id, { apiKey });
      boxes.set(cacheKey(config, box.id), box);
      return { box, expiresAtMs: ephemeral.expiresAt * 1000 };
    }
    const box = config.snapshot
      ? await Box.fromSnapshot(config.snapshot, { apiKey, name, size: config.size, labels })
      : await Box.create({ apiKey, name, runtime: "node", size: config.size, labels });
    boxes.set(cacheKey(config, box.id), box);
    return { box, expiresAtMs: null };
  } catch (error) {
    let orphans: Array<{ id: string }>;
    try {
      orphans = await Box.list({ apiKey, label: owner });
    } catch (listError) {
      throw new BoxCreationError(formatErrorMessage(error), null, error, listError);
    }
    for (const orphan of orphans) {
      try {
        await destroyBox(config, orphan.id);
      } catch (cleanupError) {
        throw new BoxCreationError(formatErrorMessage(error), orphan.id, error, cleanupError);
      }
    }
    throw error;
  }
}

export async function acquireBox(
  config: UpstashBoxDriverConfig,
  input: { companyId: string; environmentId: string; runId: string; requestedCwd?: string; requestedExpiresAt?: string | null },
): Promise<PluginEnvironmentLease> {
  const owner = ownerLabel(input.companyId, input.environmentId, input.runId);
  const deadlineMs = input.requestedExpiresAt ? Date.parse(input.requestedExpiresAt) : null;
  let ttlSeconds: number | undefined;
  if (deadlineMs !== null) {
    if (!Number.isFinite(deadlineMs)) throw new Error(`requestedExpiresAt is not a valid timestamp: ${input.requestedExpiresAt}`);
    ttlSeconds = Math.floor((deadlineMs - Date.now()) / 1000) - EXPIRY_MARGIN_S;
    if (ttlSeconds < 1) throw new Error(`requestedExpiresAt ${input.requestedExpiresAt} is too soon to create an Upstash Box that expires before it.`);
  }
  let box: Box;
  let expiresAtMs: number | null;
  try {
    ({ box, expiresAtMs } = await createBox(config, buildBoxName(config, input.environmentId, input.runId), boxLabels(owner), owner, ttlSeconds));
  } catch (error) {
    if (error instanceof BoxCreationError && error.orphanBoxId) {
      throw new PluginEnvironmentCreationCleanupError(
        [error.cause, error.cleanupError],
        `Upstash Box ${error.orphanBoxId} could not be deleted after its creation failed.`,
        creationCleanup(config, error.orphanBoxId, input, owner),
      );
    }
    throw error instanceof BoxCreationError ? error.cause : error;
  }
  try {
    if (deadlineMs !== null && (expiresAtMs === null || expiresAtMs > deadlineMs)) {
      throw new Error(`Upstash Box ${box.id} expires at ${expiresAtMs === null ? "no set time" : new Date(expiresAtMs).toISOString()}, after the requested ${input.requestedExpiresAt}.`);
    }
    const remoteCwd = input.requestedCwd?.trim() || DEFAULT_WORKSPACE;
    const workspaceRealpath = await ensureWorkspace(box, remoteCwd);
    // Exports are pinned to this path; a lease without it could not be confined.
    if (!workspaceRealpath) throw new Error(`Could not determine the real path of ${remoteCwd} on Upstash Box ${box.id}, so its exports could not be confined.`);
    const workspacePin = { root: remoteCwd, realpath: workspaceRealpath };
    leaseContexts.set(box.id, { config, companyId: input.companyId, environmentId: input.environmentId });
    const expiresAt = expiresAtMs === null ? null : new Date(expiresAtMs).toISOString();
    return {
      providerLeaseId: box.id,
      ...(expiresAt ? { expiresAt } : {}),
      metadata: {
        ...leaseMetadata({ config, box, remoteCwd, resumedLease: false, owner, workspacePin }),
        ...(expiresAt ? { ephemeral: true, expiresAt } : {}),
      },
    };
  } catch (error) {
    try {
      await destroyBox(config, box.id);
    } catch (cleanupError) {
      throw new PluginEnvironmentCreationCleanupError(
        [error, cleanupError],
        `Upstash Box ${box.id} could not be deleted after its acquisition failed.`,
        creationCleanup(config, box.id, input, owner),
      );
    }
    throw error;
  }
}
