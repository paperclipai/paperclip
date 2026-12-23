import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  ANTIGRAVITY_CLI_TOKEN_DIR, ANTIGRAVITY_CLI_TOKEN_FILE,
  antigravityCliStoredTokenFromCanonical, canonicalAntigravityCredentialFromCliToken, sanitizeAntigravityCredential,
} from "./antigravity-auth.js";
import { antigravityNativeDistributionSpec } from "./antigravity-installation.js";
import { ANTIGRAVITY_RUNTIME_VERSION } from "./generated-profiles.js";
import { antigravityPrivateEnvironment, checkAntigravityPrivateHome, retireAntigravityProcess } from "./antigravity-process.js";
import { verifyNativeAcpxInstallation, type VerifiedAcpxCommandLease } from "./installation-integrity.js";
import { AntigravityRuntimeUnavailableError } from "./antigravity-runtime-unavailable.js";

const AGENT_NAME = "Antigravity ACP Server";
const ERROR = "Could not load models for this Google account. Retry or sign in again.";
const MAX_WIRE_BYTES = 2 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export type AntigravityModelCatalog = { models: Array<{ id: string; label: string }>; defaultModelId: string };

/** The caller must keep its credential home until retired resolves. The owned
 * cleanup operation retains the child and command lease throughout uncertainty.
 */
export class AntigravityModelDiscoveryCleanupError extends Error {
  readonly code = "ANTIGRAVITY_MODELS_CLEANUP_PENDING";
  constructor(
    readonly retired: Promise<void>,
    readonly operationError: Error | undefined,
    readonly cleanupError: Error,
  ) {
    super("Antigravity model discovery failed while its process was stopping.");
    this.name = "AntigravityModelDiscoveryCleanupError";
  }
}

function retainCatalogCleanup(
  child: ChildProcessWithoutNullStreams | undefined,
  closed: Promise<void> | undefined,
  lease: VerifiedAcpxCommandLease | undefined,
  home: string,
  staged: { canonical: string; cliTokenPath: string } | null,
): Promise<void> {
  let observedClose = child === undefined;
  let retired = !child || !closed;
  let leaseClosed = !lease;
  void closed?.then(() => { observedClose = true; });
  return (async () => {
    while (!retired || !leaseClosed) {
      try {
        if (!retired) { await retireAntigravityProcess(child!, closed!); retired = true; }
        if (!leaseClosed) { await lease!.close(); leaseClosed = true; }
      } catch {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const retry = new Promise<void>(resolve => { timer = setTimeout(resolve, 1_000); });
        try { await (observedClose || !closed ? retry : Promise.race([closed, retry])); }
        finally { if (timer) clearTimeout(timer); }
      }
    }
    try { await syncAndCleanCliToken(home, staged); } catch { /* best-effort after retirement */ }
  })();
}

function catalogFromSessionResult(value: unknown): AntigravityModelCatalog {
  const session = record(value);
  const modelsBlock = record(session.models);
  const available = modelsBlock.availableModels;
  if (!Array.isArray(available) || available.length < 1 || available.length > 200) throw new Error(ERROR);
  const ids = new Set<string>(), models: AntigravityModelCatalog["models"] = [];
  for (const item of available) {
    const model = record(item);
    const id = typeof model.modelId === "string" ? model.modelId : typeof model.id === "string" ? model.id : "";
    const label = typeof model.name === "string" ? model.name.trim() : typeof model.label === "string" ? model.label.trim() : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,511}$/.test(id)
      || ["auto", "default"].includes(id.toLowerCase()) || ids.has(id)
      || !label || label.length > 200 || /[\x00-\x1f\x7f]/.test(label)) throw new Error(ERROR);
    ids.add(id);
    models.push({ id, label });
  }
  const current = typeof modelsBlock.currentModelId === "string" ? modelsBlock.currentModelId : models[0]!.id;
  if (!ids.has(current)) throw new Error(ERROR);
  return { models, defaultModelId: current };
}

