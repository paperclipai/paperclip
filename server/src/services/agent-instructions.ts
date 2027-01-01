import { adoptAgentFiles, inspectAgentFile, fileHash, agentFilePath, isAgentFilesMigrationRequired, AgentFileLimitError, MAX_AGENT_FILE_BYTES } from "./agent-file-store.js";
import { backfillLegacyDurableBinaryFlags, createDurableGenerationCache, hasLocalAgentFileProjection, invalidateAgentFileProjection, persistDurableAgentFiles, readDurableAgentFileBytes, readDurableAgentRoot, resolveDurableAgentFileEntry, restoreDurableAgentFiles, withAgentFilesRestoredBeforeLock, withSharedAgentFileProjectionRead, type DurableAgentFileHead } from "./agent-file-durability.js";
import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { activityLog, agentFileRoots, agentInstructionHeads, agentInstructionRevisions, agents, fileStorageDb, type Db, type DurableAgentFileEntry } from "@paperclipai/db";
import { instructionPath, assertInstructionPathSafe, instructionBytes, isBinaryInstructionBuffer, MAX_INSTRUCTION_BYTES, readInstructionBytes } from "./agent-instruction-files.js";
import { notFound, unprocessable } from "../errors.js";
import { expandHomePrefix, resolveHomeAwarePath, resolvePaperclipInstanceRoot } from "../home-paths.js";
import { canonicalRelativeWithin, hostCommandsRestricted } from "./managed-sandbox-host-floor.js";
import { adapterInstructionsPathKey } from "../adapters/registry.js";

export const MANAGED_INSTRUCTIONS_STORAGE_MESSAGE = "This instance keeps agent instructions in managed storage.";

export async function permittedInstructionsRoot(agent: AgentLike, rootPath: string | null): Promise<boolean> {
  if (!rootPath || !(await hostCommandsRestricted())) return true;
  const managedRoot = resolveManagedInstructionsRoot(agent);
  const companyRoot = path.resolve(resolvePaperclipInstanceRoot(), "companies", agent.companyId);
  return (await canonicalRelativeWithin(rootPath, managedRoot)) !== null
    || (await canonicalRelativeWithin(rootPath, companyRoot)) !== null;
}

const ENTRY_FILE_DEFAULT = "AGENTS.md";
export const MODE_KEY = "instructionsBundleMode";
export const ROOT_KEY = "instructionsRootPath";
export const ENTRY_KEY = "instructionsEntryFile";
export const FILE_KEY = "instructionsFilePath";
const PROMPT_KEY = "promptTemplate";
/** @deprecated Use the managed instructions bundle system instead. */
const BOOTSTRAP_PROMPT_KEY = "bootstrapPromptTemplate";
const LEGACY_PROMPT_TEMPLATE_PATH = "promptTemplate.legacy.md";
const IGNORED_INSTRUCTIONS_FILE_NAMES = new Set([".DS_Store", "Thumbs.db", "Desktop.ini"]);
const IGNORED_INSTRUCTIONS_DIRECTORY_NAMES = new Set([
  ".git",
  ".nox",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
  ".venv",
  "__pycache__",
  "node_modules",
  "venv",
]);

type BundleMode = "managed" | "external";

export type AgentLike = {
  id: string;
  companyId: string;
  name: string;
  adapterConfig: unknown;
};

type AgentInstructionsFileSummary = {
  path: string;
  /** Creation is exposed only when recorded; historical files may only have a modification date. */
  createdAt?: string;
  updatedAt?: string;
  contentHash?: string;
  binary?: boolean;
  size: number;
  language: string;
  markdown: boolean;
  isEntryFile: boolean;
  editable: boolean;
  deprecated: boolean;
  virtual: boolean;
};

type AgentInstructionsFileDetail = AgentInstructionsFileSummary & {
  content: string;
  editable: boolean;
};

type AgentInstructionsBundle = {
  agentId: string;
  companyId: string;
  persistence?: "agent_files";
  mode: BundleMode | null;
  rootPath: string | null;
  managedRootPath: string;
  entryFile: string;
  resolvedEntryPath: string | null;
  editable: boolean;
  warnings: string[];
  legacyPromptTemplateActive: boolean;
  legacyBootstrapPromptTemplateActive: boolean;
  files: AgentInstructionsFileSummary[];
};

type BundleState = {
  config: Record<string, unknown>;
  mode: BundleMode | null;
  rootPath: string | null;
  entryFile: string;
  resolvedEntryPath: string | null;
  warnings: string[];
  legacyPromptTemplateActive: boolean;
  legacyBootstrapPromptTemplateActive: boolean;
  hostRootBlocked?: boolean;
};

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export function asString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isBundleMode(value: unknown): value is BundleMode {
  return value === "managed" || value === "external";
}

function inferLanguage(relativePath: string): string {
  const lower = relativePath.toLowerCase();
  if (lower.endsWith(".md")) return "markdown";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "yaml";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "typescript";
  if (lower.endsWith(".js") || lower.endsWith(".jsx") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return "javascript";
  }
  if (lower.endsWith(".sh")) return "bash";
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".toml")) return "toml";
  if (lower.endsWith(".txt")) return "text";
  return "text";
}

function isMarkdown(relativePath: string) {
  return relativePath.toLowerCase().endsWith(".md");
}

function normalizeRelativeFilePath(candidatePath: string): string {
  return instructionPath(candidatePath);
}

async function assertExistingExternalEntry(rootPath: string, entryFile: string) {
  const root = await statIfExists(rootPath);
  if (!root?.isDirectory()) {
    throw unprocessable(`No directory exists at ${rootPath}`);
  }
  const entry = await statIfExists(path.join(rootPath, entryFile));
  if (!entry?.isFile()) {
    throw unprocessable(`${entryFile} was not found in ${rootPath}`);
  }
}

function resolvePathWithinRoot(rootPath: string, relativePath: string): string {
  const normalizedRelativePath = normalizeRelativeFilePath(relativePath);
  const absoluteRoot = path.resolve(rootPath);
  const absolutePath = path.resolve(absoluteRoot, normalizedRelativePath);
  const relativeToRoot = path.relative(absoluteRoot, absolutePath);
  if (relativeToRoot === ".." || relativeToRoot.startsWith(`..${path.sep}`)) {
    throw unprocessable("Instructions file path must stay within the bundle root");
  }
  return absolutePath;
}

export function resolveManagedInstructionsRoot(agent: AgentLike): string {
  return path.resolve(
    resolvePaperclipInstanceRoot(),
    "companies",
    agent.companyId,
    "agents",
    agent.id,
    "instructions",
  );
}

function resolveLegacyInstructionsPath(candidatePath: string, config: Record<string, unknown>): string {
  if (path.isAbsolute(candidatePath)) return candidatePath;
  const cwd = asString(config.cwd);
  if (!cwd || !path.isAbsolute(cwd)) {
    throw unprocessable(
      "Legacy relative instructionsFilePath requires adapterConfig.cwd to be set to an absolute path",
    );
  }
  return path.resolve(cwd, candidatePath);
}

const INSTRUCTION_FILE_KEYS = [FILE_KEY, "agentsMdPath"] as const;

