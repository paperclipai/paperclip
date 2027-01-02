import { UNCONNECTED_AUTHORITY_RELAUNCH_REFUSALS } from "./native-bootstrap-proof.js";

export const REMOTE_RUNNER_RECOVERY_ERROR_CODE = "runner_remote_process_identity_unavailable";

const stages = ["runner_state", "identity_marker", "process_verification"] as const;
const reasons = [
  "marker_missing", "marker_unsafe", "marker_read_failed", "marker_invalid",
  "fingerprint_missing", "process_not_running", "process_identity_changed", "process_runner_id_missing",
  "fingerprint_unavailable", "process_generation_changed", "probe_timeout",
  "probe_transport_failed", "probe_failed",
  "state_read_failed", "state_invalid",
] as const;

const runnerLifecycles = [
  "connecting", "ready", "backpressure", "reconnecting", "session_opening", "session_open",
  "turn_starting", "turn_active", "running", "suspended", "recoverable_failure", "reconciliation_required",
  "provider_exited", "unrecoverable", "fenced", "failed", "completed", "closed",
  "other", "unavailable",
] as const;

export interface RemoteRunnerRecoveryDiagnostic {
  stage: typeof stages[number];
  reason: typeof reasons[number];
  runnerLifecycle?: typeof runnerLifecycles[number];
  runnerSettled?: boolean;
  /** Present only as `false`: the controller journal proves no turn command was ever issued. */
  providerTurnIssued?: false;
  /** process_not_running: the exited Runner's own recoverable-failure code from its durable state. */
  runnerRecoverableFailure?: string;
  /** process_not_running: the last durable state diagnostics, redacted and bounded. */
  runnerDiagnostics?: string[];
  /** process_not_running: a redacted tail of the Runner's sandbox-local stderr and exit diagnostic files. */
  runnerExitEvidence?: string;
  freshRelaunchRefusedBy?: string[];
}

/** Bounds for the exit evidence a recovery event carries. */
export const REMOTE_RUNNER_EXIT_EVIDENCE_MAX_CHARS = 4_096;
const RUNNER_DIAGNOSTIC_MAX_CHARS = 500;
const RUNNER_DIAGNOSTIC_COUNT = 4;
const RECOVERABLE_FAILURE_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;
const RELAUNCH_REFUSALS: ReadonlySet<string> = new Set(UNCONNECTED_AUTHORITY_RELAUNCH_REFUSALS);
const DIAGNOSTIC_ANSI_CSI_PATTERN = /(?:\u001b|\\u\{1b\})\[[0-9;?]*[A-Za-z]/gi;
const DIAGNOSTIC_MIDDLE_ELLIPSIS = " ... ";
const MIN_OLDER_DIAGNOSTIC_ENTRY_BUDGET_CHARS = 48;

function stripDiagnosticAnsi(text: string): string {
  return text.replace(DIAGNOSTIC_ANSI_CSI_PATTERN, "");
}

function boundDiagnosticEntryHeadAndTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= DIAGNOSTIC_MIDDLE_ELLIPSIS.length + 2) {
    return text.slice(0, maxChars);
  }
  const available = maxChars - DIAGNOSTIC_MIDDLE_ELLIPSIS.length;
  const headChars = Math.ceil(available / 2);
  const tailChars = available - headChars;
  return `${text.slice(0, headChars)}${DIAGNOSTIC_MIDDLE_ELLIPSIS}${text.slice(text.length - tailChars)}`;
}

/**
 * Prints a bounded tail of the exited Runner's sandbox-local exit evidence: the
 * bounded exit diagnostic runnerd writes itself (`runnerd.stderr.log`) and its
 * redirected stderr (`runnerd.process-stderr.log`). Each argument is a candidate
 * diagnostics directory, most specific first; the first that holds either file
 * is the one read. Read-only; missing or unsafe files print nothing.
 */
export const REMOTE_RUNNER_EXIT_EVIDENCE_SCRIPT =
  'for directory in "$@"; do test -d "$directory" && test ! -L "$directory" || continue; found=""; ' +
  'for name in runnerd.stderr.log runnerd.process-stderr.log; do file="$directory/$name"; ' +
  'if test -f "$file" && test ! -L "$file"; then found=1; printf "== %s\\n" "$name"; tail -c 2048 -- "$file"; printf "\\n"; fi; done; ' +
  'test -z "$found" || exit 0; done; exit 0';

