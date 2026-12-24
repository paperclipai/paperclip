import path from "node:path";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { definePlugin } from "@paperclipai/plugin-sdk";
import type {
  PluginEnvironmentAcquireLeaseParams,
  PluginEnvironmentDestroyLeaseParams,
  PluginEnvironmentExecuteParams,
  PluginEnvironmentExecuteResult,
  PluginEnvironmentInspectLeaseParams,
  PluginEnvironmentLease,
  PluginEnvironmentLeaseObservation,
  PluginEnvironmentProbeParams,
  PluginEnvironmentProbeResult,
  PluginEnvironmentRealizeWorkspaceParams,
  PluginEnvironmentRealizeWorkspaceResult,
  PluginEnvironmentReleaseLeaseParams,
  PluginEnvironmentResumeLeaseParams,
  PluginEnvironmentTerminationReceipt,
  PluginEnvironmentValidateConfigParams,
  PluginEnvironmentValidationResult,
} from "@paperclipai/plugin-sdk";

export const SIZES = ["1gb", "2gb", "4gb", "8gb", "16gb", "32gb"] as const;
type Size = (typeof SIZES)[number];

export interface PcPlaceDriverConfig {
  apiKey: string | null;
  apiUrl: string;
  size: Size;
  namePrefix: string;
  setupScript: string | null;
  timeoutMs: number;
  maxOutputBytes: number;
  reuseLease: boolean;
  sshPrivateKey: string | null;
  sshIdentityFile: string | null;
  strictHostKeyChecking: string;
}

export interface PcRecord {
  name: string;
  state: string;
  sshHost: string | null;
  sshPort: number | null;
  desktop: string | null;
  error: string | null;
}

interface SshExecutionResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  /** Set when a stream went past the byte cap: the child was killed and that stream holds its first maxOutputBytes. */
  outputLimitExceeded?: "stdout" | "stderr";
}

const DEFAULT_API_URL = "https://api.pc.place";
const DEFAULT_TIMEOUT_MS = 300_000;
// Hard cap on the bytes kept from each of stdout and stderr of one command. The PC is the sandbox: whatever runs
// there controls how much it prints, and an unbounded buffer would exhaust the worker's memory or hit V8's maximum
// string length (a RangeError inside a stream listener crashes the worker). The result goes back to the host as one
// JSON-RPC line, which the host drops past 128 Mi characters; JSON escaping can grow a byte up to 6 characters, so
// two streams of 8 MiB each stay below that bound.
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MIN_OUTPUT_BYTES = 1024;
const DEFAULT_SIZE: Size = "4gb";
const API_REQUEST_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 3_000;
const SSH_READY_TIMEOUT_MS = 180_000;
const SSH_SIGKILL_GRACE_MS = 250;
const DELETE_ATTEMPTS = 3;
const CANCEL_GRACE_S = 10;
// After SIGKILL, how long the stop script waits for the kernel to reap what it killed.
const CANCEL_KILL_WAIT_S = 5;
const CANCEL_SSH_ATTEMPTS = 2;
const CANCEL_RETRY_DELAY_MS = 1_000;
const CANCEL_STATE_TIMEOUT_MS = 120_000;
// The systemd user slice that holds the scopes of this plugin's commands on a PC. One PC is one lease.
export const LEASE_SLICE = "paperclip.slice";
// Each command's own scope unit and the marker on its timeout wrapper, so one command can be stopped on its own.
const COMMAND_UNIT_PREFIX = "paperclip-cmd-";
export const COMMAND_ID_ENV = "PAPERCLIP_PCPLACE_COMMAND_ID";
// A command stopped at the output cap gets a short SIGTERM grace before cgroup.kill.
const CAP_STOP_GRACE_S = 2;
// Exit code of the stop script when the PC has no reachable systemd user manager, so it cannot confirm that
// processes which left their session (daemons) are gone.
const CANCEL_NO_CONTAINMENT_EXIT_CODE = 5;
const DELETE_RETRY_DELAY_MS = 1_000;
// GNU timeout exits 124 when the deadline stops the command, and 137 when the -k grace period kills it.
const REMOTE_TIMEOUT_EXIT_CODE = 124;
const REMOTE_TIMEOUT_KILLED_EXIT_CODE = 137;
const REMOTE_TIMEOUT_KILL_AFTER_S = 5;
const REMOTE_TIMEOUT_BACKSTOP_MS = 15_000;
const SSH_USER = "pc";
const NAME_MAX = 32;
const UUID_SECRET_REF_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// PC Place PCs (Ubuntu 24.04) come with git, tar, Docker and Claude Code but not Node. The Paperclip
// sandbox callback bridge is a Node program, so install Node 24 when it is missing. User `pc` has
// passwordless sudo.
export const DEFAULT_SETUP_SCRIPT =
  "(command -v node >/dev/null 2>&1 && " +
  "node -e 'const v=process.versions.node.split(\".\").map(Number);" +
  "process.exit(v[0]>24||(v[0]===24&&v[1]>=11)?0:1)' >/dev/null 2>&1) || " +
  "(curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - >/dev/null && " +
  "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs >/dev/null)";

export class PcPlaceApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "PcPlaceApiError";
    this.status = status;
  }
}

function parseOptionalString(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isSecretRef(value: string): boolean {
  return UUID_SECRET_REF_RE.test(value);
}

function isValidUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function normalizeSize(value: string | null): Size | null {
  if (!value) return DEFAULT_SIZE;
  const v = value.toLowerCase().replace(/\s+/g, "").replace(/^(\d+)g$/, "$1gb");
  return (SIZES as readonly string[]).includes(v) ? (v as Size) : null;
}

export function normalizeNamePrefix(value: string | null): string {
  let normalized = (value ?? "paperclip")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 20)
    .replace(/-+$/, "");
  if (normalized.length === 0) normalized = "paperclip";
  return normalized;
}

// A PC that failed to start and could not be deleted either. It may still be billed; pcName lets the caller's
// cleanup, or a later sweep, delete it.
export class PcPlaceCleanupError extends Error {
  readonly pcName: string;

