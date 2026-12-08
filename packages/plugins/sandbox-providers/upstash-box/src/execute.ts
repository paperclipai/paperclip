// Execute: one plain exec request per short command (an exec.session for a
// long streamed one), a plugin-owned deadline, and the termination barrier
// that confirms a command's process tree is gone (or pauses the box) before
// the lease lock is released.
import type { PluginEnvironmentExecuteParams, PluginEnvironmentExecuteResult } from "@paperclipai/plugin-sdk";
import { randomUUID } from "node:crypto";
import { Box, BoxError } from "@upstash/box";
import {
  Cancellation,
  assertLeaseOpen,
  MAX_LOG_CHUNK,
  MAX_TIMER_MS,
  PAUSE_TIMEOUT_MS,
  STATE_CONFIRM_TIMEOUT_MS,
  STATE_POLL_INTERVAL_MS,
  TERMINATE_GRACE_MS,
  TERMINATION_HARD_CAP_MS,
  UpstashBoxDriverConfig,
  bounded,
  confirmStatus,
  controlCommand,
  destroyBox,
  ephemeralBoxes,
  formatErrorMessage,
  getControlBox,
  getQuickBox,
  parseOptionalString,
  quarantineGenerations,
  shellQuote,
  sleep,
  statusOf,
  streamOutput,
  unsafeBoxes,
} from "./core.js";

// ---------------------------------------------------------------------------
// Execute: a plain exec request or an exec.session per call, a deadline, and a
// termination boundary so Execute never resolves while a process from the
// command's session still exists.
// ---------------------------------------------------------------------------

/**
 * Commands run as boxuser, and npm's default global prefix (/usr/local) is
 * owned by root, so `npm install -g` fails. Adapters install their ACP servers
 * that way (`claude-agent-acp`, `codex-acp`), so global installs go to a prefix
 * boxuser owns. Its bin directory is already on the box's PATH. A command that
 * sets its own NPM_CONFIG_PREFIX keeps it.
 */
export const NPM_USER_PREFIX = "/home/boxuser/.local";

export function resolveDeadlineMs(params: PluginEnvironmentExecuteParams, config: UpstashBoxDriverConfig): number {
  let deadline: number;
  if (params.commandTimeoutMs != null) deadline = Math.max(0, params.commandTimeoutMs);
  else if (params.timeoutMs != null && params.timeoutMs > 0) deadline = params.timeoutMs;
  else deadline = config.timeoutMs;
  return Number.isFinite(deadline) ? Math.min(deadline, MAX_TIMER_MS) : 0;
}

export function buildScript(command: string, args: string[]): string {
  return [shellQuote(command), ...args.map(shellQuote)].join(" ");
}

/** Processes left in the command's session. Throws when it cannot tell, so callers fail closed. */
export async function sessionMembers(control: Box, sid: number): Promise<number> {
  const result = await controlCommand(control,
    `out=$(ps -e -o sid=) || exit 97; printf '%s\\n' "$out" | awk -v s=${sid} '$1 == s { n++ } END { print n + 0 }'`);
  const count = Number.parseInt(result.stdout.trim(), 10);
  if (result.exitCode !== 0 || !Number.isInteger(count)) {
    throw new Error(`could not list the processes in session ${sid} (exit ${result.exitCode}): ${result.stderr.trim()}`);
  }
  return count;
}

/** The termination check relies on the command's shell leading its own session. */
export async function assertSessionLeader(control: Box, pid: number): Promise<void> {
  const result = await controlCommand(control, `ps -o sid= -p ${pid}`);
  const sid = Number.parseInt(result.stdout.trim(), 10);
  // A shell that already exited has no row; it led its session if it ever ran.
  if (result.exitCode === 0 && sid !== pid) {
    throw new Error(`the command's shell (pid ${pid}) is not a session leader (session ${sid}), so its process tree cannot be tracked.`);
  }
}

/**
 * The command's processes could not be confirmed ended. Paperclip exports the
 * workspace even after Execute throws, and Core may stop waiting for this
 * Execute before the pause below completes, so the box is marked unsafe first:
 * no command (including the export) starts on it while the pause is pending.
 * A confirmed pause ended every process, so it lifts the mark. If the pause
 * cannot be confirmed, the box stays unsafe until a release confirms it paused
 * or deleted. Deleting is left to the release, which knows whether the caller
 * asked to retain the box. Always throws.
 */