/** The durable reason an exited Runner recorded, redacted and bounded for a run event. */
export function describeExitedRemoteRunnerReason(state: Record<string, unknown> | null, redact: (text: string) => string):
  Pick<RemoteRunnerRecoveryDiagnostic, "runnerRecoverableFailure" | "runnerDiagnostics"> {
  if (!state) return {};
  const failure = typeof state.recoverableFailure === "string" ? state.recoverableFailure
    : typeof state.recoverable_failure === "string" ? state.recoverable_failure : null;
  const diagnostics = Array.isArray(state.diagnostics)
    ? state.diagnostics
        .filter((value): value is string => typeof value === "string")
        .slice(-RUNNER_DIAGNOSTIC_COUNT)
        .map((value) =>
          boundDiagnosticEntryHeadAndTail(
            stripDiagnosticAnsi(redact(value)),
            RUNNER_DIAGNOSTIC_MAX_CHARS,
          ),
        )
    : [];
  return {
    ...(failure && RECOVERABLE_FAILURE_PATTERN.test(failure) ? { runnerRecoverableFailure: failure } : {}),
    ...(diagnostics.length ? { runnerDiagnostics: diagnostics } : {}),
  };
}

/** The tail of the exit evidence script's output, redacted and bounded; null when there is none. */
export function boundRemoteRunnerExitEvidence(output: string, redact: (text: string) => string): string | null {
  // Each file gets its own share of the budget, so a long stderr tail cannot crowd out the exit diagnostic.
  const sections = redact(output).split(/^(?=== runnerd\.)/m).map(section => section.trim()).filter(Boolean);
  if (!sections.length) return null;
  const share = Math.floor(REMOTE_RUNNER_EXIT_EVIDENCE_MAX_CHARS / sections.length) - 1;
  return sections.map(section => {
    if (section.length <= share) return section;
    const header = section.slice(0, section.indexOf("\n") + 1);
    return header + section.slice(-(share - header.length));
  }).join("\n");
}

export function describeExitedRemoteRunner(state: Record<string, unknown>): Pick<RemoteRunnerRecoveryDiagnostic,
  "runnerLifecycle" | "runnerSettled"> {
  const lifecycle = state.lifecycle;
  return {
    runnerLifecycle: typeof lifecycle !== "string" ? "unavailable"
      : runnerLifecycles.find(candidate => candidate === lifecycle && candidate !== "other" && candidate !== "unavailable") ?? "other",
    runnerSettled: Array.isArray(state.outbox) && state.outbox.length === 0 &&
      state.pendingTerminalDelivery == null && state.pendingProviderCleanup == null && state.warmTransition == null,
  };
}

/**
 * The Runner exits with these codes after it stops its provider and saves its
 * state, because only a new process with a fresh bootstrap ticket can
 * reconnect. The replacement continues from the same cursor.
 */
const FRESH_BOOTSTRAP_RECOVERABLE_FAILURES = new Set([
  "lease_expired_requires_bootstrap", "transport_reconnect_deadline_exceeded", "transport_reconnect_grace_exceeded",
]);

export function exitedRunnerRequestedFreshBootstrap(
  diagnostic: Pick<RemoteRunnerRecoveryDiagnostic, "runnerLifecycle" | "runnerRecoverableFailure">,
): boolean {
  return diagnostic.runnerLifecycle === "recoverable_failure"
    && FRESH_BOOTSTRAP_RECOVERABLE_FAILURES.has(diagnostic.runnerRecoverableFailure ?? "");
}

/** The saved state of an exited Runner that asked for a fresh bootstrap, re-read after its exit. */
export function runnerStateRequestsFreshBootstrap(state: Record<string, unknown>): boolean {
  return exitedRunnerRequestedFreshBootstrap({ ...describeExitedRemoteRunner(state),
    ...describeExitedRemoteRunnerReason(state, text => text) })
    && state.pendingTerminalDelivery == null && state.warmTransition == null;
}

