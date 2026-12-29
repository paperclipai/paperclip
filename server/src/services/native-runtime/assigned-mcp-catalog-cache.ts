import { createHash } from "node:crypto";
import { cacheInvalidationBus, publishCacheInvalidation } from "../cache-invalidation-bus.js";
import type { ToolGatewayDescriptor } from "../tool-gateway.js";

export type ToolDefinition = Record<string, unknown>;
export type AssignedTool = Readonly<{
  name: string;
  displayName: string;
  description: string;
  risk: ToolGatewayDescriptor["risk"];
  providerType: ToolGatewayDescriptor["providerType"];
  /** The gateway connection that serves this tool; a read-narrowing hint only. */
  connectionId?: string | null;
}>;
export type AssignedCatalogTool = Readonly<{
  tool: AssignedTool;
  schema: Readonly<Record<string, unknown>>;
  definition: Readonly<ToolDefinition>;
}>;
export type AssignedCatalog = Readonly<{
  identity: string;
  bytes: number;
  tools: ReadonlyMap<string, AssignedCatalogTool>;
  definitions: readonly Readonly<ToolDefinition>[];
  readDefinitions: readonly Readonly<ToolDefinition>[];
  unavailable: readonly Readonly<{ tool: string; reason: string }>[];
  unchecked: readonly string[];
  overlongStandard: readonly string[];
  overlongRead: readonly string[];
}>;

type CatalogScopeMetadata = {
  companyId: string;
  agentIds: Set<string>;
  hasUntaggedAgent: boolean;
  gatewayPublicIds: Set<string>;
  hasUntaggedGateway: boolean;
  generation: number;
};
type SharedCatalogEntry = CatalogScopeMetadata & {
  bytes: number;
  catalog: WeakRef<AssignedCatalog>;
  holders: number;
};
type RetainedCatalogEntry = CatalogScopeMetadata & {
  bytes: number;
  catalog: AssignedCatalog;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
};
type PendingCatalogEntry = { meta: CatalogScopeMetadata; promise: Promise<AssignedCatalog> };
export type DigestCatalogIndexEntry = CatalogScopeMetadata & {
  catalogKey: string;
  identity: string;
  reviewPublicationTools: ReadonlySet<string>;
  expiresAt: number;
};
type LoggedCatalogWarningEntry = {
  loggedAt: number;
  companyId?: string;
  gatewayPublicId: string;
  agentIds: Set<string>;
  hasUntaggedAgent: boolean;
};

export type AssignedMcpToolsCacheInvalidationScope = {
  companyId?: string;
  agentId?: string;
  gatewayPublicId?: string;
  reason?: string;
};

export type AssignedCatalogLastInvalidation = Readonly<{
  reason: string;
  source: "local" | "remote";
  atMs: number;
  generation: number;
}>;

export type AcquiredAssignedCatalog = {
  catalog: AssignedCatalog;
  key?: string;
  release: (retain: AssignedCatalog) => void;
  drop: () => void;
};

export const ASSIGNED_CATALOG_CACHE_ENTRIES = 512;
export const ASSIGNED_CATALOG_CACHE_BYTES = 256 * 1024 * 1024;
export const ASSIGNED_CATALOG_RETAIN_ENTRIES = 64;
export const ASSIGNED_CATALOG_RETAIN_BYTES = 32 * 1024 * 1024;
export const ASSIGNED_CATALOG_RETAIN_TTL_MS = 30 * 60_000;
export const ASSIGNED_CATALOG_WARNING_CACHE_ENTRIES = 512;
export const ASSIGNED_CATALOG_WARNING_DEDUP_MS = 10 * 60_000;
export const ASSIGNED_CATALOG_MAX_SCOPE_IDS = 64;
const MAX_COMPANY_GENERATION_ENTRIES = 2_048;