export async function failClosed(config: UpstashBoxDriverConfig, box: Box, reason: string): Promise<never> {
  const pending = `${reason}; the box is being paused`;
  unsafeBoxes.set(box.id, pending);
  quarantineGenerations.set(box.id, (quarantineGenerations.get(box.id) ?? 0) + 1);
  if (ephemeralBoxes.has(box.id)) {
    // An ephemeral box cannot pause. It is a login box with no files to keep,
    // so deleting it is the barrier.
    try {
      await bounded(destroyBox(config, box.id), PAUSE_TIMEOUT_MS + STATE_CONFIRM_TIMEOUT_MS, "the delete request");
    } catch (deleteError) {
      const unsafe = `${reason}, and the ephemeral box could not be deleted: ${formatErrorMessage(deleteError)}`;
      if (unsafeBoxes.get(box.id) === pending) unsafeBoxes.set(box.id, unsafe);
      throw new Error(`Upstash Box ${box.id}: ${unsafe}`);
    }
    throw new Error(`Upstash Box ${box.id}: ${reason}; the ephemeral box was deleted.`);
  }
  try {
    await bounded(box.pause(), PAUSE_TIMEOUT_MS, "the pause request");
    await confirmStatus(config, box.id, (status) => status === "paused", "paused");
  } catch (pauseError) {
    const unsafe = `${reason}, and the box could not be paused: ${formatErrorMessage(pauseError)}`;
    if (unsafeBoxes.get(box.id) === pending) unsafeBoxes.set(box.id, unsafe);
    throw new Error(`Upstash Box ${box.id}: ${unsafe}`);
  }
  if (unsafeBoxes.get(box.id) === pending) unsafeBoxes.delete(box.id);
  throw new Error(`Upstash Box ${box.id}: ${reason}; the box was paused.`);
}

export function assertNotUnsafe(boxId: string): void {
  const unsafe = unsafeBoxes.get(boxId);
  if (unsafe) throw new Error(`Upstash Box ${boxId} is marked unsafe until its processes are confirmed ended: ${unsafe}`);
}

/**
 * A command runs as one plain exec request when it can: about 0.2 s, against
 * 0.6–0.7 s to open an exec session (a new WebSocket and TLS handshake each
 * time) plus its status read and leader check. Paperclip runs dozens of
 * commands per turn (setup, file-backed stdin, bridge polling), so this is most
 * of a run's overhead. The output arrives in one piece at the end, so a command
 * whose output is streamed to the run log takes this path only when it is
 * short. File-sync scripts are never streamed and take it at any deadline.
 */
export const QUICK_MAX_DEADLINE_MS = 60_000;
export const QUICK_PID_DIR = "/tmp/paperclip-exec";
/** stdin that rides in the command line (base64), within the box's 128 KiB argument limit. */
export const QUICK_MAX_STDIN_BYTES = 64 * 1024;
export const QUICK_MAX_LINE = 120_000;
const QUICK_CANCEL_ATTEMPTS = 40;
const QUICK_CANCEL_RETRY_MS = 500;

/** Tests of the session path turn the quick path off. */
export const quickExec = { enabled: true };

export function isQuickCommand(params: PluginEnvironmentExecuteParams, deadlineMs: number, streamed: boolean): boolean {
  const stdinBytes = params.stdin ? Buffer.byteLength(params.stdin) : 0;
  return quickExec.enabled
    && stdinBytes <= QUICK_MAX_STDIN_BYTES
    && deadlineMs > 0
    && (deadlineMs <= QUICK_MAX_DEADLINE_MS || !streamed);
}

/**
 * The quick command line, or null when it would be too long for one argument.
 * It runs in a session of its own (setsid -w waits for it), whose ID goes to a
 * PID file so the tree can be found and ended after a deadline or
 * cancellation; `timeout` enforces the deadline in the box. stdin, if any, is
 * written to a file first; otherwise it is empty, as on the session path. The
 * script itself runs in a login shell, as on the session path.
 */