  constructor(pcName: string, cause: string, cleanupError: string) {
    super(
      `${cause} Also, PC ${pcName} could not be deleted and may still be billed: ${cleanupError}. ` +
        `Delete it at https://pc.place or with DELETE /v1/pcs/${pcName}.`,
    );
    this.name = "PcPlaceCleanupError";
    this.pcName = pcName;
  }
}

export function parseDriverConfig(raw: Record<string, unknown>): PcPlaceDriverConfig {
  const timeoutMs = Number(raw.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxOutputBytes = Number(raw.maxOutputBytes ?? MAX_OUTPUT_BYTES);
  return {
    apiKey: parseOptionalString(raw.apiKey),
    apiUrl: (parseOptionalString(raw.apiUrl) ?? DEFAULT_API_URL).replace(/\/+$/, ""),
    size: normalizeSize(parseOptionalString(raw.size)) ?? DEFAULT_SIZE,
    namePrefix: normalizeNamePrefix(parseOptionalString(raw.namePrefix)),
    setupScript: parseOptionalString(raw.setupScript),
    timeoutMs: Number.isFinite(timeoutMs) ? Math.trunc(timeoutMs) : DEFAULT_TIMEOUT_MS,
    maxOutputBytes: Number.isFinite(maxOutputBytes) ? Math.trunc(maxOutputBytes) : MAX_OUTPUT_BYTES,
    reuseLease: raw.reuseLease === true,
    sshPrivateKey: parseOptionalString(raw.sshPrivateKey),
    sshIdentityFile: parseOptionalString(raw.sshIdentityFile),
    strictHostKeyChecking: parseOptionalString(raw.strictHostKeyChecking) ?? "accept-new",
  };
}

function resolveApiKey(config: PcPlaceDriverConfig): string {
  const key = config.apiKey ?? process.env.PCPLACE_API_TOKEN?.trim() ?? "";
  if (!key) {
    throw new Error("PC Place environments require an API token (pcp_...) in config or PCPLACE_API_TOKEN.");
  }
  return key;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function isValidShellEnvKey(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// PC names are 3-32 of a-z, 0-9 and "-", starting with a letter, and unique on PC Place.
export function buildPcName(config: PcPlaceDriverConfig): string {
  const suffix = randomBytes(3).toString("hex");
  return `${config.namePrefix.slice(0, NAME_MAX - suffix.length - 1)}-${suffix}`;
}

export function parsePcRecord(value: unknown): PcRecord | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const name = parseOptionalString(v.name);
  if (!name) return null;
  const port = Number(v.ssh_port);
  return {
    name,
    state: parseOptionalString(v.state) ?? "unknown",
    sshHost: parseOptionalString(v.ssh_host),
    sshPort: Number.isInteger(port) && port > 0 ? port : null,
    desktop: parseOptionalString(v.desktop),
    error: parseOptionalString(v.error),
  };
}

async function apiRequest(
  config: PcPlaceDriverConfig,
  method: "GET" | "POST" | "DELETE",
  pathname: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${config.apiUrl}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${resolveApiKey(config)}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = { error: text.slice(0, 500) };
    }
    return { status: response.status, json };
  } finally {
    clearTimeout(timer);
  }
}

function apiError(action: string, status: number, json: Record<string, unknown>): PcPlaceApiError {
  const detail = parseOptionalString(json.error) ?? `HTTP ${status}`;
  return new PcPlaceApiError(`PC Place could not ${action}: ${detail}`, status);
}

export async function lookupPc(config: PcPlaceDriverConfig, name: string): Promise<PcRecord | null> {
  const { status, json } = await apiRequest(config, "GET", `/v1/pcs/${encodeURIComponent(name)}`);
  if (status === 404) return null;
  if (status !== 200) throw apiError(`look up PC ${name}`, status, json);
  return parsePcRecord(json);
}