const transportDiagnostics = new WeakMap<object, RemoteRunnerRecoveryDiagnostic>();

export function attachRemoteRunnerRecoveryDiagnostic(error: unknown, diagnostic: RemoteRunnerRecoveryDiagnostic): unknown {
  if (error && typeof error === "object") {
    transportDiagnostics.set(error, diagnostic);
    const record = error as Record<string, unknown>;
    if (record.code === REMOTE_RUNNER_RECOVERY_ERROR_CODE && "remoteRunnerRecovery" in record) {
      record.remoteRunnerRecovery = diagnostic;
    }
    return error;
  }
  return new RemoteRunnerRecoveryError(diagnostic);
}

export class RemoteRunnerRecoveryError extends Error {
  readonly code = REMOTE_RUNNER_RECOVERY_ERROR_CODE;

  constructor(readonly remoteRunnerRecovery: RemoteRunnerRecoveryDiagnostic) {
    super(REMOTE_RUNNER_RECOVERY_ERROR_CODE);
  }
}

export function readRemoteRunnerRecoveryDiagnostic(value: unknown): RemoteRunnerRecoveryDiagnostic | null {
  if (!value || typeof value !== "object") return null;
  try {
    const { stage, reason, runnerLifecycle, runnerSettled, providerTurnIssued, runnerRecoverableFailure, runnerDiagnostics,
      runnerExitEvidence, freshRelaunchRefusedBy } = value as Record<string, unknown>;
    if (!stages.some(candidate => candidate === stage) || !reasons.some(candidate => candidate === reason)) return null;
    const diagnostics = Array.isArray(runnerDiagnostics)
      ? runnerDiagnostics
          .filter((entry): entry is string => typeof entry === "string")
          .slice(-RUNNER_DIAGNOSTIC_COUNT)
          .map((entry) =>
            boundDiagnosticEntryHeadAndTail(
              stripDiagnosticAnsi(entry),
              RUNNER_DIAGNOSTIC_MAX_CHARS,
            ),
          )
      : [];
    return {
      stage, reason,
      ...(runnerLifecycles.some(candidate => candidate === runnerLifecycle) ? { runnerLifecycle } : {}),
      ...(typeof runnerSettled === "boolean" ? { runnerSettled } : {}),
      ...(providerTurnIssued === false ? { providerTurnIssued } : {}),
      ...(typeof runnerRecoverableFailure === "string" && RECOVERABLE_FAILURE_PATTERN.test(runnerRecoverableFailure)
        ? { runnerRecoverableFailure } : {}),
      ...(diagnostics.length ? { runnerDiagnostics: diagnostics } : {}),
      ...(typeof runnerExitEvidence === "string" && runnerExitEvidence
        ? { runnerExitEvidence: runnerExitEvidence.slice(-REMOTE_RUNNER_EXIT_EVIDENCE_MAX_CHARS) } : {}),
      ...readRelaunchRefusals(freshRelaunchRefusedBy),
    } as RemoteRunnerRecoveryDiagnostic;
  } catch {
    return null;
  }
}

function readRelaunchRefusals(value: unknown): Pick<RemoteRunnerRecoveryDiagnostic, "freshRelaunchRefusedBy"> {
  if (!Array.isArray(value)) return {};
  const refusals = [...new Set(value.filter((entry): entry is string =>
    typeof entry === "string" && RELAUNCH_REFUSALS.has(entry)))];
  return refusals.length ? { freshRelaunchRefusedBy: refusals } : {};
}

export function readRemoteRunnerRecoveryError(error: unknown): RemoteRunnerRecoveryDiagnostic | null {
  let candidate = error;
  const seen = new Set<object>();
  for (let depth = 0; depth < 8 && candidate && typeof candidate === "object"; depth++) {
    if (seen.has(candidate)) return null;
    seen.add(candidate);
    const transportDiagnostic = transportDiagnostics.get(candidate);
    if (transportDiagnostic) return transportDiagnostic;
    try {
      const record = candidate as Record<string, unknown>;
      if (record.code === REMOTE_RUNNER_RECOVERY_ERROR_CODE) return readRemoteRunnerRecoveryDiagnostic(record.remoteRunnerRecovery);
      candidate = record.cause;
    } catch {
      return null;
    }
  }
  return null;
}

