import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AdapterRuntimeMcpServer } from "@paperclipai/adapter-utils";

export const CURSOR_MCP_TOKEN_ENV_PREFIX = "PAPERCLIP_MCP_TOKEN_";
export const DEFAULT_CURSOR_MCP_LEASE_MS = 2 * 60 * 60 * 1_000;

const MANAGED_AUTH_MARKER = `\${env:${CURSOR_MCP_TOKEN_ENV_PREFIX}`;
const MCP_CONFIG_FILE = "mcp.json";
const LEASES_FILE = "paperclip-mcp-leases.json";
const LOCK_DIR = "paperclip-mcp-lock";
const LOCK_OWNER_FILE = "owner";
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 50;

function shortHash(value: string, length: number): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

export function cursorMcpEntryName(server: Pick<AdapterRuntimeMcpServer, "name" | "connectionId" | "url">): string {
  return `${server.name}-${shortHash(`${server.connectionId}\n${server.url}`, 8)}`;
}

export function cursorMcpTokenEnvKey(entryName: string): string {
  return `${CURSOR_MCP_TOKEN_ENV_PREFIX}${shortHash(entryName, 16).toUpperCase()}`;
}

export function cursorUserConfigDir(homeDir: string): string {
  return path.join(homeDir, ".cursor");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPaperclipManagedEntry(entry: unknown): boolean {
  if (!isRecord(entry) || !isRecord(entry.headers)) return false;
  const auth = entry.headers.Authorization;
  return typeof auth === "string" && auth.includes(MANAGED_AUTH_MARKER);
}

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function writeAtomic(filePath: string, text: string): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(tmpPath, text, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmpPath, filePath);
}

async function tryBreakStaleLock(lockPath: string): Promise<void> {
  const stat = await fs.stat(lockPath).catch(() => null);
  if (!stat || Date.now() - stat.mtimeMs <= LOCK_STALE_MS) return;
  const claimed = `${lockPath}.stale.${randomUUID()}`;
  try {
    await fs.rename(lockPath, claimed);
  } catch {
    return;
  }
  const claimedStat = await fs.stat(claimed).catch(() => null);
  if (claimedStat && Date.now() - claimedStat.mtimeMs <= LOCK_STALE_MS) {
    await fs.rename(claimed, lockPath).catch(() => undefined);
    return;
  }
  await fs.rm(claimed, { recursive: true, force: true }).catch(() => undefined);
}

