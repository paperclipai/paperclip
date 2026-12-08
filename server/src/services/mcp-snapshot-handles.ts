import { randomBytes } from "node:crypto";
import { REDACTED_EVENT_VALUE } from "../redaction.js";

const HANDLE_PREFIX = "paperclip_snapshot_ref_";
const HANDLE_RE = /^paperclip_snapshot_ref_[0-9a-f]{32}$/;
const HANDLE_IN_TEXT_RE = /\bpaperclip_snapshot_ref_[0-9a-f]{32}\b/g;

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_ENTRIES_PER_COMPANY = 2000;
/** Distinct tokens one tool result may mint; the rest stay subject to redaction. */
const MAX_MINTS_PER_RESULT = 64;
/** How often a mint also reclaims expired entries of every other company. */
const SWEEP_INTERVAL_MS = 60 * 1000;
const MAX_SNAPSHOT_TOKEN_BYTES = 16 * 1024;

const CREDENTIAL_PREFIX_RE =
  /^(?:Bearer\s+|Basic\s+|sk-|sk_live_|sk_test_|rk_live_|rk_test_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza|-----BEGIN\s)/i;

export interface SnapshotHandleScope {
  companyId: string;
  scopeKey: string;
  agentId: string | null;
}

interface StoredSnapshotHandle {
  rawToken: string;
  companyId: string;
  scopeKey: string;
  agentId: string | null;
  expiresAt: number;
}

export class SnapshotReferenceExpiredError extends Error {
  constructor(
    message = "The draft snapshot reference has expired or is not valid for this connection. Read the full draft again before updating.",
  ) {
    super(message);
    this.name = "SnapshotReferenceExpiredError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isEligibleSnapshotToken(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(value, "utf8") > MAX_SNAPSHOT_TOKEN_BYTES) return false;
  if (value === REDACTED_EVENT_VALUE || HANDLE_RE.test(value)) return false;
  if (CREDENTIAL_PREFIX_RE.test(trimmed)) return false;
  return true;
}

function isSnapshotTokenProperty(parentKey: string | null, key: string): boolean {
  if (key === "snapshotToken" || key === "snapshot_token") return true;
  return parentKey === "snapshot" && key === "token";
}

export class McpSnapshotHandleStore {
  // Partitioned by company so one tenant's results can never evict another's
  // handles. Every entry gets the same TTL, so insertion order is expiry order.
  private readonly companies = new Map<string, Map<string, StoredSnapshotHandle>>();
  private readonly ttlMs: number;
  private readonly maxEntriesPerCompany: number;
  private readonly now: () => number;
  private readonly sweepIntervalMs: number;
  private lastSweepAt: number;

  constructor(options?: {
    ttlMs?: number;
    maxEntriesPerCompany?: number;
    sweepIntervalMs?: number;
    now?: () => number;
  }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntriesPerCompany = options?.maxEntriesPerCompany ?? DEFAULT_MAX_ENTRIES_PER_COMPANY;
    this.sweepIntervalMs = options?.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
    this.now = options?.now ?? Date.now;
    this.lastSweepAt = this.now();
  }

  /**
   * Reclaims expired entries of companies that have gone quiet, at most once
   * per interval. Only expired entries go, so no company's live handles are
   * ever evicted by another's activity, and empty partitions are dropped.
   */
  private sweepIdleCompanies(currentTime: number): void {
    if (currentTime - this.lastSweepAt < this.sweepIntervalMs) return;
    this.lastSweepAt = currentTime;
    for (const [companyId, entries] of this.companies) {
      this.pruneExpired(entries, currentTime);
      if (entries.size === 0) this.companies.delete(companyId);
    }
  }

  /** Drops expired entries from the front only, so each mint costs amortized O(1). */
  private pruneExpired(entries: Map<string, StoredSnapshotHandle>, currentTime: number): void {
    for (const [handle, entry] of entries) {
      if (entry.expiresAt > currentTime) break;
      entries.delete(handle);
    }
  }

  mint(rawToken: string, scope: SnapshotHandleScope): string {
    const currentTime = this.now();
    this.sweepIdleCompanies(currentTime);
    let entries = this.companies.get(scope.companyId);
    if (!entries) {
      entries = new Map();
      this.companies.set(scope.companyId, entries);
    }
    this.pruneExpired(entries, currentTime);
    while (entries.size >= this.maxEntriesPerCompany) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
    const handle = `${HANDLE_PREFIX}${randomBytes(16).toString("hex")}`;
    entries.set(handle, {
      rawToken,
      companyId: scope.companyId,
      scopeKey: scope.scopeKey,
      agentId: scope.agentId,
      expiresAt: currentTime + this.ttlMs,
    });
    return handle;
  }