const sharedCatalogs = new Map<string, SharedCatalogEntry>();
const retainedCatalogs = new Map<string, RetainedCatalogEntry>();
const pendingCatalogs = new Map<string, PendingCatalogEntry>();
const assignedCatalogByDigest = new Map<string, DigestCatalogIndexEntry>();
const loggedCatalogWarnings = new Map<string, LoggedCatalogWarningEntry>();
let nextCatalogGeneration = 0;
let globalCatalogGeneration = 0;
const companyCatalogGenerations = new Map<string, number>();
let lastGlobalInvalidation: AssignedCatalogLastInvalidation | null = null;
const lastCompanyInvalidations = new Map<string, AssignedCatalogLastInvalidation>();
let sharedCatalogBytes = 0;
let retainedCatalogBytes = 0;

export const collectedSessions = new FinalizationRegistry<() => void>(release => release());
const collectedCatalogs = new FinalizationRegistry<{ key: string; catalog: WeakRef<AssignedCatalog> }>(({ key, catalog }) => {
  if (sharedCatalogs.get(key)?.catalog === catalog) forgetSharedCatalog(key);
});

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function currentAssignedCatalogGeneration(companyId: string): number {
  return Math.max(globalCatalogGeneration, companyCatalogGenerations.get(companyId) ?? 0);
}

function bumpAssignedCatalogGeneration(companyId?: string): number {
  nextCatalogGeneration += 1;
  if (!companyId || (!companyCatalogGenerations.has(companyId) && companyCatalogGenerations.size >= MAX_COMPANY_GENERATION_ENTRIES)) {
    globalCatalogGeneration = nextCatalogGeneration;
    companyCatalogGenerations.clear();
    return nextCatalogGeneration;
  }
  companyCatalogGenerations.set(companyId, nextCatalogGeneration);
  return nextCatalogGeneration;
}

function addBoundedScopeId(set: Set<string>, id: string): boolean {
  if (set.has(id)) return false;
  if (set.size >= ASSIGNED_CATALOG_MAX_SCOPE_IDS) {
    set.clear();
    return true;
  }
  set.add(id);
  return false;
}

function mergeScopeIds(target: Set<string>, source: Set<string>, alreadyUntagged: boolean, sourceUntagged: boolean): boolean {
  if (alreadyUntagged || sourceUntagged) {
    target.clear();
    return true;
  }
  for (const id of source) {
    if (addBoundedScopeId(target, id)) return true;
  }
  return false;
}

function recordCatalogScopeTarget(
  target: Pick<CatalogScopeMetadata, "agentIds" | "hasUntaggedAgent" | "gatewayPublicIds" | "hasUntaggedGateway">,
  agentId: string | undefined,
  gatewayPublicId: string,
): void {
  if (!agentId) {
    target.agentIds.clear();
    target.hasUntaggedAgent = true;
  } else if (!target.hasUntaggedAgent && addBoundedScopeId(target.agentIds, agentId)) {
    target.hasUntaggedAgent = true;
  }
  if (!target.hasUntaggedGateway && addBoundedScopeId(target.gatewayPublicIds, gatewayPublicId)) {
    target.hasUntaggedGateway = true;
  }
}

function matchesCatalogInvalidationScope(
  entry: {
    companyId?: string;
    agentIds: Set<string>;
    hasUntaggedAgent: boolean;
    gatewayPublicIds?: Set<string>;
    hasUntaggedGateway?: boolean;
    gatewayPublicId?: string;
  },
  scope?: AssignedMcpToolsCacheInvalidationScope,
): boolean {
  if (!scope || (!scope.companyId && !scope.agentId && !scope.gatewayPublicId)) return true;
  if (scope.companyId && entry.companyId !== scope.companyId) return false;
  if (scope.agentId && !entry.hasUntaggedAgent && !entry.agentIds.has(scope.agentId)) return false;
  if (scope.gatewayPublicId && !entry.hasUntaggedGateway) {
    if (entry.gatewayPublicIds) {
      if (entry.gatewayPublicIds.size > 0 && !entry.gatewayPublicIds.has(scope.gatewayPublicId)) return false;
    } else if (entry.gatewayPublicId && entry.gatewayPublicId !== scope.gatewayPublicId) {
      return false;
    }
  }
  return true;
}