async function withConfigLock<T>(configDir: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = path.join(configDir, LOCK_DIR);
  const ownerPath = path.join(lockPath, LOCK_OWNER_FILE);
  const owner = randomUUID();
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await fs.mkdir(lockPath);
      await fs.writeFile(ownerPath, owner, "utf8");
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      await tryBreakStaleLock(lockPath);
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockPath}`);
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
  try {
    return await fn();
  } finally {
    const current = await readTextIfExists(ownerPath).catch(() => null);
    if (current === owner) {
      const released = `${lockPath}.released.${owner}`;
      await fs.rename(lockPath, released).catch(() => undefined);
      await fs.rm(released, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

type Leases = Record<string, Record<string, number>>;

function parseLeases(text: string | null): Leases {
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const leases: Leases = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      leases[name] = { unknown: value };
      continue;
    }
    if (!isRecord(value)) continue;
    const owners: Record<string, number> = {};
    for (const [owner, expiresAt] of Object.entries(value)) {
      if (typeof expiresAt === "number" && Number.isFinite(expiresAt)) owners[owner] = expiresAt;
    }
    leases[name] = owners;
  }
  return leases;
}

function liveOwners(owners: Record<string, number> | undefined, now: number): Record<string, number> {
  const live: Record<string, number> = {};
  for (const [owner, expiresAt] of Object.entries(owners ?? {})) {
    if (expiresAt > now) live[owner] = expiresAt;
  }
  return live;
}

type ConfigDocument = { document: Record<string, unknown>; servers: Record<string, unknown> };

function parseConfigDocument(text: string | null): ConfigDocument | { invalid: string } {
  if (text === null || text.trim().length === 0) return { document: {}, servers: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { invalid: "existing file is not valid JSON; left untouched" };
  }
  if (!isRecord(parsed)) return { invalid: "existing file is not a JSON object; left untouched" };
  if (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers)) {
    return { invalid: "existing mcpServers is not an object; left untouched" };
  }
  return { document: parsed, servers: (parsed.mcpServers as Record<string, unknown> | undefined) ?? {} };
}

export type CursorMcpConfigResult =
  | { status: "written" | "unchanged"; configPath: string; serverNames: string[]; env: Record<string, string> }
  | { status: "skipped"; configPath: string; reason: string };

export async function writeCursorUserMcpConfig(input: {
  configDir: string;
  runId: string;
  servers: AdapterRuntimeMcpServer[];
  now?: number;
  leaseMs?: number;
}): Promise<CursorMcpConfigResult> {
  const configPath = path.join(input.configDir, MCP_CONFIG_FILE);
  const leasesPath = path.join(input.configDir, LEASES_FILE);
  const now = input.now ?? Date.now();
  const leaseMs = input.leaseMs ?? DEFAULT_CURSOR_MCP_LEASE_MS;
  if (input.servers.length === 0) {
    return { status: "skipped", configPath, reason: "no Paperclip MCP servers for this run" };
  }

  await fs.mkdir(input.configDir, { recursive: true });
  return withConfigLock(input.configDir, async (): Promise<CursorMcpConfigResult> => {
    const existingText = await readTextIfExists(configPath);
    const parsed = parseConfigDocument(existingText);
    if ("invalid" in parsed) return { status: "skipped", configPath, reason: parsed.invalid };
    const leasesText = await readTextIfExists(leasesPath);
    const leases = parseLeases(leasesText);

    const ours = new Map(input.servers.map((server) => [cursorMcpEntryName(server), server]));
    const mcpServers: Record<string, unknown> = {};
    const nextLeases: Leases = {};
    for (const [name, entry] of Object.entries(parsed.servers)) {
      if (!isPaperclipManagedEntry(entry)) {
        mcpServers[name] = entry;
        continue;
      }
      const owners = liveOwners(leases[name], now);
      if (ours.has(name)) {
        nextLeases[name] = owners;
        continue;
      }
      if (Object.keys(owners).length > 0) {
        mcpServers[name] = entry;
        nextLeases[name] = owners;
      }
    }

    const env: Record<string, string> = {};
    const serverNames: string[] = [];
    for (const [name, server] of ours) {
      if (name in mcpServers) continue;
      const tokenEnvKey = cursorMcpTokenEnvKey(name);
      mcpServers[name] = { url: server.url, headers: { Authorization: `Bearer \${env:${tokenEnvKey}}` } };
      env[tokenEnvKey] = server.token;
      nextLeases[name] = { ...(nextLeases[name] ?? {}), [input.runId]: now + leaseMs };
      serverNames.push(name);
    }

    const nextLeasesText = `${JSON.stringify(nextLeases, null, 2)}\n`;
    if (leasesText !== nextLeasesText) await writeAtomic(leasesPath, nextLeasesText);
    const nextText = `${JSON.stringify({ ...parsed.document, mcpServers }, null, 2)}\n`;
    if (existingText === nextText) return { status: "unchanged", configPath, serverNames, env };
    await writeAtomic(configPath, nextText);
    return { status: "written", configPath, serverNames, env };
  });
}

export async function removeCursorUserMcpEntries(input: {
  configDir: string;
  runId: string;
  names: string[];
  now?: number;
}): Promise<void> {
  if (input.names.length === 0) return;
  const configPath = path.join(input.configDir, MCP_CONFIG_FILE);
  const leasesPath = path.join(input.configDir, LEASES_FILE);
  const now = input.now ?? Date.now();
  await withConfigLock(input.configDir, async () => {
    const leasesText = await readTextIfExists(leasesPath);
    const leases = parseLeases(leasesText);
    const unowned: string[] = [];
    for (const name of input.names) {
      const owners = liveOwners(leases[name], now);
      delete owners[input.runId];
      if (Object.keys(owners).length > 0) {
        leases[name] = owners;
      } else {
        delete leases[name];
        unowned.push(name);
      }
    }
    const existingText = await readTextIfExists(configPath);
    const parsed = parseConfigDocument(existingText);
    if (!("invalid" in parsed) && unowned.length > 0) {
      const mcpServers = { ...parsed.servers };
      for (const name of unowned) {
        if (isPaperclipManagedEntry(mcpServers[name])) delete mcpServers[name];
      }
      const nextText = `${JSON.stringify({ ...parsed.document, mcpServers }, null, 2)}\n`;
      if (existingText !== null && existingText !== nextText) await writeAtomic(configPath, nextText);
    }
    if (leasesText === null) return;
    const nextLeasesText = `${JSON.stringify(leases, null, 2)}\n`;
    if (leasesText !== nextLeasesText) await writeAtomic(leasesPath, nextLeasesText);
  });
}

export interface CursorNativeMcpSetup {
  env: Record<string, string>;
  notes: string[];
  cleanup: () => Promise<void>;
}

export async function prepareCursorNativeMcp(input: {
  enabled: boolean;
  executionTargetIsRemote: boolean;
  homeDir: string;
  runId: string;
  servers: AdapterRuntimeMcpServer[];
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}): Promise<CursorNativeMcpSetup> {
  const none: CursorNativeMcpSetup = { env: {}, notes: [], cleanup: async () => undefined };
  if (!input.enabled || input.servers.length === 0) return none;
  if (input.executionTargetIsRemote) {
    await input.onLog(
      "stdout",
      "[paperclip] Native MCP for Cursor is not available on remote execution targets. Runtime tools stay available through env.\n",
    );
    return none;
  }
  const configDir = cursorUserConfigDir(input.homeDir);
  let result: CursorMcpConfigResult;
  try {
    result = await writeCursorUserMcpConfig({ configDir, runId: input.runId, servers: input.servers });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await input.onLog("stdout", `[paperclip] Warning: could not write Cursor MCP config: ${reason}\n`);
    return none;
  }
  if (result.status === "skipped") {
    await input.onLog(
      "stdout",
      `[paperclip] Warning: Paperclip MCP servers are not exposed to Cursor (${result.configPath}: ${result.reason}).\n`,
    );
    return none;
  }
  const names = result.serverNames;
  return {
    env: result.env,
    notes: names.length > 0
      ? [`Exposed ${names.length} Paperclip MCP server(s) (${names.join(", ")}) via ${result.configPath}. Tokens are passed per run through env.`]
      : [],
    cleanup: async () => {
      await removeCursorUserMcpEntries({ configDir, runId: input.runId, names }).catch(async (err) => {
        const reason = err instanceof Error ? err.message : String(err);
        await input.onLog("stdout", `[paperclip] Warning: could not remove Cursor MCP entries: ${reason}\n`).catch(() => undefined);
      });
    },
  };
}