export const REMOTE_RECOVERY_MARKER_READ_SCRIPT =
  'test ! -L "$1" || exit 32; test -f "$1" || exit 31; cat -- "$1" || exit 33';

export const REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT = [
  "set -eu",
  "identity_path=$1; expected_nonce=$2; expected_runner_id=$3; expected_pid=$4",
  'test ! -L "$identity_path" || exit 42',
  'test -f "$identity_path" || exit 41',
  '{ IFS= read -r nonce; IFS= read -r pid; IFS= read -r started_at; IFS= read -r runner_id; } < "$identity_path" || exit 43',
  'test "$nonce" = "$expected_nonce" && test "$runner_id" = "$expected_runner_id" && test "$pid" = "$expected_pid" && test -n "$started_at" || exit 44',
  String.raw`node -e '
const fs = require("node:fs");
const [pid, runnerId, expectedGeneration] = process.argv.slice(1);
if (!/^[1-9][0-9]*$/.test(pid) || !Number.isSafeInteger(Number(pid))) process.exit(44);
function requireLiveProcess() {
  try { process.kill(Number(pid), 0); }
  catch (error) { process.exit(error.code === "ESRCH" ? 45 : 46); }
}
function verifyGeneration() {
  try {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    const end = stat.lastIndexOf(") ");
    const fields = stat.slice(end + 2).trim().split(/\s+/);
    const ticks = fields[19];
    const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (end < 0 || !stat.startsWith(pid + " (") || !/^[0-9]+$/.test(ticks || "") || !/^[-a-fA-F0-9]+$/.test(boot)) process.exit(46);
    if ("linux:" + boot + ":" + ticks !== expectedGeneration) process.exit(47);
    if (fields[0] === "Z") process.exit(45);
  } catch (error) {
    if (error.code === "ENOENT") requireLiveProcess();
    process.exit(46);
  }
}
function awaitExitingProcess() {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const until = Date.now() + 1000;
  while (Date.now() < until) {
    let state;
    try {
      const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
      state = stat.slice(stat.lastIndexOf(") ") + 2).trim().split(/\s+/)[0];
    } catch (error) {
      if (error.code === "ENOENT") process.exit(45);
      return;
    }
    if (state === "Z" || state === "X" || state === "x") process.exit(45);
    try { process.kill(Number(pid), 0); }
    catch (error) {
      if (error.code === "ESRCH") process.exit(45);
      return;
    }
    Atomics.wait(pause, 0, 0, 50);
  }
}
function readDarwinProcess() {
  const cp = require("node:child_process");
  let status;
  try {
    status = cp.execFileSync("/bin/ps", ["-o", "state=,lstart=", "-p", pid], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    }).trim();
  } catch {
    requireLiveProcess();
    process.exit(46);
  }
  if (!status) {
    requireLiveProcess();
    process.exit(46);
  }
  const match = status.match(/^(\S+)\s+(.+)$/);
  if (!match) process.exit(46);
  const started = Date.parse(match[2] + " UTC");
  if (!Number.isSafeInteger(started) || started <= 0) process.exit(46);
  return { state: match[1], started };
}
function awaitExitingDarwinProcess() {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const until = Date.now() + 1000;
  while (Date.now() < until) {
    const info = readDarwinProcess();
    if (info.state.startsWith("Z")) process.exit(45);
    requireLiveProcess();
    Atomics.wait(pause, 0, 0, 50);
  }
}
function verifyDarwinProcess() {
  const cp = require("node:child_process");
  const info = readDarwinProcess();
  if (info.state.startsWith("Z")) process.exit(45);
  if (expectedGeneration) {
    let boot;
    try {
      boot = cp.execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
        encoding: "utf8",
      }).trim().toLowerCase();
    } catch {
      process.exit(46);
    }
    if (!/^[-a-f0-9]+$/.test(boot)) process.exit(46);
    if ("darwin:" + boot + ":" + info.started !== expectedGeneration) process.exit(47);
  }
  let commandLine;
  try {
    commandLine = cp.execFileSync("/bin/ps", ["-ww", "-o", "args=", "-p", pid], {
      encoding: "utf8",
    }).trim();
  } catch {
    requireLiveProcess();
    process.exit(46);
  }
  const darwinArgs = commandLine ? commandLine.split(/\s+/) : [];
  if (!darwinArgs.includes("--runner-id") || !darwinArgs.includes(runnerId)) {
    requireLiveProcess();
    if (expectedGeneration && (commandLine === "" || /^\([^)]+\)$/.test(commandLine))) {
      awaitExitingDarwinProcess();
    }
    process.exit(48);
  }
  process.exit(0);
}
requireLiveProcess();
const commandPath = "/proc/" + pid + "/cmdline";
if (process.platform !== "linux" && !expectedGeneration && !fs.existsSync(commandPath)) process.exit(0);
if (process.platform === "darwin" && !fs.existsSync(commandPath)) verifyDarwinProcess();
let args;
try { args = fs.readFileSync(commandPath, "utf8").split("\0"); }
catch (error) {
  requireLiveProcess();
  if (error.code === "ENOENT" && expectedGeneration) verifyGeneration();
  process.exit(46);
}
if (expectedGeneration) verifyGeneration();
if (!args.includes("--runner-id") || !args.includes(runnerId)) {
  requireLiveProcess();
  if (expectedGeneration && args.join("") === "") awaitExitingProcess();
  process.exit(48);
}
' "$pid" "$expected_runner_id"` + ' "${5:-}"',
].join("; ");