function recordAssignedCatalogInvalidation(
  companyId: string | undefined,
  generation: number,
  reason: string | undefined,
  source: "local" | "remote",
): void {
  const entry: AssignedCatalogLastInvalidation = {
    reason: reason && reason.trim().length > 0 ? reason.trim() : "explicit",
    source,
    atMs: Date.now(),
    generation,
  };
  if (!companyId) {
    lastGlobalInvalidation = entry;
    lastCompanyInvalidations.clear();
    return;
  }
  if (!lastCompanyInvalidations.has(companyId) && lastCompanyInvalidations.size >= MAX_COMPANY_GENERATION_ENTRIES) {
    const oldest = lastCompanyInvalidations.keys().next().value;
    if (oldest !== undefined) lastCompanyInvalidations.delete(oldest);
  }
  lastCompanyInvalidations.delete(companyId);
  lastCompanyInvalidations.set(companyId, entry);
}

export function getAssignedCatalogLastInvalidation(companyId?: string): AssignedCatalogLastInvalidation | null {
  const companyEntry = companyId ? (lastCompanyInvalidations.get(companyId) ?? null) : null;
  if (!companyEntry) return lastGlobalInvalidation;
  if (!lastGlobalInvalidation) return companyEntry;
  return companyEntry.generation >= lastGlobalInvalidation.generation ? companyEntry : lastGlobalInvalidation;
}

export function countDigestCatalogEntriesForCompany(companyId?: string): number {
  if (!companyId) return assignedCatalogByDigest.size;
  let count = 0;
  for (const entry of assignedCatalogByDigest.values()) {
    if (entry.companyId === companyId) count += 1;
  }
  return count;
}

function applyLocalAssignedMcpToolsInvalidation(
  scope?: AssignedMcpToolsCacheInvalidationScope,
  source: "local" | "remote" = "local",
): void {
  const generation = bumpAssignedCatalogGeneration(scope?.companyId);
  recordAssignedCatalogInvalidation(scope?.companyId, generation, scope?.reason, source);
  for (const [key, entry] of retainedCatalogs) if (matchesCatalogInvalidationScope(entry, scope)) forgetRetainedCatalog(key);
  for (const [key, entry] of sharedCatalogs) if (matchesCatalogInvalidationScope(entry, scope)) forgetSharedCatalog(key);
  for (const [key, entry] of pendingCatalogs) if (matchesCatalogInvalidationScope(entry.meta, scope)) pendingCatalogs.delete(key);
  for (const [key, entry] of assignedCatalogByDigest) if (matchesCatalogInvalidationScope(entry, scope)) assignedCatalogByDigest.delete(key);
  for (const [key, entry] of loggedCatalogWarnings) if (matchesCatalogInvalidationScope(entry, scope)) loggedCatalogWarnings.delete(key);
}

export function invalidateAssignedMcpToolsCache(scope?: AssignedMcpToolsCacheInvalidationScope): void {
  applyLocalAssignedMcpToolsInvalidation(scope, "local");
  publishCacheInvalidation(
    { scope: "assigned_mcp_tools", ...scope },
    { skipLocalSubscribers: true },
  );
}

cacheInvalidationBus.subscribe(
  "assigned_mcp_tools",
  (event, meta) => applyLocalAssignedMcpToolsInvalidation(
    {
      companyId: event.companyId,
      agentId: event.agentId,
      gatewayPublicId: event.gatewayPublicId,
      reason: event.reason,
    },
    meta.source,
  ),
  { includeLocal: true },
);

