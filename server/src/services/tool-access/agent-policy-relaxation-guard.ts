import { and, eq, like, sql } from "drizzle-orm";
import {
  toolCatalogEntries,
  toolPolicies,
  toolProfileEntries,
  toolProfiles,
  type Db,
} from "@paperclipai/db";
import { inUuidArray } from "../../database-id-filter.js";
import { forbidden } from "../../errors.js";
import type { ConnectionManagementContext } from "../connection-management.js";
import { connectionIntentProfileScope } from "./connection-intent-policies.js";
import { policySelectorsMayOverlap } from "./policy-selector-index.js";

export { policySelectorsMayOverlap };

const RESTRICTIVE_POLICY_TYPES = new Set(["block", "require_approval", "rate_limit"]);

type GuardDb = Pick<Db, "select">;

type GuardActor = {
  agentId?: string | null;
  userId?: string | null;
  actorType?: string | null;
  actorId?: string | null;
  managementContext?: ConnectionManagementContext;
} | null;

type ProfileEntryLike = {
  selectorType: string;
  effect: string;
  applicationId?: string | null;
  connectionId?: string | null;
  catalogEntryId?: string | null;
  toolName?: string | null;
  riskLevel?: string | null;
  conditions?: unknown;
};

type CatalogEntryLike = {
  id: string;
  applicationId: string | null;
  connectionId: string | null;
  name?: string | null;
  toolName: string;
  riskLevel: string | null;
  status?: string;
  quarantineReason?: string | null;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function hasActiveConditions(conditions: unknown): boolean {
  const record = asRecord(conditions);
  return Object.keys(record).length > 0;
}

function isCatalogEntryOffered(entry: {
  status?: string;
  quarantineReason?: string | null;
}): boolean {
  return (
    entry.status !== "removed" &&
    entry.status !== "disabled" &&
    !(entry.status === "quarantined" && entry.quarantineReason === "removed_by_provider")
  );
}

function profileEntryMatchesCatalogEntry(
  entry: ProfileEntryLike,
  catalogEntry: CatalogEntryLike,
): boolean {
  if (entry.selectorType === "application") {
    return entry.applicationId !== null && entry.applicationId === catalogEntry.applicationId;
  }
  if (entry.selectorType === "connection") {
    return entry.connectionId !== null && entry.connectionId === catalogEntry.connectionId;
  }
  if (entry.selectorType === "catalog_entry") {
    return entry.catalogEntryId !== null && entry.catalogEntryId === catalogEntry.id;
  }
  if (entry.selectorType === "tool_name") {
    // Must match runtime `profileEntryMatches` in tool-access-policy.ts, which
    // compares only `entry.toolName === ctx.toolName` (not catalog `name`).
    return Boolean(entry.toolName) && entry.toolName === catalogEntry.toolName;
  }
  if (entry.selectorType === "risk_level") {
    return entry.riskLevel !== null && entry.riskLevel === catalogEntry.riskLevel;
  }
  return false;
}

/**
 * True only when `profile` + `entries` unconditionally permit `catalogEntry`
 * (matching the runtime semantics in `profilePermitsTool`, while treating any
 * matching exclude as blocking and any conditioned include as non-unconditional).
 */
export function profileUnconditionallyPermitsCatalogEntry(
  profile: { defaultAction: string },
  entries: ReadonlyArray<ProfileEntryLike>,
  catalogEntry: CatalogEntryLike,
): boolean {
  let included = profile.defaultAction === "allow";
  for (const entry of entries) {
    if (!profileEntryMatchesCatalogEntry(entry, catalogEntry)) continue;
    if (entry.effect === "exclude") return false;
    if (entry.effect === "include" && !hasActiveConditions(entry.conditions)) {
      included = true;
    }
  }
  return included;
}

/**
 * Fail-closed check used for candidate agent profile mutations: returns true if
 * `profile` + `entries` could permit `catalogEntry` under any runtime context.
 */
export function profileMayPermitCatalogEntry(
  profile: { defaultAction: string },
  entries: ReadonlyArray<ProfileEntryLike>,
  catalogEntry: CatalogEntryLike,
): boolean {
  let included = profile.defaultAction === "allow";
  for (const entry of entries) {
    if (!profileEntryMatchesCatalogEntry(entry, catalogEntry)) continue;
    if (entry.effect === "exclude" && !hasActiveConditions(entry.conditions)) {
      return false;
    }
    if (entry.effect === "include") {
      included = true;
    }
  }
  return included;
}

function selectorMayMatchCatalogEntry(
  selectors: Record<string, unknown> | null | undefined,
  catalogEntry: CatalogEntryLike,
): boolean {
  const catalogSelector: Record<string, unknown> = {
    catalogEntryId: catalogEntry.id,
  };
  if (catalogEntry.connectionId) catalogSelector.connectionId = catalogEntry.connectionId;
  if (catalogEntry.applicationId) catalogSelector.applicationId = catalogEntry.applicationId;
  if (catalogEntry.riskLevel) catalogSelector.riskLevel = catalogEntry.riskLevel;
  // Fail-closed on toolName/toolNames: policySelectorsMayOverlap intentionally
  // does not treat distinct toolName values as disjoint because runtime also
  // matches upstreamToolName aliases.
  return policySelectorsMayOverlap(selectors, catalogSelector);
}

function managedAppProfileConnectionId(profile: {
  profileKey: string;
  metadata?: unknown;
}): string | null {
  if (profile.profileKey.startsWith("app:")) {
    const fromKey = profile.profileKey.slice("app:".length).trim();
    if (fromKey) return fromKey;
  }
  const meta = asRecord(profile.metadata);
  return typeof meta.connectionId === "string" && meta.connectionId.trim()
    ? meta.connectionId.trim()
    : null;
}

async function loadManagedAppOffActions(
  db: GuardDb,
  companyId: string,
): Promise<CatalogEntryLike[]> {
  const appProfiles = await db
    .select({
      id: toolProfiles.id,
      profileKey: toolProfiles.profileKey,
      defaultAction: toolProfiles.defaultAction,
      metadata: toolProfiles.metadata,
    })
    .from(toolProfiles)
    .where(and(eq(toolProfiles.companyId, companyId), like(toolProfiles.profileKey, "app:%")));

  if (appProfiles.length === 0) return [];

  const profileIds = appProfiles.map((profile) => profile.id);
  const connectionByProfileId = new Map<string, string>();
  const connectionIds: string[] = [];
  for (const profile of appProfiles) {
    const connectionId = managedAppProfileConnectionId(profile);
    if (connectionId) {
      connectionByProfileId.set(profile.id, connectionId);
      connectionIds.push(connectionId);
    }
  }
  const uniqueConnectionIds = [...new Set(connectionIds)];
  if (uniqueConnectionIds.length === 0) return [];

  const [entries, catalogRows] = await Promise.all([
    db
      .select({
        profileId: toolProfileEntries.profileId,
        selectorType: toolProfileEntries.selectorType,
        effect: toolProfileEntries.effect,
        applicationId: toolProfileEntries.applicationId,
        connectionId: toolProfileEntries.connectionId,
        catalogEntryId: toolProfileEntries.catalogEntryId,
        toolName: toolProfileEntries.toolName,
        riskLevel: toolProfileEntries.riskLevel,
        conditions: toolProfileEntries.conditions,
      })
      .from(toolProfileEntries)
      .where(
        and(
          eq(toolProfileEntries.companyId, companyId),
          inUuidArray(toolProfileEntries.profileId, profileIds),
        ),
      ),
    db
      .select({
        id: toolCatalogEntries.id,
        applicationId: toolCatalogEntries.applicationId,
        connectionId: toolCatalogEntries.connectionId,
        name: toolCatalogEntries.name,
        toolName: toolCatalogEntries.toolName,
        riskLevel: toolCatalogEntries.riskLevel,
        status: toolCatalogEntries.status,
        quarantineReason: toolCatalogEntries.quarantineReason,
      })
      .from(toolCatalogEntries)
      .where(
        and(
          eq(toolCatalogEntries.companyId, companyId),
          inUuidArray(toolCatalogEntries.connectionId, uniqueConnectionIds),
        ),
      ),
  ]);

  const entriesByProfile = new Map<string, ProfileEntryLike[]>();
  for (const entry of entries) {
    const list = entriesByProfile.get(entry.profileId);
    if (list) list.push(entry);
    else entriesByProfile.set(entry.profileId, [entry]);
  }

  const catalogByConnection = new Map<string, CatalogEntryLike[]>();
  for (const row of catalogRows) {
    if (!row.connectionId || !isCatalogEntryOffered(row)) continue;
    const list = catalogByConnection.get(row.connectionId);
    if (list) list.push(row);
    else catalogByConnection.set(row.connectionId, [row]);
  }

  const offActions: CatalogEntryLike[] = [];
  for (const profile of appProfiles) {
    const connectionId = connectionByProfileId.get(profile.id);
    if (!connectionId) continue;
    const connectionCatalog = catalogByConnection.get(connectionId) ?? [];
    const profileEntries = entriesByProfile.get(profile.id) ?? [];
    for (const catalogEntry of connectionCatalog) {
      if (!profileUnconditionallyPermitsCatalogEntry(profile, profileEntries, catalogEntry)) {
        offActions.push(catalogEntry);
      }
    }
  }
  return offActions;
}

/**
 * Returns true if evaluating `earlierPolicyType` before an overlapping
 * `laterPolicyType` can relax or short-circuit the stricter later policy.
 *
 * Runtime evaluates enabled policies in ascending priority order:
 * - `allow` immediately allows (bypassing `block`, `require_approval`, `rate_limit`)
 * - `require_approval` immediately returns approval-required (bypassing later
 *   `block` and `rate_limit` rules unless blocked by connection-intent checks)
 */
export function policyCanRelaxOverlappingPolicy(
  earlierPolicyType: string,
  laterPolicyType: string,
): boolean {
  if (earlierPolicyType === "allow") {
    return (
      laterPolicyType === "block" ||
      laterPolicyType === "require_approval" ||
      laterPolicyType === "rate_limit"
    );
  }
  if (earlierPolicyType === "require_approval") {
    return laterPolicyType === "block" || laterPolicyType === "rate_limit";
  }
  return false;
}

export function isRestrictiveToolPolicyType(policyType: string): boolean {
  return RESTRICTIVE_POLICY_TYPES.has(policyType);
}

export function isAgentToolPolicyCaller(
  managementContext?: ConnectionManagementContext,
  actor?: GuardActor,
): boolean {
  const effectiveContext = managementContext ?? actor?.managementContext;
  if (effectiveContext) return effectiveContext.actor.type === "agent";
  if (actor?.actorType === "agent") return true;
  return Boolean(actor?.agentId);
}

export function assertAgentCannotMutateRestrictivePolicy(
  policyType: string,
  managementContext?: ConnectionManagementContext,
  actor?: GuardActor,
): void {
  if (!isAgentToolPolicyCaller(managementContext, actor)) return;
  if (!isRestrictiveToolPolicyType(policyType)) return;
  throw forbidden(
    "Agents cannot modify or remove restrictive tool policies; a board user must make this change.",
  );
}

export async function assertAgentAllowPolicyDoesNotPrecedeRestrictivePolicies(
  db: GuardDb,
  input: {
    companyId: string;
    policyType: string;
    enabled: boolean;
    priority: number;
    selectors: Record<string, unknown> | null | undefined;
    excludePolicyId?: string;
    managementContext?: ConnectionManagementContext;
    actor?: GuardActor;
  },
): Promise<void> {
  if (!isAgentToolPolicyCaller(input.managementContext, input.actor)) return;
  if (!input.enabled) return;
  if (input.policyType !== "allow" && input.policyType !== "require_approval") return;

  const restrictiveRows = await db
    .select({
      id: toolPolicies.id,
      policyType: toolPolicies.policyType,
      priority: toolPolicies.priority,
      selectors: toolPolicies.selectors,
    })
    .from(toolPolicies)
    .where(
      and(
        eq(toolPolicies.companyId, input.companyId),
        eq(toolPolicies.enabled, true),
        sql`${toolPolicies.policyType} in ('block', 'require_approval', 'rate_limit')`,
      ),
    );

  for (const row of restrictiveRows) {
    if (input.excludePolicyId && row.id === input.excludePolicyId) continue;
    if (
      policyCanRelaxOverlappingPolicy(input.policyType, row.policyType) &&
      input.priority <= row.priority &&
      policySelectorsMayOverlap(input.selectors, asRecord(row.selectors))
    ) {
      throw forbidden(
        "Agents cannot create or prioritize permissive tool policies ahead of stricter tool policies; a board user must make this change.",
      );
    }
  }

  if (input.policyType === "allow") {
    const offActions = await loadManagedAppOffActions(db, input.companyId);
    for (const offAction of offActions) {
      if (selectorMayMatchCatalogEntry(input.selectors, offAction)) {
        throw forbidden(
          "Agents cannot create or enable allow policies that bypass disabled app actions; a board user must make this change.",
        );
      }
    }
  }
}

export function assertAgentReorderDoesNotRelaxRestrictivePolicies(
  orderedPolicies: Array<{
    id: string;
    policyType: string;
    enabled: boolean;
    selectors: Record<string, unknown> | null;
  }>,
  managementContext?: ConnectionManagementContext,
): void {
  if (!isAgentToolPolicyCaller(managementContext)) return;
  for (let i = 0; i < orderedPolicies.length; i += 1) {
    const earlier = orderedPolicies[i]!;
    if (!earlier.enabled) continue;
    for (let j = i + 1; j < orderedPolicies.length; j += 1) {
      const later = orderedPolicies[j]!;
      if (!later.enabled) continue;
      if (
        policyCanRelaxOverlappingPolicy(earlier.policyType, later.policyType) &&
        policySelectorsMayOverlap(earlier.selectors, later.selectors)
      ) {
        throw forbidden(
          "Agents cannot reorder tool policies to bypass stricter tool policies; a board user must make this change.",
        );
      }
    }
  }
}

export async function assertAgentFinishDoesNotRelaxPolicies(
  tx: GuardDb,
  input: {
    companyId: string;
    connectionId: string;
    hasExistingProfile: boolean;
    preserveExistingAccess: boolean;
    priorProfile?: { defaultAction: string } | null;
    requestedEnabledCatalogEntryIds: readonly string[];
    requestedAskFirstCatalogEntryIds: readonly string[];
    priorEntries: ReadonlyArray<ProfileEntryLike>;
  },
): Promise<void> {
  if (!input.preserveExistingAccess) {
    const activeAskFirstPolicies = await tx
      .select({
        id: toolPolicies.id,
        config: toolPolicies.config,
      })
      .from(toolPolicies)
      .where(
        and(
          eq(toolPolicies.companyId, input.companyId),
          eq(toolPolicies.policyType, "require_approval"),
          eq(toolPolicies.enabled, true),
          sql`${toolPolicies.config}->>'source' in ('app_gallery_finish', 'connection_intent')`,
          sql`${toolPolicies.config}->>'connectionId' = ${input.connectionId}`,
        ),
      );
    const requestedAskFirstSet = new Set(input.requestedAskFirstCatalogEntryIds);
    const missingAskFirstEntryIds = [
      ...new Set(
        activeAskFirstPolicies
          .map((policy) => asRecord(policy.config).catalogEntryId)
          .filter(
            (entryId): entryId is string =>
              typeof entryId === "string" && !requestedAskFirstSet.has(entryId),
          ),
      ),
    ];
    if (missingAskFirstEntryIds.length > 0) {
      const offeredRows = await tx
        .select({
          id: toolCatalogEntries.id,
          status: toolCatalogEntries.status,
          quarantineReason: toolCatalogEntries.quarantineReason,
        })
        .from(toolCatalogEntries)
        .where(
          and(
            eq(toolCatalogEntries.companyId, input.companyId),
            eq(toolCatalogEntries.connectionId, input.connectionId),
            inUuidArray(toolCatalogEntries.id, missingAskFirstEntryIds),
          ),
        );
      const stillOffered = offeredRows.some(isCatalogEntryOffered);
      if (stillOffered) {
        throw forbidden(
          "Agents cannot relax or remove ask-first approval policies; a board user must make this change.",
        );
      }
    }
  }

  if (input.hasExistingProfile && input.requestedEnabledCatalogEntryIds.length > 0) {
    const priorProfile = input.priorProfile ?? { defaultAction: "deny" };
    const uniqueRequestedIds = [...new Set(input.requestedEnabledCatalogEntryIds)];
    const requestedCatalogRows = await tx
      .select({
        id: toolCatalogEntries.id,
        applicationId: toolCatalogEntries.applicationId,
        connectionId: toolCatalogEntries.connectionId,
        name: toolCatalogEntries.name,
        toolName: toolCatalogEntries.toolName,
        riskLevel: toolCatalogEntries.riskLevel,
      })
      .from(toolCatalogEntries)
      .where(
        and(
          eq(toolCatalogEntries.companyId, input.companyId),
          eq(toolCatalogEntries.connectionId, input.connectionId),
          inUuidArray(toolCatalogEntries.id, uniqueRequestedIds),
        ),
      );
    const catalogById = new Map(requestedCatalogRows.map((row) => [row.id, row]));
    for (const entryId of uniqueRequestedIds) {
      const catalogEntry = catalogById.get(entryId);
      if (
        !catalogEntry ||
        !profileUnconditionallyPermitsCatalogEntry(
          priorProfile,
          input.priorEntries,
          catalogEntry,
        )
      ) {
        throw forbidden(
          "Agents cannot enable previously disabled actions on a configured connection; a board user must make this change.",
        );
      }
    }
  }
}

export async function assertAgentProfileMutationDoesNotRelaxRestrictions(
  db: GuardDb,
  input: {
    companyId: string;
    operation: "create" | "update" | "duplicate" | "delete" | "entries_change" | "bind";
    existingProfile?: {
      profileKey: string;
      status: string;
      defaultAction: string;
      metadata?: unknown;
    } | null;
    nextProfileKey?: string | null;
    nextMetadata?: unknown;
    candidateProfile?: {
      status?: string | null;
      defaultAction: string;
    } | null;
    candidateEntries?: ReadonlyArray<ProfileEntryLike>;
    managementContext?: ConnectionManagementContext;
    actor?: GuardActor;
  },
): Promise<void> {
  if (!isAgentToolPolicyCaller(input.managementContext, input.actor)) return;

  if (input.existingProfile) {
    const isManagedAppProfile = input.existingProfile.profileKey.startsWith("app:");
    const intentScope = connectionIntentProfileScope({
      profileKey: input.existingProfile.profileKey,
      metadata: input.existingProfile.metadata ?? null,
    });
    if (input.operation === "delete" && (isManagedAppProfile || intentScope)) {
      throw forbidden(
        "Agents cannot delete managed app or connection-intent tool profiles; a board user must make this change.",
      );
    }
    if (
      input.operation === "update" &&
      (isManagedAppProfile || intentScope) &&
      ((input.nextProfileKey !== undefined &&
        input.nextProfileKey !== input.existingProfile.profileKey) ||
        (input.nextMetadata !== undefined &&
          JSON.stringify(input.nextMetadata ?? {}) !==
            JSON.stringify(input.existingProfile.metadata ?? {})))
    ) {
      throw forbidden(
        "Agents cannot change the key or metadata of managed app or connection-intent tool profiles; a board user must make this change.",
      );
    }
    if (
      intentScope &&
      (input.operation === "update" || input.operation === "entries_change") &&
      (input.candidateProfile !== null || input.operation === "entries_change")
    ) {
      const [activeIntentPolicy] = await db
        .select({ id: toolPolicies.id })
        .from(toolPolicies)
        .where(
          and(
            eq(toolPolicies.companyId, input.companyId),
            eq(toolPolicies.policyType, "require_approval"),
            eq(toolPolicies.enabled, true),
            sql`${toolPolicies.config}->>'source' = 'connection_intent'`,
            sql`${toolPolicies.config}->>'connectionId' = ${intentScope.connectionId}`,
            sql`${toolPolicies.config}->>'agentId' = ${intentScope.agentId}`,
          ),
        )
        .limit(1);
      if (activeIntentPolicy) {
        throw forbidden(
          "Agents cannot modify connection-intent profiles with active approval policies; a board user must make this change.",
        );
      }
    }
  }

  if (!input.candidateProfile || input.operation === "delete") return;
  if (input.candidateProfile.status && input.candidateProfile.status !== "active") return;

  const offActions = await loadManagedAppOffActions(db, input.companyId);
  if (offActions.length === 0) return;

  const entries = input.candidateEntries ?? [];
  for (const offAction of offActions) {
    if (profileMayPermitCatalogEntry(input.candidateProfile, entries, offAction)) {
      throw forbidden(
        "Agents cannot create, modify, or bind tool profiles to enable disabled app actions; a board user must make this change.",
      );
    }
  }
}

async function loadProfileEntriesForGuard(
  db: GuardDb,
  companyId: string,
  profileId: string,
) {
  return db
    .select()
    .from(toolProfileEntries)
    .where(
      and(
        eq(toolProfileEntries.companyId, companyId),
        eq(toolProfileEntries.profileId, profileId),
      ),
    );
}

type GuardProfileRow = {
  id: string;
  companyId: string;
  profileKey: string;
  status: string;
  defaultAction: string;
  metadata: unknown;
};

export async function assertAgentCanCreateProfile(
  db: GuardDb,
  companyId: string,
  input: {
    status?: string | null;
    defaultAction?: string | null;
    entries?: ReadonlyArray<Omit<ProfileEntryLike, "effect"> & { effect?: string | null }>;
  },
  managementContext?: ConnectionManagementContext,
): Promise<void> {
  if (!isAgentToolPolicyCaller(managementContext)) return;
  await assertAgentProfileMutationDoesNotRelaxRestrictions(db, {
    companyId,
    operation: "create",
    candidateProfile: {
      status: input.status ?? "active",
      defaultAction: input.defaultAction ?? "deny",
    },
    candidateEntries: (input.entries ?? []).map((entry) => ({
      ...entry,
      effect: entry.effect ?? "include",
    })),
    managementContext,
  });
}

export async function assertAgentCanUpdateProfile(
  db: GuardDb,
  current: GuardProfileRow,
  input: {
    profileKey?: string;
    status?: string;
    defaultAction?: string;
    metadata?: unknown;
    entries?: ReadonlyArray<Omit<ProfileEntryLike, "effect"> & { effect?: string | null }>;
  },
  managementContext?: ConnectionManagementContext,
): Promise<void> {
  if (!isAgentToolPolicyCaller(managementContext)) return;
  const nextStatus = input.status ?? current.status;
  const nextDefaultAction = input.defaultAction ?? current.defaultAction;
  const mutatesAccess =
    Boolean(input.entries) ||
    nextDefaultAction !== current.defaultAction ||
    (nextStatus === "active" && current.status !== "active");
  const candidateEntries = mutatesAccess
    ? input.entries
      ? input.entries.map((entry) => ({ ...entry, effect: entry.effect ?? "include" }))
      : await loadProfileEntriesForGuard(db, current.companyId, current.id)
    : undefined;
  await assertAgentProfileMutationDoesNotRelaxRestrictions(db, {
    companyId: current.companyId,
    operation: "update",
    existingProfile: current,
    nextProfileKey: input.profileKey,
    nextMetadata: input.metadata,
    candidateProfile: mutatesAccess
      ? { status: nextStatus, defaultAction: nextDefaultAction }
      : null,
    candidateEntries,
    managementContext,
  });
}

export async function assertAgentCanMutateProfileEntries(
  db: GuardDb,
  input: {
    profile: GuardProfileRow | null;
    companyId: string;
    profileId: string;
    addEntries?: ReadonlyArray<Omit<ProfileEntryLike, "effect"> & { effect?: string | null }>;
    replaceEntry?: { entryId: string; next: Omit<ProfileEntryLike, "effect"> & { effect?: string | null } };
    deleteEntryId?: string;
    managementContext?: ConnectionManagementContext;
    actor?: GuardActor;
  },
): Promise<void> {
  if (!isAgentToolPolicyCaller(input.managementContext, input.actor)) return;
  const existingEntries = await loadProfileEntriesForGuard(db, input.companyId, input.profileId);
  let candidateEntries: ProfileEntryLike[] = existingEntries;
  if (input.addEntries) {
    candidateEntries = [
      ...existingEntries,
      ...input.addEntries.map((entry) => ({ ...entry, effect: entry.effect ?? "include" })),
    ];
  } else if (input.replaceEntry) {
    const { entryId, next } = input.replaceEntry;
    candidateEntries = existingEntries.map((entry) =>
      entry.id === entryId ? { ...next, effect: next.effect ?? "include" } : entry,
    );
  } else if (input.deleteEntryId) {
    candidateEntries = existingEntries.filter((entry) => entry.id !== input.deleteEntryId);
  }
  await assertAgentProfileMutationDoesNotRelaxRestrictions(db, {
    companyId: input.companyId,
    operation: "entries_change",
    existingProfile: input.profile,
    candidateProfile: input.profile
      ? { status: input.profile.status, defaultAction: input.profile.defaultAction }
      : null,
    candidateEntries,
    managementContext: input.managementContext,
    actor: input.actor,
  });
}

export async function assertAgentCanBindProfile(
  db: GuardDb,
  profile: GuardProfileRow,
  actor?: GuardActor,
): Promise<void> {
  if (!isAgentToolPolicyCaller(undefined, actor)) return;
  const entries = await loadProfileEntriesForGuard(db, profile.companyId, profile.id);
  await assertAgentProfileMutationDoesNotRelaxRestrictions(db, {
    companyId: profile.companyId,
    operation: "bind",
    existingProfile: profile,
    candidateProfile: { status: profile.status, defaultAction: profile.defaultAction },
    candidateEntries: entries,
    actor,
  });
}
