import { AsyncLocalStorage } from "node:async_hooks";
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
import { installDrizzleTableSettlementHooks } from "../cache-invalidation-bus.js";
import {
  isIgnoringAssignedMcpBackgroundRefreshInvalidation,
  isIgnoringAssignedMcpNewUnboundProfileInsert,
} from "../assigned-mcp-invalidation-guard.js";
import { measureRunPhase } from "../execution-preparation-timing.js";
import { redactSensitiveText } from "../../redaction.js";
import { deduplicateToolDescriptors, ToolGatewayHttpError, toolResultErrorDetails, toolResultErrorMessage, type ToolGatewayDescriptor, type ToolGatewayService } from "../tool-gateway.js";
import {
  acquireDigestCatalogEntry,
  acquireOrBuildAssignedCatalog,
  ASSIGNED_CATALOG_CACHE_BYTES,
  ASSIGNED_CATALOG_CACHE_ENTRIES,
  ASSIGNED_CATALOG_MAX_SCOPE_IDS,
  ASSIGNED_CATALOG_RETAIN_BYTES,
  ASSIGNED_CATALOG_RETAIN_ENTRIES,
  ASSIGNED_CATALOG_RETAIN_TTL_MS,
  ASSIGNED_CATALOG_WARNING_CACHE_ENTRIES,
  ASSIGNED_CATALOG_WARNING_DEDUP_MS,
  assignedCatalogCacheStats,
  assignedRetainedCatalogCacheStats,
  collectedSessions,
  countDigestCatalogEntriesForCompany,
  currentAssignedCatalogGeneration,
  evictDigestCatalogKey,
  getAssignedCatalogLastInvalidation,
  invalidateAssignedMcpToolsCache,
  lookupDigestCatalogCandidate,
  recordDigestCatalogIndex,
  shouldLogCatalogWarning,
  type AssignedCatalog,
  type AssignedCatalogTool,
  type AssignedMcpToolsCacheInvalidationScope,
  type AssignedTool,
  type ToolDefinition,
} from "./assigned-mcp-catalog-cache.js";

type WorkMode = "standard" | "planning" | "ask" | "skill_test";

export const SEARCH_TOOL = "paperclip_search_assigned_tools";
export const RUNNER_TOOL_DESCRIPTION_MAX_BYTES = 16 * 1024;
export const CALL_TOOL = "paperclip_call_assigned_tool";
// A single valid runner schema can be 512 KiB. Leave room for its description
// while keeping the complete result below the 768 KiB provider-result bound.
const SEARCH_PAGE_BYTES = 640 * 1024;
/** Minimum number of matches reauthorized per search window. */
const SEARCH_AUTHORIZATION_WINDOW = 20;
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
// Connection health telemetry writes (when healthStatus itself does not change)
// never alter tool definitions, grant authorization status, or policies.
// `healthStatus` is intentionally excluded here because `connectedMcpConnectionFilter`
// excludes unhealthy shared connections; transitions into/out of `"ok"` must invalidate.
const TOOL_CONNECTION_HEALTH_ONLY_COLUMNS = new Set([
  "healthMessage",
  "healthCheckedAt",
  "lastHealthAt",
  "lastCatalogRefreshAt",
  "lastError",
  "lastUsedAt",
  "updatedAt",
]);
// Background OAuth refresh leases and active-grant token rotations only touch
// credential/metadata columns while leaving tool assignments and policies intact.
const TOOL_CONNECTION_BACKGROUND_REFRESH_COLUMNS = new Set([
  "config",
  "transportConfig",
  "credentialRefs",
  "credentialSecretRefs",
  "updatedAt",
]);
const CONNECTION_GRANT_BACKGROUND_REFRESH_COLUMNS = new Set([
  "providerTenant",
  "credentialSecretRefs",
  "externalCredential",
  "status",
  "revokedAt",
  "updatedAt",
]);
// Heartbeat-run cleanup revokes the finished run's ephemeral token in `finally`.
// Scoped via AsyncLocalStorage so only `revokeHeartbeatRunGatewayTokens` skips
// catalog invalidation (and cross-peer broadcasts), while admin/explicit token
// revocations still invalidate and broadcast. Both `validateNamedGatewayToken`
// and `executeTool` recheck `tool_mcp_gateway_tokens` live in Postgres regardless.
const HEARTBEAT_RUN_TOKEN_REVOCATION_COLUMNS = new Set(["lastUsedAt", "updatedAt", "revokedAt"]);
const ignoreHeartbeatRunTokenRevocation = new AsyncLocalStorage<boolean>();

