import { createHash, randomBytes } from "node:crypto";
import { and, eq, getTableColumns, inArray, ne, sql } from "drizzle-orm";
import { agents, costEvents, type Db } from "@paperclipai/db";
import {
  ensureCostSpendReadCacheHooks,
  readCachedMonthlySpendByAgentIds,
} from "../services/cost-spend-read-cache.js";
import { canonicalJson } from "@paperclipai/shared/portability-hash";
import {
  agentAppearanceSchema, resolveAgentAppearance, agentAvatarUrl,
  AGENT_DEFAULT_MAX_CONCURRENT_RUNS, agentRuntimeConfigSchema, getAgentWorkEligibility,
  normalizeAgentUrlKey, type AgentEligibilityAgent, type AgentRunnerChoice,
} from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../errors.js";
import { REDACTED_EVENT_VALUE, sanitizeRecord } from "../redaction.js";
import { normalizeAgentPermissions } from "./agent-permissions.js";
import {
  agentReportingChainJsonbSubquery,
  readAgentReportingChain,
  type AgentReportingChainRow,
} from "./agent-reporting-chain.js";
import { builtInAgentMarkersEqual, readBuiltInAgentMarker } from "./built-in-agent-metadata.js";

export function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function createToken() {
  return `pcp_${randomBytes(24).toString("hex")}`;
}

export const CONFIG_REVISION_FIELDS = [
  "name",
  "role",
  "title",
  "icon",
  "appearance",
  "reportsTo",
  "capabilities",
  "adapterType",
  "adapterConfig",
  "runtimeConfig",
  "defaultEnvironmentId",
  "budgetMonthlyCents",
  "metadata",
] as const;

type ConfigRevisionField = (typeof CONFIG_REVISION_FIELDS)[number];
type AgentConfigSnapshot = Pick<typeof agents.$inferSelect, ConfigRevisionField>;

export interface RevisionMetadata {
  createdByAgentId?: string | null;
  createdByUserId?: string | null;
  source?: string;
  rolledBackFromRevisionId?: string | null;
}

/**
 * The Claude login context for an agent write. The route derives the owner user
 * from the authenticated actor, not from the request body, and forwards the
 * non-secret `storedSessionId` claim from a completed Claude login session. A
 * controlled internal override permits a migration or an administrator repair to
 * bind or unbind the fixed OAuth token without a claim.
 *
 * The `applyExistingWithoutClaim` field is the user-actor apply-existing path.
 * The route sets it only for an authenticated user actor and derives the owner
 * from that actor. The path binds the fixed reference to the owner stored value
 * with no login round trip. It is distinct from `allowInternalBindingOverride`,
 * which does no ownership check.
 *
 * The `inheritedFromAgentId` field is the hire-inheritance path. The route
 * sets it only for an authenticated agent actor whose hire request inherited
 * the fixed reference from that named parent. The service re-reads the parent
 * agent inside the write transaction and binds the fixed reference only when
 * the parent exists, is in the same company, is a `claude_local` agent, and
 * already holds the exact fixed binding.
 */
export interface ClaudeLoginContext {
  storedSessionId?: string | null;
  ownerUserId?: string | null;
  allowInternalBindingOverride?: boolean;
  applyExistingWithoutClaim?: boolean;
  inheritedFromAgentId?: string | null;
}

export interface UpdateAgentOptions {
  responsibleUserId?: string | null;
  expectedConfigurationRevision?: string;
  expectedConfiguration?: Pick<AgentConfigurationRecord, "adapterType" | "adapterConfig" | "runtimeConfig" | "defaultEnvironmentId">;
  recordRevision?: RevisionMetadata;
  allowBuiltInAgentMetadata?: boolean;
  allowPendingApprovalConfigUpdate?: boolean;
  claudeLogin?: ClaudeLoginContext;
  beforeUpdate?: (
    tx: Db,
    lockedExisting: AgentConfigurationRecord,
    patch: AgentConfigurationPatch,
  ) => Promise<void>;
  afterUpdate?: (
    tx: Db,
    updated: Pick<AgentConfigurationRecord, "id" | "companyId" | "visibility" | "privacyOwnerUserId">,
  ) => Promise<void>;
}