function forgetSharedCatalog(key: string): void {
  const entry = sharedCatalogs.get(key);
  if (!entry) return;
  sharedCatalogs.delete(key);
  sharedCatalogBytes -= entry.bytes;
  const catalog = entry.catalog.deref();
  if (catalog) collectedCatalogs.unregister(catalog);
}

function forgetRetainedCatalog(key: string): void {
  const entry = retainedCatalogs.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  retainedCatalogs.delete(key);
  retainedCatalogBytes -= entry.bytes;
}

function pruneRetainedCatalogs(now = Date.now()): void {
  for (const [key, entry] of retainedCatalogs) {
    if (entry.expiresAt <= now) forgetRetainedCatalog(key);
  }
}

function takeRetainedCatalog(key: string, identity: string): RetainedCatalogEntry | undefined {
  pruneRetainedCatalogs(Date.now());
  const entry = retainedCatalogs.get(key);
  if (!entry || entry.catalog.identity !== identity) return undefined;
  forgetRetainedCatalog(key);
  return entry;
}

function cloneScopeMetadata(meta: CatalogScopeMetadata): CatalogScopeMetadata {
  return {
    companyId: meta.companyId,
    agentIds: meta.hasUntaggedAgent ? new Set() : new Set(meta.agentIds),
    hasUntaggedAgent: meta.hasUntaggedAgent,
    gatewayPublicIds: meta.hasUntaggedGateway ? new Set() : new Set(meta.gatewayPublicIds),
    hasUntaggedGateway: meta.hasUntaggedGateway,
    generation: meta.generation,
  };
}

function retainAssignedCatalog(key: string, catalog: AssignedCatalog, meta: CatalogScopeMetadata): void {
  if (catalog.bytes > ASSIGNED_CATALOG_RETAIN_BYTES) return;
  const now = Date.now();
  pruneRetainedCatalogs(now);
  forgetRetainedCatalog(key);
  const timer = setTimeout(() => {
    if (retainedCatalogs.get(key)?.timer === timer) forgetRetainedCatalog(key);
  }, ASSIGNED_CATALOG_RETAIN_TTL_MS);
  timer.unref?.();
  const expiresAt = now + ASSIGNED_CATALOG_RETAIN_TTL_MS;
  retainedCatalogs.set(key, {
    bytes: catalog.bytes,
    catalog,
    expiresAt,
    timer,
    ...cloneScopeMetadata(meta),
  });
  // Align any digest-index pointers for this catalog to the retention deadline
  // set at session close so turns lasting longer than ASSIGNED_CATALOG_RETAIN_TTL_MS
  // still get the full post-close retention window.
  for (const digestEntry of assignedCatalogByDigest.values()) {
    if (digestEntry.catalogKey === key && digestEntry.identity === catalog.identity) {
      digestEntry.expiresAt = expiresAt;
    }
  }
  retainedCatalogBytes += catalog.bytes;
  for (const oldest of retainedCatalogs.keys()) {
    if (retainedCatalogs.size <= ASSIGNED_CATALOG_RETAIN_ENTRIES && retainedCatalogBytes <= ASSIGNED_CATALOG_RETAIN_BYTES) break;
    forgetRetainedCatalog(oldest);
  }
}

function sharedAssignedCatalog(key: string, identity: string): AssignedCatalog | undefined {
  const entry = sharedCatalogs.get(key);
  const catalog = entry?.catalog.deref();
  if (!entry || catalog?.identity !== identity) return undefined;
  sharedCatalogs.delete(key);
  sharedCatalogs.set(key, entry);
  return catalog;
}

