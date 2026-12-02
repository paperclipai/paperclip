import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { AdapterRuntimeMcpServer } from "@paperclipai/adapter-utils";

const execFileAsync = promisify(execFile);

/**
 * Paperclip-managed entries reference their bearer token through this env
 * prefix. The file never holds a token. Each Cursor process gets its own
 * run-scoped token through env.
 */
export const CURSOR_MCP_TOKEN_ENV_PREFIX = "PAPERCLIP_MCP_TOKEN_";

const MANAGED_AUTH_MARKER = `\${env:${CURSOR_MCP_TOKEN_ENV_PREFIX}`;
const CURSOR_DIR = ".cursor";
const MCP_CONFIG_FILE = "mcp.json";
const LEASES_FILE = "paperclip-mcp-leases.json";
const LOCK_DIR = "paperclip-mcp-lock";

/** Runtime MCP tokens live for one hour. Keep entries a little longer. */
export const DEFAULT_CURSOR_MCP_LEASE_MS = 2 * 60 * 60 * 1_000;
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 50;

function shortHash(value: string, length: number): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

/**
 * Entry names include a hash of the connection and URL. Two agents that share
 * one workspace get different entries, so one run cannot replace the entry of
 * another run.
 */
export function cursorMcpEntryName(server: Pick<AdapterRuntimeMcpServer, "name" | "connectionId" | "url">): string {
  return `${server.name}-${shortHash(`${server.connectionId}\n${server.url}`, 8)}`;
}

/** The env key is a hash of the entry name, so two entries never share a key. */
export function cursorMcpTokenEnvKey(entryName: string): string {
  return `${CURSOR_MCP_TOKEN_ENV_PREFIX}${shortHash(entryName, 16).toUpperCase()}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPaperclipManagedEntry(entry: unknown): boolean {
  if (!isRecord(entry) || !isRecord(entry.headers)) return false;
  const auth = entry.headers.Authorization;
  return typeof auth === "string" && auth.includes(MANAGED_AUTH_MARKER);
}

export type CursorWorkspaceMcpConfigResult =
  | {
      status: "written" | "unchanged";
      configPath: string;
      serverNames: string[];
      /** Env vars that carry the run-scoped tokens. Merge them into the Cursor process env. */
      env: Record<string, string>;
    }
  | { status: "skipped"; configPath: string; reason: string };

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function writeAtomic(filePath: string, text: string): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${shortHash(Math.random().toString(), 6)}.tmp`;
  await fs.writeFile(tmpPath, text, "utf8");
  await fs.rename(tmpPath, filePath);
}

async function withWorkspaceLock<T>(cursorDir: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = path.join(cursorDir, LOCK_DIR);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await fs.mkdir(lockPath);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const stat = await fs.stat(lockPath).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        // A crashed writer left the lock behind.
        await fs.rm(lockPath, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockPath}`);
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
  try {
    return await fn();
  } finally {
    await fs.rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Writes Paperclip's runtime MCP servers into `<workspace>/.cursor/mcp.json`,
 * the project-scoped MCP config of the Cursor CLI.
 *
 * - User entries stay as they are.
 * - Paperclip-managed entries of other runs stay until their lease expires.
 *   Several agents can share one workspace at the same time.
 * - Managed entries with no lease, or with an expired lease, are removed.
 * - A short directory lock serialises concurrent writers.
 */
export async function writeCursorWorkspaceMcpConfig(input: {
  workspaceDir: string;
  servers: AdapterRuntimeMcpServer[];
  now?: number;
  leaseMs?: number;
}): Promise<CursorWorkspaceMcpConfigResult> {
  const cursorDir = path.join(input.workspaceDir, CURSOR_DIR);
  const configPath = path.join(cursorDir, MCP_CONFIG_FILE);
  const leasesPath = path.join(cursorDir, LEASES_FILE);
  const now = input.now ?? Date.now();
  const leaseMs = input.leaseMs ?? DEFAULT_CURSOR_MCP_LEASE_MS;

  if (input.servers.length === 0 && (await readTextIfExists(configPath)) === null) {
    return { status: "skipped", configPath, reason: "no Paperclip MCP servers for this run" };
  }

  await fs.mkdir(cursorDir, { recursive: true });
  const result = await withWorkspaceLock(cursorDir, async (): Promise<CursorWorkspaceMcpConfigResult> => {
    const existingText = await readTextIfExists(configPath);
    let document: Record<string, unknown> = {};
    if (existingText !== null && existingText.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(existingText);
      } catch {
        return { status: "skipped", configPath, reason: "existing file is not valid JSON; left untouched" };
      }
      if (!isRecord(parsed)) {
        return { status: "skipped", configPath, reason: "existing file is not a JSON object; left untouched" };
      }
      document = parsed;
    }
    if (document.mcpServers !== undefined && !isRecord(document.mcpServers)) {
      return { status: "skipped", configPath, reason: "existing mcpServers is not an object; left untouched" };
    }

    let leases: Record<string, number> = {};
    const leasesText = await readTextIfExists(leasesPath);
    if (leasesText) {
      try {
        const parsed: unknown = JSON.parse(leasesText);
        if (isRecord(parsed)) {
          for (const [name, expiresAt] of Object.entries(parsed)) {
            if (typeof expiresAt === "number" && Number.isFinite(expiresAt)) leases[name] = expiresAt;
          }
        }
      } catch {
        leases = {};
      }
    }

    const ours = new Map(input.servers.map((server) => [cursorMcpEntryName(server), server]));
    const mcpServers: Record<string, unknown> = {};
    const nextLeases: Record<string, number> = {};
    for (const [name, entry] of Object.entries((document.mcpServers as Record<string, unknown> | undefined) ?? {})) {
      if (!isPaperclipManagedEntry(entry)) {
        mcpServers[name] = entry;
        continue;
      }
      if (ours.has(name)) continue;
      const expiresAt = leases[name];
      if (expiresAt !== undefined && expiresAt > now) {
        mcpServers[name] = entry;
        nextLeases[name] = expiresAt;
      }
    }

    const env: Record<string, string> = {};
    const serverNames: string[] = [];
    for (const [name, server] of ours) {
      if (name in mcpServers) {
        // A user entry already owns this name. Do not replace it.
        continue;
      }
      const tokenEnvKey = cursorMcpTokenEnvKey(name);
      mcpServers[name] = {
        url: server.url,
        headers: { Authorization: `Bearer \${env:${tokenEnvKey}}` },
      };
      env[tokenEnvKey] = server.token;
      nextLeases[name] = now + leaseMs;
      serverNames.push(name);
    }

    const nextText = `${JSON.stringify({ ...document, mcpServers }, null, 2)}\n`;
    const nextLeasesText = `${JSON.stringify(nextLeases, null, 2)}\n`;
    if (leasesText !== nextLeasesText && (leasesText !== null || Object.keys(nextLeases).length > 0)) {
      await writeAtomic(leasesPath, nextLeasesText);
    }
    if (existingText === nextText) {
      return { status: "unchanged", configPath, serverNames, env };
    }
    await writeAtomic(configPath, nextText);
    return { status: "written", configPath, serverNames, env };
  });

  if (result.status !== "skipped") {
    await excludeFromGit(input.workspaceDir).catch(() => undefined);
  }
  return result;
}

/**
 * Keeps the generated files out of `git status` when the workspace is a git
 * checkout. Uses the local-only `info/exclude`, never `.gitignore`.
 */
async function excludeFromGit(workspaceDir: string): Promise<void> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], {
    cwd: workspaceDir,
    timeout: 5_000,
  });
  const excludePath = stdout.trim();
  if (!excludePath) return;
  const { stdout: prefixOut } = await execFileAsync("git", ["rev-parse", "--show-prefix"], {
    cwd: workspaceDir,
    timeout: 5_000,
  });
  const prefix = `/${prefixOut.trim()}${CURSOR_DIR}/`;
  const patterns = [`${prefix}${MCP_CONFIG_FILE}`, `${prefix}paperclip-mcp-*`];
  let current = "";
  try {
    current = await fs.readFile(excludePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const lines = new Set(current.split(/\r?\n/));
  const missing = patterns.filter((pattern) => !lines.has(pattern));
  if (missing.length === 0) return;
  await fs.mkdir(path.dirname(excludePath), { recursive: true });
  const separator = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  await fs.appendFile(excludePath, `${separator}# Paperclip-managed Cursor MCP config\n${missing.join("\n")}\n`, "utf8");
}