export function withIgnoredHeartbeatRunTokenRevocationInvalidation<T>(fn: () => Promise<T>): Promise<T> {
  return ignoreHeartbeatRunTokenRevocation.run(true, fn);
}

function shouldIgnoreAssignedMcpMutation(input: { method: "insert" | "update" | "delete"; table: unknown; payload?: unknown }): boolean {
  if (input.method === "insert" && (input.table === toolMcpGatewayTokens || input.table === toolMcpGateways)) return true;
  if (
    input.method === "insert" &&
    (input.table === toolProfiles || input.table === toolProfileEntries) &&
    isIgnoringAssignedMcpNewUnboundProfileInsert()
  ) {
    return true;
  }
  if (
    input.method === "insert" &&
    input.table === toolProfileBindings &&
    isIgnoringAssignedMcpBackgroundRefreshInvalidation() &&
    input.payload &&
    typeof input.payload === "object" &&
    !Array.isArray(input.payload) &&
    (input.payload as Record<string, unknown>).targetType === "gateway"
  ) {
    return true;
  }
  if (input.method === "delete" && input.table === toolMcpGatewayTokens && isIgnoringAssignedMcpBackgroundRefreshInvalidation()) {
    return true;
  }
  if (input.method !== "update" || !input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) return false;
  const payload = input.payload as Record<string, unknown>;
  const keys = Object.keys(payload);
  if (keys.length === 0) return false;
  if (input.table === toolMcpGatewayTokens && ignoreHeartbeatRunTokenRevocation.getStore() === true) {
    return keys.every((key) => HEARTBEAT_RUN_TOKEN_REVOCATION_COLUMNS.has(key));
  }
  if (input.table === toolConnections) {
    if (keys.every((key) => TOOL_CONNECTION_HEALTH_ONLY_COLUMNS.has(key))) {
      return true;
    }
    if (isIgnoringAssignedMcpBackgroundRefreshInvalidation()) {
      return keys.every((key) => TOOL_CONNECTION_BACKGROUND_REFRESH_COLUMNS.has(key));
    }
  }
  if (input.table === connectionGrants && isIgnoringAssignedMcpBackgroundRefreshInvalidation()) {
    if (!keys.every((key) => CONNECTION_GRANT_BACKGROUND_REFRESH_COLUMNS.has(key))) {
      return false;
    }
    // Fail closed if status is set to anything other than "active" or revokedAt is non-null.
    if (Object.hasOwn(payload, "status") && payload.status !== "active") return false;
    if (Object.hasOwn(payload, "revokedAt") && payload.revokedAt !== null) return false;
    return true;
  }
  return keys.every((key) => TIMESTAMP_ONLY_UPDATE_COLUMNS.has(key));
}

export function registerAssignedMcpGateway(db: Db, gateway: ToolGatewayService): void {
  assignedMcpGateways.set(db, gateway);
  installDrizzleTableSettlementHooks(db, {
    watchedTables: ASSIGNED_MCP_TOOL_MUTATION_TABLES,
    hookedDbs: hookedAssignedMcpDbs,
    shouldIgnoreMutation: shouldIgnoreAssignedMcpMutation,
    onSettled: (hint) =>
      invalidateAssignedMcpToolsCache({
        ...(hint.companyId ? { companyId: hint.companyId } : {}),
        ...(hint.reason ? { reason: hint.reason } : {}),
      }),
  });
}

export function getAssignedMcpGateway(db: Db): ToolGatewayService {
  const gateway = assignedMcpGateways.get(db);
  if (!gateway) throw new Error("assigned_mcp_gateway_unavailable");
  return gateway;
}

/** No configured gateway means no authorized connection tools or instructions. */
export async function resolveAssignedConnectionInstructionsForRun(
  db: Db,
  binding: { companyId: string; agentId: string; runId: string; prewarmContext?: { responsibleUserId: string | null } },
) {
  const gateway = assignedMcpGateways.get(db);
  return gateway ? gateway.resolveConnectionInstructionsForRun(binding) : null;
}