export function remoteRecoveryProbeReason(stage: RemoteRunnerRecoveryDiagnostic["stage"], exitCode: number | null, timedOut: boolean): RemoteRunnerRecoveryDiagnostic["reason"] {
  if (timedOut) return "probe_timeout";
  if (stage === "identity_marker") {
    if (exitCode === 31) return "marker_missing";
    if (exitCode === 32) return "marker_unsafe";
    if (exitCode === 33) return "marker_read_failed";
  } else if (stage === "process_verification") {
    if (exitCode === 41) return "marker_missing";
    if (exitCode === 42) return "marker_unsafe";
    if (exitCode === 43) return "marker_read_failed";
    if (exitCode === 44) return "process_identity_changed";
    if (exitCode === 45) return "process_not_running";
    if (exitCode === 46) return "fingerprint_unavailable";
    if (exitCode === 47) return "process_generation_changed";
    if (exitCode === 48) return "process_runner_id_missing";
  }
  return "probe_failed";
}

export type SettledRemoteRunnerExitPolicy =
  | "suspended"
  | "fresh_start"
  | "fresh_bootstrap"
  | "settled_pre_turn"
  | "warm_settled";

export function runnerStateAllowsFreshStart(state: Record<string, unknown>): boolean {
  return ["ready", "suspended", "connecting"].includes(String(state.lifecycle))
    && state.pendingTerminalDelivery == null && state.pendingProviderCleanup == null && state.warmTransition == null;
}

export function diagnosticMatchesSettledRunnerExit(
  diagnostic: RemoteRunnerRecoveryDiagnostic,
  policy: SettledRemoteRunnerExitPolicy,
): boolean {
  if (diagnostic.stage !== "process_verification" || diagnostic.reason !== "process_not_running") {
    return false;
  }
  switch (policy) {
    case "fresh_bootstrap":
      return exitedRunnerRequestedFreshBootstrap(diagnostic);
    case "fresh_start":
      return true;
    case "suspended":
      return diagnostic.runnerLifecycle === "suspended" && diagnostic.runnerSettled === true;
    case "settled_pre_turn":
      return diagnostic.runnerSettled === true && (
        diagnostic.runnerLifecycle === "suspended"
        || diagnostic.runnerLifecycle === "ready"
        || diagnostic.runnerLifecycle === "connecting"
        || exitedRunnerRequestedFreshBootstrap(diagnostic)
      );
    case "warm_settled":
      return diagnostic.runnerSettled === true && (
        diagnostic.runnerLifecycle === "ready"
        || diagnostic.runnerLifecycle === "suspended"
        || exitedRunnerRequestedFreshBootstrap(diagnostic)
      );
  }
}