export type CreateAgentData = Omit<typeof agents.$inferInsert, "companyId" | "lifecycleState" | "lifecycleRequiredPluginIds" | "lifecycleHolds" | "lifecycleVersion" | "lifecycleError" | "lifecycleOperation"> & { runner?: AgentRunnerChoice };
export type AgentConfigurationRecord = typeof agents.$inferSelect;
export const AGENT_CONFIGURATION_FIELDS = [...CONFIG_REVISION_FIELDS, "permissions", "visibility", "privacyOwnerUserId"] as const;
export type AgentConfigurationPatch = Partial<Pick<typeof agents.$inferInsert, typeof AGENT_CONFIGURATION_FIELDS[number]>>;
export type AgentHireRecord = Pick<typeof agents.$inferSelect, "id" | "companyId" | "adapterType" | "adapterConfig" | "permissions" | "metadata" | "status">;

export interface CreateAgentOptions {
  createdByAgentId?: string | null;
  createdByAgentCompanyId?: string;
  interactionTexts?: readonly string[];
  initialBudgetPolicyUserId?: string;
  setupOnly?: boolean;
  setupAgentId?: string;
  runnerResolved?: boolean;
  responsibleUserId?: string | null;
  createdByUserId?: string | null;
  aiConnectionInstall?: { connectionId: string; memberConnectionIds?: string[]; createdByUserId: string | null };
  allowBuiltInAgentMetadata?: boolean;
  claudeLogin?: ClaudeLoginContext;
  afterCreate?: (tx: Db, created: AgentHireRecord) => Promise<void>;
}

type AgentEligibilityRow = Pick<typeof agents.$inferSelect, "id" | "companyId" | "name" | "status" | "reportsTo">;

interface AgentShortnameRow {
  id: string;
  name: string;
  status: string;
}

interface AgentShortnameCollisionOptions {
  excludeAgentId?: string | null;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function jsonEqual(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

const INSTRUCTION_CONFIGURATION_KEYS = [
  "instructionsBundleMode",
  "instructionsRootPath",
  "instructionsEntryFile",
  "instructionsFilePath",
  "agentsMdPath",
  "promptTemplate",
  "bootstrapPromptTemplate",
];

export function adapterConfigWithoutInstructions(adapterConfig: unknown) {
  return adapterConfig && typeof adapterConfig === "object" && !Array.isArray(adapterConfig)
    ? Object.fromEntries(Object.entries(adapterConfig).filter(([key]) => !INSTRUCTION_CONFIGURATION_KEYS.includes(key)))
    : adapterConfig;
}

export function buildConfigSnapshot(
  row: Pick<typeof agents.$inferSelect, ConfigRevisionField>,
): AgentConfigSnapshot {
  const adapterConfig =
    typeof row.adapterConfig === "object" && row.adapterConfig !== null && !Array.isArray(row.adapterConfig)
      ? sanitizeRecord(row.adapterConfig as Record<string, unknown>)
      : {};
  const runtimeConfig =
    typeof row.runtimeConfig === "object" && row.runtimeConfig !== null && !Array.isArray(row.runtimeConfig)
      ? sanitizeRecord(row.runtimeConfig as Record<string, unknown>)
      : {};
  const metadata =
    typeof row.metadata === "object" && row.metadata !== null && !Array.isArray(row.metadata)
      ? sanitizeRecord(row.metadata as Record<string, unknown>)
      : row.metadata ?? null;
  return {
    name: row.name,
    role: row.role,
    title: row.title,
    icon: row.icon,
    appearance: row.appearance,
    reportsTo: row.reportsTo,
    capabilities: row.capabilities,
    adapterType: row.adapterType,
    adapterConfig,
    runtimeConfig,
    defaultEnvironmentId: row.defaultEnvironmentId,
    budgetMonthlyCents: row.budgetMonthlyCents,
    metadata,
  };
}

export function containsRedactedMarker(value: unknown): boolean {
  if (value === REDACTED_EVENT_VALUE) return true;
  if (Array.isArray(value)) return value.some((item) => containsRedactedMarker(item));
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value as Record<string, unknown>).some((entry) => containsRedactedMarker(entry));
}

export function hasConfigPatchFields(data: Partial<typeof agents.$inferInsert>) {
  return CONFIG_REVISION_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(data, field));
}