  resolve(handle: string, scope: SnapshotHandleScope): string {
    const currentTime = this.now();
    const entries = this.companies.get(scope.companyId);
    const entry = entries?.get(handle);
    if (!entries || !entry || entry.expiresAt <= currentTime) {
      if (entry) entries?.delete(handle);
      if (entries && entries.size === 0) this.companies.delete(scope.companyId);
      throw new SnapshotReferenceExpiredError();
    }
    if (
      entry.companyId !== scope.companyId ||
      entry.scopeKey !== scope.scopeKey ||
      (entry.agentId !== null && entry.agentId !== scope.agentId)
    ) {
      throw new SnapshotReferenceExpiredError();
    }
    return entry.rawToken;
  }

  /** Companies with entries held (expired ones may not be swept yet). */
  companyCount(): number {
    return this.companies.size;
  }

  /** Live entries held for one company (expired ones may not be pruned yet). */
  sizeFor(companyId: string): number {
    return this.companies.get(companyId)?.size ?? 0;
  }
}

export interface PreparedMcpSnapshotResult {
  sanitizedResult: unknown;
  handlesByPath: Map<string, string>;
}

function encodePath(segments: Array<string | number>): string {
  return JSON.stringify(segments);
}

function walkAndMintJsonPayload(
  value: unknown,
  path: Array<string | number>,
  parentKey: string | null,
  mintToken: (rawToken: string) => string | null,
  handlesByPath: Map<string, string>,
): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item, idx) => {
      const updated = walkAndMintJsonPayload(
        item,
        [...path, idx],
        null,
        mintToken,
        handlesByPath,
      );
      if (updated !== item) changed = true;
      return updated;
    });
    return changed ? next : value;
  }
  if (!isPlainObject(value)) return value;

  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const childPath = [...path, key];
    if (isSnapshotTokenProperty(parentKey, key) && isEligibleSnapshotToken(child)) {
      const handle = mintToken(child);
      if (handle !== null) {
        handlesByPath.set(encodePath(childPath), handle);
        next[key] = handle;
        changed = true;
        continue;
      }
    }
    const updated = walkAndMintJsonPayload(
      child,
      childPath,
      key,
      mintToken,
      handlesByPath,
    );
    if (updated !== child) changed = true;
    next[key] = updated;
  }
  return changed ? next : value;
}

function tryParseJsonObjectOrArray(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function walkAndMintResult(
  value: unknown,
  path: Array<string | number>,
  parentKey: string | null,
  mintToken: (rawToken: string) => string | null,
  handlesByPath: Map<string, string>,
): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item, idx) => {
      const updated = walkAndMintResult(
        item,
        [...path, idx],
        null,
        mintToken,
        handlesByPath,
      );
      if (updated !== item) changed = true;
      return updated;
    });
    return changed ? next : value;
  }
  if (!isPlainObject(value)) return value;

  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const childPath = [...path, key];
    if (isSnapshotTokenProperty(parentKey, key) && isEligibleSnapshotToken(child)) {
      const handle = mintToken(child);
      if (handle !== null) {
        handlesByPath.set(encodePath(childPath), handle);
        next[key] = handle;
        changed = true;
        continue;
      }
    }
    if (
      typeof child === "string" &&
      (key === "text" || key === "content")
    ) {
      const parsed = tryParseJsonObjectOrArray(child);
      if (parsed !== undefined) {
        const innerHandles = new Map<string, string>();
        const updatedInner = walkAndMintJsonPayload(
          parsed,
          [],
          null,
          mintToken,
          innerHandles,
        );
        if (innerHandles.size > 0) {
          for (const [innerPath, handle] of innerHandles) {
            handlesByPath.set(`${encodePath(childPath)}::json::${innerPath}`, handle);
          }
          next[key] = JSON.stringify(updatedInner);
          changed = true;
          continue;
        }
      }
    }
    const updated = walkAndMintResult(
      child,
      childPath,
      key,
      mintToken,
      handlesByPath,
    );
    if (updated !== child) changed = true;
    next[key] = updated;
  }
  return changed ? next : value;
}

function restoreJsonAtPrefix(
  value: unknown,
  path: Array<string | number>,
  prefix: string,
  handlesByPath: ReadonlyMap<string, string>,
): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item, idx) => {
      const updated = restoreJsonAtPrefix(item, [...path, idx], prefix, handlesByPath);
      if (updated !== item) changed = true;
      return updated;
    });
    return changed ? next : value;
  }
  if (!isPlainObject(value)) return value;

  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const childPath = [...path, key];
    const targetHandle = handlesByPath.get(`${prefix}${encodePath(childPath)}`);
    if (
      targetHandle !== undefined &&
      (child === REDACTED_EVENT_VALUE || child === targetHandle)
    ) {
      next[key] = targetHandle;
      if (child !== targetHandle) changed = true;
      continue;
    }
    const updated = restoreJsonAtPrefix(child, childPath, prefix, handlesByPath);
    if (updated !== child) changed = true;
    next[key] = updated;
  }
  return changed ? next : value;
}