async function waitForRunning(config: PcPlaceDriverConfig, name: string): Promise<PcRecord> {
  const deadline = Date.now() + config.timeoutMs;
  for (;;) {
    const pc = await lookupPc(config, name);
    if (!pc) throw new Error(`PC Place PC ${name} disappeared while starting.`);
    if (pc.state === "failed") {
      throw new Error(`PC Place could not make PC ${name}: ${pc.error ?? "it failed"}`);
    }
    if (pc.state === "running" && pc.sshHost && pc.sshPort) return pc;
    if (Date.now() > deadline) {
      throw new Error(`PC Place PC ${name} was not running after ${config.timeoutMs} ms (state: ${pc.state}).`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

export async function createPc(config: PcPlaceDriverConfig, publicKey: string): Promise<PcRecord> {
  let name = buildPcName(config);
  for (let attempt = 0; ; attempt += 1) {
    const { status, json } = await apiRequest(config, "POST", "/v1/pcs", {
      size: config.size,
      name,
      ssh_key: publicKey,
    });
    // 202: being made. 201: a ready PC was handed over at once. 200: older servers.
    if (status >= 200 && status < 300) {
      name = parseOptionalString(json.name) ?? name;
      break;
    }
    if (status === 409 && attempt < 2) {
      name = buildPcName(config);
      continue;
    }
    throw apiError("make a PC", status, json);
  }
  try {
    return await waitForRunning(config, name);
  } catch (error) {
    const cleanupError = await deletePcWithRetry(config, name);
    if (cleanupError) throw new PcPlaceCleanupError(name, formatErrorMessage(error), cleanupError);
    throw error;
  }
}

export async function deletePc(config: PcPlaceDriverConfig, name: string): Promise<void> {
  const { status, json } = await apiRequest(config, "DELETE", `/v1/pcs/${encodeURIComponent(name)}`);
  if (status === 200 || status === 404) return;
  throw apiError(`delete PC ${name}`, status, json);
}

export async function pausePc(config: PcPlaceDriverConfig, name: string): Promise<void> {
  const { status, json } = await apiRequest(config, "POST", `/v1/pcs/${encodeURIComponent(name)}/pause`);
  if (status === 200 || status === 404) return;
  throw apiError(`pause PC ${name}`, status, json);
}

export async function startPc(config: PcPlaceDriverConfig, name: string): Promise<PcRecord | null> {
  const { status, json } = await apiRequest(config, "POST", `/v1/pcs/${encodeURIComponent(name)}/start`);
  if (status === 404) return null;
  if (status !== 200) throw apiError(`start PC ${name}`, status, json);
  return await waitForRunning(config, name);
}

// The SSH identity: a pasted private key (written to a 0600 temp file) or a key file on the host.
// Its public half goes on each new PC (POST /v1/pcs ssh_key), so no key has to be registered ahead.
async function prepareSshIdentity(config: PcPlaceDriverConfig): Promise<{
  sshIdentityFile: string | null;
  cleanup: () => Promise<void>;
}> {
  if (!config.sshPrivateKey) {
    return { sshIdentityFile: config.sshIdentityFile, cleanup: async () => {} };
  }
  const tempDir = await mkdtemp(path.join(tmpdir(), "paperclip-pcplace-ssh-"));
  const sshIdentityFile = path.join(tempDir, "id_key");
  const privateKey = config.sshPrivateKey.endsWith("\n") ? config.sshPrivateKey : `${config.sshPrivateKey}\n`;
  await writeFile(sshIdentityFile, privateKey, { mode: 0o600 });
  await chmod(sshIdentityFile, 0o600);
  return {
    sshIdentityFile,
    cleanup: async () => {
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}

// A cap outside (0, MAX_OUTPUT_BYTES] (an unvalidated config) falls back to the hard maximum, never to "no cap".
export function effectiveOutputCap(maxOutputBytes: number | undefined): number {
  return typeof maxOutputBytes === "number" && Number.isFinite(maxOutputBytes) && maxOutputBytes > 0
    ? Math.min(Math.trunc(maxOutputBytes), MAX_OUTPUT_BYTES)
    : MAX_OUTPUT_BYTES;
}

// Every child gets a local deadline. 0, a negative or a missing value means "the default", never "wait forever"
// (the same reading as the Kubernetes and boxd providers).
export function effectiveTimeoutMs(...candidates: Array<number | undefined>): number {
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.trunc(value);
  }
  return DEFAULT_TIMEOUT_MS;
}

export function outputLimitMarker(stream: "stdout" | "stderr", maxOutputBytes: number): string {
  return `[pcplace] ${stream} exceeded the ${maxOutputBytes}-byte cap; output was truncated and the command was stopped.`;
}

function runProcess(
  command: string,
  args: string[],
  options: { stdin?: string; timeoutMs?: number; maxOutputBytes?: number } = {},
): Promise<SshExecutionResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: [options.stdin != null ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const cap = effectiveOutputCap(options.maxOutputBytes);
    // Raw chunks with a byte count, decoded once at the end: no string grows per chunk, and nothing past the cap is
    // ever kept.
    const captured = {
      stdout: { chunks: [] as Buffer[], bytes: 0 },
      stderr: { chunks: [] as Buffer[], bytes: 0 },
    };
    let outputLimitExceeded: "stdout" | "stderr" | undefined;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | null = null;
    const stopChild = () => {
      if (killTimer) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), SSH_SIGKILL_GRACE_MS);
    };
    const timeoutMs = effectiveTimeoutMs(options.timeoutMs);
    const timer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, timeoutMs);
    const collect = (stream: "stdout" | "stderr") => (chunk: Buffer | string) => {
      if (outputLimitExceeded) return;
      try {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        const store = captured[stream];
        const room = cap - store.bytes;
        if (bytes.length > room) {
          // Fail closed: keep what fits, drop the rest, and stop the child. For SSH, closing the connection makes
          // the remote command's next write fail (SIGPIPE); timeout on the PC is the backstop.
          if (room > 0) store.chunks.push(bytes.subarray(0, room));
          store.bytes = cap;
          outputLimitExceeded = stream;
          stopChild();
          return;
        }
        store.chunks.push(bytes);
        store.bytes += bytes.length;
      } catch {
        // Never let an allocation error escape a stream listener (that would crash the worker).
        outputLimitExceeded = stream;
        stopChild();
      }
    };
    child.stdout?.on("data", collect("stdout"));
    child.stderr?.on("data", collect("stderr"));
    child.on("error", (error) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const decode = (stream: "stdout" | "stderr") => {
        try {
          return Buffer.concat(captured[stream].chunks).toString("utf8");
        } catch {
          return "";
        }
      };
      const stdout = decode("stdout");
      let stderr = decode("stderr");
      if (outputLimitExceeded) {
        const marker = outputLimitMarker(outputLimitExceeded, cap);
        stderr = stderr && !stderr.endsWith("\n") ? `${stderr}\n${marker}` : `${stderr}${marker}`;
      }
      resolve({
        exitCode: timedOut || outputLimitExceeded ? null : code,
        signal,
        timedOut,
        stdout,
        stderr,
        ...(outputLimitExceeded ? { outputLimitExceeded } : {}),
      });
    });
    if (options.stdin != null && child.stdin) {
      // SSH can exit before it reads all of stdin (EPIPE). The exit code on "close" reports that failure,
      // so a stream error here must not stop the worker.
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.stdin);
    }
  });
}

export async function resolvePublicKey(config: PcPlaceDriverConfig): Promise<string> {
  if (config.sshPrivateKey) {
    const identity = await prepareSshIdentity(config);
    try {
      const result = await runProcess("ssh-keygen", ["-y", "-f", identity.sshIdentityFile as string], {
        timeoutMs: 15_000,
      });
      if (result.exitCode !== 0 || !result.stdout.trim()) {
        throw new Error(`Could not read the public key of the SSH private key: ${result.stderr.trim() || "ssh-keygen failed"}`);
      }
      return result.stdout.trim().split(/\r?\n/)[0];
    } finally {
      await identity.cleanup();
    }
  }
  if (config.sshIdentityFile) {
    const pub = (await readFile(`${config.sshIdentityFile}.pub`, "utf8")).trim().split(/\r?\n/)[0];
    if (!pub) throw new Error(`${config.sshIdentityFile}.pub is empty.`);
    return pub;
  }
  throw new Error("PC Place environments need an SSH key: paste an SSH private key, or set sshIdentityFile.");
}

export function buildSshArgs(
  config: PcPlaceDriverConfig,
  pc: Pick<PcRecord, "sshHost" | "sshPort">,
  remoteCommand: string,
  sshIdentityFile: string | null,
): string[] {
  const args = [
    "-T",
    "-o", "BatchMode=yes",
    "-o", `StrictHostKeyChecking=${config.strictHostKeyChecking}`,
    "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=30",
    "-p", String(pc.sshPort ?? 22),
  ];
  if (sshIdentityFile) {
    args.push("-i", sshIdentityFile, "-o", "IdentitiesOnly=yes");
  }
  args.push(`${SSH_USER}@${pc.sshHost}`, remoteCommand);
  return args;
}