export function quickCommandLine(
  script: string,
  env: string[],
  cwd: string | undefined,
  pidFile: string,
  deadlineMs: number,
  stdin?: string | null,
): string | null {
  const exports = env.map((entry) => {
    const at = entry.indexOf("=");
    return `export ${entry.slice(0, at)}=${shellQuote(entry.slice(at + 1))}`;
  });
  const stdinFile = `${pidFile.slice(0, -".pid".length)}.stdin`;
  const input = stdin
    ? [
        `printf '%s' ${shellQuote(Buffer.from(stdin).toString("base64"))} | base64 -d > ${shellQuote(stdinFile)} || exit $?`,
        `exec < ${shellQuote(stdinFile)}`,
        `rm -f ${shellQuote(stdinFile)}`,
      ]
    : ["exec < /dev/null"];
  const inner = [
    `echo $$ > ${shellQuote(pidFile)}`,
    ...input,
    ...exports,
    ...(cwd ? [`cd -- ${shellQuote(cwd)} || exit $?`] : []),
    `exec timeout -k ${Math.ceil(TERMINATE_GRACE_MS / 1000)} ${(deadlineMs / 1000).toFixed(3)} bash -lc ${shellQuote(script)}`,
  ].join("\n");
  // The PID file is removed after an ordinary exit and kept after a deadline
  // (124) or a signal, when the tree it names still has to be ended.
  const line = `mkdir -p ${QUICK_PID_DIR} || exit $?; setsid -w sh -c ${shellQuote(inner)}; rc=$?; `
    + `[ "$rc" -eq 124 ] || [ "$rc" -ge 128 ] || rm -f ${shellQuote(pidFile)}; exit "$rc"`;
  return line.length <= QUICK_MAX_LINE ? line : null;
}