/** MCP Skills: approved skills of the agent's usable connections; none without a configured gateway. */
export async function resolveMcpConnectionSkillsForRun(
  db: Db,
  binding: { companyId: string; agentId: string; runId: string; prewarmContext?: { responsibleUserId: string | null } },
) {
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
  ASSIGNED_CATALOG_CACHE_BYTES,
  ASSIGNED_CATALOG_CACHE_ENTRIES,
  ASSIGNED_CATALOG_MAX_SCOPE_IDS,
  ASSIGNED_CATALOG_RETAIN_BYTES,
  ASSIGNED_CATALOG_RETAIN_ENTRIES,
  ASSIGNED_CATALOG_RETAIN_TTL_MS,
  ASSIGNED_CATALOG_WARNING_CACHE_ENTRIES,
  ASSIGNED_CATALOG_WARNING_DEDUP_MS,
  ASSIGNED_RAW_SCHEMA_CACHE_BYTES,
  ASSIGNED_RAW_SCHEMA_CACHE_ENTRIES,
  ASSIGNED_SCHEMA_ADMISSION_CACHE_BYTES,
  ASSIGNED_SCHEMA_ADMISSION_CACHE_ENTRIES,
  ASSIGNED_SCHEMA_LISTING_BUDGET_BYTES,
  assignedCatalogCacheStats,
  assignedRawSchemaCacheStats,
  assignedRetainedCatalogCacheStats,
  assignedSchemaAdmissionCacheSize,
  assignedSchemaCacheStats,
  invalidateAssignedMcpToolsCache,
  type AssignedMcpToolsCacheInvalidationScope,
};

const ASSIGNED_SCHEMA_YIELD_INTERVAL_MS = 8;

type AssignedListingEntry = { name: string; tool: AssignedTool; raw: Record<string, unknown>; bytes: number; digest: string; serialized?: string };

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