async function runSshCommand(
  config: PcPlaceDriverConfig,
  pc: Pick<PcRecord, "name" | "sshHost" | "sshPort">,
  remoteCommand: string,
  options: { stdin?: string; timeoutMs?: number; remoteTimeout?: boolean } = {},
): Promise<SshExecutionResult> {
  // Always a deadline, on the PC and locally: 0 or a missing value means the configured timeout.
  const timeoutMs = effectiveTimeoutMs(options.timeoutMs, config.timeoutMs);
  const maxOutputBytes = effectiveOutputCap(config.maxOutputBytes);
  const identity = await prepareSshIdentity(config);
  try {
    if (options.remoteTimeout === false) {
      return await runProcess("ssh", buildSshArgs(config, pc, remoteCommand, identity.sshIdentityFile), {
        stdin: options.stdin,
        timeoutMs,
        maxOutputBytes,
      });
    }
    // Closing the SSH connection does not stop a remote command that runs without a TTY. GNU timeout on
    // the PC stops the command and its process group at the deadline. The local timer is a backstop
    // for a connection that stops responding.
    const commandId = randomBytes(6).toString("hex");
    const result = await runProcess(
      "ssh",
      buildSshArgs(
        config,
        pc,
        inLeaseScope(remoteTimeoutCommand(remoteCommand, timeoutMs, commandId), commandUnit(commandId)),
        identity.sshIdentityFile,
      ),
      { stdin: options.stdin, timeoutMs: timeoutMs + REMOTE_TIMEOUT_BACKSTOP_MS, maxOutputBytes },
    );
    if (result.outputLimitExceeded) {
      // Closing SSH only stops a command whose next write fails; one that ignores SIGPIPE or stops printing
      // would carry on and overlap later commands. Stop its scope on the PC and confirm it is empty before
      // returning; if that cannot be confirmed, fail closed.
      await stopCommand(config, pc, commandId);
      return result;
    }
    if (result.exitCode === REMOTE_TIMEOUT_EXIT_CODE || result.exitCode === REMOTE_TIMEOUT_KILLED_EXIT_CODE) {
      return { ...result, exitCode: null, timedOut: true };
    }
    return result;
  } finally {
    await identity.cleanup();
  }
}

// Runs a command in its own transient systemd scope under LEASE_SLICE in the PC's user manager (PC Place turns
// linger on for user pc). The scope's cgroup holds every process the command starts, including ones that
// daemonize (setsid, double fork) or run under sudo, so a cancelled run can stop them all and confirm the
// cgroup is empty. systemd-run --scope execs the command in place: stdin, stdout and the exit code are the
// command's. Without a reachable user manager the command runs as is, and cancellation fails closed.
// systemd-run must pass "$VAR" and "${VAR}" in the command through untouched. With --scope it does not expand them
// up to systemd 255 (Ubuntu 24.04), but systemd's NEWS says that default will flip to expanding, so the wrapper
// asks for --expand-environment=no wherever systemd-run knows the switch (systemd 254 and later; older versions
// never expand for scopes and would refuse the unknown switch).
// With a unit name, the scope is named so that one command can be stopped on its own (stopCommand).
export function inLeaseScope(command: string, unit?: string): string {
  const named = unit ? ` --unit=${unit}` : "";
  return (
    "run() { if command -v systemd-run >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then " +
    "x=; systemd-run --help 2>/dev/null | grep -q -e --expand-environment && x=--expand-environment=no; " +
    `exec systemd-run --user --scope --quiet --collect $x${named} --slice=${LEASE_SLICE} -- "$@"; fi; exec "$@"; }; ` +
    `run ${command}`
  );
}

export function commandUnit(commandId: string): string {
  return `${COMMAND_UNIT_PREFIX}${commandId}.scope`;
}

// A duration of 0 turns GNU timeout's deadline off. With a command id, the wrapper carries it
// (env COMMAND_ID_ENV=<id>), so the command can be found without a user manager too.
export function remoteTimeoutCommand(remoteCommand: string, timeoutMs: number, commandId?: string): string {
  const seconds = timeoutMs > 0 ? Math.max(1, Math.ceil(timeoutMs / 1000)) : 0;
  const marker = commandId ? `env ${COMMAND_ID_ENV}=${commandId} ` : "";
  return `timeout -k ${REMOTE_TIMEOUT_KILL_AFTER_S} ${seconds} ${marker}${remoteCommand}`;
}

function formatSshFailure(action: string, name: string, result: Pick<SshExecutionResult, "stdout" | "stderr">): string {
  return `Failed to ${action} PC Place PC ${name}: ${result.stderr.trim() || result.stdout.trim() || "unknown error"}`;
}

// SSH answers about 20 seconds after a new PC boots; retry until it does.
async function waitForSsh(config: PcPlaceDriverConfig, pc: PcRecord): Promise<void> {
  const deadline = Date.now() + Math.min(config.timeoutMs, SSH_READY_TIMEOUT_MS);
  let last: SshExecutionResult | null = null;
  while (Date.now() < deadline) {
    last = await runSshCommand(config, pc, "true", { timeoutMs: 30_000 });
    if (!last.timedOut && last.exitCode === 0) return;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(formatSshFailure("reach", pc.name, last ?? { stdout: "", stderr: "SSH did not answer" }));
}

async function runSetup(config: PcPlaceDriverConfig, pc: PcRecord): Promise<void> {
  const script = config.setupScript ?? DEFAULT_SETUP_SCRIPT;
  const result = await runSshCommand(config, pc, `bash -lc ${shellQuote(script)}`);
  if (result.timedOut || result.exitCode !== 0) {
    throw new Error(formatSshFailure("run the setup script on", pc.name, result));
  }
}

export function buildLoginShellScript(input: {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}): string {
  const env = input.env ?? {};
  for (const key of Object.keys(env)) {
    if (!isValidShellEnvKey(key)) {
      throw new Error(`Invalid environment variable key: ${key}`);
    }
  }
  const envArgs = Object.entries(env)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([key, value]) => `${key}=${shellQuote(value)}`);
  const commandParts = [shellQuote(input.command), ...input.args.map(shellQuote)].join(" ");
  const finalLine = envArgs.length > 0 ? `exec env ${envArgs.join(" ")} ${commandParts}` : `exec ${commandParts}`;
  // Source the login profiles so ~/.local/bin (Claude Code) and the rest of the login PATH apply.
  const lines = [
    'if [ -f /etc/profile ]; then . /etc/profile >/dev/null 2>&1 || true; fi',
    'if [ -f "$HOME/.profile" ]; then . "$HOME/.profile" >/dev/null 2>&1 || true; fi',
  ];
  if (input.cwd) {
    lines.push(`cd ${shellQuote(input.cwd)}`);
  }
  lines.push(finalLine);
  return lines.join(" && ");
}

