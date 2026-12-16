import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  connectionGrantDelegations, connectionGrantMembers, connectionGrants, toolApplications, toolCatalogEntries,
  toolConnectionInstalls, toolConnections, toolMcpGateways, toolMcpGatewayTokens, toolPolicies,
  toolProfileBindings, toolProfileEntries, toolProfiles, type Db,
} from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { TOOL_INPUT_SCHEMA_MAX_BYTES } from "../../vendor/paperclip-runner/index.js";
import {
  admitAssignedToolSchemaSync,
  ASSIGNED_RAW_SCHEMA_CACHE_BYTES,
  ASSIGNED_RAW_SCHEMA_CACHE_ENTRIES,
  ASSIGNED_SCHEMA_ADMISSION_CACHE_BYTES,
  ASSIGNED_SCHEMA_ADMISSION_CACHE_ENTRIES,
  ASSIGNED_SCHEMA_LISTING_BUDGET_BYTES,
  assignedRawSchemaCacheStats,
  assignedSchemaAdmissionCacheSize,
  assignedSchemaCacheStats,
  deepFreeze,
  freezeRawAssignedSchemaSync,
} from "./assigned-mcp-schema-cache.js";
import { cacheInvalidationBus, installDrizzleTableSettlementHooks, publishCacheInvalidation } from "../cache-invalidation-bus.js";
import { measureRunPhase } from "../execution-preparation-timing.js";
import { deduplicateToolDescriptors, ToolGatewayHttpError, toolResultErrorDetails, type ToolGatewayDescriptor, type ToolGatewayService } from "../tool-gateway.js";

type WorkMode = "standard" | "planning" | "ask" | "skill_test";
type ToolDefinition = Record<string, unknown>;

const SEARCH_TOOL = "paperclip_search_assigned_tools";
export const RUNNER_TOOL_DESCRIPTION_MAX_BYTES = 16 * 1024;
const CALL_TOOL = "paperclip_call_assigned_tool";
// A single valid runner schema can be 512 KiB. Leave room for its description
// while keeping the complete result below the 768 KiB provider-result bound.
const SEARCH_PAGE_BYTES = 640 * 1024;
const SCHEMA_CHUNK_CHARACTERS = 64 * 1024;
const ON_DEMAND_TOOLS: ToolDefinition[] = [
  {
    name: SEARCH_TOOL,
    description: "Search your assigned app tools by name or description and read their input schemas. Pass {\"query\":\"search terms\"}, or an empty query to browse. Use limit from 1 to 20 (default 5). Omit unused optional fields instead of sending null. To fetch the next page, pass the returned nextOffset as offset. A large definition returns inputSchemaRef: set schemaTool to that name with an empty query, then pass the returned nextSchemaOffset as schemaOffset until null. Concatenate schemaJson chunks and parse JSON. Use paperclip_call_assigned_tool with a returned name and arguments matching its inputSchema.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        query: { type: "string", maxLength: 200 },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 5, description: "Maximum results per page (1 to 20; default 5)." },
        schemaTool: { type: "string", description: "Exact inputSchemaRef from a search result. Omit or leave blank for a normal tool search." },
        schemaOffset: { type: "integer", minimum: 0, description: "Schema chunk offset. A positive offset requires an exact inputSchemaRef in schemaTool." },
      },
      required: ["query"],
    },
  },
  {
    name: CALL_TOOL,
    description: "Call an assigned app tool discovered with paperclip_search_assigned_tools. Use its exact returned name and arguments matching its inputSchema. The same permissions, approvals, and audit rules apply as for direct app tools.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: { name: { type: "string" }, arguments: { type: "object", additionalProperties: true } },
      required: ["name", "arguments"],
    },
  },
];

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("assigned_mcp_tool_invalid_arguments");
  }
  return value as Record<string, unknown>;
}

// Execution must use the app's configured gateway, including deployment
// restrictions, OAuth refresh, and approval delivery. Never fall back to an
// isolated gateway whose defaults differ from the running instance.
const assignedMcpGateways = new WeakMap<Db, ToolGatewayService>();
const hookedAssignedMcpDbs = new WeakSet<object>();
const ASSIGNED_MCP_TOOL_MUTATION_TABLES: ReadonlySet<unknown> = new Set([
  toolApplications, toolConnections, connectionGrants, connectionGrantMembers, connectionGrantDelegations,
  toolConnectionInstalls, toolCatalogEntries, toolProfiles, toolProfileEntries, toolProfileBindings,
  toolMcpGateways, toolMcpGatewayTokens, toolPolicies,
]);
const TIMESTAMP_ONLY_UPDATE_COLUMNS = new Set(["lastUsedAt", "updatedAt"]);

function shouldIgnoreAssignedMcpMutation(input: { method: "insert" | "update" | "delete"; table: unknown; payload?: unknown }): boolean {
  if (input.method === "insert" && input.table === toolMcpGatewayTokens) return true;
  if (input.method !== "update" || !input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) return false;
  const keys = Object.keys(input.payload as Record<string, unknown>);
  return keys.length > 0 && keys.every((key) => TIMESTAMP_ONLY_UPDATE_COLUMNS.has(key));
}

export function registerAssignedMcpGateway(db: Db, gateway: ToolGatewayService): void {
  assignedMcpGateways.set(db, gateway);
  installDrizzleTableSettlementHooks(db, {
    watchedTables: ASSIGNED_MCP_TOOL_MUTATION_TABLES,
    hookedDbs: hookedAssignedMcpDbs,
    shouldIgnoreMutation: shouldIgnoreAssignedMcpMutation,
    onSettled: (hint) => invalidateAssignedMcpToolsCache(hint.companyId ? { companyId: hint.companyId } : undefined),
  });
}

export function getAssignedMcpGateway(db: Db): ToolGatewayService {
  const gateway = assignedMcpGateways.get(db);
  if (!gateway) throw new Error("assigned_mcp_gateway_unavailable");
  return gateway;
}