function walkAndRestoreResult(
  value: unknown,
  path: Array<string | number>,
  handlesByPath: ReadonlyMap<string, string>,
): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item, idx) => {
      const updated = walkAndRestoreResult(item, [...path, idx], handlesByPath);
      if (updated !== item) changed = true;
      return updated;
    });
    return changed ? next : value;
  }
  if (!isPlainObject(value)) return value;

  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const childPath = [...path, key];
    const encoded = encodePath(childPath);
    const directHandle = handlesByPath.get(encoded);
    if (
      directHandle !== undefined &&
      (child === REDACTED_EVENT_VALUE || child === directHandle)
    ) {
      next[key] = directHandle;
      if (child !== directHandle) changed = true;
      continue;
    }
    if (typeof child === "string" && (key === "text" || key === "content")) {
      const jsonPrefix = `${encoded}::json::`;
      const hasNested = [...handlesByPath.keys()].some((k) => k.startsWith(jsonPrefix));
      if (hasNested) {
        const parsed = tryParseJsonObjectOrArray(child);
        if (parsed !== undefined) {
          const restored = restoreJsonAtPrefix(parsed, [], jsonPrefix, handlesByPath);
          if (restored !== parsed) {
            next[key] = JSON.stringify(restored);
            changed = true;
            continue;
          }
        }
      }
    }
    const updated = walkAndRestoreResult(child, childPath, handlesByPath);
    if (updated !== child) changed = true;
    next[key] = updated;
  }
  return changed ? next : value;
}

export function prepareMcpResultSnapshotHandles(
  store: McpSnapshotHandleStore,
  result: unknown,
  scope: SnapshotHandleScope,
): PreparedMcpSnapshotResult {
  const handlesByPath = new Map<string, string>();
  if (
    isPlainObject(result) &&
    (result.isError === true ||
      (isPlainObject(result.data) && result.data.isError === true))
  ) {
    return { sanitizedResult: result, handlesByPath };
  }
  const handlesByRawToken = new Map<string, string>();
  const mintToken = (rawToken: string): string | null => {
    let handle = handlesByRawToken.get(rawToken);
    if (!handle) {
      if (handlesByRawToken.size >= MAX_MINTS_PER_RESULT) return null;
      handle = store.mint(rawToken, scope);
      handlesByRawToken.set(rawToken, handle);
    }
    return handle;
  };
  const sanitizedResult = walkAndMintResult(result, [], null, mintToken, handlesByPath);
  return { sanitizedResult, handlesByPath };
}

export function restoreMcpResultSnapshotHandles<T>(
  validatedResult: T,
  handlesByPath: ReadonlyMap<string, string>,
): T {
  if (handlesByPath.size === 0) return validatedResult;
  return walkAndRestoreResult(validatedResult, [], handlesByPath) as T;
}

export function resolveMcpArgumentSnapshotHandles<T>(
  store: McpSnapshotHandleStore,
  parameters: T,
  scope: SnapshotHandleScope,
): T {
  if (typeof parameters === "string") {
    if (!parameters.includes(HANDLE_PREFIX)) return parameters;
    if (HANDLE_RE.test(parameters)) {
      return store.resolve(parameters, scope) as unknown as T;
    }
    // Serialized JSON is parsed, resolved and serialized again so a token with
    // quotes, backslashes or newlines is escaped rather than spliced in raw.
    const parsed = tryParseJsonObjectOrArray(parameters);
    if (parsed !== undefined) {
      const resolved = resolveMcpArgumentSnapshotHandles(store, parsed, scope);
      return (resolved === parsed ? parameters : JSON.stringify(resolved)) as unknown as T;
    }
    return parameters.replace(HANDLE_IN_TEXT_RE, (match) => store.resolve(match, scope)) as unknown as T;
  }
  if (Array.isArray(parameters)) {
    let changed = false;
    const next = parameters.map((item) => {
      const resolved = resolveMcpArgumentSnapshotHandles(store, item, scope);
      if (resolved !== item) changed = true;
      return resolved;
    });
    return (changed ? next : parameters) as T;
  }
  if (!isPlainObject(parameters)) return parameters;

  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parameters)) {
    const resolved = resolveMcpArgumentSnapshotHandles(store, value, scope);
    if (resolved !== value) changed = true;
    next[key] = resolved;
  }
  return (changed ? next : parameters) as T;
}