async function buildLease(
  config: PcPlaceDriverConfig,
  pc: PcRecord,
  requestedCwd: string | undefined,
  resumedLease: boolean,
): Promise<PluginEnvironmentLease> {
  const remoteCwd = requestedCwd?.trim() || "/home/pc/paperclip-workspace";
  const result = await runSshCommand(config, pc, `mkdir -p ${shellQuote(remoteCwd)}`);
  if (result.timedOut || result.exitCode !== 0) {
    throw new Error(formatSshFailure("create the workspace on", pc.name, result));
  }
  return {
    providerLeaseId: pc.name,
    metadata: {
      provider: "pcplace",
      pcName: pc.name,
      sshHost: pc.sshHost,
      sshPort: pc.sshPort,
      desktop: pc.desktop,
      size: config.size,
      shellCommand: "bash",
      remoteCwd,
      timeoutMs: config.timeoutMs,
      reuseLease: config.reuseLease,
      resumedLease,
    },
  };
}

async function acquireNewPc(config: PcPlaceDriverConfig, requestedCwd: string | undefined): Promise<PluginEnvironmentLease> {
  const publicKey = await resolvePublicKey(config);
  const pc = await createPc(config, publicKey);
  try {
    await waitForSsh(config, pc);
    await runSetup(config, pc);
    return await buildLease(config, pc, requestedCwd, false);
  } catch (error) {
    const cleanupError = await deletePcWithRetry(config, pc.name);
    if (cleanupError) throw new PcPlaceCleanupError(pc.name, formatErrorMessage(error), cleanupError);
    throw error;
  }
}

// Deletes a PC, with retries. Returns null on success, or the last error message.
export async function deletePcWithRetry(
  config: PcPlaceDriverConfig,
  name: string,
  attempts = DELETE_ATTEMPTS,
): Promise<string | null> {
  let last = "";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await deletePc(config, name);
      return null;
    } catch (error) {
      last = formatErrorMessage(error);
      if (attempt < attempts) await sleep(DELETE_RETRY_DELAY_MS * attempt);
    }
  }
  return last;
}

// Pauses the PC and confirms with PC Place that it is paused. A paused PC runs no processes and keeps its disk.
export async function stopPcConfirmed(
  config: PcPlaceDriverConfig,
  name: string,
): Promise<PluginEnvironmentTerminationReceipt> {
  await pausePc(config, name);
  const pc = await lookupPc(config, name);
  if (!pc) return { providerLeaseId: name, state: "destroyed" };
  if (pc.state !== "paused") throw new Error(`PC Place PC ${name} did not pause (state: ${pc.state}).`);
  return { providerLeaseId: name, state: "stopped" };
}

// Deletes the PC and confirms with PC Place that it is gone. A PC that is already gone is a receipt too.
export async function destroyPcConfirmed(
  config: PcPlaceDriverConfig,
  name: string,
): Promise<PluginEnvironmentTerminationReceipt> {
  await deletePc(config, name);
  const pc = await lookupPc(config, name);
  if (pc) throw new Error(`PC Place PC ${name} still exists after delete (state: ${pc.state}).`);
  return { providerLeaseId: name, state: "destroyed" };
}