/** No configured gateway means no authorized connection tools or instructions. */
export async function resolveAssignedConnectionInstructionsForRun(db: Db, binding: { companyId: string; agentId: string; runId: string }) {
  const gateway = assignedMcpGateways.get(db);
  return gateway ? gateway.resolveConnectionInstructionsForRun(binding) : null;
}

/** MCP Skills: approved skills of the agent's usable connections; none without a configured gateway. */
export async function resolveMcpConnectionSkillsForRun(db: Db, binding: { companyId: string; agentId: string; runId: string }) {
  const gateway = assignedMcpGateways.get(db);
  return gateway ? gateway.resolveConnectionSkillsForRun(binding) : null;
}

/** The name native runners give a gateway tool; transcripts show this name. */
export const ASSIGNED_TOOL_NAME_CACHE_ENTRIES = 4096;
const ASSIGNED_TOOL_NAME_CACHE_MAX_KEY_LENGTH = 512;
const assignedToolNameCache = new Map<string, string>();

export function assignedToolNameCacheSize(): number {
  return assignedToolNameCache.size;
}

function sanitizeAssignedToolSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
}

export function assignedToolName(name: string): string {
  const cached = assignedToolNameCache.get(name);
  if (cached !== undefined) {
    assignedToolNameCache.delete(name);
    assignedToolNameCache.set(name, cached);
    return cached;
  }
  const separator = name.lastIndexOf(":");
  const readable = separator >= 0
    ? `${sanitizeAssignedToolSegment(name.slice(0, separator)).slice(0, 20) || "tool"}_${sanitizeAssignedToolSegment(name.slice(separator + 1)).slice(-26) || "action"}`
    : sanitizeAssignedToolSegment(name).slice(0, 47) || "tool";
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 12);
  const result = `app_${readable}_${digest}`;
  if (name.length <= ASSIGNED_TOOL_NAME_CACHE_MAX_KEY_LENGTH) {
    assignedToolNameCache.set(name, result);
    while (assignedToolNameCache.size > ASSIGNED_TOOL_NAME_CACHE_ENTRIES) {
      assignedToolNameCache.delete(assignedToolNameCache.keys().next().value!);
    }
  }
  return result;
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const substitutionCost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
      current[rightIndex] = Math.min(current[rightIndex - 1]! + 1, previous[rightIndex]! + 1, previous[rightIndex - 1]! + substitutionCost);
    }
    previous = current;
  }
  return previous[right.length]!;
}

function closestNames(reference: string, names: string[]): string {
  const target = reference.trim().toLowerCase();
  const closest = names
    .map(name => ({ name, limit: Math.floor(Math.max(target.length, name.length) / 3) }))
    .filter(({ name, limit }) => Math.abs(target.length - name.length) <= limit)
    .map(({ name, limit }) => ({ name, limit, distance: editDistance(target, name.toLowerCase()) }))
    .filter(({ distance, limit }) => distance <= limit)
    .sort((a, b) => a.distance - b.distance || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, 3)
    .map(({ name }) => name);
  return closest.length > 0 ? ` Closest assigned names: ${closest.join(", ")}.` : "";
}

export {
  ASSIGNED_RAW_SCHEMA_CACHE_BYTES,
  ASSIGNED_RAW_SCHEMA_CACHE_ENTRIES,
  ASSIGNED_SCHEMA_ADMISSION_CACHE_BYTES,
  ASSIGNED_SCHEMA_ADMISSION_CACHE_ENTRIES,
  ASSIGNED_SCHEMA_LISTING_BUDGET_BYTES,
  assignedRawSchemaCacheStats,
  assignedSchemaAdmissionCacheSize,
  assignedSchemaCacheStats,
};

const ASSIGNED_SCHEMA_YIELD_INTERVAL_MS = 8;