export function changedPendingApprovalConfigFields(
  existing: Omit<typeof agents.$inferSelect, "lifecycleOperation" | "lifecycleRequiredPluginIds" | "harnessVerifiedDigest" | "harnessVerifiedAt">,
  data: Partial<typeof agents.$inferInsert>,
) {
  return CONFIG_REVISION_FIELDS.filter((field) =>
    Object.prototype.hasOwnProperty.call(data, field) && !jsonEqual(data[field], existing[field]),
  );
}

export function configPatchFromApprovalPayload(payload: Record<string, unknown>) {
  const patch: Partial<typeof agents.$inferInsert> = {};
  if (typeof payload.name === "string") patch.name = payload.name;
  if (typeof payload.role === "string") patch.role = payload.role;
  if (payload.appearance != null) patch.appearance = agentAppearanceSchema.parse(payload.appearance);
  if (Object.prototype.hasOwnProperty.call(payload, "title")) {
    patch.title = typeof payload.title === "string" ? payload.title : null;
  }
  if (Object.prototype.hasOwnProperty.call(payload, "icon")) {
    patch.icon = typeof payload.icon === "string" ? payload.icon : null;
  }
  if (Object.prototype.hasOwnProperty.call(payload, "reportsTo")) {
    patch.reportsTo = typeof payload.reportsTo === "string" ? payload.reportsTo : null;
  }
  if (Object.prototype.hasOwnProperty.call(payload, "capabilities")) {
    patch.capabilities = typeof payload.capabilities === "string" ? payload.capabilities : null;
  }
  if (typeof payload.adapterType === "string") patch.adapterType = payload.adapterType;
  if (isPlainRecord(payload.adapterConfig)) patch.adapterConfig = payload.adapterConfig;
  if (isPlainRecord(payload.runtimeConfig)) patch.runtimeConfig = payload.runtimeConfig;
  if (Object.prototype.hasOwnProperty.call(payload, "defaultEnvironmentId")) {
    patch.defaultEnvironmentId =
      typeof payload.defaultEnvironmentId === "string" ? payload.defaultEnvironmentId : null;
  }
  if (typeof payload.budgetMonthlyCents === "number") {
    patch.budgetMonthlyCents = payload.budgetMonthlyCents;
  }
  if (Object.prototype.hasOwnProperty.call(payload, "metadata")) {
    patch.metadata = isPlainRecord(payload.metadata) ? payload.metadata : null;
  }
  if (isPlainRecord(payload.permissions)) {
    patch.permissions = payload.permissions;
  }
  return patch;
}