export function toolReportedError(details: {
  toolCode?: string; retryable?: boolean; paperclipRefusal?: string; message?: string; errorCategory?: string; isRetryable?: boolean;
}): ToolGatewayHttpError {
  const redactedMessage = details.message ? redactSensitiveText(details.message).trim() : "";
  const reason = details.paperclipRefusal || redactedMessage || "The connected tool reported an error.";
  const metadata = [
    details.errorCategory && !reason.toLowerCase().includes("error_category") ? `error_category: ${details.errorCategory}` : "",
    details.isRetryable !== undefined && !reason.toLowerCase().includes("is_retryable") ? `is_retryable: ${details.isRetryable}` : "",
  ].filter(Boolean).join(", ");
  const suffix = metadata ? ` (${metadata})` : "";
  const code = runnerToolCode(details.toolCode);
  const body = `${reason.slice(0, Math.max(0, PAPERCLIP_REFUSAL_MAX_CHARACTERS - suffix.length))}${suffix}`;
  const errorDetails = {
    ...(details.retryable ? { retryable: true } : {}),
    ...(details.errorCategory ? { error_category: details.errorCategory } : {}),
    ...(details.isRetryable !== undefined ? { is_retryable: details.isRetryable } : {}),
  };
  return new ToolGatewayHttpError(details.retryable ? 429 : 422,
    body.startsWith(`${code}:`) ? body : `${code}: ${body}`,
    "tool_error", Object.keys(errorDetails).length > 0 ? errorDetails : undefined);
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
  const instructions =
    error.reasonCode === "approval_required" &&
    error.details &&
    typeof error.details === "object" &&
    typeof (error.details as Record<string, unknown>).instructions === "string"
      ? ((error.details as Record<string, unknown>).instructions as string).trim()
      : "";
  const baseMessage =
    error.message === code || error.message.startsWith(`${code}:`)
      ? error.message
      : `${code}: ${error.message}`;
  const trimmedBase = baseMessage.trimEnd();
  const nextMessage =
    instructions.length > 0 && !trimmedBase.includes(instructions)
      ? `${/[.!?]$/.test(trimmedBase) ? trimmedBase : `${trimmedBase}.`} ${instructions}`
      : baseMessage;
  if (nextMessage === error.message) {
    return error;
  }
  const formatted = new ToolGatewayHttpError(
    error.status,
    nextMessage,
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

async function loadAssignedCatalog(input: {
  gateway: ToolGatewayService;
  gatewayPublicId: string;
  bearerToken: string;
  companyId?: string;
  agentId?: string;
  issueId?: string;
  expectedAssignmentDigest?: string;
  refreshTools?: boolean;
}) {
  const startGeneration = input.companyId ? currentAssignedCatalogGeneration(input.companyId) : 0;
  // Synchronous pre-check so misses invoke listToolsForNamedGateway without an extra microtask yield.
  const candidate = lookupDigestCatalogCandidate({
    companyId: input.companyId,
    gatewayPublicId: input.gatewayPublicId,
    issueId: input.issueId,
    expectedAssignmentDigest: input.expectedAssignmentDigest,
    refreshTools: input.refreshTools,
    hasTokenValidator: typeof input.gateway.validateNamedGatewayToken === "function",
    startGeneration,
  });
  let missReason = candidate.hit ? "catalog_evicted_after_validate" : candidate.missReason;
  const digestEntriesAtLookup =
    !candidate.hit && candidate.missReason === "no_digest_entry"
      ? countDigestCatalogEntriesForCompany(input.companyId)
      : undefined;
  if (candidate.hit) {
    const valid = await input.gateway.validateNamedGatewayToken({
      gatewayPublicId: input.gatewayPublicId,
      bearerToken: input.bearerToken,
      expectedAssignmentDigest: candidate.expectedDigest,
    });
    if (!valid) {
      evictDigestCatalogKey(candidate.digestKey);
      missReason = "token_digest_mismatch";
    } else {
      const acquired = acquireDigestCatalogEntry({
        digestKey: candidate.digestKey,
        entry: candidate.entry,
        companyId: input.companyId!,
        agentId: input.agentId,
        gatewayPublicId: input.gatewayPublicId,
        startGeneration,
      });
      if (acquired) {
        return { ...acquired, generation: startGeneration, cacheMeta: { cacheHit: true as const } };
      }
      missReason = currentAssignedCatalogGeneration(input.companyId!) !== startGeneration
        ? "generation_fenced"
        : "catalog_evicted_after_validate";
    }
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
        tool: { name: descriptor.name, displayName: `${descriptor.displayName}`, description: `${descriptor.description}`, risk: descriptor.risk, connectionId: descriptor.connectionId ?? null },
      });
      if (performance.now() - sliceStart >= ASSIGNED_SCHEMA_YIELD_INTERVAL_MS) {
        await new Promise<void>(resolve => setImmediate(resolve));
        sliceStart = performance.now();
      }
    }
    return { listing: entries, reviewPublicationTools: reviewTools };
  });
  // The connection id is part of the identity so a shared catalog never
  // carries another listing's connection hints.
  const identity = JSON.stringify([input.companyId ?? null, listing.map(entry =>
    [entry.name, entry.tool.name, entry.tool.displayName, entry.tool.description, entry.tool.risk, entry.digest, entry.tool.connectionId ?? null])]);
  const resolved = await measureRunPhase("assigned_mcp.resolve_catalog", () =>
    acquireOrBuildAssignedCatalog(
      {
        companyId: input.companyId,
        agentId: input.agentId,
        gatewayPublicId: input.gatewayPublicId,
        startGeneration,
      },
      identity,
      () => buildAssignedCatalog(identity, listing),
    ),
  );
  const expectedDigest = input.expectedAssignmentDigest?.trim();
  const issueId = input.issueId?.trim();
  if (
    input.companyId &&
    issueId &&
    expectedDigest &&
    resolved.key &&
    currentAssignedCatalogGeneration(input.companyId) === startGeneration
  ) {
    recordDigestCatalogIndex({
      companyId: input.companyId,
      agentId: input.agentId,
      gatewayPublicId: input.gatewayPublicId,
      issueId,
      expectedAssignmentDigest: expectedDigest,
      catalogKey: resolved.key,
      identity: resolved.catalog.identity,
      reviewPublicationTools,
      generation: startGeneration,
    });
  }
  const lastInvalidation = getAssignedCatalogLastInvalidation(input.companyId);
  return {
    ...resolved,
    generation: startGeneration,
    reviewPublicationTools,
    cacheMeta: {
      cacheHit: false as const,
      missReason,
      ...(lastInvalidation
        ? {
            lastInvalidatedBy: `${lastInvalidation.source}:${lastInvalidation.reason}`,
            lastInvalidatedAgoMs: Math.max(0, Date.now() - lastInvalidation.atMs),
          }
        : {}),
      ...(digestEntriesAtLookup !== undefined ? { digestEntriesForCompany: digestEntriesAtLookup } : {}),
    },
  };
}