// Before a cancelled run pauses a PC, stop every process the plugin's commands started, and confirm they are
// gone. PC Place keeps a paused PC's memory, so a process left running would be frozen and carry on when the PC
// resumes.
//
// Containment: each command runs in a transient scope under LEASE_SLICE (inLeaseScope), and the slice's cgroup
// holds everything the commands started, daemons and sudo children included. The script lists the processes
// in that cgroup tree and:
//   1. sends them SIGTERM and waits up to CANCEL_GRACE_S for the cgroup tree to empty;
//   2. writes cgroup.kill (SIGKILL to the whole tree, new forks included), and waits up to CANCEL_KILL_WAIT_S;
//   3. exits 3 if any process is still in the tree, so the caller does not pause the PC.
// It also sweeps commands outside the slice (run while the user manager was unreachable): it finds them by
// their "timeout -k 5 <seconds>" wrapper (remoteTimeoutCommand) and stops their sessions and descendants the
// same way. That sweep cannot see a process that left its session and was reparented, so when the PC has no
// reachable user manager the script stops what it can and then exits 5: the caller fails closed.
// It uses "sudo -n" when it can, so SIGTERM reaches root children too. It runs without the scope or the
// timeout wrapper, in its own SSH session, so it neither matches its own pattern nor stops itself.
// Exit 4: it could not look.
// With a command id it stops that one command: its own scope (commandUnit) instead of the whole slice, and its
// own marked timeout wrapper, with a short grace.
export function stopActiveCommandsScript(commandId?: string): string {
  const pattern = shellQuote(
    commandId
      ? `^timeout -k ${REMOTE_TIMEOUT_KILL_AFTER_S} [0-9]+ env ${COMMAND_ID_ENV}=${commandId} `
      : `^timeout -k ${REMOTE_TIMEOUT_KILL_AFTER_S} [0-9]+ `,
  );
  const unit = commandId ? commandUnit(commandId) : LEASE_SLICE;
  // Lists the sessions of the given pids, of processes in the given sessions, and of all their descendants,
  // leaving out the script's own session and sessions 0 and 1.
  const collect = [
    "BEGIN{n=split(a,x,\" \");for(i=1;i<=n;i++)k[x[i]]=1;m=split(s,y,\",\");for(i=1;i<=m;i++)if(y[i]!=\"\")t[y[i]]=1}",
    "{p[NR]=$1;q[NR]=$2;d[NR]=$3;if($3 in t)k[$1]=1}",
    "END{do{c=0;for(i=1;i<=NR;i++)if(!(p[i] in k)&&(q[i] in k)){k[p[i]]=1;c=1}}while(c);",
    "o=\"\";for(i=1;i<=NR;i++)if((p[i] in k)&&d[i]>1&&d[i]!=me&&!(d[i] in u)){u[d[i]]=1;o=o (o==\"\"?\"\":\",\") d[i]}print o}",
  ].join("");
  const graceTicks = (commandId ? CAP_STOP_GRACE_S : CANCEL_GRACE_S) * 2;
  const killTicks = CANCEL_KILL_WAIT_S * 2;
  return [
    `p=${pattern}`,
    `me=$(ps -o sid= -p $$ | tr -d ' ')`,
    `S=""; U="-u ${SSH_USER}"`,
    `if sudo -n true >/dev/null 2>&1; then S="sudo -n"; U=""; fi`,
    // 1. The lease's cgroup tree.
    `contained=0`,
    `if command -v systemd-run >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then`,
    `  contained=1`,
    `  cgp=$(systemctl --user show -p ControlGroup --value ${unit}) || { echo "cannot read the ${unit} cgroup" >&2; exit 4; }`,
    `  cg=""; [ -n "$cgp" ] && cg="/sys/fs/cgroup$cgp"`,
    `  procs() { [ -n "$cg" ] && [ -d "$cg" ] || return 0; find "$cg" -name cgroup.procs -exec cat {} + || echo unreadable; }`,
    `  pids=$(procs)`,
    `  case "$pids" in *unreadable*) echo "cannot list the processes in $cg" >&2; exit 4;; esac`,
    `  if [ -n "$pids" ]; then`,
    `    $S kill -TERM $pids 2>/dev/null`,
    `    i=0; while [ -n "$pids" ] && [ "$i" -lt ${graceTicks} ]; do sleep 0.5; pids=$(procs); i=$((i+1)); done`,
    `    if [ -n "$pids" ]; then`,
    `      echo 1 > "$cg/cgroup.kill" 2>/dev/null || $S kill -KILL $pids 2>/dev/null`,
    `      i=0; while [ -n "$pids" ] && [ "$i" -lt ${killTicks} ]; do sleep 0.5; pids=$(procs); i=$((i+1)); done`,
    `    fi`,
    `    case "$pids" in *unreadable*) echo "cannot list the processes in $cg" >&2; exit 4;; esac`,
    `    [ -n "$pids" ] && { echo "processes still in $cg after SIGKILL: $(echo $pids)" >&2; exit 3; }`,
    `  fi`,
    `fi`,
    // 2. Commands outside the slice, by their timeout wrapper.
    `anchors=$(pgrep -u ${SSH_USER} -f "$p"); rc=$?`,
    `[ "$rc" -gt 1 ] && { echo "pgrep failed ($rc)" >&2; exit 4; }`,
    `anchors=$(echo $anchors)`,
    `sids=""`,
    `collect() { sids=$(ps -e -o pid=,ppid=,sid= | awk -v a="$anchors" -v s="$sids" -v me="$me" ${shellQuote(collect)}); }`,
    `alive() { [ -n "$sids" ] && ps -o stat= -s "$sids" 2>/dev/null | grep -qv '^Z'; }`,
    `done_ok() { [ "$contained" = 1 ] && exit 0; echo "no systemd user manager on the PC, so processes that left their session cannot be found" >&2; exit ${CANCEL_NO_CONTAINMENT_EXIT_CODE}; }`,
    `[ -z "$anchors" ] && done_ok`,
    `collect`,
    `alive || done_ok`,
    `$S pkill -TERM $U -s "$sids"`,
    `i=0; while [ "$i" -lt ${graceTicks} ]; do sleep 0.5; collect; alive || done_ok; i=$((i+1)); done`,
    `i=0; while [ "$i" -lt ${killTicks} ]; do collect; alive || done_ok; $S pkill -KILL $U -s "$sids"; sleep 0.5; i=$((i+1)); done`,
    `collect; alive || done_ok`,
    `echo "commands still running after SIGKILL: $(ps -o pid=,user=,args= -s "$sids" | head -5 | tr '\n' ';')" >&2`,
    `exit 3`,
  ].join("\n");
}