function shareAssignedCatalog(key: string, catalog: AssignedCatalog, meta: CatalogScopeMetadata): void {
  if (retainedCatalogs.has(key)) forgetRetainedCatalog(key);
  if (catalog.bytes > ASSIGNED_CATALOG_CACHE_BYTES) return;
  forgetSharedCatalog(key);
  const reference = new WeakRef(catalog);
  sharedCatalogs.set(key, { bytes: catalog.bytes, catalog: reference, holders: 0, ...cloneScopeMetadata(meta) });
  sharedCatalogBytes += catalog.bytes;
  collectedCatalogs.unregister(catalog);
  collectedCatalogs.register(catalog, { key, catalog: reference }, catalog);
  for (const oldest of sharedCatalogs.keys()) {
    if (sharedCatalogs.size <= ASSIGNED_CATALOG_CACHE_ENTRIES && sharedCatalogBytes <= ASSIGNED_CATALOG_CACHE_BYTES) break;
    forgetSharedCatalog(oldest);
  }
}

function createSessionRelease(key: string, holder: SharedCatalogEntry) {
  let released = false;
  return {
    release: (retain: AssignedCatalog) => {
      if (released) return;
      released = true;
      holder.holders -= 1;
      if (holder.holders === 0 && sharedCatalogs.get(key) === holder) {
        forgetSharedCatalog(key);
        if (currentAssignedCatalogGeneration(holder.companyId) === holder.generation) {
          retainAssignedCatalog(key, retain, holder);
        }
      }
    },
    drop: () => {
      if (released) return;
      released = true;
      holder.holders -= 1;
      if (holder.holders === 0 && sharedCatalogs.get(key) === holder) forgetSharedCatalog(key);
    },
  };
}

function makeScopeMetadata(companyId: string, agentId: string | undefined, gatewayPublicId: string, generation: number): CatalogScopeMetadata {
  return {
    companyId,
    agentIds: agentId ? new Set([agentId]) : new Set(),
    hasUntaggedAgent: !agentId,
    gatewayPublicIds: new Set([gatewayPublicId]),
    hasUntaggedGateway: false,
    generation,
  };
}

/** Single shared acquisition helper for both digest hits and full-discovery catalog resolution. */
function acquireLiveAssignedCatalog(
  key: string,
  identity: string,
  meta: CatalogScopeMetadata,
  agentId: string | undefined,
  gatewayPublicId: string,
): AcquiredAssignedCatalog | null {
  let catalog = sharedAssignedCatalog(key, identity);
  if (!catalog) {
    const retained = takeRetainedCatalog(key, identity);
    if (retained) {
      catalog = retained.catalog;
      meta.hasUntaggedAgent = mergeScopeIds(meta.agentIds, retained.agentIds, meta.hasUntaggedAgent, retained.hasUntaggedAgent);
      meta.hasUntaggedGateway = mergeScopeIds(meta.gatewayPublicIds, retained.gatewayPublicIds, meta.hasUntaggedGateway, retained.hasUntaggedGateway);
      shareAssignedCatalog(key, catalog, meta);
    }
  }
  if (!catalog) return null;
  const holder = sharedCatalogs.get(key);
  if (!holder || holder.catalog.deref() !== catalog) return null;
  recordCatalogScopeTarget(holder, agentId, gatewayPublicId);
  holder.holders += 1;
  return { catalog, key, ...createSessionRelease(key, holder) };
}