export function instructionLocationPaths(
  config: Record<string, unknown>,
  adapterTypes: Array<string | null | undefined> = [],
): Array<{ key: string; absolute: string | null; isRoot: boolean }> {
  const fileKeys = new Set<string>(INSTRUCTION_FILE_KEYS);
  for (const type of adapterTypes) {
    const key = adapterInstructionsPathKey(type);
    if (key && key !== ROOT_KEY) fileKeys.add(key);
  }
  const out: Array<{ key: string; absolute: string | null; isRoot: boolean }> = [];
  const isSet = (raw: unknown) => raw !== undefined && raw !== null && !(typeof raw === "string" && !raw.trim());
  const resolveFile = (raw: unknown): string | null => {
    const value = asString(raw);
    if (!value) return null;
    try {
      return path.resolve(resolveLegacyInstructionsPath(expandHomePrefix(value), config));
    } catch {
      return null;
    }
  };
  for (const key of fileKeys) {
    if (!isSet(config[key])) continue;
    out.push({ key, absolute: resolveFile(config[key]), isRoot: false });
  }
  if (isSet(config[ROOT_KEY])) {
    const rootValue = asString(config[ROOT_KEY]);
    out.push({ key: ROOT_KEY, absolute: rootValue ? resolveHomeAwarePath(rootValue) : null, isRoot: true });
  }
  return out;
}

async function readInstructionFileNoFollow(file: string): Promise<string> {
  const handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

async function createInstructionFileNoFollow(file: string, content: string): Promise<boolean> {
  let handle;
  try {
    handle = await fs.open(file, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o644);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ELOOP") return false;
    throw error;
  }
  try {
    await handle.writeFile(content, "utf8");
    return true;
  } finally {
    await handle.close();
  }
}

async function statIfExists(targetPath: string) {
  return fs.lstat(targetPath).catch(() => null);
}

function shouldIgnoreInstructionsEntry(entry: { name: string; isDirectory(): boolean; isFile(): boolean }) {
  if (entry.name === "." || entry.name === "..") return true;
  if (entry.isDirectory()) {
    return IGNORED_INSTRUCTIONS_DIRECTORY_NAMES.has(entry.name);
  }
  if (!entry.isFile()) return false;
  return (
    IGNORED_INSTRUCTIONS_FILE_NAMES.has(entry.name)
    || entry.name.startsWith("._")
    || entry.name.endsWith(".pyc")
    || entry.name.endsWith(".pyo")
  );
}

async function listFilesRecursive(
  rootPath: string,
  options?: { rejectSymlinks?: boolean; legacyExcludes?: boolean },
): Promise<string[]> {
  const output: string[] = [];

  async function walk(currentPath: string, relativeDir: string) {
    const entries = await fs.readdir(currentPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (options?.legacyExcludes && shouldIgnoreInstructionsEntry(entry)) continue;
      const absolutePath = path.join(currentPath, entry.name);
      const relativePath = normalizeRelativeFilePath(
        relativeDir ? path.posix.join(relativeDir, entry.name) : entry.name,
      );
      if (entry.isSymbolicLink()) {
        if (options?.rejectSymlinks) {
          throw unprocessable(`Instructions bundle may not contain symlinks: ${relativePath}`);
        }
        continue;
      }
      if (entry.isDirectory()) {
        await walk(absolutePath, relativePath);
        continue;
      }
      if (!entry.isFile()) continue;
      output.push(relativePath);
    }
  }

  await walk(rootPath, "");
  return output.sort((left, right) => left.localeCompare(right));
}

async function readFileSummary(rootPath: string, relativePath: string, entryFile: string, includeFilesystemDate: boolean, durableEntry?: { size: number; sha256: string }): Promise<AgentInstructionsFileSummary> {
  const absolutePath = resolvePathWithinRoot(rootPath, relativePath);
  const stat = await fs.stat(absolutePath);
  const mtime = includeFilesystemDate ? { updatedAt: stat.mtime.toISOString() } : {};
  // Large files (> MAX_INSTRUCTION_BYTES) are always non-editable binary; reuse durable digest when size matches.
  if (durableEntry && durableEntry.size === stat.size && stat.size > MAX_INSTRUCTION_BYTES) {
    return { ...summarizeFile(relativePath, entryFile, stat.size, null, durableEntry.sha256), ...mtime };
  }
  // External bundles may contain large assets; listing must not read them.
  const file = stat.size > MAX_AGENT_FILE_BYTES ? null : await inspectAgentFile(rootPath, relativePath);
  return { ...summarizeFile(relativePath, entryFile, file?.size ?? stat.size, file?.bytes ?? null, file?.hash), ...mtime };
}

function summarizeDurableEntry(
  relativePath: string,
  entryFile: string,
  entry: Extract<DurableAgentFileEntry, { kind: "file" }>,
): AgentInstructionsFileSummary {
  const binary = entry.binary ?? entry.size > MAX_INSTRUCTION_BYTES;
  return {
    path: relativePath,
    size: entry.size,
    language: inferLanguage(relativePath),
    markdown: isMarkdown(relativePath),
    isEntryFile: relativePath === entryFile,
    editable: !binary,
    binary,
    contentHash: entry.sha256,
    deprecated: false,
    virtual: false,
  };
}

function summarizeFile(relativePath: string, entryFile: string, size: number, bytes: Buffer | null, hash?: string): AgentInstructionsFileSummary {
  const binary = isBinaryInstructionBuffer(bytes);
  return {
    path: relativePath,
    size,
    language: inferLanguage(relativePath),
    markdown: isMarkdown(relativePath),
    isEntryFile: relativePath === entryFile,
    editable: !binary, binary, contentHash: hash,
    deprecated: false,
    virtual: false,
  };
}

async function readLegacyInstructions(agent: AgentLike, config: Record<string, unknown>): Promise<string> {
  const instructionsFilePath = asString(config[FILE_KEY]);
  if (instructionsFilePath) {
    try {
      const resolvedPath = resolveLegacyInstructionsPath(instructionsFilePath, config);
      if (await permittedInstructionsRoot(agent, resolvedPath)) {
        return await hostCommandsRestricted() ? await readInstructionFileNoFollow(resolvedPath) : await fs.readFile(resolvedPath, "utf8");
      }
    } catch {
      // Fall back to promptTemplate below.
    }
  }
  return asString(config[PROMPT_KEY]) ?? "";
}

export function deriveBundleState(agent: AgentLike): BundleState {
  const config = asRecord(agent.adapterConfig);
  const warnings: string[] = [];
  const storedModeRaw = config[MODE_KEY];
  const storedRootRaw = asString(config[ROOT_KEY]);
  const legacyInstructionsPath = asString(config[FILE_KEY]);

  let mode: BundleMode | null = isBundleMode(storedModeRaw) ? storedModeRaw : null;
  // A managed root belongs to this process's disposable projection. Saved
  // absolute paths describe the old host, never a different storage authority.
  const managedSuffix = path.join("companies", agent.companyId, "agents", agent.id, "instructions");
  const portableManagedRoot = mode === "managed" && storedRootRaw
    && path.isAbsolute(storedRootRaw) && path.normalize(storedRootRaw).endsWith(`${path.sep}${managedSuffix}`);
  let rootPath = portableManagedRoot ? resolveManagedInstructionsRoot(agent)
    : storedRootRaw ? resolveHomeAwarePath(storedRootRaw) : null;
  let entryFile = ENTRY_FILE_DEFAULT;

  const storedEntryRaw = asString(config[ENTRY_KEY]);
  if (storedEntryRaw) {
    try {
      // Historical config accepted normalized relative paths. Keep that read
      // compatibility; new API writes still use strict instructionPath validation.
      entryFile = normalizeRelativeFilePath(path.posix.normalize(storedEntryRaw.replaceAll("\\", "/")).replace(/^\/+/, ""));
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
    }
  }

  if (!rootPath && legacyInstructionsPath) {
    try {
      const resolvedLegacyPath = resolveLegacyInstructionsPath(legacyInstructionsPath, config);
      const managedRoot = resolveManagedInstructionsRoot(agent);
      const managedRelative = path.relative(managedRoot, resolvedLegacyPath);
      const inManagedRoot = managedRelative !== ".." && !managedRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(managedRelative);
      rootPath = inManagedRoot ? managedRoot : path.dirname(resolvedLegacyPath);
      entryFile = inManagedRoot ? instructionPath(managedRelative.split(path.sep).join("/")) : path.basename(resolvedLegacyPath);
      mode = inManagedRoot ? "managed" : "external";
      if (!path.isAbsolute(legacyInstructionsPath)) {
        warnings.push("Using legacy relative instructionsFilePath; migrate this agent to a managed or absolute external bundle.");
      }
    } catch (err) {
      warnings.push(err instanceof Error ? err.message : String(err));
    }
  }

  const resolvedEntryPath = rootPath ? path.resolve(rootPath, entryFile) : null;

  return {
    config,
    mode,
    rootPath,
    entryFile,
    resolvedEntryPath,
    warnings,
    legacyPromptTemplateActive: Boolean(asString(config[PROMPT_KEY])),
    legacyBootstrapPromptTemplateActive: Boolean(asString(config[BOOTSTRAP_PROMPT_KEY])),
  };
}

/** Configuration mutations cannot introduce authority on disposable disk. */
export function assertEphemeralAgentInstructions(agent: AgentLike) {
  if (process.env.PAPERCLIP_EPHEMERAL_SERVER === "true" && agentInstructionsBundleMode(agent) === "external") {
    throw unprocessable("Volume-free servers require managed agent instructions");
  }
}

/** Classify the configured bundle without touching the filesystem. */
export function agentInstructionsBundleMode(agent: AgentLike): BundleMode | null {
  const state = deriveBundleState(agent);
  if (state.mode === "external") return "external";
  if (
    state.rootPath
    && path.resolve(state.rootPath) !== resolveManagedInstructionsRoot(agent)
  ) {
    return "external";
  }
  return state.mode;
}

function recoverManagedBundleStateFromFilePaths(agent: AgentLike, state: BundleState, files: string[]): BundleState {
  if (state.mode === "external" || files.length === 0) return state;
  const managedRootPath = resolveManagedInstructionsRoot(agent);
  const configuredRoot = asString(state.config[ROOT_KEY]) ?? state.rootPath;
  const configuredRootMatchesManaged = Boolean(configuredRoot && path.resolve(configuredRoot) === managedRootPath);
  if (state.rootPath && configuredRootMatchesManaged && asString(state.config[ENTRY_KEY]) && files.includes(state.entryFile)) {
    return state;
  }
  const recoveredEntryFile = asString(state.config[ENTRY_KEY]) ? state.entryFile : files.includes(state.entryFile) ? state.entryFile : files.includes(ENTRY_FILE_DEFAULT) ? ENTRY_FILE_DEFAULT : files[0]!;
  if (!state.rootPath) {
    return { ...state, mode: "managed", rootPath: managedRootPath, entryFile: recoveredEntryFile, resolvedEntryPath: path.resolve(managedRootPath, recoveredEntryFile) };
  }
  const hasEntryMismatch = recoveredEntryFile !== state.entryFile;
  if (configuredRootMatchesManaged && !hasEntryMismatch) return state;

  const warnings = [...state.warnings];
  if (!configuredRootMatchesManaged) {
    warnings.push(
      `Recovered managed instructions from disk at ${managedRootPath}; ignoring stale configured root ${configuredRoot}.`,
    );
  }
  if (hasEntryMismatch) {
    warnings.push(
      `Recovered managed instructions entry file from disk as ${recoveredEntryFile}; previous entry ${state.entryFile} was missing.`,
    );
  }

  return {
    ...state,
    mode: "managed",
    rootPath: managedRootPath,
    entryFile: recoveredEntryFile,
    resolvedEntryPath: path.resolve(managedRootPath, recoveredEntryFile),
    warnings,
  };
}

async function recoverManagedBundleState(agent: AgentLike, state: BundleState): Promise<BundleState> {
  if (state.mode === "external") return state;
  const managedRootPath = resolveManagedInstructionsRoot(agent);
  const configuredRoot = asString(state.config[ROOT_KEY]) ?? state.rootPath;
  const configuredRootMatchesManaged = Boolean(configuredRoot && path.resolve(configuredRoot) === managedRootPath);
  if (state.rootPath && configuredRootMatchesManaged && asString(state.config[ENTRY_KEY]) && (await statIfExists(path.join(managedRootPath, state.entryFile)))?.isFile()) {
    return state;
  }
  const stat = await statIfExists(managedRootPath);
  if (!stat?.isDirectory()) return state;
  const files = await listFilesRecursive(managedRootPath);
  return recoverManagedBundleStateFromFilePaths(agent, state, files);
}

function toBundle(agent: AgentLike, state: BundleState, files: AgentInstructionsFileSummary[]): AgentInstructionsBundle {
  const nextFiles = [...files];
  if (state.legacyPromptTemplateActive && !nextFiles.some((file) => file.path === LEGACY_PROMPT_TEMPLATE_PATH)) {
    const legacyPromptTemplate = asString(state.config[PROMPT_KEY]) ?? "";
    nextFiles.push({
      path: LEGACY_PROMPT_TEMPLATE_PATH,
      size: legacyPromptTemplate.length,
      language: "markdown",
      markdown: true,
      isEntryFile: false,
      editable: true,
      deprecated: true,
      virtual: true,
    });
  }
  nextFiles.sort((left, right) => left.path.localeCompare(right.path));
  return {
    agentId: agent.id,
    companyId: agent.companyId,
    ...(state.mode === "managed" ? { persistence: "agent_files" as const } : {}),
    mode: state.mode,
    rootPath: state.rootPath,
    managedRootPath: resolveManagedInstructionsRoot(agent),
    entryFile: state.entryFile,
    resolvedEntryPath: state.resolvedEntryPath,
    editable: Boolean(state.rootPath),
    warnings: state.warnings,
    legacyPromptTemplateActive: state.legacyPromptTemplateActive,
    legacyBootstrapPromptTemplateActive: state.legacyBootstrapPromptTemplateActive,
    files: nextFiles,
  };
}

function applyBundleConfig(
  config: Record<string, unknown>,
  input: {
    mode: BundleMode;
    rootPath: string;
    entryFile: string;
    clearLegacyPromptTemplate?: boolean;
  },
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...config,
    [MODE_KEY]: input.mode,
    [ROOT_KEY]: input.rootPath,
    [ENTRY_KEY]: input.entryFile,
    [FILE_KEY]: path.resolve(input.rootPath, input.entryFile),
  };
  if (input.clearLegacyPromptTemplate) {
    delete next[PROMPT_KEY];
    delete next[BOOTSTRAP_PROMPT_KEY];
  }
  return next;
}