export interface CursorNativeMcpSetup {
  /** Env vars with the run-scoped tokens. */
  env: Record<string, string>;
  /** CLI flags that a headless run needs to load the servers. */
  args: string[];
  /** Command notes for the run metadata. */
  notes: string[];
}

function hasArg(extraArgs: string[], flag: string): boolean {
  return extraArgs.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
}

/**
 * Exposes the runtime MCP servers of a run to the Cursor CLI as native MCP
 * tools. Local runs only: the workspace sync to a remote target does not copy
 * Git-ignored files, so a remote Cursor process would not see the config.
 * A failure never stops the run. It logs a warning and the run continues
 * without native MCP.
 */
export async function prepareCursorNativeMcp(input: {
  enabled: boolean;
  executionTargetIsRemote: boolean;
  workspaceDir: string;
  servers: AdapterRuntimeMcpServer[];
  trustWorkspace: boolean;
  extraArgs: string[];
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}): Promise<CursorNativeMcpSetup> {
  const none: CursorNativeMcpSetup = { env: {}, args: [], notes: [] };
  if (!input.enabled) return none;
  if (input.executionTargetIsRemote) {
    if (input.servers.length > 0) {
      await input.onLog(
        "stdout",
        "[paperclip] Native MCP for Cursor is not available on remote execution targets. Runtime tools stay available through env.\n",
      );
    }
    return none;
  }
  let result: CursorWorkspaceMcpConfigResult;
  try {
    result = await writeCursorWorkspaceMcpConfig({ workspaceDir: input.workspaceDir, servers: input.servers });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await input.onLog("stdout", `[paperclip] Warning: could not write Cursor MCP config: ${reason}\n`);
    return none;
  }
  if (result.status === "skipped") {
    if (input.servers.length > 0) {
      await input.onLog(
        "stdout",
        `[paperclip] Warning: Paperclip MCP servers are not exposed to Cursor (${result.configPath}: ${result.reason}).\n`,
      );
    }
    return none;
  }
  if (result.serverNames.length === 0) return { ...none, env: result.env };

  const args: string[] = [];
  // A headless run cannot answer the MCP approval prompt or the workspace trust prompt.
  if (!hasArg(input.extraArgs, "--approve-mcps")) args.push("--approve-mcps");
  if (input.trustWorkspace && !hasArg(input.extraArgs, "--trust")) args.push("--trust");
  const notes = [
    `Exposed ${result.serverNames.length} Paperclip MCP server(s) (${result.serverNames.join(", ")}) via ${result.configPath}. Tokens are passed per run through env.`,
  ];
  if (args.length > 0) notes.push(`Auto-added ${args.join(" ")} so the headless run loads the MCP servers.`);
  if (!input.trustWorkspace && !hasArg(input.extraArgs, "--trust")) {
    notes.push("nativeMcpTrustWorkspace is false. Cursor can ignore the workspace MCP config until the workspace is trusted.");
  }
  return { env: result.env, args, notes };
}