export async function acquireOrBuildAssignedCatalog(
  scope: { companyId?: string; agentId?: string; gatewayPublicId: string; startGeneration: number },
  identity: string,
  build: () => Promise<AssignedCatalog>,
): Promise<AcquiredAssignedCatalog> {
  const { companyId, agentId, gatewayPublicId, startGeneration } = scope;
  const uncached = (catalog: AssignedCatalog, key?: string): AcquiredAssignedCatalog => ({
    catalog,
    key,
    release: () => {},
    drop: () => {},
  });
  if (!companyId) return uncached(await build());
  const key = sha256(identity);
  const isFenced = () => currentAssignedCatalogGeneration(companyId) !== startGeneration;
  if (isFenced()) return uncached(await build(), key);

  const meta = makeScopeMetadata(companyId, agentId, gatewayPublicId, startGeneration);
  const existing = acquireLiveAssignedCatalog(key, identity, meta, agentId, gatewayPublicId);
  if (existing) return existing;

  let catalog: AssignedCatalog | undefined;
  const pending = pendingCatalogs.get(key);
  if (pending && pending.meta.generation === startGeneration) {
    recordCatalogScopeTarget(pending.meta, agentId, gatewayPublicId);
    const joined = await pending.promise;
    catalog = joined.identity === identity ? joined : undefined;
    if (catalog && isFenced()) return uncached(catalog, key);
  }
  if (!catalog) {
    const building = build();
    const pendingEntry: PendingCatalogEntry = { meta, promise: building };
    pendingCatalogs.set(key, pendingEntry);
    try {
      catalog = await building;
    } finally {
      if (pendingCatalogs.get(key) === pendingEntry) pendingCatalogs.delete(key);
    }
  }
  if (isFenced()) return uncached(catalog, key);
  if (sharedAssignedCatalog(key, identity) !== catalog) shareAssignedCatalog(key, catalog, meta);
  const holder = sharedCatalogs.get(key);
  if (!holder || holder.catalog.deref() !== catalog) return uncached(catalog, key);
  recordCatalogScopeTarget(holder, agentId, gatewayPublicId);
  holder.holders += 1;
  return { catalog, key, ...createSessionRelease(key, holder) };
}

export function digestCatalogKey(
  companyId: string,
  gatewayPublicId: string,
  issueId: string,
  expectedAssignmentDigest: string,
): string {
  return JSON.stringify([companyId, gatewayPublicId, issueId, expectedAssignmentDigest]);
}

export function recordDigestCatalogIndex(input: {
  companyId: string;
  agentId?: string;
  gatewayPublicId: string;
  issueId: string;
  expectedAssignmentDigest: string;
  catalogKey: string;
  identity: string;
  reviewPublicationTools: ReadonlySet<string>;
  generation: number;
}): void {
  const key = digestCatalogKey(input.companyId, input.gatewayPublicId, input.issueId, input.expectedAssignmentDigest);
  assignedCatalogByDigest.delete(key);
  assignedCatalogByDigest.set(key, {
    ...makeScopeMetadata(input.companyId, input.agentId, input.gatewayPublicId, input.generation),
    catalogKey: input.catalogKey,
    identity: input.identity,
    reviewPublicationTools: input.reviewPublicationTools,
    expiresAt: Date.now() + ASSIGNED_CATALOG_RETAIN_TTL_MS,
  });
  for (const oldest of assignedCatalogByDigest.keys()) {
    if (assignedCatalogByDigest.size <= ASSIGNED_CATALOG_CACHE_ENTRIES) break;
    assignedCatalogByDigest.delete(oldest);
  }
}

export function evictDigestCatalogKey(digestKey: string): void {
  assignedCatalogByDigest.delete(digestKey);
}