async function executeQuick(
  config: UpstashBoxDriverConfig,
  box: Box,
  params: PluginEnvironmentExecuteParams,
  cancel: Cancellation,
  env: string[],
  cwd: string | undefined,
  deadlineMs: number,
  emitAll: (stdout: string, stderr: string) => void,
  cancelledError: () => Error,
  pidFile: string,
  line: string,
): Promise<PluginEnvironmentExecuteResult> {
  const startedAt = Date.now();
  let terminatedAt: number | null = null;
  // `kill -s` with `--` works in dash, the box's /bin/sh; `kill -TERM --` does not.
  // Resolves false when the command has not written its PID file yet.
  const signalTree = (signal: "TERM" | "KILL") =>
    getControlBox(config, box.id)
      .then((control) => controlCommand(control, `pid=$(cat ${shellQuote(pidFile)} 2>/dev/null) || exit 3; kill -s ${signal} -- -"$pid" "$pid" 2>/dev/null; true`))
      .then((run) => run.exitCode !== 3, () => false);
  /**
   * The command's session id, or null when the box confirms there is no PID file
   * (the command never started). Throws when the lookup itself fails, so a lost
   * request is never mistaken for a command that never ran.
   */
  const sessionOf = async (control: Box): Promise<number | null> => {
    const result = await controlCommand(control, `[ -e ${shellQuote(pidFile)} ] || exit 3; cat ${shellQuote(pidFile)}`);
    if (result.exitCode === 3) return null;
    const sid = Number.parseInt(result.stdout.trim(), 10);
    if (result.exitCode !== 0 || !Number.isInteger(sid) || sid <= 1) {
      throw new Error(`could not read the command's PID file (exit ${result.exitCode}): ${result.stderr.trim()}`);
    }
    return sid;
  };
  /** Ends what is left of the command's session and confirms it gone, or fails closed. */
  const endTree = async (graceful: boolean): Promise<boolean> => {
    let control: Box;
    let sid: number | null;
    try {
      control = await getControlBox(config, box.id);
      sid = await sessionOf(control);
    } catch (error) {
      return await failClosed(config, box, `could not confirm the terminated command ended: ${formatErrorMessage(error)}`);
    }
    if (sid === null) return false; // the command never started
    return await endTerminatedTree(config, box, control, sid, terminatedAt ?? Date.now(), graceful);
  };
  let settled = false;
  cancel.onRequest = () => {
    if (terminatedAt !== null) return;
    terminatedAt = Date.now();
    // A cancel can arrive after the request went out but before the box started
    // the command; retry until its PID file is there or the request ends.
    void (async () => {
      for (let attempt = 0; attempt < QUICK_CANCEL_ATTEMPTS && !settled; attempt++) {
        if (await signalTree("TERM")) return;
        await new Promise((resolve) => setTimeout(resolve, QUICK_CANCEL_RETRY_MS));
      }
    })();
  };

  // A handle whose request timeout outlasts the deadline; the cap below governs.
  const quick = await getQuickBox(config, box.id);
  if (cancel.requested) throw cancelledError();
  assertNotUnsafe(box.id);
  const request = quick.exec.command(line)
    .then((run) => ({ run }), (error: unknown) => ({ error }))
    .finally(() => { settled = true; });
  // The box enforces the deadline; this cap covers a request that never answers.
  let capTimer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<"cap">((resolve) => {
    capTimer = setTimeout(() => resolve("cap"), deadlineMs + TERMINATE_GRACE_MS + TERMINATION_HARD_CAP_MS);
  });
  let outcome: Awaited<typeof request> | "cap";
  try {
    outcome = await Promise.race([request, cap]);
  } finally {
    clearTimeout(capTimer);
  }

  if (outcome === "cap" || "error" in outcome) {
    // An HTTP answer means the request was refused, not lost: report it as is.
    if (outcome !== "cap" && outcome.error instanceof BoxError && outcome.error.statusCode !== undefined) throw outcome.error;
    terminatedAt ??= Date.now();
    await signalTree("TERM");
    const killed = await endTree(false);
    if (cancel.requested) throw cancelledError();
    const reason = outcome === "cap"
      ? `Command timed out after ${deadlineMs}ms.\n`
      : "The connection to the command was lost; its processes were ended.\n";
    return { exitCode: null, signal: killed ? "SIGKILL" : "SIGTERM", timedOut: outcome === "cap", stdout: "", stderr: reason };
  }

  const { run } = outcome;
  const exitCode = run.exitCode ?? -1;
  // `timeout` exits 124 at the deadline; a command that exits 124 earlier is just that code.
  const deadlineFired = terminatedAt === null && exitCode === 124 && Date.now() - startedAt >= deadlineMs - 250;
  if (deadlineFired) terminatedAt = startedAt + deadlineMs;
  let killed = false;
  // As on the session path, only a terminated command has its whole tree ended;
  // one that exits on its own may leave background processes on purpose.
  if (terminatedAt !== null) killed = await endTree(deadlineFired);
  if (cancel.requested) throw cancelledError();
  emitAll(run.stdout, run.stderr);
  return {
    exitCode: deadlineFired ? null : exitCode,
    signal: deadlineFired ? (killed ? "SIGKILL" : "SIGTERM") : null,
    timedOut: deadlineFired,
    stdout: run.stdout,
    stderr: run.stderr + (deadlineFired ? `Command timed out after ${deadlineMs}ms.\n` : ""),
  };
}

/** Resumes a paused box, unless it was marked unsafe meanwhile (a pending fail-closed pause). */
export async function ensureRunning(config: UpstashBoxDriverConfig, box: Box): Promise<void> {
  const status = await statusOf(config, box.id);
  assertNotUnsafe(box.id);
  if (status === "paused") await box.resume();
}

