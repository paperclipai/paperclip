import { toolApplications, toolCatalogEntries, toolConnections, toolProfileBindings, toolProfileEntries, toolProfiles } from "@paperclipai/db";
import {
  connectionInstructionContext,
  connectionInstructionsConfig,
  getConnectableAppDefinition,
  isRetiredComposioConnection,
  type ToolCatalogSummaryEntry,
  type ToolConnection,
  type ToolProfile,
  type ToolProfileBinding,
  type ToolProfileEffectiveConnectionsView,
  type ToolProfileEffectiveSummaryView,
  type ToolProfileEntry,
  type ToolProfileNewToolReviewItem,
  type ToolProfileSummary,
  type ToolProfileWithDetails,
} from "@paperclipai/shared";

export function toProfile(row: typeof toolProfiles.$inferSelect): ToolProfile {
  return {
    id: row.id,
    companyId: row.companyId,
    profileKey: row.profileKey,
    name: row.name,
    description: row.description,
    status: row.status,
    defaultAction: row.defaultAction,
    newToolsReviewedAt: row.newToolsReviewedAt,
    metadata: row.metadata ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toProfileEntry(
  row: typeof toolProfileEntries.$inferSelect,
): ToolProfileEntry {
  return {
    id: row.id,
    companyId: row.companyId,
    profileId: row.profileId,
    selectorType: row.selectorType,
    effect: row.effect,
    applicationId: row.applicationId,
    connectionId: row.connectionId,
    catalogEntryId: row.catalogEntryId,
    toolName: row.toolName,
    riskLevel: row.riskLevel,
    conditions: row.conditions ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toProfileBinding(
  row: typeof toolProfileBindings.$inferSelect,
): ToolProfileBinding {
  return {
    id: row.id,
    companyId: row.companyId,
    profileId: row.profileId,
    targetType: row.targetType,
    targetId: row.targetId,
    priority: row.priority,
    metadata: row.metadata ?? null,
    createdByAgentId: row.createdByAgentId,
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// Profile summaries and new-tool counts exclude schemas, annotations, and
// provider metadata from these repeated reads.
export const profileCatalogColumns = {
  id: toolCatalogEntries.id,
  applicationId: toolCatalogEntries.applicationId,
  connectionId: toolCatalogEntries.connectionId,
  toolName: toolCatalogEntries.toolName,
  riskLevel: toolCatalogEntries.riskLevel,
  status: toolCatalogEntries.status,
  firstSeenAt: toolCatalogEntries.firstSeenAt,
};

export const profileEffectiveSummaryCatalogColumns = {
  id: toolCatalogEntries.id,
  connectionId: toolCatalogEntries.connectionId,
  toolName: toolCatalogEntries.toolName,
  title: toolCatalogEntries.title,
  riskLevel: toolCatalogEntries.riskLevel,
  isReadOnly: toolCatalogEntries.isReadOnly,
  isWrite: toolCatalogEntries.isWrite,
  isDestructive: toolCatalogEntries.isDestructive,
};

export type ProfileEffectiveSummaryCatalogEntry = Pick<
  typeof toolCatalogEntries.$inferSelect,
  keyof typeof profileEffectiveSummaryCatalogColumns
>;

export function toSummaryCatalogEntry(
  row: ProfileEffectiveSummaryCatalogEntry,
): ToolCatalogSummaryEntry {
  return {
    id: row.id,
    connectionId: row.connectionId,
    toolName: row.toolName,
    title: row.title,
    riskLevel: row.riskLevel,
    isReadOnly: row.isReadOnly,
    isWrite: row.isWrite,
    isDestructive: row.isDestructive,
  };
}

export function projectEffectiveToolProfileSummary(
  result: ToolProfileEffectiveSummaryView,
): ToolProfileEffectiveSummaryView {
  return {
    ...result,
    profiles: result.profiles.map((profile) => ({
      ...profile,
      entries: [],
      bindings: [],
    })),
    entries: result.entries.filter(
      (entry) => entry.effect === "include" && entry.connectionId !== null,
    ),
  };
}

export const profileEffectiveConnectionsCatalogColumns = {
  id: toolCatalogEntries.id,
  applicationId: toolCatalogEntries.applicationId,
  connectionId: toolCatalogEntries.connectionId,
  toolName: toolCatalogEntries.toolName,
  riskLevel: toolCatalogEntries.riskLevel,
};

export type EffectiveConnectionSummary = ToolConnection;

export interface EffectiveConnectionSummaryInput
  extends Omit<
    ToolConnection,
    | "transportConfig"
    | "config"
    | "credentialSecretRefs"
    | "credentialRefs"
    | "externalCredential"
    | "healthMessage"
    | "lastError"
    | "installs"
  > {
  config?: Record<string, unknown> | null;
  transportConfig?: Record<string, unknown> | null;
}

function sanitizeEffectiveConnectionInstructionConfig(
  input: Pick<EffectiveConnectionSummaryInput, "agentInstructions" | "config" | "transportConfig">,
): Record<string, unknown> {
  if (!input.agentInstructions) return {};
  const merged = connectionInstructionsConfig(input);
  const sourceTemplateKey =
    typeof merged.sourceTemplateKey === "string" && merged.sourceTemplateKey.length > 0
      ? merged.sourceTemplateKey
      : undefined;
  const connectionMethodKey =
    typeof merged.connectionMethodKey === "string" && merged.connectionMethodKey.length > 0
      ? merged.connectionMethodKey
      : undefined;
  const app = getConnectableAppDefinition(sourceTemplateKey ?? "");
  const context = connectionInstructionContext(app, merged);
  const sanitized: Record<string, unknown> = {};
  if (sourceTemplateKey) sanitized.sourceTemplateKey = sourceTemplateKey;
  if (connectionMethodKey) sanitized.connectionMethodKey = connectionMethodKey;
  if (context !== null && Object.keys(context).length > 0) {
    sanitized.methodConfig = context;
  }
  return sanitized;
}

export function projectEffectiveConnectionSummary(
  input: EffectiveConnectionSummaryInput,
): ToolConnection {
  const retired = isRetiredComposioConnection({
    transport: input.transport,
    config: input.config,
  });
  return {
    id: input.id,
    companyId: input.companyId,
    applicationId: input.applicationId,
    name: input.name,
    uid: input.uid,
    connectionKind: input.connectionKind,
    connectionPurpose: input.connectionPurpose,
    ownership: input.ownership,
    transport: input.transport,
    authKind: input.authKind,
    credentialSource: input.credentialSource,
    credentialPolicy: input.credentialPolicy,
    status: input.status ?? "draft",
    enabled: Boolean(input.enabled) && !retired,
    agentInstructions: input.agentInstructions ?? null,
    config: sanitizeEffectiveConnectionInstructionConfig(input),
    transportConfig: {},
    credentialSecretRefs: [],
    healthStatus: retired ? "error" : input.healthStatus,
    healthCheckedAt: input.healthCheckedAt,
    lastError: null,
    createdByAgentId: input.createdByAgentId,
    createdByUserId: input.createdByUserId,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
}

export function projectEffectiveConnectionMetadata(connection: ToolConnection) {
  const config = connection.config ?? {};
  const transportConfig = connection.transportConfig ?? {};
  const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);
  return {
    id: connection.id,
    name: connection.name,
    connector: text(config.sourceTemplateKey) ?? text(transportConfig.sourceTemplateKey),
    method: text(config.connectionMethodKey) ?? text(transportConfig.connectionMethodKey),
    status: connection.status ?? "draft",
    enabled: connection.enabled,
  };
}

export function projectEffectiveToolProfileConnections(input: {
  agentId: string;
  profileIds: string[];
  allowedConnectionIds?: ReadonlyArray<string>;
  allowedCatalogIds?: ReadonlySet<string>;
  eligibleCatalog?: ReadonlyArray<Pick<ProfileCatalogMatch, "id" | "connectionId">>;
  installedConnections: ToolConnection[];
}): ToolProfileEffectiveConnectionsView {
  const rawAllowedConnectionIds = input.allowedConnectionIds
    ?? (input.eligibleCatalog ?? [])
      .filter((entry) => input.allowedCatalogIds?.has(entry.id) ?? false)
      .map((entry) => entry.connectionId);
  const allowedConnectionIds = [...new Set(rawAllowedConnectionIds)]
    .sort((a, b) => a.localeCompare(b));
  return {
    agentId: input.agentId,
    profileIds: input.profileIds,
    allowedConnectionIds,
    installedConnections: input.installedConnections,
  };
}

export const profileReviewCatalogColumns = {
  ...profileCatalogColumns,
  title: toolCatalogEntries.title,
  description: toolCatalogEntries.description,
};

export type ProfileCatalogEntry = Pick<typeof toolCatalogEntries.$inferSelect, keyof typeof profileCatalogColumns>
  & Partial<Pick<typeof toolCatalogEntries.$inferSelect, "title" | "description">>;

export type ProfileApplication = Pick<typeof toolApplications.$inferSelect, "id" | "name">;

export type ProfileConnection = Pick<typeof toolConnections.$inferSelect, "id" | "name">;

export type ProfileEntryMatch = Pick<typeof toolProfileEntries.$inferSelect,
  "selectorType" | "applicationId" | "connectionId" | "catalogEntryId" | "toolName" | "riskLevel">;

export const profileSummaryEntryColumns = {
  catalogEntryId: toolProfileEntries.catalogEntryId,
  connectionId: toolProfileEntries.connectionId,
  applicationId: toolProfileEntries.applicationId,
  selectorType: toolProfileEntries.selectorType,
  effect: toolProfileEntries.effect,
  toolName: toolProfileEntries.toolName,
  riskLevel: toolProfileEntries.riskLevel,
};

type ProfileSummaryEntry = ProfileEntryMatch & Pick<typeof toolProfileEntries.$inferSelect, "effect">;

export type ProfileCatalogMatch = Pick<typeof toolCatalogEntries.$inferSelect,
  "id" | "applicationId" | "connectionId" | "toolName" | "riskLevel">;

export function profileEntryMatchesCatalog(
  entry: ProfileEntryMatch,
  catalogEntry: ProfileCatalogMatch,
): boolean {
  if (entry.selectorType === "application")
    return entry.applicationId === catalogEntry.applicationId;
  if (entry.selectorType === "connection")
    return entry.connectionId === catalogEntry.connectionId;
  if (entry.selectorType === "catalog_entry")
    return entry.catalogEntryId === catalogEntry.id;
  if (entry.selectorType === "tool_name")
    return entry.toolName === catalogEntry.toolName;
  if (entry.selectorType === "risk_level")
    return entry.riskLevel === catalogEntry.riskLevel;
  return false;
}

export function profileCatalogMatcher(entries: ProfileEntryMatch[]) {
  const applications = new Set<string | null>();
  const connections = new Set<string | null>();
  const catalogIds = new Set<string | null>();
  const toolNames = new Set<string | null>();
  const risks = new Set<string | null>();
  for (const entry of entries) {
    if (entry.selectorType === "application") applications.add(entry.applicationId);
    else if (entry.selectorType === "connection") connections.add(entry.connectionId);
    else if (entry.selectorType === "catalog_entry") catalogIds.add(entry.catalogEntryId);
    else if (entry.selectorType === "tool_name") toolNames.add(entry.toolName);
    else if (entry.selectorType === "risk_level") risks.add(entry.riskLevel);
  }
  return (entry: ProfileCatalogMatch) => applications.has(entry.applicationId)
    || connections.has(entry.connectionId) || catalogIds.has(entry.id)
    || toolNames.has(entry.toolName) || risks.has(entry.riskLevel);
}

export interface ProfileCatalogStats {
  uniqueToolCount: number;
  distinctApplicationCount: number;
}

export function createProfileCatalogStats(
  catalog: ProfileCatalogEntry[],
): () => ProfileCatalogStats {
  let cached: ProfileCatalogStats | undefined;
  return () => {
    if (cached) return cached;
    const uniqueIds = new Set<string>();
    const applicationIds = new Set<string>();
    for (const entry of catalog) {
      uniqueIds.add(entry.id);
      if (entry.applicationId) applicationIds.add(entry.applicationId);
    }
    cached = {
      uniqueToolCount: uniqueIds.size,
      distinctApplicationCount: applicationIds.size,
    };
    return cached;
  };
}

export function summarizeProfile(input: {
  profile: Pick<typeof toolProfiles.$inferSelect, "companyId" | "defaultAction">;
  entries: ProfileSummaryEntry[];
  bindings: Pick<typeof toolProfileBindings.$inferSelect, "targetType" | "targetId">[];
  catalog: ProfileCatalogEntry[];
  catalogStats?: () => ProfileCatalogStats;
  agentIds: string[];
  agentIdSet?: ReadonlySet<string>;
}): ToolProfileSummary {
  const includeEntries: ProfileSummaryEntry[] = [];
  const excludeEntries: ProfileSummaryEntry[] = [];
  for (const entry of input.entries) {
    if (entry.effect === "include") includeEntries.push(entry);
    else if (entry.effect === "exclude") excludeEntries.push(entry);
  }

  let allowedToolCount = 0;
  let allowedApplicationCount = 0;
  let excludedToolCount = 0;

  if (excludeEntries.length === 0 && input.profile.defaultAction === "allow") {
    const stats = (input.catalogStats ?? createProfileCatalogStats(input.catalog))();
    allowedToolCount = stats.uniqueToolCount;
    allowedApplicationCount = stats.distinctApplicationCount;
    excludedToolCount = 0;
  } else if (
    excludeEntries.length === 0 &&
    includeEntries.length === 0 &&
    input.profile.defaultAction !== "allow"
  ) {
    allowedToolCount = 0;
    allowedApplicationCount = 0;
    excludedToolCount = 0;
  } else {
    const included =
      input.profile.defaultAction === "allow" || includeEntries.length === 0
        ? null
        : profileCatalogMatcher(includeEntries);
    const excluded =
      excludeEntries.length === 0
        ? null
        : profileCatalogMatcher(excludeEntries);
    const allowedCatalogIds = new Set<string>();
    const allowedApplicationIds = new Set<string>();
    const excludedCatalogIds = new Set<string>();

    for (const catalogEntry of input.catalog) {
      if (excluded?.(catalogEntry)) {
        excludedCatalogIds.add(catalogEntry.id);
        continue;
      }
      if (input.profile.defaultAction === "allow" || included?.(catalogEntry)) {
        allowedCatalogIds.add(catalogEntry.id);
        if (catalogEntry.applicationId)
          allowedApplicationIds.add(catalogEntry.applicationId);
      }
    }
    allowedToolCount = allowedCatalogIds.size;
    allowedApplicationCount = allowedApplicationIds.size;
    excludedToolCount = excludedCatalogIds.size;
  }

  const isCompanyDefault = input.bindings.some(
    (binding) =>
      binding.targetType === "company" &&
      binding.targetId === input.profile.companyId,
  );
  let appliesToAgentCount = 0;
  if (isCompanyDefault) {
    appliesToAgentCount = input.agentIdSet
      ? input.agentIdSet.size
      : new Set(input.agentIds).size;
  } else if (input.bindings.length > 0) {
    const companyAgentIds = input.agentIdSet ?? new Set(input.agentIds);
    const appliesToAgents = new Set<string>();
    for (const binding of input.bindings) {
      if (
        binding.targetType === "agent" &&
        companyAgentIds.has(binding.targetId)
      ) {
        appliesToAgents.add(binding.targetId);
      }
    }
    appliesToAgentCount = appliesToAgents.size;
  }

  return {
    accessMode:
      input.profile.defaultAction === "allow" ? "all_except" : "selected",
    allowedToolCount,
    allowedApplicationCount,
    excludedToolCount,
    totalToolCount: input.catalog.length,
    assignmentCount: input.bindings.length,
    appliesToAgentCount,
    isCompanyDefault,
  };
}

export function profileCoversCatalogScope(input: {
  entry: ProfileSummaryEntry;
  catalogEntry: ProfileCatalogEntry;
  catalogById: Map<string, ProfileCatalogEntry>;
}): boolean {
  if (input.entry.effect !== "include") return false;
  if (input.entry.selectorType === "application")
    return input.entry.applicationId === input.catalogEntry.applicationId;
  if (input.entry.selectorType === "connection")
    return input.entry.connectionId === input.catalogEntry.connectionId;
  if (
    input.entry.selectorType !== "catalog_entry" ||
    !input.entry.catalogEntryId
  )
    return false;
  const scopedEntry = input.catalogById.get(input.entry.catalogEntryId);
  if (!scopedEntry) return false;
  if (scopedEntry.connectionId === input.catalogEntry.connectionId) return true;
  return Boolean(
    scopedEntry.applicationId &&
    scopedEntry.applicationId === input.catalogEntry.applicationId,
  );
}

function buildCatalogById(catalog: ProfileCatalogEntry[]): Map<string, ProfileCatalogEntry> {
  const map = new Map<string, ProfileCatalogEntry>();
  for (const entry of catalog) map.set(entry.id, entry);
  return map;
}

export function createCatalogById(catalog: ProfileCatalogEntry[]): () => Map<string, ProfileCatalogEntry> {
  let cached: Map<string, ProfileCatalogEntry> | undefined;
  return () => (cached ??= buildCatalogById(catalog));
}

function resolvePendingScope(input: {
  profile: Pick<typeof toolProfiles.$inferSelect, "status" | "defaultAction" | "newToolsReviewedAt" | "createdAt">;
  entries: ProfileSummaryEntry[];
  catalog: ProfileCatalogEntry[];
  catalogById?: Map<string, ProfileCatalogEntry> | (() => Map<string, ProfileCatalogEntry>);
}): {
  watermark: Date;
  coveredApplications: Set<string | null>;
  coveredConnections: Set<string | null>;
  explicitlyReviewed: (entry: ProfileCatalogMatch) => boolean;
} | null {
  if (
    input.profile.status !== "active" ||
    input.profile.defaultAction !== "deny"
  )
    return null;
  let catalogById: Map<string, ProfileCatalogEntry> | undefined;
  const coveredApplications = new Set<string | null>();
  const coveredConnections = new Set<string | null>();
  for (const entry of input.entries) {
    if (entry.effect !== "include") continue;
    if (entry.selectorType === "application") coveredApplications.add(entry.applicationId);
    else if (entry.selectorType === "connection") coveredConnections.add(entry.connectionId);
    else if (entry.selectorType === "catalog_entry" && entry.catalogEntryId) {
      if (!catalogById) {
        catalogById = typeof input.catalogById === "function"
          ? input.catalogById()
          : (input.catalogById ?? buildCatalogById(input.catalog));
      }
      const scopedEntry = catalogById.get(entry.catalogEntryId);
      if (!scopedEntry) continue;
      coveredConnections.add(scopedEntry.connectionId);
      if (scopedEntry.applicationId) coveredApplications.add(scopedEntry.applicationId);
    }
  }
  if (coveredApplications.size === 0 && coveredConnections.size === 0) return null;
  return {
    watermark: input.profile.newToolsReviewedAt ?? input.profile.createdAt,
    coveredApplications,
    coveredConnections,
    explicitlyReviewed: profileCatalogMatcher(input.entries),
  };
}

export function countPendingNewToolsForProfile(input: {
  profile: Pick<typeof toolProfiles.$inferSelect, "status" | "defaultAction" | "newToolsReviewedAt" | "createdAt">;
  entries: ProfileSummaryEntry[];
  catalog: ProfileCatalogEntry[];
  catalogById?: Map<string, ProfileCatalogEntry> | (() => Map<string, ProfileCatalogEntry>);
}): number {
  const scope = resolvePendingScope(input);
  if (!scope) return 0;
  let count = 0;
  for (const catalogEntry of input.catalog) {
    if (
      (catalogEntry.status === "active" || catalogEntry.status === "quarantined")
      && catalogEntry.firstSeenAt > scope.watermark
      && (scope.coveredApplications.has(catalogEntry.applicationId) || scope.coveredConnections.has(catalogEntry.connectionId))
      && !scope.explicitlyReviewed(catalogEntry)
    ) {
      count++;
    }
  }
  return count;
}

export function pendingNewToolsForProfile(input: {
  profile: Pick<typeof toolProfiles.$inferSelect, "status" | "defaultAction" | "newToolsReviewedAt" | "createdAt">;
  entries: ProfileSummaryEntry[];
  catalog: ProfileCatalogEntry[];
  catalogById?: Map<string, ProfileCatalogEntry> | (() => Map<string, ProfileCatalogEntry>);
  applicationsById?: Map<string, ProfileApplication>;
  connectionsById?: Map<string, ProfileConnection>;
}): ToolProfileNewToolReviewItem[] {
  const scope = resolvePendingScope(input);
  if (!scope) return [];

  const items: ToolProfileNewToolReviewItem[] = [];
  for (const catalogEntry of input.catalog) {
    if (
      (catalogEntry.status === "active" || catalogEntry.status === "quarantined")
      && catalogEntry.firstSeenAt > scope.watermark
      && (scope.coveredApplications.has(catalogEntry.applicationId) || scope.coveredConnections.has(catalogEntry.connectionId))
      && !scope.explicitlyReviewed(catalogEntry)
    ) {
      items.push({
        catalogEntryId: catalogEntry.id,
        applicationId: catalogEntry.applicationId,
        applicationName: catalogEntry.applicationId
          ? (input.applicationsById?.get(catalogEntry.applicationId)?.name ??
            null)
          : null,
        connectionId: catalogEntry.connectionId,
        connectionName:
          input.connectionsById?.get(catalogEntry.connectionId)?.name ?? null,
        toolName: catalogEntry.toolName,
        title: catalogEntry.title ?? null,
        description: catalogEntry.description ?? null,
        capability: catalogEntry.riskLevel,
        riskLevel: catalogEntry.riskLevel,
        addedAt: catalogEntry.firstSeenAt,
        firstSeenAt: catalogEntry.firstSeenAt,
      });
    }
  }
  return items;
}

export function buildProfileDetails(input: {
  profile: typeof toolProfiles.$inferSelect;
  entries: Array<typeof toolProfileEntries.$inferSelect>;
  bindings: Array<typeof toolProfileBindings.$inferSelect>;
  catalog: ProfileCatalogEntry[];
  catalogById?: Map<string, ProfileCatalogEntry> | (() => Map<string, ProfileCatalogEntry>);
  catalogStats?: () => ProfileCatalogStats;
  agentIds: string[];
  agentIdSet?: ReadonlySet<string>;
}): ToolProfileWithDetails {
  const newToolsPendingCount = countPendingNewToolsForProfile({
    profile: input.profile,
    entries: input.entries,
    catalog: input.catalog,
    catalogById: input.catalogById,
  });
  return {
    ...toProfile(input.profile),
    newToolsPendingCount,
    entries: input.entries.map(toProfileEntry),
    bindings: input.bindings.map(toProfileBinding),
    summary: summarizeProfile(input),
  };
}