// Finds the PC in a state where its commands can be stopped: running with SSH. A paused PC keeps its memory,
// so a command frozen in it would carry on after resume: start it so the command can be stopped. Returns null
// when the PC is gone (nothing left to stop).
async function pcForCancel(config: PcPlaceDriverConfig, name: string): Promise<PcRecord | null> {
  const deadline = Date.now() + CANCEL_STATE_TIMEOUT_MS;
  for (;;) {
    const pc = await lookupPc(config, name);
    if (!pc) return null;
    if (pc.state === "running") {
      if (!pc.sshHost || !pc.sshPort) throw new Error(`PC Place PC ${name} is running but has no SSH address, so its commands cannot be stopped.`);
      return pc;
    }
    if (pc.state === "paused") {
      const started = await startPc(config, name);
      if (!started) return null;
      await waitForSsh(config, started);
      return started;
    }
    if (pc.state === "failed") throw new Error(`PC Place PC ${name} failed (${pc.error ?? "no detail"}), so its commands cannot be stopped.`);
    if (Date.now() > deadline) {
      throw new Error(`Could not stop the commands on PC Place PC ${name}: it stayed ${pc.state} for ${CANCEL_STATE_TIMEOUT_MS} ms.`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

// Stops the plugin's commands on the PC and confirms they are gone. Throws (so the caller does not pause) when
// it cannot confirm it, including when SSH times out or the connection fails on every attempt.
export async function stopActiveCommands(config: PcPlaceDriverConfig, name: string): Promise<void> {
  const pc = await pcForCancel(config, name);
  if (!pc) return;
  let failure = "";
  for (let attempt = 1; attempt <= CANCEL_SSH_ATTEMPTS; attempt += 1) {
    const result = await runSshCommand(config, pc, `sh -c ${shellQuote(stopActiveCommandsScript())}`, {
      timeoutMs: (CANCEL_GRACE_S + CANCEL_KILL_WAIT_S + 30) * 1000,
      remoteTimeout: false,
    });
    if (!result.timedOut && result.exitCode === 0) return;
    failure = result.timedOut
      ? `Could not confirm that the commands on PC Place PC ${name} stopped: SSH timed out.`
      : formatSshFailure("stop active commands on", name, result);
    // Exits 3 (a process survived SIGKILL) and 5 (no containment on the PC) are definite answers; retry only
    // when the script could not finish.
    if (result.exitCode === 3 || result.exitCode === CANCEL_NO_CONTAINMENT_EXIT_CODE) break;
    if (attempt < CANCEL_SSH_ATTEMPTS) await sleep(CANCEL_RETRY_DELAY_MS);
  }
  throw new Error(failure);
}

// Stops one command that went past the output cap, on a PC known to be running, and confirms its scope is empty.
// Throws when it cannot confirm that (fail closed), so the caller never gets a result while the command may
// still be changing the PC.
async function stopCommand(
  config: PcPlaceDriverConfig,
  pc: Pick<PcRecord, "name" | "sshHost" | "sshPort">,
  commandId: string,
): Promise<void> {
  let failure = "";
  for (let attempt = 1; attempt <= CANCEL_SSH_ATTEMPTS; attempt += 1) {
    const result = await runSshCommand(config, pc, `sh -c ${shellQuote(stopActiveCommandsScript(commandId))}`, {
      timeoutMs: (CAP_STOP_GRACE_S + CANCEL_KILL_WAIT_S + 30) * 1000,
      remoteTimeout: false,
    });
    if (!result.timedOut && result.exitCode === 0) return;
    failure = result.timedOut ? "SSH timed out" : result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
    if (result.exitCode === 3 || result.exitCode === CANCEL_NO_CONTAINMENT_EXIT_CODE) break;
    if (attempt < CANCEL_SSH_ATTEMPTS) await sleep(CANCEL_RETRY_DELAY_MS);
  }
  throw new Error(
    `A command on PC Place PC ${pc.name} went past the ${effectiveOutputCap(config.maxOutputBytes)}-byte output cap, ` +
      `and the plugin could not confirm it stopped (${failure}). It may still be running.`,
  );
}

// Stops a PC for a cancelled or retained lease: when asked, the plugin's commands first, then a confirmed pause.
async function stopLease(
  config: PcPlaceDriverConfig,
  name: string,
  cancelActiveWork: boolean | undefined,
): Promise<PluginEnvironmentTerminationReceipt> {
  if (cancelActiveWork) await stopActiveCommands(config, name);
  return await stopPcConfirmed(config, name);
}

function leasePc(params: {
  providerLeaseId: string | null;
  leaseMetadata?: Record<string, unknown> | null;
}): Pick<PcRecord, "name" | "sshHost" | "sshPort"> | null {
  if (!params.providerLeaseId) return null;
  const port = Number(params.leaseMetadata?.sshPort);
  return {
    name: params.providerLeaseId,
    sshHost: parseOptionalString(params.leaseMetadata?.sshHost) ?? `${params.providerLeaseId}.on.pc.place`,
    sshPort: Number.isInteger(port) && port > 0 ? port : null,
  };
}

const plugin = definePlugin({
  async setup(ctx) {
    ctx.logger.info("PC Place sandbox provider plugin ready");
  },

  async onHealth() {
    return { status: "ok", message: "PC Place sandbox provider plugin healthy" };
  },

  async onEnvironmentValidateConfig(
    params: PluginEnvironmentValidateConfigParams,
  ): Promise<PluginEnvironmentValidationResult> {
    const config = parseDriverConfig(params.config);
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!isValidUrl(config.apiUrl)) errors.push("apiUrl must be a valid http(s) URL.");
    if (config.timeoutMs < 1 || config.timeoutMs > 86_400_000) {
      errors.push("timeoutMs must be between 1 and 86400000.");
    }
    if (config.maxOutputBytes < MIN_OUTPUT_BYTES || config.maxOutputBytes > MAX_OUTPUT_BYTES) {
      errors.push(`maxOutputBytes must be between ${MIN_OUTPUT_BYTES} and ${MAX_OUTPUT_BYTES}.`);
    }
    const rawSize = parseOptionalString(params.config.size);
    if (rawSize && !normalizeSize(rawSize)) {
      errors.push(`size must be one of ${SIZES.join(", ")}. 64 GB and up are set up by hand: support@pc.place.`);
    }
    if (!config.apiKey && !process.env.PCPLACE_API_TOKEN?.trim()) {
      errors.push("PC Place environments require an API token (pcp_...) in config or PCPLACE_API_TOKEN.");
    } else if (config.apiKey && !isSecretRef(config.apiKey) && !config.apiKey.startsWith("pcp_")) {
      warnings.push("PC Place API tokens start with pcp_.");
    }
    if (!config.sshPrivateKey && !config.sshIdentityFile) {
      errors.push("PC Place environments need an SSH key: paste an SSH private key, or set sshIdentityFile.");
    }
    if (config.sshIdentityFile && !path.isAbsolute(config.sshIdentityFile)) {
      errors.push("sshIdentityFile must be an absolute path.");
    }
    if (
      typeof params.config.strictHostKeyChecking === "string" &&
      params.config.strictHostKeyChecking.trim().length === 0
    ) {
      errors.push("strictHostKeyChecking cannot be empty.");
    }
    if (config.sshPrivateKey && !isSecretRef(config.sshPrivateKey) && !/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(config.sshPrivateKey)) {
      errors.push("sshPrivateKey must be an OpenSSH or PEM private key (-----BEGIN ... PRIVATE KEY-----), not a public key.");
    }
    warnings.push("Each new PC is billed by the minute to your PC Place account; a paused PC pays for its disk only.");

    if (errors.length > 0) return { ok: false, errors, warnings };
    return { ok: true, warnings, normalizedConfig: { ...config } };
  },

  async onEnvironmentProbe(params: PluginEnvironmentProbeParams): Promise<PluginEnvironmentProbeResult> {
    const config = parseDriverConfig(params.config);
    let pcName: string | null = null;
    let result: PluginEnvironmentProbeResult;
    try {
      const lease = await acquireNewPc(config, undefined);
      pcName = lease.providerLeaseId;
      result = {
        ok: true,
        summary: `Connected to PC Place PC ${pcName}.`,
        metadata: {
          provider: "pcplace",
          pcName,
          size: config.size,
          timeoutMs: config.timeoutMs,
          reuseLease: config.reuseLease,
          remoteCwd: lease.metadata?.remoteCwd,
          shellCommand: lease.metadata?.shellCommand,
        },
      };
    } catch (error) {
      const leftOver = error instanceof PcPlaceCleanupError ? error.pcName : null;
      return {
        ok: false,
        summary: leftOver
          ? `PC Place environment probe failed, and probe PC ${leftOver} could not be deleted and may still be billed. Delete it at https://pc.place.`
          : "PC Place environment probe failed.",
        metadata: {
          provider: "pcplace",
          size: config.size,
          timeoutMs: config.timeoutMs,
          reuseLease: config.reuseLease,
          error: formatErrorMessage(error),
          ...(leftOver ? { cleanupPcName: leftOver } : {}),
        },
      };
    }
    // The probe PC is billed while it exists. A failed delete makes the probe fail and names the PC.
    const cleanupError = pcName ? await deletePcWithRetry(config, pcName) : null;
    if (cleanupError) {
      return {
        ok: false,
        summary: `PC Place probe connected, but probe PC ${pcName} could not be deleted and is still billed. Delete it at https://pc.place.`,
        metadata: { ...result.metadata, cleanupError, cleanupPcName: pcName },
      };
    }
    return result;
  },

  async onEnvironmentAcquireLease(params: PluginEnvironmentAcquireLeaseParams): Promise<PluginEnvironmentLease> {
    const config = parseDriverConfig(params.config);
    return await acquireNewPc(config, params.requestedCwd);
  },

  async onEnvironmentResumeLease(params: PluginEnvironmentResumeLeaseParams): Promise<PluginEnvironmentLease> {
    const config = parseDriverConfig(params.config);
    const pc = await startPc(config, params.providerLeaseId);
    if (!pc) return { providerLeaseId: null, metadata: { expired: true } };
    await waitForSsh(config, pc);
    const requestedCwd = parseOptionalString(params.leaseMetadata?.remoteCwd);
    return await buildLease(config, pc, requestedCwd ?? undefined, true);
  },

  async onEnvironmentReleaseLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const config = parseDriverConfig(params.config);
    if (params.resourceDisposition === "stop_and_retain" || config.reuseLease) {
      return await stopLease(config, params.providerLeaseId, params.cancelActiveWork);
    }
    return await destroyPcConfirmed(config, params.providerLeaseId);
  },

  async onEnvironmentStopLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt> {
    if (!params.providerLeaseId) throw new Error("No provider lease ID available to stop.");
    const config = parseDriverConfig(params.config);
    return await stopLease(config, params.providerLeaseId, params.cancelActiveWork);
  },

  async onEnvironmentDestroyLease(
    params: PluginEnvironmentDestroyLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const config = parseDriverConfig(params.config);
    return await destroyPcConfirmed(config, params.providerLeaseId);
  },

  async onEnvironmentInspectLease(
    params: PluginEnvironmentInspectLeaseParams,
  ): Promise<PluginEnvironmentLeaseObservation> {
    const config = parseDriverConfig(params.config);
    const pc = await lookupPc(config, params.providerLeaseId);
    if (!pc) return { providerLeaseId: params.providerLeaseId, state: "destroyed" };
    if (pc.state === "running" || pc.state === "creating") return { providerLeaseId: params.providerLeaseId, state: "active" };
    if (pc.state === "paused") return { providerLeaseId: params.providerLeaseId, state: "stopped" };
    return { providerLeaseId: params.providerLeaseId, state: "unknown" };
  },

  async onEnvironmentRealizeWorkspace(
    params: PluginEnvironmentRealizeWorkspaceParams,
  ): Promise<PluginEnvironmentRealizeWorkspaceResult> {
    const config = parseDriverConfig(params.config);
    const remoteCwd =
      parseOptionalString(params.lease.metadata?.remoteCwd)
      ?? params.workspace.remotePath
      ?? params.workspace.localPath
      ?? "/home/pc/paperclip-workspace";
    const pc = leasePc({ providerLeaseId: params.lease.providerLeaseId, leaseMetadata: params.lease.metadata });
    if (pc) {
      const result = await runSshCommand(config, pc, `mkdir -p ${shellQuote(remoteCwd)}`);
      if (result.timedOut || result.exitCode !== 0) {
        throw new Error(formatSshFailure("create the workspace on", pc.name, result));
      }
    }
    return { cwd: remoteCwd, metadata: { provider: "pcplace", remoteCwd } };
  },

  async onEnvironmentExecute(params: PluginEnvironmentExecuteParams): Promise<PluginEnvironmentExecuteResult> {
    const pc = leasePc({ providerLeaseId: params.lease.providerLeaseId, leaseMetadata: params.lease.metadata });
    if (!pc) {
      return { exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "No provider lease ID available for execution." };
    }
    const config = parseDriverConfig(params.config);
    const command = buildLoginShellScript({
      command: params.command,
      args: params.args ?? [],
      cwd: params.cwd ?? parseOptionalString(params.lease.metadata?.remoteCwd) ?? undefined,
      env: params.env,
    });
    const result = await runSshCommand(config, pc, `sh -c ${shellQuote(command)}`, {
      stdin: params.stdin,
      // 0 or no value: the configured timeout (as the Kubernetes and boxd providers read it), never no deadline.
      timeoutMs: effectiveTimeoutMs(params.timeoutMs, config.timeoutMs),
    });
    return {
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      stdout: result.stdout,
      stderr: result.stderr,
      metadata: {
        provider: "pcplace",
        pcName: pc.name,
        sshHost: pc.sshHost,
        ...(result.outputLimitExceeded
          ? {
              outputTruncated: true,
              outputLimitExceeded: result.outputLimitExceeded,
              maxOutputBytes: effectiveOutputCap(config.maxOutputBytes),
            }
          : {}),
      },
    };
  },
});

export default plugin;