export async function executeInBox(
  config: UpstashBoxDriverConfig,
  box: Box,
  params: PluginEnvironmentExecuteParams,
  cancel: Cancellation,
  options: { streamOutput?: boolean } = {},
): Promise<PluginEnvironmentExecuteResult> {
  const stream = options.streamOutput ?? true;
  const cancelledError = () => new Error(`Upstash Box ${box.id} was released while the command was running.`);
  if (cancel.requested) throw cancelledError();
  assertNotUnsafe(box.id);
  assertLeaseOpen(box.id);

  const env = Object.entries(params.env ?? {})
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid sandbox environment variable key: ${key}`);
      return `${key}=${value}`;
    });
  if (!Object.keys(params.env ?? {}).some((key) => key.toUpperCase() === "NPM_CONFIG_PREFIX")) {
    env.push(`NPM_CONFIG_PREFIX=${NPM_USER_PREFIX}`);
  }
  const cwd = params.cwd ?? parseOptionalString(params.lease.metadata?.remoteCwd) ?? undefined;
  const deadlineMs = resolveDeadlineMs(params, config);
  const quickPid = `${QUICK_PID_DIR}/${randomUUID()}.pid`;
  const quickLine = isQuickCommand(params, deadlineMs, stream)
    ? quickCommandLine(buildScript(params.command, params.args ?? []), env, cwd, quickPid, deadlineMs, params.stdin)
    : null;
  if (quickLine !== null) {
    // A plain exec wakes a paused box itself, so no status read comes first.
    const emitAll = (out: string, err: string) => {
      for (const [kind, text] of [["stdout", out], ["stderr", err]] as const) {
        for (let at = 0; at < text.length; at += MAX_LOG_CHUNK) {
          try {
            if (stream) streamOutput(kind, text.slice(at, at + MAX_LOG_CHUNK));
          } catch {
            // Best effort, as below.
          }
        }
      }
    };
    return await executeQuick(config, box, params, cancel, env, cwd, deadlineMs, emitAll, cancelledError, quickPid, quickLine);
  }
  const control = await getControlBox(config, box.id);
  await ensureRunning(config, box);
  if (cancel.requested) throw cancelledError();
  const decoder = { out: new TextDecoder(), err: new TextDecoder() };
  const stdout: string[] = [];
  const stderr: string[] = [];
  // Every chunk goes to the final result too: the host expects the streamed
  // text to be a prefix of the final stdout and stderr.
  const emit = (kind: "stdout" | "stderr", into: string[], text: string) => {
    if (text.length === 0) return;
    into.push(text);
    for (let at = 0; at < text.length; at += MAX_LOG_CHUNK) {
      try {
        if (stream) streamOutput(kind, text.slice(at, at + MAX_LOG_CHUNK));
      } catch {
        // Streaming is best effort; the final result carries everything.
      }
    }
  };

  // Checked again right before launch: a command admitted earlier may have
  // waited out a fail-closed pause that started meanwhile.
  assertNotUnsafe(box.id);
  const generation = quarantineGenerations.get(box.id) ?? 0;
  const session = await box.exec.session({
    cmd: buildScript(params.command, params.args ?? []),
    ...(cwd ? { cwd } : {}),
    env,
    onStdout: (bytes) => emit("stdout", stdout, decoder.out.decode(bytes, { stream: true })),
    onStderr: (bytes) => emit("stderr", stderr, decoder.err.decode(bytes, { stream: true })),
  });
  const sid = session.pid;

  // Watch for the exit from the start, so an exit that comes before the
  // deadline keeps its exit code even when a check below is slow.
  let exited = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const exit = session.wait().then((code) => {
    exited = true;
    if (timer) clearTimeout(timer);
    return code;
  });

  // Deadline or cancellation: SIGTERM the session, then a watchdog that does
  // not depend on the session ending, so the hard cap applies even if
  // terminate fails to end the main process.
  let deadlineFired = false;
  let terminatedAt: number | null = null;
  let watchdog: ReturnType<typeof setTimeout> | null = null;
  let watchdogFired!: () => void;
  const hardCap = new Promise<"hard-cap">((resolve) => { watchdogFired = () => resolve("hard-cap"); });
  const terminate = (graceMs: number) => {
    if (terminatedAt !== null) return;
    terminatedAt = Date.now();
    session.terminate(graceMs);
    watchdog = setTimeout(watchdogFired, TERMINATE_GRACE_MS + TERMINATION_HARD_CAP_MS);
  };
  cancel.onRequest = () => terminate(0);
  if (cancel.requested) terminate(0);

  // Launch fence: a fail-closed pause that started while this session was
  // opening must not be outrun by it. While the pause is pending, the session
  // is hung up and the pause ends its processes. After a confirmed pause, the
  // launch has resumed the box, so its tree is ended and confirmed gone.
  if ((quarantineGenerations.get(box.id) ?? 0) !== generation) {
    if (unsafeBoxes.has(box.id)) {
      session.close();
      assertNotUnsafe(box.id);
    }
    terminate(0);
    if (watchdog) clearTimeout(watchdog);
    await endTerminatedTree(config, box, control, sid, terminatedAt ?? Date.now(), false);
    throw new Error(`Upstash Box ${box.id}: the command started while the box was being paused after a failed termination, so it was ended.`);
  }

  // The deadline runs from launch: the leader check and stdin delivery below
  // happen while the command already runs, so they count toward it.
  timer = deadlineMs > 0 && !exited
    ? setTimeout(() => {
        if (exited) return;
        deadlineFired = terminatedAt === null;
        terminate(TERMINATE_GRACE_MS);
      }, deadlineMs)
    : null;

  let exitCode: number;
  try {
    if (terminatedAt === null) {
      try {
        await assertSessionLeader(control, sid);
      } catch (error) {
        session.terminate(0);
        await failClosed(config, box, formatErrorMessage(error));
      }
      if (terminatedAt === null) {
        if (params.stdin != null) session.write(params.stdin);
        session.endStdin();
      }
    }
    const outcome = await Promise.race([exit, hardCap]);
    if (outcome === "hard-cap") {
      session.close();
      await failClosed(config, box, `the command did not end within ${TERMINATE_GRACE_MS + TERMINATION_HARD_CAP_MS}ms of being terminated`);
    }
    exitCode = outcome as number;
  } finally {
    if (timer) clearTimeout(timer);
    if (watchdog) clearTimeout(watchdog);
  }

  // The SDK ends wait() with -1 when the connection drops while the command
  // runs (a real exit code is never -1). The command may still be running in
  // the box, so its tree is ended and confirmed gone like a cancelled one.
  const connectionLost = exitCode === -1 && terminatedAt === null;
  if (connectionLost) {
    terminatedAt = Date.now();
    session.close();
  }

  let killed = false;
  // A command that exits on its own may leave background processes running on
  // purpose: Paperclip starts its callback bridge with `nohup … &` in one
  // command and talks to it from later ones. Those are left alone, as on every
  // other provider. Only a command that was terminated (deadline or a
  // cancelling release) has its whole tree ended and confirmed gone.
  if (terminatedAt !== null) killed = await endTerminatedTree(config, box, control, sid, terminatedAt, deadlineFired && !connectionLost);
  if (cancel.requested) throw cancelledError();

  emit("stdout", stdout, decoder.out.decode());
  emit("stderr", stderr, decoder.err.decode());
  return {
    exitCode: deadlineFired ? null : exitCode,
    signal: deadlineFired ? (killed ? "SIGKILL" : "SIGTERM") : null,
    timedOut: deadlineFired,
    stdout: stdout.join(""),
    stderr: stderr.join("")
      + (deadlineFired ? `Command timed out after ${deadlineMs}ms.\n` : "")
      + (connectionLost ? "The connection to the command was lost; its processes were ended.\n" : ""),
  };
}

/**
 * Termination boundary, under the same hard cap as the wait: from the moment
 * the command was terminated until its session is confirmed empty.
 * session.terminate does not reliably SIGKILL a child that ignores SIGTERM, so
 * kill what remains of the session ourselves and confirm it is empty. Returns
 * whether a SIGKILL was sent; fails closed when the tree can't be confirmed gone.
 */
export async function endTerminatedTree(
  config: UpstashBoxDriverConfig,
  box: Box,
  control: Box,
  sid: number,
  startedAt: number,
  graceful: boolean,
): Promise<boolean> {
  const capMs = TERMINATE_GRACE_MS + TERMINATION_HARD_CAP_MS;
  let killed = false;
  let abandoned = false;

  const verify = async (): Promise<string | null> => {
    for (;;) {
      if (abandoned) return null;
      let remaining: number;
      try {
        remaining = await sessionMembers(control, sid);
      } catch (error) {
        return formatErrorMessage(error);
      }
      if (remaining === 0) return null;
      if (abandoned) return null;
      if (!killed && (!graceful || Date.now() - startedAt >= TERMINATE_GRACE_MS)) {
        await controlCommand(control, `pkill -KILL -s ${sid} || true`).catch(() => undefined);
        killed = true;
      }
      await sleep(STATE_POLL_INTERVAL_MS);
    }
  };

  let capTimer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<"cap">((resolve) => {
    capTimer = setTimeout(() => resolve("cap"), Math.max(0, startedAt + capMs - Date.now()));
  });
  let verdict: string | null | "cap";
  try {
    verdict = await Promise.race([verify(), cap]);
  } finally {
    clearTimeout(capTimer);
  }
  if (verdict !== null) {
    abandoned = true;
    await failClosed(config, box, verdict === "cap" ? `process tree was not confirmed ended within ${capMs}ms` : verdict);
  }
  return killed;
}