function buildPersistedBundleConfig(
  derived: BundleState,
  current: BundleState,
  options?: { clearLegacyPromptTemplate?: boolean },
): Record<string, unknown> {
  const currentRootPath = current.rootPath ? path.resolve(current.rootPath) : null;
  const storedRoot = asString(derived.config[ROOT_KEY]) ?? derived.rootPath;
  const derivedRootPath = storedRoot ? path.resolve(storedRoot) : null;
  const configMatchesRecoveredState =
    derived.mode === current.mode
    && derivedRootPath !== null
    && currentRootPath !== null
    && derivedRootPath === currentRootPath
    && derived.entryFile === current.entryFile;

  if (configMatchesRecoveredState && !options?.clearLegacyPromptTemplate) {
    return current.config;
  }

  if (!current.rootPath || !current.mode) {
    return current.config;
  }

  return applyBundleConfig(current.config, {
    mode: current.mode,
    rootPath: current.rootPath,
    entryFile: current.entryFile,
    clearLegacyPromptTemplate: options?.clearLegacyPromptTemplate,
  });
}

async function writeBundleFiles(
  rootPath: string,
  files: Record<string, string>,
  options?: { overwriteExisting?: boolean },
) {
  for (const [relativePath, content] of Object.entries(files)) {
    const normalizedPath = normalizeRelativeFilePath(relativePath);
    instructionBytes(content);
    const absolutePath = await assertInstructionPathSafe(rootPath, normalizedPath);
    const existingStat = await statIfExists(absolutePath);
    if (existingStat?.isFile() && !options?.overwriteExisting) continue;
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, content, "utf8");
  }
}