/** Project `<home>/antigravity-acp/acp_token.json` into `<home>/antigravity-cli/antigravity-oauth-token`. */
async function stageCliTokenFromAcpHome(home: string): Promise<{ canonical: string; cliTokenPath: string } | null> {
  const acpTokenPath = join(home, "antigravity-acp", "acp_token.json");
  let raw: string;
  try { raw = await readFile(acpTokenPath, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  const canonical = sanitizeAntigravityCredential(raw);
  const cliDir = join(home, ANTIGRAVITY_CLI_TOKEN_DIR);
  await mkdir(cliDir, { recursive: true, mode: 0o700 });
  const stat = await lstat(cliDir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error(ERROR);
  }
  const cliTokenPath = join(cliDir, ANTIGRAVITY_CLI_TOKEN_FILE);
  await rm(cliTokenPath, { force: true });
  await writeFile(cliTokenPath, antigravityCliStoredTokenFromCanonical(canonical), { flag: "wx", mode: 0o600 });
  return { canonical, cliTokenPath };
}

/** Copy back any rotated refresh token from `antigravity-oauth-token` to `acp_token.json`
 * durably before removing the temporary CLI token. Never deletes the CLI token if saving
 * a rotated refresh token fails. */
async function syncAndCleanCliToken(home: string, staged: { canonical: string; cliTokenPath: string } | null): Promise<void> {
  if (!staged) return;
  let raw: string | null = null;
  try {
    raw = await readFile(staged.cliTokenPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const refreshed = canonicalAntigravityCredentialFromCliToken(raw, staged.canonical).credential;
  if (refreshed !== staged.canonical) {
    const acpDir = join(home, "antigravity-acp");
    const tmp = join(acpDir, `acp_token.json.${randomUUID()}.tmp`);
    const handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(refreshed); await handle.sync(); }
    catch (error) { await handle.close(); await rm(tmp, { force: true }); throw error; }
    await handle.close();
    await rename(tmp, join(acpDir, "acp_token.json"));
    if (process.platform !== "win32") {
      const dirHandle = await open(acpDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await dirHandle.sync(); } finally { await dirHandle.close(); }
    }
  }
  await rm(staged.cliTokenPath, { force: true });
}

/** Read-only account catalog discovery through the pinned `agy acp` binary.
 * The caller owns the private projected credential home and any refreshed-secret
 * writeback. Execution retires before ordinary results/errors.
 */
export async function discoverAntigravityModels(
  home: string,
  options: { signal?: AbortSignal } = {},
): Promise<AntigravityModelCatalog> {
  const deadline = new AbortController(), timer = setTimeout(() => deadline.abort(), 30_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  let lease: VerifiedAcpxCommandLease | undefined, child: ChildProcessWithoutNullStreams | undefined, closed: Promise<void> | undefined;
  let result: AntigravityModelCatalog | undefined, failure: Error | undefined;
  let cleanupError: AntigravityModelDiscoveryCleanupError | undefined;
  let staged: { canonical: string; cliTokenPath: string } | null = null;
  try {
    signal.throwIfAborted();
    await checkAntigravityPrivateHome(home);
    staged = await stageCliTokenFromAcpHome(home);
    signal.throwIfAborted();
    let installation;
    try {
      installation = await verifyNativeAcpxInstallation(
        antigravityNativeDistributionSpec(process.platform, process.arch, ["--gemini-dir", home, "--disable-telemetry"]),
      );
    } catch { throw new AntigravityRuntimeUnavailableError(); }
    signal.throwIfAborted();
    lease = await installation.openCommand({ signal });
    const environment = await antigravityPrivateEnvironment(home);
    const workspace = join(home, "tmp");
    signal.throwIfAborted();
    child = lease.spawn([], { cwd: workspace, stdio: "pipe", detached: process.platform !== "win32", env: environment }) as ChildProcessWithoutNullStreams;
    const peer = child;
    closed = new Promise(resolve => peer.once("close", () => resolve()));
    result = await new Promise<AntigravityModelCatalog>((resolve, reject) => {
      let phase = 1, stdout = "", outputBytes = 0, errorBytes = 0;
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const fail = () => { failure ??= new Error(ERROR); reject(failure); };
      const abort = () => fail();
      signal.addEventListener("abort", abort, { once: true });
      const send = (id: 1 | 2) => peer.stdin.write(`${JSON.stringify(id === 1
        ? { jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "paperclip-runner", version: "1" }, clientCapabilities: {} } }
        : { jsonrpc: "2.0", id, method: "session/new", params: { cwd: workspace, mcpServers: [] } })}\n`);
      peer.stdout.on("data", (chunk: Buffer) => {
        outputBytes += chunk.length;
        if (outputBytes > MAX_WIRE_BYTES) { fail(); return; }
        try { stdout += decoder.decode(chunk, { stream: true }); } catch { fail(); return; }
        while (stdout.includes("\n") && !failure) {
          const end = stdout.indexOf("\n"), line = stdout.slice(0, end); stdout = stdout.slice(end + 1);
          if (!line.trim()) continue;
          let message: Record<string, unknown>;
          try { message = record(JSON.parse(line)); } catch { fail(); return; }
          // Ignore server-sent notifications (such as available_commands_update / usage_update).
          if ("method" in message) {
            if ("id" in message && message.id !== undefined) {
              peer.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unsupported" } })}\n`);
            }
            continue;
          }
          if (phase > 2 || message.jsonrpc !== "2.0" || message.id !== phase || "error" in message || !Object.hasOwn(message, "result")) { fail(); return; }
          if (phase === 1) {
            const initialized = record(message.result), info = record(initialized.agentInfo);
            if (initialized.protocolVersion !== 1 || info.name !== AGENT_NAME || info.version !== ANTIGRAVITY_RUNTIME_VERSION
              || !Array.isArray(initialized.authMethods) || !initialized.authMethods.some(value => record(value).id === "oauth-personal")) { fail(); return; }
            phase = 2; send(2);
          } else {
            try { const models = catalogFromSessionResult(message.result); phase = 3; resolve(models); } catch { fail(); }
          }
        }
      });
      peer.stdout.once("end", () => {
        try { stdout += decoder.decode(); if (stdout.trim()) fail(); } catch { fail(); }
      });
      peer.stderr.on("data", (chunk: Buffer) => { errorBytes += chunk.length; if (errorBytes > MAX_WIRE_BYTES) fail(); });
      peer.once("error", fail);
      peer.once("close", () => { signal.removeEventListener("abort", abort); if (phase !== 3) fail(); });
      peer.stdin.on("error", () => { if (phase !== 3) fail(); });
      if (signal.aborted) fail(); else send(1);
    });
  } catch (error) { failure ??= error instanceof AntigravityRuntimeUnavailableError ? error : new Error(ERROR); }
  finally {
    let retired = !child || !closed;
    let leaseClosed = !lease;
    try {
      if (!retired) { await retireAntigravityProcess(child!, closed!); retired = true; }
      if (!leaseClosed) { await lease!.close(); leaseClosed = true; }
      await syncAndCleanCliToken(home, staged);
    } catch (error) {
      if (lease || staged) {
        cleanupError = new AntigravityModelDiscoveryCleanupError(
          retainCatalogCleanup(
            retired ? undefined : child,
            retired ? undefined : closed,
            leaseClosed ? undefined : lease,
            home,
            staged,
          ),
          failure,
          error instanceof Error ? error : new Error("Antigravity process retirement, command lease release, or credential sync could not be confirmed"),
        );
      } else {
        failure ??= new Error(ERROR);
      }
    }
    clearTimeout(timer);
  }
  if (cleanupError) throw cleanupError;
  if (signal.aborted || failure || result === undefined) throw failure ?? new Error(ERROR);
  return result;
}