export function runnerStateMatchesSettledExitPolicy(
  state: Record<string, unknown>,
  policy: SettledRemoteRunnerExitPolicy,
): boolean {
  switch (policy) {
    case "fresh_bootstrap":
      return runnerStateRequestsFreshBootstrap(state);
    case "fresh_start":
      return runnerStateAllowsFreshStart(state);
    case "suspended":
      return state.lifecycle === "suspended" && describeExitedRemoteRunner(state).runnerSettled === true;
    case "settled_pre_turn":
      return (
        describeExitedRemoteRunner(state).runnerSettled === true
        && runnerStateAllowsFreshStart(state)
      ) || runnerStateRequestsFreshBootstrap(state);
    case "warm_settled":
      return describeExitedRemoteRunner(state).runnerSettled === true && (
        state.lifecycle === "ready"
        || state.lifecycle === "suspended"
        || runnerStateRequestsFreshBootstrap(state)
      );
  }
}

export function formatRemoteRunnerRecoveryLabel(diagnostic: RemoteRunnerRecoveryDiagnostic): string {
  return (
    `${diagnostic.stage}/${diagnostic.reason}` +
    `${diagnostic.runnerLifecycle ? `/${diagnostic.runnerLifecycle}` : ""}` +
    `${diagnostic.runnerRecoverableFailure ? `:${diagnostic.runnerRecoverableFailure}` : ""}`
  );
}

export type PluginRunnerExitedStateRead = "read" | "not_retained" | "not_state" | "identity_mismatch" | "read_failed";

export interface StoppedPluginTaskStatusSummary {
  phase: string;
  exitCode?: number;
  sessionStateAvailable?: boolean;
  errorCode?: string;
}

export function formatStoppedPluginTaskStatus(
  status: StoppedPluginTaskStatusSummary,
  durableState: PluginRunnerExitedStateRead,
): string {
  return [
    "== plugin task status",
    `phase=${status.phase}`,
    `exitCode=${status.exitCode ?? "unreported"}`,
    `sessionStateAvailable=${status.sessionStateAvailable ?? "unreported"}`,
    ...(status.errorCode ? [`providerErrorCode=${status.errorCode}`] : []),
    `durableState=${durableState}`,
  ].join("\n");
}

export const DEFAULT_STOPPED_PLUGIN_TASK_DIAGNOSTIC_TIMEOUT_MS = 1_500;
export const SETTLED_EXIT_PROOF_READ_STATE_TIMEOUT_MS = 15_000;