type AssignedTool = Readonly<{ name: string; displayName: string; description: string; risk: ToolGatewayDescriptor["risk"] }>;
type AssignedCatalogTool = Readonly<{ tool: AssignedTool; schema: Readonly<Record<string, unknown>>; definition: Readonly<ToolDefinition> }>;
type AssignedCatalog = Readonly<{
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
type AssignedListingEntry = { name: string; tool: AssignedTool; raw: Record<string, unknown>; bytes: number; digest: string; serialized?: string };
type CatalogScopeMetadata = { companyId: string; agentIds: Set<string>; hasUntaggedAgent: boolean; gatewayPublicIds: Set<string>; hasUntaggedGateway: boolean; generation: number };
type SharedCatalogEntry = CatalogScopeMetadata & { bytes: number; catalog: WeakRef<AssignedCatalog>; holders: number };
type RetainedCatalogEntry = CatalogScopeMetadata & { bytes: number; catalog: AssignedCatalog; expiresAt: number; timer: ReturnType<typeof setTimeout> };
type PendingCatalogEntry = { meta: CatalogScopeMetadata; promise: Promise<AssignedCatalog> };
type DigestCatalogIndexEntry = CatalogScopeMetadata & {
  catalogKey: string;
  identity: string;
  reviewPublicationTools: ReadonlySet<string>;
  expiresAt: number;
};
type LoggedCatalogWarningEntry = { loggedAt: number; companyId?: string; gatewayPublicId: string; agentIds: Set<string>; hasUntaggedAgent: boolean };
export type AssignedMcpToolsCacheInvalidationScope = { companyId?: string; agentId?: string; gatewayPublicId?: string };

export const ASSIGNED_CATALOG_CACHE_ENTRIES = 512;
export const ASSIGNED_CATALOG_CACHE_BYTES = 256 * 1024 * 1024;
export const ASSIGNED_CATALOG_RETAIN_ENTRIES = 64;
export const ASSIGNED_CATALOG_RETAIN_BYTES = 32 * 1024 * 1024;
export const ASSIGNED_CATALOG_RETAIN_TTL_MS = 60_000;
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
let sharedCatalogBytes = 0;
let retainedCatalogBytes = 0;
const collectedSessions = new FinalizationRegistry<() => void>(release => release());
const collectedCatalogs = new FinalizationRegistry<{ key: string; catalog: WeakRef<AssignedCatalog> }>(({ key, catalog }) => {
  if (sharedCatalogs.get(key)?.catalog === catalog) forgetSharedCatalog(key);
});

function currentAssignedCatalogGeneration(companyId: string): number {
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
  entry: { companyId?: string; agentIds: Set<string>; hasUntaggedAgent: boolean; gatewayPublicIds?: Set<string>; hasUntaggedGateway?: boolean; gatewayPublicId?: string },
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

function applyLocalAssignedMcpToolsInvalidation(scope?: AssignedMcpToolsCacheInvalidationScope): void {
  bumpAssignedCatalogGeneration(scope?.companyId);
  for (const [key, entry] of retainedCatalogs) if (matchesCatalogInvalidationScope(entry, scope)) forgetRetainedCatalog(key);
  for (const [key, entry] of sharedCatalogs) if (matchesCatalogInvalidationScope(entry, scope)) forgetSharedCatalog(key);
  for (const [key, entry] of pendingCatalogs) if (matchesCatalogInvalidationScope(entry.meta, scope)) pendingCatalogs.delete(key);
  for (const [key, entry] of assignedCatalogByDigest) if (matchesCatalogInvalidationScope(entry, scope)) assignedCatalogByDigest.delete(key);
  for (const [key, entry] of loggedCatalogWarnings) if (matchesCatalogInvalidationScope(entry, scope)) loggedCatalogWarnings.delete(key);
}

export function invalidateAssignedMcpToolsCache(scope?: AssignedMcpToolsCacheInvalidationScope): void {
  applyLocalAssignedMcpToolsInvalidation(scope);
  publishCacheInvalidation(
    { scope: "assigned_mcp_tools", ...scope },
    { skipLocalSubscribers: true },
  );
}

cacheInvalidationBus.subscribe(
  "assigned_mcp_tools",
  (event) => applyLocalAssignedMcpToolsInvalidation({ companyId: event.companyId, agentId: event.agentId, gatewayPublicId: event.gatewayPublicId }),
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
  retainedCatalogs.set(key, { bytes: catalog.bytes, catalog, expiresAt: now + ASSIGNED_CATALOG_RETAIN_TTL_MS, timer, ...cloneScopeMetadata(meta) });
  retainedCatalogBytes += catalog.bytes;
  for (const oldest of retainedCatalogs.keys()) {
    if (retainedCatalogs.size <= ASSIGNED_CATALOG_RETAIN_ENTRIES && retainedCatalogBytes <= ASSIGNED_CATALOG_RETAIN_BYTES) break;
    forgetRetainedCatalog(oldest);
  }
}

function shouldLogCatalogWarning(gatewayPublicId: string, catalogKey: string, companyId?: string, agentId?: string): boolean {
  const now = Date.now();
  const warningKey = JSON.stringify([gatewayPublicId, catalogKey]);
  const previous = loggedCatalogWarnings.get(warningKey);
  if (previous !== undefined && now >= previous.loggedAt && now - previous.loggedAt < ASSIGNED_CATALOG_WARNING_DEDUP_MS) {
    if (!agentId) { previous.agentIds.clear(); previous.hasUntaggedAgent = true; }
    else if (!previous.hasUntaggedAgent && addBoundedScopeId(previous.agentIds, agentId)) previous.hasUntaggedAgent = true;
    loggedCatalogWarnings.delete(warningKey);
    loggedCatalogWarnings.set(warningKey, previous);
    return false;
  }
  loggedCatalogWarnings.delete(warningKey);
  loggedCatalogWarnings.set(warningKey, { loggedAt: now, ...(companyId ? { companyId } : {}), gatewayPublicId, agentIds: agentId ? new Set([agentId]) : new Set(), hasUntaggedAgent: !agentId });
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

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const DEFAULT_EMPTY_SCHEMA: Record<string, unknown> = deepFreeze({ type: "object", properties: {} });
const DEFAULT_EMPTY_SCHEMA_JSON = JSON.stringify(DEFAULT_EMPTY_SCHEMA);
const DEFAULT_EMPTY_SCHEMA_BYTES = Buffer.byteLength(DEFAULT_EMPTY_SCHEMA_JSON, "utf8");
const DEFAULT_EMPTY_SCHEMA_DIGEST = sha256(DEFAULT_EMPTY_SCHEMA_JSON);

function runnerToolCode(code: string | undefined): string {
  if (!code) return "assigned_tool_error";
  return /[_.-]/.test(code) ? code : `tool_${code}`;
}

export const PAPERCLIP_REFUSAL_MAX_CHARACTERS = 2000;
const STABLE_GATEWAY_REASON_CODE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,95}$/;

export function toolReportedError(details: { toolCode?: string; retryable?: boolean; paperclipRefusal?: string }): ToolGatewayHttpError {
  const reason = details.paperclipRefusal?.slice(0, PAPERCLIP_REFUSAL_MAX_CHARACTERS) || "The connected tool reported an error.";
  return new ToolGatewayHttpError(details.retryable ? 429 : 422, `${runnerToolCode(details.toolCode)}: ${reason}`,
    "tool_error", details.retryable ? { retryable: true } : undefined);
}

/**
 * Ensures 4xx Paperclip gateway refusals carry a stable code prefix on the
 * error message so runner sidecars (such as ACPX, which require a separator
 * in accepted error codes) surface the refusal code instead of collapsing it
 * to a generic failure. Leaves 5xx errors and already-formatted tool_error
 * responses unchanged, and preserves the original error stack.
 */
export function formatAssignedToolGatewayError(error: unknown): unknown {
  if (
    !(error instanceof ToolGatewayHttpError) ||
    error.status < 400 ||
    error.status >= 500 ||
    error.reasonCode === "tool_error" ||
    !STABLE_GATEWAY_REASON_CODE.test(error.reasonCode)
  ) {
    return error;
  }
  const code = /[_.-]/.test(error.reasonCode) ? error.reasonCode : `gateway_${error.reasonCode}`;
  if (error.message === code || error.message.startsWith(`${code}:`)) {
    return error;
  }
  const formatted = new ToolGatewayHttpError(
    error.status,
    `${code}: ${error.message}`,
    error.reasonCode,
    error.details,
  );
  if (error.stack) formatted.stack = error.stack;
  return formatted;
}

async function buildAssignedCatalog(identity: string, listing: readonly AssignedListingEntry[]): Promise<AssignedCatalog> {
  return measureRunPhase("assigned_mcp.admit_schemas", async () => {
    const tools = new Map<string, AssignedCatalogTool>();
    const definitions: Readonly<ToolDefinition>[] = [];
    const readDefinitions: Readonly<ToolDefinition>[] = [];
    const unavailable: Array<{ tool: string; reason: string }> = [];
    const unchecked: string[] = [];
    const overlongStandard: string[] = [];
    const overlongRead: string[] = [];
    let listingSchemaBytes = 0;
    let bytes = identity.length;
    let sliceStart = performance.now();
    for (const entry of listing) {
      const compilable = entry.bytes <= TOOL_INPUT_SCHEMA_MAX_BYTES
        && (listingSchemaBytes += entry.bytes) <= ASSIGNED_SCHEMA_LISTING_BUDGET_BYTES;
      let schema: Readonly<Record<string, unknown>>;
      if (compilable) {
        const { admission, cacheHit } = admitAssignedToolSchemaSync(entry.digest, entry.raw, entry.bytes);
        if (!cacheHit && performance.now() - sliceStart >= ASSIGNED_SCHEMA_YIELD_INTERVAL_MS) {
          await new Promise<void>(resolve => setImmediate(resolve));
          sliceStart = performance.now();
        }
        if (!admission.ok) {
          unavailable.push({ tool: entry.tool.name, reason: admission.reason });
          continue;
        }
        schema = admission.schema;
      } else {
        const { schema: frozenRaw, cacheHit } = freezeRawAssignedSchemaSync(entry.digest, entry.raw, entry.bytes, entry.serialized);
        if (!cacheHit && performance.now() - sliceStart >= ASSIGNED_SCHEMA_YIELD_INTERVAL_MS) {
          await new Promise<void>(resolve => setImmediate(resolve));
          sliceStart = performance.now();
        }
        schema = frozenRaw;
        unchecked.push(entry.tool.name);
      }
      const frozenTool = Object.freeze(entry.tool);
      const description = `${frozenTool.displayName}: ${frozenTool.description}`;
      const definition = Object.freeze({
        name: entry.name, description, inputSchema: schema,
      });
      bytes += entry.bytes + description.length;
      if (Buffer.byteLength(description, "utf8") > RUNNER_TOOL_DESCRIPTION_MAX_BYTES) {
        overlongStandard.push(frozenTool.name);
        if (frozenTool.risk === "read") overlongRead.push(frozenTool.name);
      }
      definitions.push(definition);
      if (frozenTool.risk === "read") readDefinitions.push(definition);
      tools.set(entry.name, Object.freeze({ tool: frozenTool, schema: definition.inputSchema, definition }));
    }
    return Object.freeze({
      identity, bytes, tools,
      definitions: Object.freeze(definitions),
      readDefinitions: Object.freeze(readDefinitions),
      unavailable: deepFreeze(unavailable),
      unchecked: Object.freeze(unchecked),
      overlongStandard: Object.freeze(overlongStandard),
      overlongRead: Object.freeze(overlongRead),
    });
  });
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

async function resolveAssignedCatalog(
  scope: { companyId?: string; agentId?: string; gatewayPublicId: string; startGeneration: number },
  listing: readonly AssignedListingEntry[],
) {
  const { companyId, agentId, gatewayPublicId, startGeneration } = scope;
  const identity = JSON.stringify([companyId ?? null, listing.map(entry =>
    [entry.name, entry.tool.name, entry.tool.displayName, entry.tool.description, entry.tool.risk, entry.digest])]);
  const uncached = (catalog: AssignedCatalog, key?: string) => ({
    catalog,
    key,
    release: (_retain: AssignedCatalog) => {},
    drop: () => {},
  });
  if (!companyId) {
    return uncached(await buildAssignedCatalog(identity, listing));
  }
  const key = sha256(identity);
  const isFenced = () => currentAssignedCatalogGeneration(companyId) !== startGeneration;
  if (isFenced()) {
    return uncached(await buildAssignedCatalog(identity, listing), key);
  }

  const meta: CatalogScopeMetadata = {
    companyId,
    agentIds: agentId ? new Set([agentId]) : new Set(),
    hasUntaggedAgent: !agentId,
    gatewayPublicIds: new Set([gatewayPublicId]),
    hasUntaggedGateway: false,
    generation: startGeneration,
  };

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
  const pending = catalog ? undefined : pendingCatalogs.get(key);
  if (pending && pending.meta.generation === startGeneration) {
    recordCatalogScopeTarget(pending.meta, agentId, gatewayPublicId);
    const joined = await pending.promise;
    catalog = joined.identity === identity ? joined : undefined;
    if (catalog && isFenced()) {
      return uncached(catalog, key);
    }
  }
  if (!catalog) {
    const building = buildAssignedCatalog(identity, listing);
    const pendingEntry: PendingCatalogEntry = { meta, promise: building };
    pendingCatalogs.set(key, pendingEntry);
    try {
      catalog = await building;
    } finally {
      if (pendingCatalogs.get(key) === pendingEntry) pendingCatalogs.delete(key);
    }
  }
  if (isFenced()) {
    return uncached(catalog, key);
  }
  if (sharedAssignedCatalog(key, identity) !== catalog) shareAssignedCatalog(key, catalog, meta);
  const holder = sharedCatalogs.get(key);
  if (!holder || holder.catalog.deref() !== catalog) {
    return uncached(catalog, key);
  }
  recordCatalogScopeTarget(holder, agentId, gatewayPublicId);
  holder.holders += 1;
  return { catalog, key, ...createSessionRelease(key, holder) };
}

function digestCatalogKey(companyId: string, gatewayPublicId: string, expectedAssignmentDigest: string): string {
  return JSON.stringify([companyId, gatewayPublicId, expectedAssignmentDigest]);
}

function recordDigestCatalogIndex(input: {
  companyId: string;
  agentId?: string;
  gatewayPublicId: string;
  expectedAssignmentDigest: string;
  catalogKey: string;
  identity: string;
  reviewPublicationTools: ReadonlySet<string>;
  generation: number;
}): void {
  const key = digestCatalogKey(input.companyId, input.gatewayPublicId, input.expectedAssignmentDigest);
  assignedCatalogByDigest.delete(key);
  assignedCatalogByDigest.set(key, {
    companyId: input.companyId,
    agentIds: input.agentId ? new Set([input.agentId]) : new Set(),
    hasUntaggedAgent: !input.agentId,
    gatewayPublicIds: new Set([input.gatewayPublicId]),
    hasUntaggedGateway: false,
    generation: input.generation,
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

async function tryAcquireCachedCatalogByDigest(input: {
  gateway: ToolGatewayService;
  gatewayPublicId: string;
  bearerToken: string;
  companyId?: string;
  agentId?: string;
  expectedAssignmentDigest?: string;
  refreshTools?: boolean;
  startGeneration: number;
}): Promise<
  | {
      hit: true;
      catalog: AssignedCatalog;
      key: string;
      release: (retain: AssignedCatalog) => void;
      drop: () => void;
      reviewPublicationTools: ReadonlySet<string>;
    }
  | { hit: false; missReason: string }
> {
  if (!input.companyId) return { hit: false, missReason: "no_company_id" };
  const expectedDigest = input.expectedAssignmentDigest?.trim();
  if (!expectedDigest) return { hit: false, missReason: "no_assignment_digest" };
  if (input.refreshTools) return { hit: false, missReason: "refresh_tools" };
  if (typeof input.gateway.validateNamedGatewayToken !== "function") {
    return { hit: false, missReason: "no_token_validator" };
  }
  const digestKey = digestCatalogKey(input.companyId, input.gatewayPublicId, expectedDigest);
  const digestEntry = assignedCatalogByDigest.get(digestKey);
  if (!digestEntry) return { hit: false, missReason: "no_digest_entry" };
  const now = Date.now();
  if (digestEntry.expiresAt <= now) {
    assignedCatalogByDigest.delete(digestKey);
    return { hit: false, missReason: "digest_entry_expired" };
  }
  if (digestEntry.generation !== input.startGeneration) {
    assignedCatalogByDigest.delete(digestKey);
    return { hit: false, missReason: "generation_mismatch" };
  }
  const hasLiveCatalog =
    sharedAssignedCatalog(digestEntry.catalogKey, digestEntry.identity) !== undefined ||
    retainedCatalogs.get(digestEntry.catalogKey)?.catalog.identity === digestEntry.identity;
  if (!hasLiveCatalog) {
    assignedCatalogByDigest.delete(digestKey);
    return { hit: false, missReason: "catalog_evicted" };
  }

  // Validate the new run's bearer token & assignment digest in DB before reusing
  // the compiled catalog. Auth failures (401/403) propagate fail-closed.
  const valid = await input.gateway.validateNamedGatewayToken({
    gatewayPublicId: input.gatewayPublicId,
    bearerToken: input.bearerToken,
    expectedAssignmentDigest: expectedDigest,
  });
  if (!valid) {
    assignedCatalogByDigest.delete(digestKey);
    return { hit: false, missReason: "token_digest_mismatch" };
  }
  if (currentAssignedCatalogGeneration(input.companyId) !== input.startGeneration) {
    assignedCatalogByDigest.delete(digestKey);
    return { hit: false, missReason: "generation_fenced" };
  }

  const meta: CatalogScopeMetadata = {
    companyId: input.companyId,
    agentIds: input.agentId ? new Set([input.agentId]) : new Set(),
    hasUntaggedAgent: !input.agentId,
    gatewayPublicIds: new Set([input.gatewayPublicId]),
    hasUntaggedGateway: false,
    generation: input.startGeneration,
  };
  let catalog = sharedAssignedCatalog(digestEntry.catalogKey, digestEntry.identity);
  if (!catalog) {
    const retained = takeRetainedCatalog(digestEntry.catalogKey, digestEntry.identity);
    if (retained) {
      catalog = retained.catalog;
      meta.hasUntaggedAgent = mergeScopeIds(meta.agentIds, retained.agentIds, meta.hasUntaggedAgent, retained.hasUntaggedAgent);
      meta.hasUntaggedGateway = mergeScopeIds(meta.gatewayPublicIds, retained.gatewayPublicIds, meta.hasUntaggedGateway, retained.hasUntaggedGateway);
      shareAssignedCatalog(digestEntry.catalogKey, catalog, meta);
    }
  }
  if (!catalog) {
    assignedCatalogByDigest.delete(digestKey);
    return { hit: false, missReason: "catalog_evicted_after_validate" };
  }
  const holder = sharedCatalogs.get(digestEntry.catalogKey);
  if (!holder || holder.catalog.deref() !== catalog) {
    assignedCatalogByDigest.delete(digestKey);
    return { hit: false, missReason: "catalog_holder_missing" };
  }
  recordCatalogScopeTarget(holder, input.agentId, input.gatewayPublicId);
  holder.holders += 1;
  digestEntry.expiresAt = Date.now() + ASSIGNED_CATALOG_RETAIN_TTL_MS;
  assignedCatalogByDigest.delete(digestKey);
  assignedCatalogByDigest.set(digestKey, digestEntry);
  return {
    hit: true,
    catalog,
    key: digestEntry.catalogKey,
    ...createSessionRelease(digestEntry.catalogKey, holder),
    reviewPublicationTools: digestEntry.reviewPublicationTools,
  };
}

async function loadAssignedCatalog(input: {
  gateway: ToolGatewayService;
  gatewayPublicId: string;
  bearerToken: string;
  companyId?: string;
  agentId?: string;
  expectedAssignmentDigest?: string;
  refreshTools?: boolean;
}) {
  const startGeneration = input.companyId ? currentAssignedCatalogGeneration(input.companyId) : 0;
  const cached = await tryAcquireCachedCatalogByDigest({ ...input, startGeneration });
  if (cached.hit) {
    return {
      catalog: cached.catalog,
      key: cached.key,
      release: cached.release,
      drop: cached.drop,
      reviewPublicationTools: cached.reviewPublicationTools,
      cacheMeta: { cacheHit: true as const },
    };
  }
  const listed = await measureRunPhase("assigned_mcp.list_tools", () => input.gateway.listToolsForNamedGateway({
    gatewayPublicId: input.gatewayPublicId,
    bearerToken: input.bearerToken,
  }));
  const { listing, reviewPublicationTools } = await measureRunPhase("assigned_mcp.prepare_listing", async () => {
    const entries: AssignedListingEntry[] = [];
    const listedNames = new Map<string, string>();
    const reviewTools = new Set<string>();
    let sliceStart = performance.now();
    for (const descriptor of deduplicateToolDescriptors(listed)) {
      const name = assignedToolName(descriptor.name);
      const previous = listedNames.get(name);
      if (previous !== undefined) {
        throw new ToolGatewayHttpError(409,
          `Assigned MCP tool name collision for ${JSON.stringify([previous, descriptor.name])}.`,
          "assigned_mcp_tool_name_collision");
      }
      listedNames.set(name, descriptor.name);
      if (descriptor.providerType === "paperclip_github_chat" && descriptor.upstreamToolName === "submit_review") {
        reviewTools.add(descriptor.name);
      }
      const hasParametersSchema = descriptor.parametersSchema != null;
      const raw = (hasParametersSchema ? descriptor.parametersSchema : DEFAULT_EMPTY_SCHEMA) as Record<string, unknown>;
      let bytes: number;
      let digest: string;
      let serialized: string | undefined;
      if (!hasParametersSchema) {
        bytes = DEFAULT_EMPTY_SCHEMA_BYTES;
        digest = DEFAULT_EMPTY_SCHEMA_DIGEST;
        serialized = DEFAULT_EMPTY_SCHEMA_JSON;
      } else {
        serialized = JSON.stringify(raw);
        bytes = Buffer.byteLength(serialized, "utf8");
        digest = sha256(serialized);
      }
      entries.push({
        name, raw, bytes, digest, serialized,
        tool: { name: descriptor.name, displayName: `${descriptor.displayName}`, description: `${descriptor.description}`, risk: descriptor.risk },
      });
      if (performance.now() - sliceStart >= ASSIGNED_SCHEMA_YIELD_INTERVAL_MS) {
        await new Promise<void>(resolve => setImmediate(resolve));
        sliceStart = performance.now();
      }
    }
    return { listing: entries, reviewPublicationTools: reviewTools };
  });
  const resolved = await measureRunPhase("assigned_mcp.resolve_catalog", () =>
    resolveAssignedCatalog(
      {
        companyId: input.companyId,
        agentId: input.agentId,
        gatewayPublicId: input.gatewayPublicId,
        startGeneration,
      },
      listing,
    ),
  );
  const expectedDigest = input.expectedAssignmentDigest?.trim();
  if (
    input.companyId &&
    expectedDigest &&
    resolved.key &&
    currentAssignedCatalogGeneration(input.companyId) === startGeneration
  ) {
    recordDigestCatalogIndex({
      companyId: input.companyId,
      agentId: input.agentId,
      gatewayPublicId: input.gatewayPublicId,
      expectedAssignmentDigest: expectedDigest,
      catalogKey: resolved.key,
      identity: resolved.catalog.identity,
      reviewPublicationTools,
      generation: startGeneration,
    });
  }
  return { ...resolved, reviewPublicationTools, cacheMeta: { cacheHit: false as const, missReason: cached.missReason } };
}

export interface AssignedMcpTools {
  readonly cacheMeta?: { readonly cacheHit: boolean; readonly missReason?: string };
  definitions(fits?: (definitions: ToolDefinition[]) => boolean): ToolDefinition[];
  has(name: string): boolean;
  execute(call: { tool: string; arguments: unknown }, currentWorkMode?: WorkMode): Promise<unknown>;
  rebindForRun?(next: {
    gatewayPublicId: string;
    bearerToken: string;
    expectedAssignmentDigest: string;
  }): Promise<AssignedMcpTools | null>;
  close(): void;
}

/** Server-owned MCP bindings projected into the runner's existing tool channel. */
export async function createAssignedMcpTools(input: {
  gateway: ToolGatewayService;
  gatewayPublicId: string;
  bearerToken: string;
  companyId?: string;
  agentId?: string;
  expectedAssignmentDigest?: string;
  refreshTools?: boolean;
  workMode?: WorkMode;
  /** Bound provider grammar complexity independently of protocol byte capacity. */
  delivery?: "on_demand";
}) {
  const { catalog, key: catalogKey, release, drop, reviewPublicationTools, cacheMeta } = await loadAssignedCatalog(input);
  const { tools, unavailable, unchecked } = catalog;
  if (
    (unavailable.length > 0 || unchecked.length > 0) &&
    shouldLogCatalogWarning(input.gatewayPublicId, catalogKey ?? sha256(catalog.identity), input.companyId, input.agentId)
  ) {
    if (unavailable.length > 0) {
      logger.warn({ gatewayPublicId: input.gatewayPublicId, unavailable },
        "assigned MCP tools whose input schema the Runner cannot validate are not offered");
    }
    if (unchecked.length > 0) {
      logger.warn({ gatewayPublicId: input.gatewayPublicId, unchecked },
        "assigned MCP tools whose input schema is over the compile budget are offered only through assigned-tool search");
    }
  }
  const permits = (tool: Pick<ToolGatewayDescriptor, "risk">, mode: WorkMode = input.workMode ?? "standard") => mode === "standard" || tool.risk === "read";
  const overlong = (input.workMode ?? "standard") === "standard" ? catalog.overlongStandard : catalog.overlongRead;
  if (overlong.length > 0) {
    logger.warn({ gatewayPublicId: input.gatewayPublicId, overlong },
      "assigned MCP tools whose description is over the Runner limit are offered only through assigned-tool search");
  }
  // OpenCode's HTTP bridge returns at most 64K JSON characters. Leave room
  // for the envelope and for JSON escaping when returning a schema chunk.
  // Other harnesses retain the larger PRP page and chunk budgets.
  const searchPageBytes = input.delivery === "on_demand" ? 32 * 1024 : SEARCH_PAGE_BYTES;
  const schemaChunkCharacters = input.delivery === "on_demand" ? 16 * 1024 : SCHEMA_CHUNK_CHARACTERS;

  function resolveAssignedName(reference: string, argument: "name" | "schemaTool"): string | undefined {
    const trimmed = reference.trim();
    if (tools.has(trimmed)) return trimmed;
    const matches = [...tools].filter(([, { tool }]) => tool.name === trimmed || tool.displayName === trimmed);
    if (matches.length > 1) {
      throw new Error(`assigned_mcp_tool_unknown: ${argument} matches more than one assigned tool. Use the exact ${argument === "name" ? "name" : "inputSchemaRef"} returned by paperclip_search_assigned_tools.`);
    }
    return matches[0]?.[0];
  }

  function buildBoundAssignedTools(bound: { gatewayPublicId: string; bearerToken: string; ownsCatalog: boolean }): AssignedMcpTools {
    // Intersect fresh grants with this session's pinned catalog. Revocations
    // take effect immediately; newly assigned tools require a new session.
    async function authorizedTools(currentWorkMode?: WorkMode, candidateToolNames?: readonly string[]) {
      const current = new Map(deduplicateToolDescriptors(await input.gateway.listToolsForNamedGateway({
        gatewayPublicId: bound.gatewayPublicId, bearerToken: bound.bearerToken, candidateToolNames,
      })).map(tool => [tool.name, tool]));
      return [...tools].filter(([, { tool }]) => {
        const fresh = current.get(tool.name);
        return fresh && permits(tool) && permits(tool, currentWorkMode) &&
          permits(fresh) && permits(fresh, currentWorkMode);
      });
    }

    async function search(argumentsValue: unknown, currentWorkMode?: WorkMode) {
      const args = object(argumentsValue);
      const offset = args.offset ?? 0;
      const limit = args.limit ?? 5;
      const schemaOffset = args.schemaOffset ?? 0;
      const hasSchemaTool = typeof args.schemaTool === "string" && args.schemaTool.trim().length > 0;
      if (typeof args.query !== "string" || args.query.length > 200 ||
        typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
        typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 20 ||
        (args.schemaTool !== undefined && typeof args.schemaTool !== "string") ||
        typeof schemaOffset !== "number" || !Number.isSafeInteger(schemaOffset) || schemaOffset < 0) {
        throw new Error("assigned_mcp_tool_invalid_arguments");
      }
      if (schemaOffset > 0 && !hasSchemaTool) {
        throw new Error("assigned_mcp_tool_invalid_arguments: A positive schemaOffset requires an exact inputSchemaRef in schemaTool. Omit schemaTool and schemaOffset to search assigned tools.");
      }
      const terms = args.query.toLowerCase().trim().split(/\s+/).filter(Boolean);
      if (hasSchemaTool) {
        const authorized = await authorizedTools(currentWorkMode);
        const reference = resolveAssignedName(args.schemaTool as string, "schemaTool");
        const selected = authorized.find(([name]) => name === reference);
        if (!selected) {
          throw new Error(`assigned_mcp_tool_unknown: schemaTool must match an authorized inputSchemaRef.${closestNames(args.schemaTool as string, authorized.map(([name]) => name))} Omit schemaTool to search assigned tools, then use an exact inputSchemaRef from the results.`);
        }
        const schema = JSON.stringify(selected[1].schema);
        const end = schemaOffset + schemaChunkCharacters;
        return {
          name: selected[0], schemaJson: schema.slice(schemaOffset, end),
          nextSchemaOffset: end < schema.length ? end : null,
        };
      }
      // Keep offsets anchored to the pinned catalog while fresh grants only
      // decide which entries are returned from that stable sequence.
      const matches = [...tools].filter(([, { tool }]) => permits(tool)).filter(([name, { tool }]) =>
        terms.every(term => `${name} ${tool.displayName} ${tool.description}`.toLowerCase().includes(term)))
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      const candidates = matches.slice(offset).map(([, { tool }]) => tool.name);
      const authorized = await authorizedTools(currentWorkMode, candidates);
      const authorizedNames = new Set(authorized.map(([name]) => name));
      const page: ToolDefinition[] = [];
      let nextOffset = offset;
      while (nextOffset < matches.length && page.length < limit) {
        const [name, entry] = matches[nextOffset]!;
        if (!authorizedNames.has(name)) {
          nextOffset += 1;
          continue;
        }
        let next: ToolDefinition = structuredClone(entry.definition);
        if (Buffer.byteLength(JSON.stringify([next]), "utf8") > searchPageBytes) {
          // One large schema must not block browsing the tools after it. Expose
          // a reference whose schema can be fetched in bounded, reauthorized
          // chunks, without weakening the gateway's argument validation.
          next = { name, description: String(next.description).slice(0, 2000), inputSchemaRef: name };
        }
        if (Buffer.byteLength(JSON.stringify([...page, next]), "utf8") > searchPageBytes) {
          break;
        }
        page.push(next);
        nextOffset += 1;
      }
      return { tools: page, nextOffset: nextOffset < matches.length ? nextOffset : null };
    }

    const boundAssigned: AssignedMcpTools = {
      cacheMeta: bound.ownsCatalog ? cacheMeta : { cacheHit: true },
      definitions(fits?: (definitions: ToolDefinition[]) => boolean): ToolDefinition[] {
        const direct = [...((input.workMode ?? "standard") === "standard" ? catalog.definitions : catalog.readDefinitions)] as ToolDefinition[];
        if (input.delivery !== "on_demand" && unchecked.length === 0 && overlong.length === 0 && (!fits || fits(direct))) return direct;
        const compact = structuredClone(ON_DEMAND_TOOLS);
        if (fits && !fits(compact)) throw new Error("assigned_mcp_tool_catalog_capacity_exceeded");
        return compact;
      },
      has(name: string): boolean {
        return tools.has(name) || name === SEARCH_TOOL || name === CALL_TOOL;
      },
      async execute(call: { tool: string; arguments: unknown }, currentWorkMode?: WorkMode): Promise<unknown> {
        if (call.tool === SEARCH_TOOL) return search(call.arguments, currentWorkMode);
        let name = call.tool;
        let parameters = call.arguments;
        if (name === CALL_TOOL) {
          const args = object(parameters);
          if (typeof args.name !== "string") throw new Error("assigned_mcp_tool_invalid_arguments");
          parameters = object(args.arguments);
          const resolved = resolveAssignedName(args.name, "name");
          if (!resolved) {
            const authorized = await authorizedTools(currentWorkMode).then(entries => entries.map(([candidate]) => candidate), () => []);
            throw new Error(`assigned_mcp_tool_unknown: name must be an exact name returned by paperclip_search_assigned_tools.${closestNames(args.name, authorized)} Search assigned tools again and use the returned name.`);
          }
          name = resolved;
        }
        const descriptor = tools.get(name)?.tool;
        if (!descriptor) throw new Error("assigned_mcp_tool_unknown");
        if (!permits(descriptor) || !permits(descriptor, currentWorkMode)) throw new Error("paperclip_runner_tool_mode_denied");
        // Reauthorize through the existing gateway on every call. Discovery is
        // not a grant: revocation, policy, approval, and audit remain server-owned.
        let result: Awaited<ReturnType<ToolGatewayService["executeTool"]>>;
        try {
          result = await input.gateway.executeTool({
            gatewayPublicId: bound.gatewayPublicId,
            sessionToken: bound.bearerToken,
            tool: descriptor.name,
            parameters,
          });
        } catch (error) {
          if (error instanceof ToolGatewayHttpError && error.reasonCode === "tool_error") {
            throw toolReportedError({
              toolCode: typeof error.details.toolCode === "string" ? error.details.toolCode : undefined,
              retryable: error.details.retryable === true,
              paperclipRefusal: typeof error.details.paperclipRefusal === "string" ? error.details.paperclipRefusal : undefined,
            });
          }
          throw error;
        }
        if (result.status !== "completed" && result.status !== "replayed") {
          throw new Error("assigned_mcp_tool_execution_incomplete");
        }
        // The gateway normally throws provider errors. Keep a malformed or older
        // provider response from being reported as successful through PRP.
        if (result.result && typeof result.result === "object" && "isError" in result.result && result.result.isError === true) {
          throw toolReportedError(toolResultErrorDetails(result.result as Record<string, unknown>));
        }
        if (input.delivery === "on_demand" && result.result && typeof result.result === "object" && !Array.isArray(result.result)) {
          const response = result.result as Record<string, unknown>;
          const data = response.data as { status?: unknown; receipt?: unknown } | undefined;
          if (reviewPublicationTools.has(descriptor.name) && data?.status === "processed" && data.receipt) {
            return { ...response, paperclipRetainToolReceipt: true };
          }
          if (Object.hasOwn(response, "paperclipRetainToolReceipt")) {
            const { paperclipRetainToolReceipt: _reserved, ...unmarked } = response;
            return unmarked;
          }
        }
        return result.result;
      },
      async rebindForRun(next: {
        gatewayPublicId: string;
        bearerToken: string;
        expectedAssignmentDigest: string;
      }): Promise<AssignedMcpTools | null> {
        if (typeof input.gateway.validateNamedGatewayToken !== "function") return null;
        if (!next.expectedAssignmentDigest?.trim()) return null;
        const valid = await input.gateway.validateNamedGatewayToken({
          gatewayPublicId: next.gatewayPublicId,
          bearerToken: next.bearerToken,
          expectedAssignmentDigest: next.expectedAssignmentDigest,
        });
        if (!valid) return null;
        return buildBoundAssignedTools({
          gatewayPublicId: next.gatewayPublicId,
          bearerToken: next.bearerToken,
          ownsCatalog: false,
        });
      },
      close(): void {
        if (!bound.ownsCatalog) return;
        collectedSessions.unregister(boundAssigned);
        release(catalog);
      },
    };
    return boundAssigned;
  }

  const assigned = buildBoundAssignedTools({
    gatewayPublicId: input.gatewayPublicId,
    bearerToken: input.bearerToken,
    ownsCatalog: true,
  });
  collectedSessions.register(assigned, drop, assigned);
  return assigned;
}