export interface AssignedMcpTools {
  readonly hasCustomByteBudget?: boolean;
  readonly directToolNames?: readonly string[];
  readonly catalogDigest?: string;
  readonly reservedDefinitions?: readonly ToolDefinition[];
  deferDirectTools?(): void;
  discoverDirectTools?(): Promise<void>;
  prepareDirectTools?(reserved: readonly ToolDefinition[]): Promise<void>;
  isReadOnlyCall?(call: { tool: string; arguments: unknown }): Promise<boolean>;
  readonly cacheMeta?: {
    readonly cacheHit: boolean;
    readonly missReason?: string;
    readonly lastInvalidatedBy?: string;
    readonly lastInvalidatedAgoMs?: number;
    readonly digestEntriesForCompany?: number;
  };
  definitions(fits?: (definitions: ToolDefinition[]) => boolean): ToolDefinition[];
  has(name: string): boolean;
  isReadOnlyTool?(call: { tool: string; arguments: unknown }): boolean;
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
  issueId?: string;
  expectedAssignmentDigest?: string;
  refreshTools?: boolean;
  workMode?: WorkMode;
  /** Bound provider grammar complexity independently of protocol byte capacity. */
  delivery?: "on_demand";
}) {
  const { catalog, key: catalogKey, release, drop, generation: catalogGeneration, reviewPublicationTools, cacheMeta } = await loadAssignedCatalog(input);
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
    async function authorizedTools(currentWorkMode?: WorkMode, candidates?: readonly AssignedTool[]) {
      // Pinned connection ids let the gateway read only the candidates' own
      // connections. Omit them unless every candidate has one.
      const candidateConnectionIds = candidates && candidates.length > 0 && candidates.every(tool => tool.connectionId)
        ? [...new Set(candidates.map(tool => tool.connectionId!))]
        : undefined;
      const current = new Map(deduplicateToolDescriptors(await input.gateway.listToolsForNamedGateway({
        gatewayPublicId: bound.gatewayPublicId, bearerToken: bound.bearerToken,
        candidateToolNames: candidates?.map(tool => tool.name), candidateConnectionIds,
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
      if (typeof args.query !== "string" || args.query.length > 200) {
        throw new Error("assigned_mcp_tool_invalid_arguments: query must be a string of at most 200 characters.");
      }
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
        throw new Error("assigned_mcp_tool_invalid_arguments: offset must be a nonnegative safe integer.");
      }
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
        throw new Error("assigned_mcp_tool_invalid_arguments: limit must be an integer from 1 to 20.");
      }
      if (args.schemaTool !== undefined && typeof args.schemaTool !== "string") {
        throw new Error("assigned_mcp_tool_invalid_arguments: schemaTool must be a string.");
      }
      if (typeof schemaOffset !== "number" || !Number.isSafeInteger(schemaOffset) || schemaOffset < 0) {
        throw new Error("assigned_mcp_tool_invalid_arguments: schemaOffset must be a nonnegative safe integer.");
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
      const page: ToolDefinition[] = [];
      let nextOffset = offset;
      // Authorize a bounded first window rather than every match after the
      // offset: a broad query over a large catalog would otherwise reauthorize
      // hundreds of tools to return one page. If revocations leave the page
      // short, authorize the whole remainder at once, so a search makes at most
      // two gateway listings. At least one listing runs, so a revoked token
      // still fails the search.
      const firstWindowSize = Math.max(SEARCH_AUTHORIZATION_WINDOW, limit * 2);
      let pageClosed = false;
      let firstWindow = true;
      do {
        const window = matches.slice(nextOffset, firstWindow ? nextOffset + firstWindowSize : matches.length);
        firstWindow = false;
        const authorized = await authorizedTools(currentWorkMode, window.map(([, { tool }]) => tool));
        const authorizedNames = new Set(authorized.map(([name]) => name));
        for (const [name, entry] of window) {
          if (page.length >= limit) {
            pageClosed = true;
            break;
          }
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
            pageClosed = true;
            break;
          }
          page.push(next);
          nextOffset += 1;
        }
      } while (!pageClosed && page.length < limit && nextOffset < matches.length);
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
      isReadOnlyTool(call: { tool: string; arguments: unknown }): boolean {
        if (call.tool === SEARCH_TOOL) return true;
        if (call.tool === CALL_TOOL) {
          if (!call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) {
            return false;
          }
          const rawName = (call.arguments as Record<string, unknown>).name;
          if (typeof rawName !== "string" || !rawName.trim()) return false;
          const resolved = resolveAssignedName(rawName, "name");
          if (!resolved) return false;
          return tools.get(resolved)?.tool.risk === "read";
        }
        return tools.get(call.tool)?.tool.risk === "read";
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
        return executeAssignedAction(() => input.gateway.executeTool({
            gatewayPublicId: bound.gatewayPublicId,
            sessionToken: bound.bearerToken,
            tool: descriptor.name,
            parameters,
          }),
          input.delivery === "on_demand", () => reviewPublicationTools.has(descriptor.name));
      },
      async rebindForRun(next: {
        gatewayPublicId: string;
        bearerToken: string;
        expectedAssignmentDigest: string;
      }): Promise<AssignedMcpTools | null> {
        if (typeof input.gateway.validateNamedGatewayToken !== "function") return null;
        if (!next.expectedAssignmentDigest?.trim()) return null;
        if (input.companyId && currentAssignedCatalogGeneration(input.companyId) !== catalogGeneration) {
          return null;
        }
        const valid = await input.gateway.validateNamedGatewayToken({
          gatewayPublicId: next.gatewayPublicId,
          bearerToken: next.bearerToken,
          expectedAssignmentDigest: next.expectedAssignmentDigest,
        });
        if (!valid) return null;
        if (input.companyId && currentAssignedCatalogGeneration(input.companyId) !== catalogGeneration) {
          return null;
        }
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

/** Both discovery contracts use the same refusal handling and trusted receipt marker. */
export async function executeAssignedAction(
  execute: () => ReturnType<ToolGatewayService["executeTool"]>,
  onDemand: boolean,
  retainReceipt: () => boolean,
) {
  let result: Awaited<ReturnType<ToolGatewayService["executeTool"]>>;
  try {
    result = await execute();
  } catch (error) {
    if (error instanceof ToolGatewayHttpError && error.reasonCode === "tool_error") {
      const errorCategory = typeof error.details.errorCategory === "string" ? error.details.errorCategory
        : typeof error.details.error_category === "string" ? error.details.error_category : undefined;
      const isRetryable = typeof error.details.isRetryable === "boolean" ? error.details.isRetryable
        : typeof error.details.is_retryable === "boolean" ? error.details.is_retryable : undefined;
      throw toolReportedError({
        toolCode: typeof error.details.toolCode === "string" ? error.details.toolCode : undefined,
        retryable: error.details.retryable === true || isRetryable === true,
        paperclipRefusal: typeof error.details.paperclipRefusal === "string" ? error.details.paperclipRefusal : undefined,
        message: error.message,
        errorCategory,
        isRetryable,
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
    const resultRecord = result.result as Record<string, unknown>;
    const errorDetails = toolResultErrorDetails(resultRecord);
    throw toolReportedError({
      toolCode: errorDetails.toolCode,
      retryable: errorDetails.retryable === true || errorDetails.isRetryable === true,
      message: toolResultErrorMessage(resultRecord),
      errorCategory: errorDetails.errorCategory,
      isRetryable: errorDetails.isRetryable,
    });
  }
  if (onDemand && result.result && typeof result.result === "object" && !Array.isArray(result.result)) {
    const response = result.result as Record<string, unknown>;
    const data = response.data as { status?: unknown; receipt?: unknown } | undefined;
    if (retainReceipt() && data?.status === "processed" && data.receipt) {
      return { ...response, paperclipRetainToolReceipt: true };
    }
    if (Object.hasOwn(response, "paperclipRetainToolReceipt")) {
      const { paperclipRetainToolReceipt: _reserved, ...unmarked } = response;
      return unmarked;
    }
  }
  return result.result;
}