export function syncInstructionsBundleConfigFromFilePath(
  agent: AgentLike,
  adapterConfig: Record<string, unknown>,
): Record<string, unknown> {
  const instructionsFilePath = asString(adapterConfig[FILE_KEY]);
  const next = { ...adapterConfig };
  if (!instructionsFilePath) {
    delete next[MODE_KEY];
    delete next[ROOT_KEY];
    delete next[ENTRY_KEY];
    return next;
  }
  const saved = deriveBundleState(agent);
  if (saved.mode === "managed" && saved.rootPath && instructionsFilePath === asString(saved.config[FILE_KEY])) {
    return applyBundleConfig(next, { mode: "managed", rootPath: saved.rootPath, entryFile: saved.entryFile });
  }
  const resolvedPath = resolveLegacyInstructionsPath(instructionsFilePath, adapterConfig);
  const managedRoot = resolveManagedInstructionsRoot(agent);
  const relative = path.relative(managedRoot, resolvedPath);
  const managed = relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  const rootPath = managed ? managedRoot : path.dirname(resolvedPath);
  const entryFile = managed ? instructionPath(relative.split(path.sep).join("/")) : path.basename(resolvedPath);
  const mode: BundleMode = managed ? "managed" : "external";
  return applyBundleConfig(next, { mode, rootPath, entryFile });
}

const MANAGED_FILE_DATES_CACHE_TTL_MS = 300_000;
const MANAGED_FILE_DATES_EMPTY_TTL_MS = 30_000;
const getManagedFileDatesCache = createDurableGenerationCache<{ createdAt?: string; updatedAt?: string }>();