/** Synchronous pre-check so misses never yield a microtask before full discovery. */
export function lookupDigestCatalogCandidate(input: {
  companyId?: string;
  gatewayPublicId: string;
  issueId?: string;
  expectedAssignmentDigest?: string;
  refreshTools?: boolean;
  hasTokenValidator: boolean;
  startGeneration: number;
}): { hit: true; digestKey: string; expectedDigest: string; entry: DigestCatalogIndexEntry } | { hit: false; missReason: string } {
  if (!input.companyId) return { hit: false, missReason: "no_company_id" };
  const expectedDigest = input.expectedAssignmentDigest?.trim();
  if (!expectedDigest) return { hit: false, missReason: "no_assignment_digest" };
  const issueId = input.issueId?.trim();
  if (!issueId) return { hit: false, missReason: "no_issue_id" };
  if (input.refreshTools) return { hit: false, missReason: "refresh_tools" };
  if (!input.hasTokenValidator) return { hit: false, missReason: "no_token_validator" };

  const digestKey = digestCatalogKey(input.companyId, input.gatewayPublicId, issueId, expectedDigest);
  const entry = assignedCatalogByDigest.get(digestKey);
  if (!entry) return { hit: false, missReason: "no_digest_entry" };
  if (entry.generation !== input.startGeneration) {
    assignedCatalogByDigest.delete(digestKey);
    return { hit: false, missReason: "generation_mismatch" };
  }
  const isSharedLive = sharedAssignedCatalog(entry.catalogKey, entry.identity) !== undefined;
  if (!isSharedLive) {
    pruneRetainedCatalogs();
    const retained = retainedCatalogs.get(entry.catalogKey);
    if (!retained || retained.catalog.identity !== entry.identity) {
      assignedCatalogByDigest.delete(digestKey);
      return { hit: false, missReason: "catalog_evicted" };
    }
    if (entry.expiresAt <= Date.now()) {
      assignedCatalogByDigest.delete(digestKey);
      return { hit: false, missReason: "digest_entry_expired" };
    }
  }
  return { hit: true, digestKey, expectedDigest, entry };
}

export function acquireDigestCatalogEntry(input: {
  digestKey: string;
  entry: DigestCatalogIndexEntry;
  companyId: string;
  agentId?: string;
  gatewayPublicId: string;
  startGeneration: number;
}): (AcquiredAssignedCatalog & { reviewPublicationTools: ReadonlySet<string> }) | null {
  if (currentAssignedCatalogGeneration(input.companyId) !== input.startGeneration) {
    assignedCatalogByDigest.delete(input.digestKey);
    return null;
  }
  const meta = makeScopeMetadata(input.companyId, input.agentId, input.gatewayPublicId, input.startGeneration);
  const acquired = acquireLiveAssignedCatalog(
    input.entry.catalogKey,
    input.entry.identity,
    meta,
    input.agentId,
    input.gatewayPublicId,
  );
  if (!acquired) {
    assignedCatalogByDigest.delete(input.digestKey);
    return null;
  }
  return { ...acquired, reviewPublicationTools: input.entry.reviewPublicationTools };
}

export function shouldLogCatalogWarning(gatewayPublicId: string, catalogKey: string, companyId?: string, agentId?: string): boolean {
  const now = Date.now();
  const warningKey = JSON.stringify([gatewayPublicId, catalogKey]);
  const previous = loggedCatalogWarnings.get(warningKey);
  if (previous !== undefined && now >= previous.loggedAt && now - previous.loggedAt < ASSIGNED_CATALOG_WARNING_DEDUP_MS) {
    if (!agentId) {
      previous.agentIds.clear();
      previous.hasUntaggedAgent = true;
    } else if (!previous.hasUntaggedAgent && addBoundedScopeId(previous.agentIds, agentId)) {
      previous.hasUntaggedAgent = true;
    }
    loggedCatalogWarnings.delete(warningKey);
    loggedCatalogWarnings.set(warningKey, previous);
    return false;
  }
  loggedCatalogWarnings.delete(warningKey);
  loggedCatalogWarnings.set(warningKey, {
    loggedAt: now,
    ...(companyId ? { companyId } : {}),
    gatewayPublicId,
    agentIds: agentId ? new Set([agentId]) : new Set(),
    hasUntaggedAgent: !agentId,
  });
  while (loggedCatalogWarnings.size > ASSIGNED_CATALOG_WARNING_CACHE_ENTRIES) {
    loggedCatalogWarnings.delete(loggedCatalogWarnings.keys().next().value!);
  }
  return true;
}

export function assignedCatalogCacheStats(): { entries: number; bytes: number } {
  return { entries: sharedCatalogs.size, bytes: sharedCatalogBytes };
}

export function assignedRetainedCatalogCacheStats(): { entries: number; bytes: number } {
  return { entries: retainedCatalogs.size, bytes: retainedCatalogBytes };
}