function parseFiniteNumberLike(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

export function normalizeRuntimeConfigForNewAgent(runtimeConfig: unknown, defaultMaxConcurrentRuns = AGENT_DEFAULT_MAX_CONCURRENT_RUNS): Record<string, unknown> {
  const normalizedRuntimeConfig = isPlainRecord(runtimeConfig) ? { ...runtimeConfig } : {};
  const heartbeat = isPlainRecord(normalizedRuntimeConfig.heartbeat)
    ? { ...normalizedRuntimeConfig.heartbeat }
    : {};
  if (parseFiniteNumberLike(heartbeat.maxConcurrentRuns) == null) {
    heartbeat.maxConcurrentRuns = defaultMaxConcurrentRuns;
  }
  normalizedRuntimeConfig.heartbeat = heartbeat;
  return normalizedRuntimeConfig;
}

export function diffConfigSnapshot(
  before: AgentConfigSnapshot,
  after: AgentConfigSnapshot,
): string[] {
  return CONFIG_REVISION_FIELDS.filter((field) => !jsonEqual(before[field], after[field]));
}

export function configPatchFromSnapshot(snapshot: unknown): Partial<typeof agents.$inferInsert> {
  if (!isPlainRecord(snapshot)) throw unprocessable("Invalid revision snapshot");

  if (typeof snapshot.name !== "string" || snapshot.name.length === 0) {
    throw unprocessable("Invalid revision snapshot: name");
  }
  if (typeof snapshot.role !== "string" || snapshot.role.length === 0) {
    throw unprocessable("Invalid revision snapshot: role");
  }
  if (typeof snapshot.adapterType !== "string" || snapshot.adapterType.length === 0) {
    throw unprocessable("Invalid revision snapshot: adapterType");
  }
  if (typeof snapshot.budgetMonthlyCents !== "number" || !Number.isFinite(snapshot.budgetMonthlyCents)) {
    throw unprocessable("Invalid revision snapshot: budgetMonthlyCents");
  }
  const runtimeConfig = agentRuntimeConfigSchema.safeParse(
    isPlainRecord(snapshot.runtimeConfig) ? snapshot.runtimeConfig : {},
  );
  if (!runtimeConfig.success) {
    throw unprocessable("Invalid revision snapshot: runtimeConfig");
  }

  const appearance = agentAppearanceSchema.safeParse(snapshot.appearance);

  return {
    name: snapshot.name,
    role: snapshot.role,
    title: typeof snapshot.title === "string" || snapshot.title === null ? snapshot.title : null,
    ...(typeof snapshot.icon === "string" || snapshot.icon === null ? { icon: snapshot.icon } : {}),
    ...(appearance.success ? { appearance: appearance.data } : {}),
    reportsTo:
      typeof snapshot.reportsTo === "string" || snapshot.reportsTo === null ? snapshot.reportsTo : null,
    capabilities:
      typeof snapshot.capabilities === "string" || snapshot.capabilities === null
        ? snapshot.capabilities
        : null,
    adapterType: snapshot.adapterType,
    adapterConfig: isPlainRecord(snapshot.adapterConfig) ? snapshot.adapterConfig : {},
    runtimeConfig: runtimeConfig.data,
    defaultEnvironmentId:
      typeof snapshot.defaultEnvironmentId === "string" || snapshot.defaultEnvironmentId === null
        ? snapshot.defaultEnvironmentId
        : null,
    budgetMonthlyCents: Math.max(0, Math.floor(snapshot.budgetMonthlyCents)),
    metadata: isPlainRecord(snapshot.metadata) || snapshot.metadata === null ? snapshot.metadata : null,
  };
}

export function hasAgentShortnameCollision(
  candidateName: string,
  existingAgents: AgentShortnameRow[],
  options?: AgentShortnameCollisionOptions,
): boolean {
  const candidateShortname = normalizeAgentUrlKey(candidateName);
  if (!candidateShortname) return false;

  return existingAgents.some((agent) => {
    if (agent.status === "terminated") return false;
    if (options?.excludeAgentId && agent.id === options.excludeAgentId) return false;
    return normalizeAgentUrlKey(agent.name) === candidateShortname;
  });
}

export function deduplicateAgentName(
  candidateName: string,
  existingAgents: AgentShortnameRow[],
): string {
  if (!hasAgentShortnameCollision(candidateName, existingAgents)) {
    return candidateName;
  }
  for (let i = 2; i <= 100; i++) {
    const suffixed = `${candidateName} ${i}`;
    if (!hasAgentShortnameCollision(suffixed, existingAgents)) {
      return suffixed;
    }
  }
  return `${candidateName} ${Date.now()}`;
}

export function agentRecordQueries(db: Db) {
  ensureCostSpendReadCacheHooks(db);
  function currentUtcMonthWindow(now = new Date()) {
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    return {
      start: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
      end: new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)),
    };
  }

  function withUrlKey<T extends { id: string; name: string }>(row: T) {
    return {
      ...row,
      urlKey: normalizeAgentUrlKey(row.name) ?? row.id,
    };
  }

  function normalizeAgentBaseRow(row: typeof agents.$inferSelect) {
    // The harness verification digest is server-only reuse state, never an API field.
    const { lifecycleOperation, lifecycleRequiredPluginIds, harnessVerifiedDigest, harnessVerifiedAt, ...publicRow } = row;
    return withUrlKey({
      ...publicRow,
      permissions: normalizeAgentPermissions(row.permissions, { role: row.role }),
    });
  }

  function toEligibilityAgent(row: Pick<typeof agents.$inferSelect, "id" | "companyId" | "name" | "status" | "reportsTo">): AgentEligibilityAgent {
    return {
      id: row.id,
      companyId: row.companyId,
      name: row.name,
      status: row.status,
      reportsTo: row.reportsTo,
    };
  }

  function normalizeAgentRows(rows: (typeof agents.$inferSelect)[], allCompanyRows: AgentEligibilityRow[] = rows) {
    const eligibilityAgents = allCompanyRows.map(toEligibilityAgent);
    return rows.map((row) => {
      const base = normalizeAgentBaseRow(row);
      const appearance = resolveAgentAppearance(row.appearance, row.id);
      return {
        ...base,
        appearance,
        avatarUrl: agentAvatarUrl(appearance),
        orgChainHealth: getAgentWorkEligibility({
          agent: toEligibilityAgent(row),
          agents: eligibilityAgents,
        }).orgChainHealth,
      };
    });
  }

  function normalizeAgentRow(row: typeof agents.$inferSelect, allCompanyRows?: AgentEligibilityRow[]) {
    return normalizeAgentRows([row], allCompanyRows)[0]!;
  }

  async function listCompanyAgentRows(companyId: string) {
    return db.select().from(agents).where(eq(agents.companyId, companyId));
  }

  async function listCompanyOrgAgentRows(companyId: string) {
    return db
      .select({
        id: agents.id,
        companyId: agents.companyId,
        name: agents.name,
        role: agents.role,
        status: agents.status,
        reportsTo: agents.reportsTo,
        visibility: agents.visibility,
        privacyOwnerUserId: agents.privacyOwnerUserId,
        ownerTeamId: agents.ownerTeamId,
      })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated")));
  }

  async function listCompanyAgentEligibilityRows(companyId: string): Promise<AgentEligibilityRow[]> {
    return db.select({ id: agents.id, companyId: agents.companyId, name: agents.name,
      status: agents.status, reportsTo: agents.reportsTo }).from(agents).where(eq(agents.companyId, companyId));
  }

  async function getMonthlySpendByAgentIds(companyId: string, agentIds: string[]) {
    if (agentIds.length === 0) return new Map<string, number>();
    return readCachedMonthlySpendByAgentIds(db, companyId, agentIds, currentUtcMonthWindow());
  }

  async function hydrateAgentSpend<T extends { id: string; companyId: string; spentMonthlyCents: number }>(rows: T[]) {
    const agentIds = rows.map((row) => row.id);
    const companyId = rows[0]?.companyId;
    if (!companyId || agentIds.length === 0) return rows;
    const spendByAgentId = await getMonthlySpendByAgentIds(companyId, agentIds);
    return rows.map((row) => ({
      ...row,
      spentMonthlyCents: spendByAgentId.get(row.id) ?? 0,
    }));
  }

  const {
    adapterConfig: _restrictedAdapterConfig,
    runtimeConfig: _restrictedRuntimeConfig,
    lifecycleOperation: _restrictedLifecycleOperation,
    lifecycleRequiredPluginIds: _restrictedLifecycleRequiredPluginIds,
    harnessVerifiedDigest: _restrictedHarnessVerifiedDigest,
    harnessVerifiedAt: _restrictedHarnessVerifiedAt,
    ...restrictedAgentColumns
  } = getTableColumns(agents);

  async function getByIdInternal(id: string, options?: { restricted?: boolean }) {
    const { start, end } = currentUtcMonthWindow();
    const startIso = start.toISOString();
    const endIso = end.toISOString();
    const outerCompanyId = sql`${agents}.${sql.identifier(agents.companyId.name)}`;
    const outerReportsTo = sql`${agents}.${sql.identifier(agents.reportsTo.name)}`;
    const outerId = sql`${agents}.${sql.identifier(agents.id.name)}`;
    const agentSelection = options?.restricted
      ? {
          ...restrictedAgentColumns,
          adapterConfig: sql<Record<string, unknown>>`'{}'::jsonb`,
          runtimeConfig: sql<Record<string, unknown>>`'{}'::jsonb`,
          lifecycleOperation: sql<null>`null`,
          lifecycleRequiredPluginIds: sql<string[]>`'[]'::jsonb`,
          harnessVerifiedDigest: sql<null>`null`,
          harnessVerifiedAt: sql<null>`null`,
        }
      : agents;
    const result = await db
      .select({
        agent: agentSelection,
        reportingChain: agentReportingChainJsonbSubquery(outerCompanyId, outerReportsTo).as("reporting_chain"),
        spentMonthlyCents: sql<number>`(
          select coalesce(sum(ce.cost_cents), 0)::double precision
          from (values (1)) as _spend
          left join ${costEvents} ce
            on ce.company_id = ${outerCompanyId}
           and ce.agent_id = ${outerId}
           and ce.occurred_at >= ${startIso}::timestamptz
           and ce.occurred_at < ${endIso}::timestamptz
        )`.as("spent_monthly_cents"),
      })
      .from(agents)
      .where(eq(agents.id, id))
      .then((rows) => rows[0] ?? null);
    if (!result) return null;
    if (!("agent" in result) || !result.agent) {
      // Fallback for unit-test DB stubs that return flat agent rows from sequential select() calls.
      const flatRow = result as unknown as typeof agents.$inferSelect;
      const [chainRows, hydrated] = await Promise.all([
        readAgentReportingChain(db, flatRow),
        hydrateAgentSpend([flatRow]).then((rows) => rows[0]!),
      ]);
      const normalized = normalizeAgentRow(hydrated, chainRows);
      return options?.restricted ? { ...normalized, adapterConfig: {}, runtimeConfig: {} } : normalized;
    }
    const chainRows =
      typeof result.reportingChain === "string"
        ? (JSON.parse(result.reportingChain) as AgentReportingChainRow[])
        : (result.reportingChain ?? []);
    return normalizeAgentRow(
      {
        ...(result.agent as typeof agents.$inferSelect),
        spentMonthlyCents: Number(result.spentMonthlyCents ?? 0),
      },
      chainRows,
    );
  }

  function getById(id: string) {
    return getByIdInternal(id);
  }

  function getRestrictedById(id: string) {
    return getByIdInternal(id, { restricted: true });
  }

  function selectAgentProjectionById<T>(
    columns: Parameters<typeof db.select>[0],
    id: string,
  ): Promise<T | null> {
    return db
      .select(columns)
      .from(agents)
      .where(eq(agents.id, id))
      .limit(1)
      .then((rows) => (rows[0] as T | undefined) ?? null);
  }

  function getScopeById(
    id: string,
  ): Promise<{
    id: string;
    companyId: string;
    visibility: string;
    privacyOwnerUserId: string | null;
    ownerTeamId: string | null;
  } | null> {
    return selectAgentProjectionById<{
      id: string;
      companyId: string;
      visibility: string;
      privacyOwnerUserId: string | null;
      ownerTeamId: string | null;
    }>(
      {
        id: agents.id,
        companyId: agents.companyId,
        visibility: agents.visibility,
        privacyOwnerUserId: agents.privacyOwnerUserId,
        ownerTeamId: agents.ownerTeamId,
      },
      id,
    );
  }

  function getRuntimeScopeById(
    id: string,
  ): Promise<{
    id: string;
    companyId: string;
    adapterType: string;
    visibility: string;
    privacyOwnerUserId: string | null;
    ownerTeamId: string | null;
  } | null> {
    return selectAgentProjectionById<{
      id: string;
      companyId: string;
      adapterType: string;
      visibility: string;
      privacyOwnerUserId: string | null;
      ownerTeamId: string | null;
    }>(
      {
        id: agents.id,
        companyId: agents.companyId,
        adapterType: agents.adapterType,
        visibility: agents.visibility,
        privacyOwnerUserId: agents.privacyOwnerUserId,
        ownerTeamId: agents.ownerTeamId,
      },
      id,
    );
  }

  function getSkillConfigById(
    id: string,
  ): Promise<{
    id: string;
    companyId: string;
    adapterType: string;
    adapterConfig: Record<string, unknown>;
    visibility: string;
    privacyOwnerUserId: string | null;
    ownerTeamId: string | null;
  } | null> {
    return selectAgentProjectionById<{
      id: string;
      companyId: string;
      adapterType: string;
      adapterConfig: Record<string, unknown>;
      visibility: string;
      privacyOwnerUserId: string | null;
      ownerTeamId: string | null;
    }>(
      {
        id: agents.id,
        companyId: agents.companyId,
        adapterType: agents.adapterType,
        adapterConfig: agents.adapterConfig,
        visibility: agents.visibility,
        privacyOwnerUserId: agents.privacyOwnerUserId,
        ownerTeamId: agents.ownerTeamId,
      },
      id,
    );
  }

  async function getIdentityById(id: string) {
    const row = await db
      .select({
        id: agents.id,
        name: agents.name,
        appearance: agents.appearance,
        adapterType: agents.adapterType,
      })
      .from(agents)
      .where(eq(agents.id, id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!row) return null;
    const appearance = resolveAgentAppearance(row.appearance, row.id);
    return {
      id: row.id,
      name: row.name,
      appearance,
      avatarUrl: agentAvatarUrl(appearance),
      adapterType: row.adapterType,
    };
  }

  async function ensureManager(companyId: string, managerId: string) {
    const manager = await getById(managerId);
    if (!manager) throw notFound("Manager not found");
    if (manager.companyId !== companyId) {
      throw unprocessable("Manager must belong to same company");
    }
    return manager;
  }

  async function assertNoCycle(agentId: string, reportsTo: string | null | undefined) {
    if (!reportsTo) return;
    if (reportsTo === agentId) throw unprocessable("Agent cannot report to itself");

    let cursor: string | null = reportsTo;
    while (cursor) {
      if (cursor === agentId) throw unprocessable("Reporting relationship would create cycle");
      const next = await getById(cursor);
      cursor = next?.reportsTo ?? null;
    }
  }

  async function assertCompanyShortnameAvailable(
    companyId: string,
    candidateName: string,
    options?: AgentShortnameCollisionOptions,
  ) {
    const candidateShortname = normalizeAgentUrlKey(candidateName);
    if (!candidateShortname) return;

    const existingAgents = await db
      .select({
        id: agents.id,
        name: agents.name,
        status: agents.status,
      })
      .from(agents)
      .where(eq(agents.companyId, companyId));

    const hasCollision = hasAgentShortnameCollision(candidateName, existingAgents, options);
    if (hasCollision) {
      throw conflict(
        `Agent shortname '${candidateShortname}' is already in use in this company`,
      );
    }
  }

  function assertBuiltInAgentMetadataMutationAllowed(
    beforeMetadata: unknown,
    afterMetadata: unknown,
    options?: { allowBuiltInAgentMetadata?: boolean },
  ) {
    if (options?.allowBuiltInAgentMetadata) return;
    const beforeMarker = readBuiltInAgentMarker(beforeMetadata);
    const afterMarker = readBuiltInAgentMarker(afterMetadata);
    if (builtInAgentMarkersEqual(beforeMarker, afterMarker)) return;
    throw conflict("Built-in agent marker is managed by Paperclip and cannot be edited directly", {
      code: "built_in_agent_marker_readonly",
      key: beforeMarker?.key ?? afterMarker?.key ?? null,
    });
  }

  return { normalizeAgentRows, normalizeAgentRow, listCompanyAgentRows, listCompanyOrgAgentRows, listCompanyAgentEligibilityRows, hydrateAgentSpend,
    getById, getRestrictedById, getScopeById, getRuntimeScopeById, getSkillConfigById, getIdentityById, ensureManager, assertNoCycle, assertCompanyShortnameAvailable, assertBuiltInAgentMetadataMutationAllowed };
}