export function agentInstructionsService(db?: Db) {
  if (db) db = fileStorageDb(db);
  const fileDatesCache = db ? getManagedFileDatesCache(db) : null;
  async function resolveBundleState(agent: AgentLike): Promise<BundleState> {
    const state = await recoverManagedBundleState(agent, deriveBundleState(agent));
    if (!state.rootPath || await permittedInstructionsRoot(agent, state.rootPath)) return state;
    return {
      ...state,
      rootPath: null,
      resolvedEntryPath: null,
      hostRootBlocked: true,
      warnings: [...state.warnings, MANAGED_INSTRUCTIONS_STORAGE_MESSAGE],
    };
  }
  async function resolveDurableBundleState(agent: AgentLike, entries: DurableAgentFileEntry[]): Promise<BundleState> {
    const filePaths = entries
      .flatMap((entry) => (entry.kind === "file" ? [instructionPath(entry.path)] : []))
      .sort((left, right) => left.localeCompare(right));
    const state = recoverManagedBundleStateFromFilePaths(agent, deriveBundleState(agent), filePaths);
    if (!state.rootPath || await permittedInstructionsRoot(agent, state.rootPath)) return state;
    return {
      ...state,
      rootPath: null,
      resolvedEntryPath: null,
      hostRootBlocked: true,
      warnings: [...state.warnings, MANAGED_INSTRUCTIONS_STORAGE_MESSAGE],
    };
  }
  async function lookupManagedFileDates(
    agent: AgentLike,
    relativePath: string,
    contentHash: string,
    connection: Pick<Db, "select">,
    generation?: string,
  ): Promise<{ createdAt?: string; updatedAt?: string }> {
    if (fileDatesCache && generation) {
      const cached = fileDatesCache.get(agent.companyId, agent.id, generation, relativePath, contentHash);
      if (cached.hit) return { ...cached.value };
    }
    // One bounded lookup for the open file, never one query per tree row.
    // Match the content hash so an unrecorded external edit cannot inherit an old save date.
    const [saved] = await connection.select({ date: activityLog.createdAt, details: activityLog.details }).from(activityLog)
      .where(and(eq(activityLog.companyId, agent.companyId), eq(activityLog.entityType, "agent"),
        eq(activityLog.entityId, agent.id), inArray(activityLog.action, ["agent.files_updated", "agent.instructions_file_updated"]),
        eq(sql<string>`${activityLog.details}->>'path'`, relativePath),
        eq(sql<string>`${activityLog.details}->>'contentHash'`, contentHash)))
      .orderBy(desc(activityLog.createdAt)).limit(1);
    const dates = !saved
      ? {}
      : saved.details?.created === true
        ? { createdAt: saved.date.toISOString() }
        : { updatedAt: saved.date.toISOString() };
    if (fileDatesCache && generation) {
      const ttl = dates.createdAt || dates.updatedAt ? MANAGED_FILE_DATES_CACHE_TTL_MS : MANAGED_FILE_DATES_EMPTY_TTL_MS;
      fileDatesCache.set(agent.companyId, agent.id, generation, relativePath, contentHash, { ...dates }, ttl);
    }
    return dates;
  }
  async function getFileDates(agent: AgentLike, relativePath: string, contentHash?: string, connection?: Pick<Db, "select">, generation?: string): Promise<{ createdAt?: string; updatedAt?: string }> {
    const state = await resolveBundleState(agent);
    if (!state.rootPath) return {};
    const filename = await assertInstructionPathSafe(state.rootPath, relativePath);
    if (connection && contentHash) {
      const dates = await lookupManagedFileDates(agent, relativePath, contentHash, connection, generation);
      if (dates.createdAt || dates.updatedAt) return dates;
    }
    if (db && state.mode !== "external") return {};
    const stat = await statIfExists(filename);
    return stat?.isFile() ? { updatedAt: stat.mtime.toISOString() } : {};
  }
  async function getManagedEntryFingerprint(agent: AgentLike): Promise<{ entryFile: string; contentHash: string | null } | null> {
    if (!db || agentInstructionsBundleMode(agent) !== "managed") return null;
    const state = deriveBundleState(agent);
    const [head] = await db.select({ sha256: sql<string | null>`jsonb_path_query_first(
      ${agentFileRoots.entries}, '$[*] ? (@.path == $entry && @.kind == "file")',
      jsonb_build_object('entry', ${state.entryFile}::text)) ->> 'sha256'` }).from(agentFileRoots)
      .where(and(eq(agentFileRoots.companyId, agent.companyId), eq(agentFileRoots.agentId, agent.id)));
    if (!head) return null;
    // This head is the file authority. A missing or retired local projection
    // must not make identical instructions appear to change at admission.
    return { entryFile: state.entryFile, contentHash: head.sha256 ? `sha256:${head.sha256}` : null };
  }
  async function assertUnversionedEntry(agent: AgentLike, entryFile: string, connection: Db | Parameters<Parameters<Db["transaction"]>[0]>[0] | undefined = db) {
    if (!connection) throw unprocessable("Bundle initialization requires the database-backed instructions service");
    const [head] = await connection.select().from(agentInstructionHeads).where(and(eq(agentInstructionHeads.companyId, agent.companyId),
      eq(agentInstructionHeads.agentId, agent.id), eq(agentInstructionHeads.entryFile, entryFile)));
    if (head) throw unprocessable("This entry has revision history. Use the instruction content API with its baseRevisionId to update it.", { code: "INSTRUCTION_REVISION_REQUIRED" });
  }
  async function getBundleLocation(agent: AgentLike): Promise<{ rootPath: string | null; entryFile: string }> {
    const state = await resolveBundleState(agent);
    if (state.rootPath) await assertInstructionPathSafe(state.rootPath, state.entryFile);
    return { rootPath: state.rootPath, entryFile: state.entryFile };
  }
  async function getBundle(agent: AgentLike, connection?: Pick<Db, "select">, prefetchedHead?: DurableAgentFileHead): Promise<AgentInstructionsBundle> {
    if (prefetchedHead && agentInstructionsBundleMode(agent) !== "external") return (await readDurableBundle(agent, connection ?? db!, prefetchedHead))();
    const state = await resolveBundleState(agent);
    if (!state.rootPath) return toBundle(agent, state, []);
    await assertInstructionPathSafe(state.rootPath, state.entryFile);
    const stat = await statIfExists(state.rootPath);
    if (!stat?.isDirectory()) {
      return toBundle(agent, {
        ...state,
        warnings: [...state.warnings, `Instructions root does not exist: ${state.rootPath}`],
      }, []);
    }
    const [files, durableHead] = await Promise.all([
      listFilesRecursive(state.rootPath, { legacyExcludes: state.mode === "external" }),
      connection && state.mode === "managed"
        ? connection.select({ entries: agentFileRoots.entries }).from(agentFileRoots)
          .where(and(eq(agentFileRoots.companyId, agent.companyId), eq(agentFileRoots.agentId, agent.id)))
          .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
    ]);
    const durableByPath = new Map((durableHead?.entries ?? []).flatMap((e) => (e.kind === "file" ? [[e.path, { size: e.size, sha256: e.sha256 }] as const] : [])));
    const summaries: AgentInstructionsFileSummary[] = [];
    // Bound open descriptors and text buffers even for a large personal folder.
    for (let index = 0; index < files.length; index += 8) {
      summaries.push(...await Promise.all(files.slice(index, index + 8).map(p => readFileSummary(state.rootPath!, p, state.entryFile, !db || state.mode === "external", durableByPath.get(p)))));
    }
    return toBundle(agent, state, summaries);
  }

  async function readFile(agent: AgentLike, relativePath: string, connection?: Pick<Db, "select">, generation?: string): Promise<AgentInstructionsFileDetail> {
    const state = await resolveBundleState(agent);
    if (relativePath === LEGACY_PROMPT_TEMPLATE_PATH) {
      const content = asString(state.config[PROMPT_KEY]);
      if (content === null) throw notFound("Instructions file not found");
      return {
        path: LEGACY_PROMPT_TEMPLATE_PATH,
        size: content.length,
        language: "markdown",
        markdown: true,
        isEntryFile: false,
        editable: true,
        deprecated: true,
        virtual: true,
        content,
      };
    }
    if (!state.rootPath) throw notFound("Agent instructions bundle is not configured");
    await assertInstructionPathSafe(state.rootPath, relativePath);
    const file = await inspectAgentFile(state.rootPath, relativePath);
    if (file === null) throw notFound("Instructions file not found");
    const summary = summarizeFile(relativePath, state.entryFile, file.size, file.bytes, file.hash);
    return { ...summary, ...await getFileDates(agent, relativePath, file.hash, connection, generation), content: summary.binary ? "" : file.bytes!.toString("utf8") };
  }

  async function ensureWritableBundle(
    agent: AgentLike,
    options?: { clearLegacyPromptTemplate?: boolean },
  ): Promise<{ adapterConfig: Record<string, unknown>; state: BundleState }> {
    const derived = deriveBundleState(agent);
    const current = await recoverManagedBundleState(agent, derived);
    if (current.rootPath && current.mode) {
      const adapterConfig = buildPersistedBundleConfig(derived, current, options);
      return {
        adapterConfig,
        state: deriveBundleState({ ...agent, adapterConfig }),
      };
    }

    const managedRoot = resolveManagedInstructionsRoot(agent);
    const entryFile = current.entryFile || ENTRY_FILE_DEFAULT;
    const nextConfig = applyBundleConfig(current.config, {
      mode: "managed",
      rootPath: managedRoot,
      entryFile,
      clearLegacyPromptTemplate: options?.clearLegacyPromptTemplate,
    });
    await fs.mkdir(managedRoot, { recursive: true });

    const entryPath = await assertInstructionPathSafe(managedRoot, entryFile);
    const entryStat = await statIfExists(entryPath);
    if (!entryStat) {
      const legacyInstructions = await readLegacyInstructions(agent, current.config);
      if (legacyInstructions.trim().length > 0) {
        await assertUnversionedEntry(agent, entryFile);
        await fs.mkdir(path.dirname(entryPath), { recursive: true });
        await createInstructionFileNoFollow(entryPath, legacyInstructions);
      }
    }

    return {
      adapterConfig: nextConfig,
      state: deriveBundleState({ ...agent, adapterConfig: nextConfig }),
    };
  }

  async function updateBundle(
    agent: AgentLike,
    input: {
      mode?: BundleMode;
      rootPath?: string | null;
      entryFile?: string;
      clearLegacyPromptTemplate?: boolean;
      requireExistingEntry?: boolean;
    },
  ): Promise<{ bundle: AgentInstructionsBundle; adapterConfig: Record<string, unknown> }> {
    const state = await resolveBundleState(agent);
    const nextMode = input.mode ?? state.mode ?? "managed";
    if (process.env.PAPERCLIP_EPHEMERAL_SERVER === "true" && nextMode === "external") {
      throw unprocessable("Volume-free servers require managed agent instructions");
    }
    const nextEntryFile = input.entryFile ? normalizeRelativeFilePath(input.entryFile) : state.entryFile;
    let nextRootPath: string;

    if (nextMode === "managed") {
      nextRootPath = resolveManagedInstructionsRoot(agent);
    } else {
      const rootPath = asString(input.rootPath) ?? state.rootPath;
      if (!rootPath) {
        throw unprocessable("External instructions bundles require an absolute rootPath");
      }
      const resolvedRoot = resolveHomeAwarePath(rootPath);
      if (!path.isAbsolute(resolvedRoot)) {
        throw unprocessable("External instructions bundles require an absolute rootPath");
      }
      nextRootPath = resolvedRoot;
    }

    if (nextMode === "external" && !(await permittedInstructionsRoot(agent, nextRootPath))) {
      throw unprocessable(MANAGED_INSTRUCTIONS_STORAGE_MESSAGE);
    }

    await assertInstructionPathSafe(nextRootPath, nextEntryFile);
    if (nextMode === "external" && input.requireExistingEntry) {
      await assertExistingExternalEntry(nextRootPath, nextEntryFile);
    }
    await fs.mkdir(nextRootPath, { recursive: true });

    const existingFiles = await listFilesRecursive(nextRootPath);
    if (nextMode === "managed" && !existingFiles.includes(nextEntryFile)) {
      await assertUnversionedEntry(agent, nextEntryFile);
    }
    const exported = state.hostRootBlocked && db ? await exportSavedRevisions(agent) : await exportFiles(agent);
    if (existingFiles.length === 0) {
      await writeBundleFiles(nextRootPath, exported.files);
    }
    const refreshedFiles = existingFiles.length === 0 ? await listFilesRecursive(nextRootPath) : existingFiles;
    if (!refreshedFiles.includes(nextEntryFile)) {
      const nextEntryContent = exported.files[nextEntryFile] ?? exported.files[exported.entryFile] ?? "";
      await writeBundleFiles(nextRootPath, { [nextEntryFile]: nextEntryContent });
    }

    const nextConfig = applyBundleConfig(state.config, {
      mode: nextMode,
      rootPath: nextRootPath,
      entryFile: nextEntryFile,
      clearLegacyPromptTemplate: input.clearLegacyPromptTemplate,
    });
    const nextBundle = await getBundle({ ...agent, adapterConfig: nextConfig });
    return { bundle: nextBundle, adapterConfig: nextConfig };
  }

  async function writeFileUnversioned(
    agent: AgentLike,
    relativePath: string,
    content: string,
    options?: { clearLegacyPromptTemplate?: boolean },
  ): Promise<{
    bundle: AgentInstructionsBundle;
    file: AgentInstructionsFileDetail;
    adapterConfig: Record<string, unknown>;
  }> {
    const current = deriveBundleState(agent);
    if (relativePath === LEGACY_PROMPT_TEMPLATE_PATH) {
      const adapterConfig: Record<string, unknown> = {
        ...current.config,
        [PROMPT_KEY]: content,
      };
      const nextAgent = { ...agent, adapterConfig };
      const [bundle, file] = await Promise.all([
        getBundle(nextAgent),
        readFile(nextAgent, LEGACY_PROMPT_TEMPLATE_PATH),
      ]);
      return { bundle, file, adapterConfig };
    }

    const configured = await resolveBundleState(agent);
    if (configured.hostRootBlocked) throw unprocessable(MANAGED_INSTRUCTIONS_STORAGE_MESSAGE);
    if (normalizeRelativeFilePath(relativePath) === configured.entryFile) {
      throw unprocessable("Entry edits require the canonical instruction commit service and baseRevisionId", { code: "INSTRUCTION_REVISION_REQUIRED" });
    }
    if (configured.mode !== "external") agentFilePath(relativePath);
    const prepared = await ensureWritableBundle(agent, options);
    instructionBytes(content);
    await assertInstructionPathSafe(prepared.state.rootPath!, relativePath);
    const absolutePath = resolvePathWithinRoot(prepared.state.rootPath!, relativePath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    const existed = Boolean(await statIfExists(absolutePath));
    await fs.writeFile(absolutePath, content, "utf8");
    const writtenAt = new Date().toISOString();
    const nextAgent = { ...agent, adapterConfig: prepared.adapterConfig };
    const [bundle, file] = await Promise.all([
      getBundle(nextAgent),
      readFile(nextAgent, relativePath),
    ]);
    if (existed) file.updatedAt = writtenAt;
    else { file.createdAt = writtenAt; delete file.updatedAt; }
    return { bundle, file, adapterConfig: prepared.adapterConfig };
  }

  async function deleteFileUnversioned(agent: AgentLike, relativePath: string): Promise<{
    bundle: AgentInstructionsBundle;
    adapterConfig: Record<string, unknown>;
  }> {
    const derived = deriveBundleState(agent);
    const state = await resolveBundleState(agent);
    if (relativePath === LEGACY_PROMPT_TEMPLATE_PATH) {
      throw unprocessable("Cannot delete the legacy promptTemplate pseudo-file");
    }
    if (state.hostRootBlocked) throw unprocessable(MANAGED_INSTRUCTIONS_STORAGE_MESSAGE);
    if (!state.rootPath) throw notFound("Agent instructions bundle is not configured");
    const normalizedPath = normalizeRelativeFilePath(relativePath);
    if (normalizedPath === state.entryFile) {
      throw unprocessable("Cannot delete the bundle entry file");
    }
    const absolutePath = await assertInstructionPathSafe(state.rootPath, normalizedPath);
    await fs.rm(absolutePath, { force: true });
    const adapterConfig = buildPersistedBundleConfig(derived, state);
    const bundle = await getBundle({ ...agent, adapterConfig });
    return { bundle, adapterConfig };
  }

  // Reload configuration under the commit lock: a previously supporting file
  // may have become the configured entry since the route loaded its agent.
  async function withCurrentAgent<T>(agent: AgentLike, relativePath: string, operation: (current: AgentLike) => Promise<T>) {
    if (!db) return operation(agent);
    return db.transaction(async (tx) => {
      const [current] = await tx.select().from(agents)
        .where(and(eq(agents.id, agent.id), eq(agents.companyId, agent.companyId))).for("update");
      if (!current) throw notFound("Agent not found");
      if (relativePath !== LEGACY_PROMPT_TEMPLATE_PATH) {
        // Historical entries also remain projections if the configured entry changes.
        await assertUnversionedEntry(current, normalizeRelativeFilePath(relativePath), tx);
      }
      const managed = agentInstructionsBundleMode(current) !== "external";
      const root = managed ? await adoptAgentFiles(tx, current) : null;
      if (root) await invalidateAgentFileProjection(root);
      const result = await operation(current);
      if (root) await persistDurableAgentFiles(tx, current, root);
      return result;
    });
  }
  async function writeFile(...args: Parameters<typeof writeFileUnversioned>) {
    const result = await withCurrentAgent(args[0], args[1], (current) => writeFileUnversioned(current, args[1], args[2], args[3]));
    if (fileDatesCache && args[1] !== LEGACY_PROMPT_TEMPLATE_PATH) {
      fileDatesCache.invalidateAgent(args[0].companyId, args[0].id);
    }
    return result;
  }
  async function deleteFile(...args: Parameters<typeof deleteFileUnversioned>) {
    const result = await withCurrentAgent(args[0], args[1], (current) => deleteFileUnversioned(current, args[1]));
    if (fileDatesCache && args[1] !== LEGACY_PROMPT_TEMPLATE_PATH) {
      fileDatesCache.invalidateAgent(args[0].companyId, args[0].id);
    }
    return result;
  }

  async function exportFiles(agent: AgentLike, options?: { rejectSymlinks?: boolean }): Promise<{
    files: Record<string, string>;
    entryFile: string;
    warnings: string[];
  }> {
    const state = await resolveBundleState(agent);
    if (state.rootPath) {
      const stat = await statIfExists(state.rootPath);
      if (stat?.isDirectory()) {
        const relativePaths = await listFilesRecursive(state.rootPath, { ...options, legacyExcludes: true });
        const files = Object.fromEntries(await Promise.all(relativePaths.map(async (relativePath) => {
          const absolutePath = resolvePathWithinRoot(state.rootPath!, relativePath);
          const content = await fs.readFile(absolutePath, "utf8");
          return [relativePath, content] as const;
        })));
        if (Object.keys(files).length > 0) {
          return { files, entryFile: state.entryFile, warnings: state.warnings };
        }
      }
    }

    const legacyBody = await readLegacyInstructions(agent, state.config);
    return {
      files: { [state.entryFile]: legacyBody || "_No AGENTS instructions were resolved from current agent config._" },
      entryFile: state.entryFile,
      warnings: state.warnings,
    };
  }

  type ExportFilesOptions = { rejectSymlinks?: boolean; savedRevisionsWhenFilesUnavailable?: boolean };
  type ExportedFiles = Awaited<ReturnType<typeof exportFiles>>;

  // A durable-files server refuses to adopt legacy files that never reached
  // shared storage. A read-only package export can still ship the revisions
  // saved in the database. It never adopts or recreates local files.
  async function exportSavedRevisions(agent: AgentLike): Promise<ExportedFiles> {
    const { entryFile } = deriveBundleState(agent);
    const saved = await db!.select({ entryFile: agentInstructionHeads.entryFile, contentBase64: agentInstructionRevisions.contentBase64 })
      .from(agentInstructionHeads).innerJoin(agentInstructionRevisions, and(eq(agentInstructionHeads.revisionId, agentInstructionRevisions.id),
        eq(agentInstructionRevisions.companyId, agent.companyId), eq(agentInstructionRevisions.agentId, agent.id)))
      .where(and(eq(agentInstructionHeads.companyId, agent.companyId), eq(agentInstructionHeads.agentId, agent.id)));
    const files: Record<string, string> = Object.fromEntries(saved.map(row => [row.entryFile, Buffer.from(row.contentBase64, "base64").toString("utf8")]));
    const reason = "its managed instruction files must first be migrated on the server that holds them";
    if (Object.hasOwn(files, entryFile)) {
      return { files, entryFile, warnings: [`Agent "${agent.name}" exported only its saved instruction revisions (${Object.keys(files).sort().join(", ")}): ${reason}.`] };
    }
    return {
      files: { ...files, [entryFile]: "_This agent's instructions are not available on the exporting server._" },
      entryFile,
      warnings: [`Agent "${agent.name}" instructions were not exported: ${reason}.`],
    };
  }

  function shouldIgnoreDurableExportPath(relativePath: string): boolean {
    const segments = relativePath.split("/");
    for (let i = 0; i < segments.length - 1; i++) {
      if (IGNORED_INSTRUCTIONS_DIRECTORY_NAMES.has(segments[i]!)) return true;
    }
    const name = segments[segments.length - 1] ?? "";
    return (
      IGNORED_INSTRUCTIONS_FILE_NAMES.has(name)
      || name.startsWith("._")
      || name.endsWith(".pyc")
      || name.endsWith(".pyo")
    );
  }

  async function readColdManagedRuntimeBundle(agent: AgentLike): Promise<ExportedFiles | null> {
    const root = resolveManagedInstructionsRoot(agent);
    if (!db || await hasLocalAgentFileProjection(root)) return null;
    const row = await readDurableAgentRoot(db, agent);
    if (!row?.head || row.head.entries.length !== 1 || agentInstructionsBundleMode(row.agent) !== "managed") return null;
    const { head } = row;
    const entryFile = deriveBundleState(row.agent).entryFile;
    const entry = head.entries[0];
    if (entry?.kind !== "file" || entry.path !== entryFile || entry.size > MAX_INSTRUCTION_BYTES
      || shouldIgnoreDurableExportPath(entryFile) || deriveBundleState(agent).entryFile !== entryFile) return null;
    const state = await resolveDurableBundleState(row.agent, head.entries);
    if (state.rootPath !== root || state.entryFile !== entryFile) return null;
    await assertInstructionPathSafe(root, entryFile);
    const bytes = await readDurableAgentFileBytes(row.agent, entry, { maxBytes: MAX_INSTRUCTION_BYTES });

    const unchanged = await db.transaction(async tx => {
      const [current] = await tx.select({ adapterConfig: agents.adapterConfig }).from(agents)
        .where(and(eq(agents.companyId, agent.companyId), eq(agents.id, agent.id))).for("share");
      if (!current || !isDeepStrictEqual(current.adapterConfig, row.agent.adapterConfig)) return false;
      const [latest] = await tx.select({ generation: agentFileRoots.generation }).from(agentFileRoots)
        .where(and(eq(agentFileRoots.companyId, agent.companyId), eq(agentFileRoots.agentId, agent.id)));
      return latest?.generation === head.generation;
    });
    if (!unchanged) return null;
    return { files: { [entryFile]: instructionBytes(bytes).toString("utf8") }, entryFile, warnings: state.warnings };
  }

  async function readDurableExportFiles(
    current: AgentLike,
    head: DurableAgentFileHead,
  ): Promise<ExportedFiles> {
    const state = await resolveDurableBundleState(current, head.entries);
    if (state.rootPath) {
      const fileEntries = head.entries
        .filter((entry): entry is Extract<DurableAgentFileEntry, { kind: "file" }> => entry.kind === "file")
        .map((entry) => ({ relativePath: instructionPath(entry.path), entry }))
        .filter(({ relativePath }) => !shouldIgnoreDurableExportPath(relativePath))
        .sort((left, right) => left.relativePath.localeCompare(right.relativePath));
      if (fileEntries.length > 0) {
        const files = Object.fromEntries(await Promise.all(fileEntries.map(async ({ relativePath, entry }) => {
          const bytes = await readDurableAgentFileBytes(current, entry, { localRoot: state.rootPath! });
          return [relativePath, bytes.toString("utf8")] as const;
        })));
        return { files, entryFile: state.entryFile, warnings: state.warnings };
      }
    }
    const legacyBody = await readLegacyInstructions(current, state.config);
    return {
      files: { [state.entryFile]: legacyBody || "_No AGENTS instructions were resolved from current agent config._" },
      entryFile: state.entryFile,
      warnings: state.warnings,
    };
  }

  async function exportFilesForAgent(agent: AgentLike, options?: ExportFilesOptions): Promise<ExportedFiles> {
    const { savedRevisionsWhenFilesUnavailable, ...exportOptions } = options ?? {};
    try {
      if (db) {
        const durableRow = await readDurableAgentRoot(db, { companyId: agent.companyId, id: agent.id });
        if (!durableRow) throw notFound("Agent not found");
        if (agentInstructionsBundleMode(durableRow.agent) !== "external" && durableRow.head) {
          return await readDurableExportFiles(durableRow.agent, durableRow.head);
        }
      }
      return await withProjection(agent, false, current => exportFiles(current, exportOptions));
    } catch (error) {
      if (!db || !savedRevisionsWhenFilesUnavailable || !isAgentFilesMigrationRequired(error)) throw error;
      return exportSavedRevisions(agent);
    }
  }

  async function materializeManagedBundleUnversioned(
    agent: AgentLike,
    files: Record<string, string>,
    options?: {
      clearLegacyPromptTemplate?: boolean;
      replaceExisting?: boolean;
      entryFile?: string;
    },
  ): Promise<{ bundle: AgentInstructionsBundle; adapterConfig: Record<string, unknown> }> {
    const rootPath = resolveManagedInstructionsRoot(agent);
    const entryFile = options?.entryFile ? normalizeRelativeFilePath(options.entryFile) : ENTRY_FILE_DEFAULT;

    for (const [relativePath, content] of Object.entries(files)) {
      instructionBytes(content);
      await assertInstructionPathSafe(rootPath, agentFilePath(relativePath));
    }
    const previous = await readInstructionBytes(rootPath, entryFile);
    if (previous && !previous.equals(instructionBytes(files[entryFile] ?? ""))) {
      throw unprocessable("Existing entry content must be saved through the canonical revision API before replacing a bundle", { code: "INSTRUCTION_REVISION_REQUIRED" });
    }
    if (options?.replaceExisting) {
      await fs.rm(rootPath, { recursive: true, force: true });
    }
    await fs.mkdir(rootPath, { recursive: true });

    const normalizedEntries = Object.entries(files).map(([relativePath, content]) => [
      normalizeRelativeFilePath(relativePath),
      content,
    ] as const);
    for (const [relativePath, content] of normalizedEntries) {
      const absolutePath = resolvePathWithinRoot(rootPath, relativePath);
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, content, "utf8");
    }
    if (!normalizedEntries.some(([relativePath]) => relativePath === entryFile)) {
      await fs.writeFile(resolvePathWithinRoot(rootPath, entryFile), "", "utf8");
    }

    const adapterConfig = applyBundleConfig(asRecord(agent.adapterConfig), {
      mode: "managed",
      rootPath,
      entryFile,
      clearLegacyPromptTemplate: options?.clearLegacyPromptTemplate,
    });
    const bundle = await getBundle({ ...agent, adapterConfig });
    return { bundle, adapterConfig };
  }

  async function materializeManagedBundle(
    ...args: Parameters<typeof materializeManagedBundleUnversioned>
  ) {
    if (!db) throw unprocessable("Bundle initialization requires the database-backed instructions service");
    const result = await db.transaction(async (tx) => {
      const agent = args[0];
      const [owner] = await tx.select().from(agents).where(and(eq(agents.id, agent.id), eq(agents.companyId, agent.companyId))).for("update");
      if (!owner) throw notFound("Agent not found");
      await assertUnversionedEntry(agent, args[2]?.entryFile ? normalizeRelativeFilePath(args[2].entryFile) : ENTRY_FILE_DEFAULT, tx);
      if (args[2]?.replaceExisting) {
        const [existingHead] = await tx.select({ id: agentInstructionHeads.revisionId }).from(agentInstructionHeads)
          .where(and(eq(agentInstructionHeads.companyId, agent.companyId), eq(agentInstructionHeads.agentId, agent.id))).limit(1);
        if (existingHead) throw unprocessable("Replacing this bundle would remove a versioned entry. Use canonical content commits.", { code: "INSTRUCTION_REVISION_REQUIRED" });
      }
      const root = resolveManagedInstructionsRoot(owner);
      if (agentInstructionsBundleMode(owner) === "external") await restoreDurableAgentFiles(tx, owner, root);
      else await adoptAgentFiles(tx, owner);
      await invalidateAgentFileProjection(root);
      const materialized = await materializeManagedBundleUnversioned(...args);
      await persistDurableAgentFiles(tx, owner, root);
      return materialized;
    });
    if (fileDatesCache) {
      fileDatesCache.invalidateAgent(args[0].companyId, args[0].id);
    }
    return result;
  }

  // Public managed reads use `FOR SHARE` when a local projection exists on disk
  // so concurrent page reads run in parallel while staying mutually exclusive with
  // writers. When no local projection exists and `durableRead` is supplied,
  // `withSharedAgentFileProjectionRead` reads directly from the immutable
  // `agent_file_roots` snapshot without an extra `FOR SHARE` transaction.
  async function withProjection<T>(
    agent: AgentLike,
    write: boolean,
    operation: (current: AgentLike, connection?: Pick<Db, "select">, head?: DurableAgentFileHead, headGeneration?: string) => Promise<T>,
    managedDestination = false,
    durableRead?: (current: AgentLike, connection: Pick<Db, "select">, head: DurableAgentFileHead) => Promise<(() => Promise<T>) | null>,
    prefetchHeadForWarmRead = false,
  ) {
    if (!db) return operation(agent);
    const runExclusive = () => withAgentFilesRestoredBeforeLock(() => db.transaction(async tx => {
      const [current] = await tx.select().from(agents).where(and(eq(agents.id, agent.id), eq(agents.companyId, agent.companyId))).for("update");
      if (!current) throw notFound("Agent not found");
      const managed = agentInstructionsBundleMode(current) !== "external";
      const root = managed ? await adoptAgentFiles(tx, current) : managedDestination ? resolveManagedInstructionsRoot(current) : null;
      if (!managed && root) await restoreDurableAgentFiles(tx, current, root);
      if (write && root) await invalidateAgentFileProjection(root);
      const result = await operation(current, tx);
      if (write && root) await persistDurableAgentFiles(tx, current, root);
      return result;
    }), { singleflight: !write });
    if (write) return runExclusive();
    return withSharedAgentFileProjectionRead(
      db,
      { companyId: agent.companyId, id: agent.id },
      (current) => (agentInstructionsBundleMode(current) !== "external" ? resolveManagedInstructionsRoot(current) : null),
      (tx, current, _root, head, headGeneration) => operation(current, tx, head, headGeneration),
      runExclusive,
      durableRead ? (connection, current, _root, head) => durableRead(current, connection, head) : undefined,
      durableRead
        ? {
          coldRoot: resolveManagedInstructionsRoot(agent),
          prefetchHeadForWarmRead,
        }
        : undefined,
    );
  }

  async function readDurableBundle(current: AgentLike, _connection: Pick<Db, "select">, head: DurableAgentFileHead) {
    const state = await resolveDurableBundleState(current, head.entries);
    if (!state.rootPath) return async () => toBundle(current, state, []);
    instructionPath(state.entryFile);
    return async () => {
      const resolvedHead = db ? await backfillLegacyDurableBinaryFlags(db, current, head, state.rootPath ?? undefined) : head;
      const summaries = resolvedHead.entries
        .filter((entry): entry is Extract<DurableAgentFileEntry, { kind: "file" }> => entry.kind === "file")
        .map((entry) => summarizeDurableEntry(instructionPath(entry.path), state.entryFile, entry));
      return toBundle(current, state, summaries);
    };
  }

  async function readDurableFile(
    current: AgentLike,
    relativePath: string,
    _connection: Pick<Db, "select">,
    head: DurableAgentFileHead,
  ) {
    const state = await resolveDurableBundleState(current, head.entries);
    if (relativePath === LEGACY_PROMPT_TEMPLATE_PATH) {
      const content = asString(state.config[PROMPT_KEY]);
      if (content === null) throw notFound("Instructions file not found");
      return async (): Promise<AgentInstructionsFileDetail> => ({
        path: LEGACY_PROMPT_TEMPLATE_PATH,
        size: content.length,
        language: "markdown",
        markdown: true,
        isEntryFile: false,
        editable: true,
        deprecated: true,
        virtual: true,
        content,
      });
    }
    if (!state.rootPath) throw notFound("Agent instructions bundle is not configured");
    const resolved = resolveDurableAgentFileEntry(head, relativePath, {
      maxBytes: MAX_AGENT_FILE_BYTES,
      oversizedError: (normalizedPath) => new AgentFileLimitError(`Agent file "${normalizedPath}" exceeds the 256 MiB per-file limit`),
    });
    if (!resolved) throw notFound("Instructions file not found");
    const { normalizedPath, entry } = resolved;
    return async (): Promise<AgentInstructionsFileDetail> => {
      if (entry.size > MAX_INSTRUCTION_BYTES) {
        const dates = await lookupManagedFileDates(current, normalizedPath, entry.sha256, db!, head.generation);
        const summary = summarizeFile(relativePath, state.entryFile, entry.size, null, entry.sha256);
        return { ...summary, ...dates, content: "" };
      }
      const [bytes, dates] = await Promise.all([
        readDurableAgentFileBytes(current, entry, { maxBytes: MAX_INSTRUCTION_BYTES }),
        lookupManagedFileDates(current, normalizedPath, entry.sha256, db!, head.generation),
      ]);
      const summary = summarizeFile(relativePath, state.entryFile, bytes.length, bytes, entry.sha256);
      return { ...summary, ...dates, content: summary.binary ? "" : bytes.toString("utf8") };
    };
  }

  return {
    getManagedEntryFingerprint,
    getFileDates: (agent: AgentLike, relativePath: string, hash?: string, generation?: string) => getFileDates(agent, relativePath, hash, db, generation),
    getBundleLocation: (agent: AgentLike) => withProjection(agent, false, getBundleLocation),
    getBundle: (agent: AgentLike) => withProjection(agent, false, (current, connection, head) => getBundle(current, connection, head), false, readDurableBundle, true),
    readFile: (agent: AgentLike, relativePath: string) => withProjection(
      agent,
      false,
      (current, connection, _head, headGeneration) => readFile(current, relativePath, connection, headGeneration),
      false,
      (current, connection, head) => readDurableFile(current, relativePath, connection, head),
    ),
    updateBundle: async (agent: AgentLike, input: Parameters<typeof updateBundle>[1]) => {
      const result = await withProjection(agent, true, current => updateBundle(current, input), input.mode === "managed");
      if (fileDatesCache) fileDatesCache.invalidateAgent(agent.companyId, agent.id);
      return result;
    },
    writeFile,
    deleteFile,
    exportFiles: exportFilesForAgent,
    readColdManagedRuntimeBundle,
    ensureManagedBundle: (agent: AgentLike, options?: Parameters<typeof ensureWritableBundle>[1]) => withProjection(agent, true, current => ensureWritableBundle(current, options)),
    materializeManagedBundle,
  };
}