export async function readStoppedPluginTaskDiagnostics(input: {
  status: StoppedPluginTaskStatusSummary;
  readState: () => Promise<unknown>;
  parseStateResult: (raw: unknown) => { kind: "state"; state: Record<string, unknown> } | { kind: string } | null;
  matchesIdentity: (state: Record<string, unknown>) => boolean;
  redact: (text: string) => string;
  timeoutMs?: number;
}): Promise<{
  durableState: PluginRunnerExitedStateRead;
  readStateRecord?: Record<string, unknown>;
  exitedDiagnostics: Partial<RemoteRunnerRecoveryDiagnostic>;
}> {
  const cleanCompletedExit =
    input.status.phase === "completed" &&
    (input.status.exitCode === undefined || input.status.exitCode === 0);
  if (input.status.sessionStateAvailable !== true && cleanCompletedExit) {
    return { durableState: "not_retained", exitedDiagnostics: {} };
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_STOPPED_PLUGIN_TASK_DIAGNOSTIC_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await (timeoutMs > 0
      ? Promise.race([
          input.readState(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("read_state_timeout")), timeoutMs);
            timer.unref?.();
          }),
        ])
      : input.readState());
    const parsed = input.parseStateResult(raw);
    if (!parsed || parsed.kind !== "state") {
      return {
        durableState: input.status.sessionStateAvailable === true ? "not_state" : "not_retained",
        exitedDiagnostics: {},
      };
    }
    const stateRecord = (parsed as { kind: "state"; state: Record<string, unknown> }).state;
    if (!input.matchesIdentity(stateRecord)) {
      return { durableState: "identity_mismatch", exitedDiagnostics: {} };
    }
    return {
      durableState: "read",
      readStateRecord: stateRecord,
      exitedDiagnostics: {
        ...describeExitedRemoteRunner(stateRecord),
        ...describeExitedRemoteRunnerReason(stateRecord, input.redact),
      },
    };
  } catch {
    return {
      durableState: input.status.sessionStateAvailable === true ? "read_failed" : "not_retained",
      exitedDiagnostics: {},
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const STOPPED_PLUGIN_TASK_COMPLETION_DIAGNOSTIC_MAX_CHARS = 1_000;

export function formatStoppedPluginTaskCompletionDiagnostic(input: {
  status: StoppedPluginTaskStatusSummary;
  exitedDiagnostics: Partial<RemoteRunnerRecoveryDiagnostic>;
  durableState: PluginRunnerExitedStateRead;
  redact: (text: string) => string;
}): string {
  const parts = [
    `plugin task phase=${input.status.phase}`,
    `exitCode=${typeof input.status.exitCode === "number" ? String(input.status.exitCode) : "unreported"}`,
    `sessionStateAvailable=${typeof input.status.sessionStateAvailable === "boolean" ? String(input.status.sessionStateAvailable) : "unknown"}`,
  ];
  if (input.status.errorCode) parts.push(`providerErrorCode=${input.status.errorCode}`);
  if (input.durableState !== "not_retained" && input.durableState !== "read") {
    parts.push(`durableState=${input.durableState}`);
  }
  if (input.exitedDiagnostics.runnerLifecycle) parts.push(`lifecycle=${input.exitedDiagnostics.runnerLifecycle}`);
  if (input.exitedDiagnostics.runnerRecoverableFailure) parts.push(`recoverableFailure=${input.exitedDiagnostics.runnerRecoverableFailure}`);
  const head = input.redact(parts.join(" "));
  const cleanedEntries = (input.exitedDiagnostics.runnerDiagnostics ?? [])
    .map((entry) => stripDiagnosticAnsi(input.redact(entry)))
    .filter((entry) => entry.length > 0);
  if (cleanedEntries.length === 0) {
    return head.slice(-STOPPED_PLUGIN_TASK_COMPLETION_DIAGNOSTIC_MAX_CHARS);
  }
  const prefix = `${head} diagnostics=`;
  const room = STOPPED_PLUGIN_TASK_COMPLETION_DIAGNOSTIC_MAX_CHARS - prefix.length;
  if (room <= 0) return head.slice(-STOPPED_PLUGIN_TASK_COMPLETION_DIAGNOSTIC_MAX_CHARS);
  const separator = " | ";
  const selectedReversed: string[] = [];
  let remaining = room;
  for (let index = cleanedEntries.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const entry = cleanedEntries[index]!;
    const separatorLength = selectedReversed.length > 0 ? separator.length : 0;
    const budgetForEntry = remaining - separatorLength;
    if (
      budgetForEntry <= 0 ||
      (selectedReversed.length > 0 && budgetForEntry < MIN_OLDER_DIAGNOSTIC_ENTRY_BUDGET_CHARS)
    ) {
      break;
    }
    if (entry.length <= budgetForEntry) {
      selectedReversed.push(entry);
      remaining -= separatorLength + entry.length;
    } else {
      selectedReversed.push(boundDiagnosticEntryHeadAndTail(entry, budgetForEntry));
      remaining = 0;
      break;
    }
  }
  return prefix + selectedReversed.reverse().join(separator);
}

export async function readStoppedPluginTaskCompletionDiagnostic(
  input: Omit<Parameters<typeof readStoppedPluginTaskDiagnostics>[0], "timeoutMs"> & {
    timeoutMs?: number;
  },
): Promise<string> {
  const { durableState, exitedDiagnostics } = await readStoppedPluginTaskDiagnostics({
    ...input,
    timeoutMs: input.timeoutMs ?? 1_500,
  });
  return formatStoppedPluginTaskCompletionDiagnostic({
    status: input.status,
    exitedDiagnostics,
    durableState,
    redact: input.redact,
  });
}
