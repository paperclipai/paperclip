import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  authUsers,
  companyRoutineTemplates,
  connectionGrants,
  routines,
  toolApplications,
  toolConnections,
  userCompanyPreferences,
} from "@paperclipai/db";
import {
  formatRoutineTemplateCadence,
  listBundledRoutineTemplates,
  readBundledRoutineTemplateContent,
  renderRoutineTemplateInstructions,
  routineTemplateScheduleToCron,
  validateRoutineTemplateSchedule,
  type RoutineCatalogTemplateEntry,
} from "../vendor/routines-catalog/index.js";
import {
  ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
  agentAvatarUrl,
  createRoutineSchema,
  createRoutineTemplateSchema,
  createRoutineTriggerSchema,
  installRoutineTemplateSchema,
  type AgentAppearance,
  type CreateRoutineTemplateInput,
  type InstallRoutineTemplateInput,
  type InstallRoutineTemplateResult,
  type RoutineTemplateCategory,
  type RoutineTemplateConnectionStatus,
  type RoutineTemplateCreator,
  type RoutineTemplateDetail,
  type RoutineTemplateIcon,
  type RoutineTemplateInstalledCopy,
  type RoutineTemplateInstaller,
  type RoutineTemplateSetupField,
  type RoutineTemplateSuggestedAgent,
  type RoutineTemplateSummary,
} from "@paperclipai/shared";
import { trackRoutineCreated } from "@paperclipai/shared/telemetry";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { getTelemetryClient } from "../telemetry.js";
import { resolveTelemetryPerson, withTelemetryActor } from "../telemetry-company-scope.js";
import { instanceSettingsService } from "./instance-settings.js";
import { routineService, type RoutineVisibilityActor } from "./routines.js";
import { workspacePreferenceService } from "./workspace-preferences.js";

export interface ListRoutineTemplatesFilters {
  q?: string;
  category?: string;
  connection?: string;
  role?: string;
  creator?: string;
}

const PAPERCLIP_CREATOR: RoutineTemplateCreator = {
  kind: "paperclip",
  id: "paperclip",
  name: "Paperclip",
  avatarUrl: null,
  icon: null,
};

function slugifyTemplateName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug || "routine-template";
}

function estimateReadMinutes(markdown: string): number {
  const words = markdown.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 220));
}

export interface RoutineTemplateReadOptions {
  viewerUserId?: string | null;
  visibilityActor?: RoutineVisibilityActor;
  installedRoutineFilter?: (routine: {
    id: string;
    assigneeAgentId: string | null;
    projectId: string | null;
  }) => boolean;
}

export interface RoutineTemplateActor {
  userId?: string | null;
  agentId?: string | null;
  agentCompanyId?: string;
  actorResponsibleUserId?: string | null;
  runId?: string | null;
}

interface ActiveAgentRow {
  id: string;
  name: string;
  role: string;
  title: string | null;
  icon: string | null;
  appearance: AgentAppearance | null;
  status: string;
}

interface ConnectedServiceInfo {
  connectionId: string;
  accountLabel: string | null;
  githubLogin: string | null;
  sentryProject: string | null;
}

interface CompanyTemplateContext {
  installedByOriginId: Map<string, RoutineTemplateInstalledCopy[]>;
  installersByOriginId: Map<string, RoutineTemplateInstaller[]>;
  activeAgents: ActiveAgentRow[];
  agentById: Map<string, ActiveAgentRow>;
  userById: Map<string, { id: string; name: string; image: string | null }>;
  primaryAgentId: string | null;
  connectionsByService: Map<string, ConnectedServiceInfo>;
}

type CompanyTemplateRow = typeof companyRoutineTemplates.$inferSelect;

interface ResolvedTemplateSource {
  entry: RoutineCatalogTemplateEntry;
  instructions: string;
  rawMarkdown: string;
  sampleOutput: string | null;
  creator: RoutineTemplateCreator;
}

function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function normalizeToken(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function extractConnectionServiceKeys(row: {
  sourceTemplateKey: string | null;
  provider: string | null;
  applicationKey: string | null;
  applicationName: string;
  connectionUid: string;
  connectionName: string;
}): string[] {
  const keys = new Set<string>();
  const add = (raw: string | null | undefined) => {
    const token = normalizeToken(raw);
    if (token) keys.add(token);
  };

  add(row.sourceTemplateKey);
  add(row.provider);

  const appKey = normalizeToken(row.applicationKey);
  if (appKey) {
    keys.add(appKey);
    if (appKey.startsWith("app-gallery:")) {
      const parts = appKey.split(":");
      if (parts[1]) keys.add(parts[1]);
    }
    const lastSegment = appKey.split(/[.:/]/).pop();
    if (lastSegment) keys.add(lastSegment);
  }

  const uid = normalizeToken(row.connectionUid);
  if (uid) {
    keys.add(uid);
    const firstPart = uid.split(/[:._-]/)[0];
    if (firstPart) keys.add(firstPart);
  }

  const appSlug = normalizeToken(row.applicationName)?.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (appSlug) keys.add(appSlug);

  const connSlug = normalizeToken(row.connectionName)?.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (connSlug) keys.add(connSlug);

  return Array.from(keys);
}

function resolveAutoFillValue(
  autoFillFrom: string | undefined,
  connectionsByService: ReadonlyMap<string, ConnectedServiceInfo>,
): string | undefined {
  if (!autoFillFrom) return undefined;
  const normalized = autoFillFrom.trim().toLowerCase().replace(/^connection\./, "");
  const dotIdx = normalized.indexOf(".");
  if (dotIdx <= 0) return undefined;
  const service = normalized.slice(0, dotIdx);
  const field = normalized.slice(dotIdx + 1);
  const connected = connectionsByService.get(service);
  if (!connected) return undefined;

  if (field === "login" || field === "username" || field === "handle") {
    return connected.githubLogin ?? connected.accountLabel ?? undefined;
  }
  if (field === "project" || field === "project_slug") {
    return connected.sentryProject ?? undefined;
  }
  return connected.accountLabel ?? undefined;
}

function computeSuggestedAgent(
  recommendedRole: string | null,
  activeAgents: readonly ActiveAgentRow[],
  primaryAgentId: string | null,
): RoutineTemplateSuggestedAgent | null {
  if (activeAgents.length === 0) return null;

  const toSuggested = (agent: ActiveAgentRow, reason: string): RoutineTemplateSuggestedAgent => ({
    id: agent.id,
    name: agent.name,
    title: agent.title,
    icon: agent.icon,
    avatarUrl: agent.appearance ? agentAvatarUrl(agent.appearance) : null,
    reason,
  });

  const nonPaused = activeAgents.filter((agent) => agent.status !== "paused");
  const pool = nonPaused.length > 0 ? nonPaused : activeAgents;

  if (recommendedRole) {
    const targetRole = recommendedRole.trim().toLowerCase();
    const roleMatches = pool.filter((agent) => agent.role.trim().toLowerCase() === targetRole);
    if (roleMatches.length > 0) {
      const preferred = (primaryAgentId && roleMatches.find((agent) => agent.id === primaryAgentId)) || roleMatches[0]!;
      return toSuggested(preferred, `Matches ${recommendedRole} role`);
    }
  }

  if (primaryAgentId) {
    const primary = pool.find((agent) => agent.id === primaryAgentId)
      ?? activeAgents.find((agent) => agent.id === primaryAgentId);
    if (primary) {
      return toSuggested(primary, "Primary agent");
    }
  }

  return toSuggested(pool[0]!, "Default company agent");
}

function computeConnectionStatuses(
  template: Pick<RoutineCatalogTemplateEntry, "requiredConnections" | "optionalConnections">,
  connectionsByService: ReadonlyMap<string, ConnectedServiceInfo>,
): RoutineTemplateConnectionStatus[] {
  const result: RoutineTemplateConnectionStatus[] = [];
  const seen = new Set<string>();

  for (const service of template.requiredConnections) {
    const key = service.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const connected = connectionsByService.get(key);
    result.push({
      service,
      required: true,
      status: connected ? "connected" : "missing",
      accountLabel: connected?.accountLabel ?? null,
      connectionId: connected?.connectionId ?? null,
    });
  }

  for (const service of template.optionalConnections) {
    const key = service.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const connected = connectionsByService.get(key);
    result.push({
      service,
      required: false,
      status: connected ? "connected" : "missing",
      accountLabel: connected?.accountLabel ?? null,
      connectionId: connected?.connectionId ?? null,
    });
  }

  return result;
}

function enrichSetupFields(
  setupFields: readonly RoutineCatalogTemplateEntry["setupFields"][number][],
  connectionsByService: ReadonlyMap<string, ConnectedServiceInfo>,
): RoutineTemplateSetupField[] {
  return setupFields.map((field) => {
    const autoFillValue = resolveAutoFillValue(field.autoFillFrom, connectionsByService);
    return {
      ...field,
      ...(autoFillValue !== undefined ? { autoFillValue } : {}),
    };
  });
}

function resolveCreatorFromRow(
  row: Pick<CompanyTemplateRow, "createdByAgentId" | "createdByUserId">,
  context: Pick<CompanyTemplateContext, "agentById" | "userById">,
): RoutineTemplateCreator {
  if (row.createdByAgentId) {
    const agent = context.agentById.get(row.createdByAgentId);
    if (agent) {
      return {
        kind: "agent",
        id: agent.id,
        name: agent.name,
        avatarUrl: agent.appearance ? agentAvatarUrl(agent.appearance) : null,
        icon: agent.icon,
      };
    }
  }
  if (row.createdByUserId) {
    const user = context.userById.get(row.createdByUserId);
    if (user) {
      return {
        kind: "user",
        id: user.id,
        name: user.name,
        avatarUrl: user.image ?? null,
        icon: null,
      };
    }
    return {
      kind: "user",
      id: row.createdByUserId,
      name:
        row.createdByUserId === "local-board" || row.createdByUserId === "board"
          ? "Board"
          : row.createdByUserId,
      avatarUrl: null,
      icon: null,
    };
  }
  return PAPERCLIP_CREATOR;
}

function companyTemplateRowToSource(
  row: CompanyTemplateRow,
  context: Pick<CompanyTemplateContext, "agentById" | "userById">,
): ResolvedTemplateSource {
  const entry: RoutineCatalogTemplateEntry = {
    key: row.key,
    slug: row.slug,
    name: row.name,
    tagline: row.tagline,
    category: row.category as RoutineTemplateCategory,
    icon: row.icon as RoutineTemplateIcon,
    tags: row.tags ?? [],
    recommendedRole: row.recommendedRole ?? null,
    defaultSchedule: row.defaultSchedule,
    defaultCadenceLabel: row.defaultCadenceLabel,
    estimatedReadMinutes: estimateReadMinutes(row.instructions),
    requiredConnections: row.requiredConnections ?? [],
    optionalConnections: row.optionalConnections ?? [],
    recommendedSkills: row.recommendedSkills ?? [],
    setupFields: row.setupFields ?? [],
    defaultPolicies: row.defaultPolicies as RoutineCatalogTemplateEntry["defaultPolicies"],
    hasSampleOutput: false,
    contentHash: row.contentHash,
    relativeDir: `company/${row.slug}`,
    files: [],
  };
  return {
    entry,
    instructions: row.instructions,
    rawMarkdown: row.instructions,
    sampleOutput: null,
    creator: resolveCreatorFromRow(row, context),
  };
}

function buildTemplateSummary(
  entry: RoutineCatalogTemplateEntry,
  context: CompanyTemplateContext,
  creator: RoutineTemplateCreator = PAPERCLIP_CREATOR,
): RoutineTemplateSummary {
  const installedRoutines = [
    ...(context.installedByOriginId.get(entry.key) ?? []),
    ...(entry.slug !== entry.key ? (context.installedByOriginId.get(entry.slug) ?? []) : []),
  ];
  const rawInstallers = [
    ...(context.installersByOriginId.get(entry.key) ?? []),
    ...(entry.slug !== entry.key ? (context.installersByOriginId.get(entry.slug) ?? []) : []),
  ];
  const seenInstallers = new Set<string>();
  const installedBy: RoutineTemplateInstaller[] = [];
  for (const installer of rawInstallers) {
    const token = `${installer.kind}:${installer.id}`;
    if (seenInstallers.has(token)) continue;
    seenInstallers.add(token);
    installedBy.push(installer);
  }
  return {
    key: entry.key,
    slug: entry.slug,
    name: entry.name,
    tagline: entry.tagline,
    category: entry.category,
    icon: entry.icon,
    tags: entry.tags,
    recommendedRole: entry.recommendedRole,
    defaultSchedule: entry.defaultSchedule,
    defaultCadenceLabel: entry.defaultCadenceLabel,
    estimatedReadMinutes: entry.estimatedReadMinutes,
    requiredConnections: entry.requiredConnections,
    optionalConnections: entry.optionalConnections,
    recommendedSkills: entry.recommendedSkills,
    setupFieldsCount: entry.setupFields.length,
    alreadyInstalled: installedRoutines.length > 0,
    installedRoutines,
    installedBy,
    creator,
    connections: computeConnectionStatuses(entry, context.connectionsByService),
    suggestedAgent: computeSuggestedAgent(entry.recommendedRole, context.activeAgents, context.primaryAgentId),
    hasSampleOutput: entry.hasSampleOutput,
    contentHash: entry.contentHash,
  };
}

function matchesTemplateFilters(
  entry: RoutineCatalogTemplateEntry,
  creator: RoutineTemplateCreator,
  filters: ListRoutineTemplatesFilters | undefined,
): boolean {
  if (!filters) return true;

  if (filters.category?.trim()) {
    if (entry.category.toLowerCase() !== filters.category.trim().toLowerCase()) {
      return false;
    }
  }

  if (filters.connection?.trim()) {
    const wanted = filters.connection.trim().toLowerCase();
    const allConnections = [...entry.requiredConnections, ...entry.optionalConnections].map((c) => c.toLowerCase());
    if (!allConnections.includes(wanted)) {
      return false;
    }
  }

  if (filters.role?.trim()) {
    const wantedRole = filters.role.trim().toLowerCase();
    if (!entry.recommendedRole || entry.recommendedRole.toLowerCase() !== wantedRole) {
      return false;
    }
  }

  if (filters.creator?.trim()) {
    const wantedCreator = filters.creator.trim().toLowerCase();
    if (
      creator.id.toLowerCase() !== wantedCreator &&
      creator.name.toLowerCase() !== wantedCreator
    ) {
      return false;
    }
  }

  if (filters.q?.trim()) {
    const needle = filters.q.trim().toLowerCase();
    const haystack = [
      entry.name,
      entry.tagline,
      entry.slug,
      entry.key,
      entry.category,
      entry.recommendedRole ?? "",
      creator.name,
      ...entry.tags,
      ...entry.requiredConnections,
      ...entry.optionalConnections,
    ]
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(needle)) {
      return false;
    }
  }

  return true;
}

export function routineTemplatesService(
  db: Db,
  deps: {
    routines?: ReturnType<typeof routineService>;
  } = {},
) {
  const settings = instanceSettingsService(db);
  const routinesSvc = deps.routines ?? routineService(db);

  async function assertEnabled() {
    const experimental = await settings.getExperimental();
    if (experimental.enableInstallableRoutines !== true) {
      throw notFound("Installable routines are not enabled");
    }
  }

  async function loadCompanyContext(
    companyId: string,
    options: RoutineTemplateReadOptions = {},
  ): Promise<CompanyTemplateContext> {
    const viewerUserId = options.viewerUserId ?? null;
    const visibilityActor: RoutineVisibilityActor =
      options.visibilityActor !== undefined
        ? options.visibilityActor
        : viewerUserId
          ? { subjectType: "user", subjectId: viewerUserId }
          : null;
    const grantAgentId = visibilityActor?.subjectType === "agent" ? visibilityActor.subjectId : null;
    const grantUserId =
      viewerUserId ?? (visibilityActor?.subjectType === "user" ? visibilityActor.subjectId : null);
    const grantAccessCondition = grantAgentId
      ? sql`(${connectionGrants.kind} = 'organization' OR (${connectionGrants.kind} = 'agent' AND ${connectionGrants.subjectAgentId} = ${grantAgentId}) OR EXISTS (SELECT 1 FROM connection_grant_delegations d WHERE d.company_id = ${connectionGrants.companyId} AND d.grant_id = ${connectionGrants.id} AND d.agent_id = ${grantAgentId}))`
      : grantUserId
        ? sql`(${connectionGrants.kind} = 'organization' OR (${connectionGrants.kind} = 'user' AND ${connectionGrants.subjectUserId} = ${grantUserId}))`
        : eq(connectionGrants.kind, "organization");

    const [visibleRoutines, activeAgents, connectionRows, preferenceRows, companyTemplateRows] = await Promise.all([
      routinesSvc.list(companyId, { visibilityActor, view: "list" }),
      db
        .select({
          id: agents.id,
          name: agents.name,
          role: agents.role,
          title: agents.title,
          icon: agents.icon,
          appearance: agents.appearance,
          status: agents.status,
        })
        .from(agents)
        .where(and(
          eq(agents.companyId, companyId),
          notInArray(agents.status, ["terminated", "pending_approval"]),
        ))
        .orderBy(asc(agents.createdAt), asc(agents.id)),
      db
        .select({
          connectionId: toolConnections.id,
          connectionName: toolConnections.name,
          connectionUid: toolConnections.uid,
          sourceTemplateKey: sql<string | null>`${toolConnections.config} ->> 'sourceTemplateKey'`,
          provider: sql<string | null>`${toolConnections.config} ->> 'provider'`,
          configProject: sql<string | null>`coalesce(${toolConnections.config} ->> 'project', ${toolConnections.config} ->> 'projectSlug')`,
          configLogin: sql<string | null>`${toolConnections.config} ->> 'login'`,
          configAccountLabel: sql<string | null>`${toolConnections.config} ->> 'accountLabel'`,
          applicationKey: toolApplications.applicationKey,
          applicationName: toolApplications.name,
          matchedGrantId: connectionGrants.id,
          grantKind: connectionGrants.kind,
          grantTenantName: sql<string | null>`${connectionGrants.providerTenant} ->> 'name'`,
          grantGithubLogin: sql<string | null>`${connectionGrants.providerTenant} -> 'github' ->> 'login'`,
          hasAnyActiveGrant: sql<boolean>`EXISTS (SELECT 1 FROM connection_grants g WHERE g.company_id = ${toolConnections.companyId} AND g.connection_id = ${toolConnections.id} AND g.status = 'active')`,
        })
        .from(toolConnections)
        .innerJoin(
          toolApplications,
          and(
            eq(toolApplications.id, toolConnections.applicationId),
            eq(toolApplications.companyId, toolConnections.companyId),
          ),
        )
        .leftJoin(
          connectionGrants,
          and(
            eq(connectionGrants.companyId, toolConnections.companyId),
            eq(connectionGrants.connectionId, toolConnections.id),
            eq(connectionGrants.status, "active"),
            grantAccessCondition,
          ),
        )
        .where(and(
          eq(toolConnections.companyId, companyId),
          eq(toolConnections.enabled, true),
          eq(toolConnections.status, "active"),
        ))
        .orderBy(asc(toolConnections.createdAt), asc(toolConnections.id)),
      viewerUserId
        ? db
            .select({ primaryAgentId: userCompanyPreferences.primaryAgentId })
            .from(userCompanyPreferences)
            .where(and(
              eq(userCompanyPreferences.companyId, companyId),
              eq(userCompanyPreferences.userId, viewerUserId),
            ))
            .limit(1)
        : Promise.resolve([]),
      db
        .select({
          createdByAgentId: companyRoutineTemplates.createdByAgentId,
          createdByUserId: companyRoutineTemplates.createdByUserId,
        })
        .from(companyRoutineTemplates)
        .where(eq(companyRoutineTemplates.companyId, companyId)),
    ]);

    const agentById = new Map<string, ActiveAgentRow>(
      activeAgents.map((agent) => [agent.id, agent]),
    );

    const neededUserIds = new Set<string>();
    const missingAgentIds = new Set<string>();
    for (const row of companyTemplateRows) {
      if (row.createdByUserId && row.createdByUserId !== "board" && row.createdByUserId !== "local-board") {
        neededUserIds.add(row.createdByUserId);
      }
      if (row.createdByAgentId && !agentById.has(row.createdByAgentId)) {
        missingAgentIds.add(row.createdByAgentId);
      }
    }

    const installedByOriginId = new Map<string, RoutineTemplateInstalledCopy[]>();
    const rawInstallRows: Array<{
      originId: string;
      createdByUserId: string | null;
      createdByAgentId: string | null;
      responsibleUserId: string | null;
    }> = [];
    for (const row of visibleRoutines) {
      if (row.originKind !== ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE || row.status === "archived") continue;
      if (!row.originId) continue;
      if (options.installedRoutineFilter && !options.installedRoutineFilter(row)) {
        continue;
      }
      const list = installedByOriginId.get(row.originId) ?? [];
      list.push({ id: row.id, title: row.title, status: row.status });
      installedByOriginId.set(row.originId, list);
      rawInstallRows.push({
        originId: row.originId,
        createdByUserId: row.createdByUserId ?? null,
        createdByAgentId: row.createdByAgentId ?? null,
        responsibleUserId: row.responsibleUserId ?? null,
      });
      const userCandidate = row.createdByUserId ?? row.responsibleUserId ?? null;
      if (userCandidate && userCandidate !== "board" && userCandidate !== "local-board") {
        neededUserIds.add(userCandidate);
      }
      if (row.createdByAgentId && !agentById.has(row.createdByAgentId)) {
        missingAgentIds.add(row.createdByAgentId);
      }
    }

    const [userRows, extraAgentRows] = await Promise.all([
      neededUserIds.size > 0
        ? db
            .select({ id: authUsers.id, name: authUsers.name, image: authUsers.image })
            .from(authUsers)
            .where(inArray(authUsers.id, Array.from(neededUserIds)))
        : Promise.resolve([]),
      missingAgentIds.size > 0
        ? db
            .select({
              id: agents.id,
              name: agents.name,
              role: agents.role,
              title: agents.title,
              icon: agents.icon,
              appearance: agents.appearance,
              status: agents.status,
            })
            .from(agents)
            .where(and(eq(agents.companyId, companyId), inArray(agents.id, Array.from(missingAgentIds))))
        : Promise.resolve([]),
    ]);

    for (const agent of extraAgentRows) {
      agentById.set(agent.id, agent);
    }
    const userById = new Map(userRows.map((u) => [u.id, u]));

    const installersByOriginId = new Map<string, RoutineTemplateInstaller[]>();
    for (const row of rawInstallRows) {
      let installer: RoutineTemplateInstaller | null = null;
      const userCandidate =
        row.createdByUserId && row.createdByUserId !== "board" && row.createdByUserId !== "local-board"
          ? row.createdByUserId
          : row.responsibleUserId && row.responsibleUserId !== "board" && row.responsibleUserId !== "local-board"
            ? row.responsibleUserId
            : null;
      if (userCandidate) {
        const user = userById.get(userCandidate);
        installer = {
          kind: "user",
          id: userCandidate,
          name: user?.name ?? userCandidate,
          avatarUrl: user?.image ?? null,
          icon: null,
        };
      } else if (row.createdByAgentId) {
        const agent = agentById.get(row.createdByAgentId);
        if (agent) {
          installer = {
            kind: "agent",
            id: agent.id,
            name: agent.name,
            avatarUrl: agent.appearance ? agentAvatarUrl(agent.appearance) : null,
            icon: agent.icon,
          };
        }
      } else if (row.createdByUserId) {
        installer = {
          kind: "user",
          id: row.createdByUserId,
          name:
            row.createdByUserId === "local-board" || row.createdByUserId === "board"
              ? "Board"
              : row.createdByUserId,
          avatarUrl: null,
          icon: null,
        };
      }
      if (!installer) continue;
      const list = installersByOriginId.get(row.originId) ?? [];
      if (!list.some((existing) => existing.kind === installer.kind && existing.id === installer.id)) {
        list.push(installer);
        installersByOriginId.set(row.originId, list);
      }
    }

    const connectionsByService = new Map<string, ConnectedServiceInfo & { isPersonalGrant?: boolean }>();
    for (const row of connectionRows) {
      if (row.hasAnyActiveGrant && !row.matchedGrantId) {
        continue;
      }
      const isPersonalGrant = row.grantKind === "user" || row.grantKind === "agent";
      const githubLogin = row.grantGithubLogin?.trim() || row.configLogin?.trim() || null;
      const sentryProject = row.configProject?.trim() || null;
      const accountLabel =
        githubLogin
        ?? row.grantTenantName?.trim()
        ?? row.configAccountLabel?.trim()
        ?? row.connectionName.trim()
        ?? null;
      const info: ConnectedServiceInfo & { isPersonalGrant?: boolean } = {
        connectionId: row.connectionId,
        accountLabel,
        githubLogin,
        sentryProject,
        isPersonalGrant,
      };
      for (const serviceKey of extractConnectionServiceKeys(row)) {
        const existing = connectionsByService.get(serviceKey);
        if (!existing) {
          connectionsByService.set(serviceKey, info);
        } else if (isPersonalGrant && !existing.isPersonalGrant) {
          connectionsByService.set(serviceKey, info);
        } else if (existing.connectionId === info.connectionId) {
          if (!existing.githubLogin && info.githubLogin) {
            existing.githubLogin = info.githubLogin;
            existing.accountLabel = info.githubLogin;
          }
          if (!existing.sentryProject && info.sentryProject) {
            existing.sentryProject = info.sentryProject;
          }
        }
      }
    }

    return {
      installedByOriginId,
      installersByOriginId,
      activeAgents,
      agentById,
      userById,
      primaryAgentId: preferenceRows[0]?.primaryAgentId ?? null,
      connectionsByService,
    };
  }

  async function resolveTemplateSource(
    companyId: string,
    ref: string,
    context: Pick<CompanyTemplateContext, "agentById" | "userById">,
  ): Promise<ResolvedTemplateSource | null> {
    const bundled = readBundledRoutineTemplateContent(ref);
    if (bundled) {
      return {
        entry: bundled.entry,
        instructions: bundled.instructions,
        rawMarkdown: bundled.rawMarkdown,
        sampleOutput: bundled.sampleOutput,
        creator: PAPERCLIP_CREATOR,
      };
    }
    const [custom] = await db
      .select()
      .from(companyRoutineTemplates)
      .where(
        and(
          eq(companyRoutineTemplates.companyId, companyId),
          or(
            eq(companyRoutineTemplates.slug, ref),
            eq(companyRoutineTemplates.key, ref),
          ),
        ),
      )
      .limit(1);
    if (!custom) return null;
    return companyTemplateRowToSource(custom, context);
  }

  async function resolveTimeZone(requested: string | undefined, userId: string | null | undefined): Promise<string> {
    if (requested !== undefined) {
      const trimmed = requested.trim();
      if (!trimmed || !isValidTimeZone(trimmed)) {
        throw unprocessable(`Invalid timezone: ${requested}`);
      }
      return trimmed;
    }
    if (userId) {
      const pref = await workspacePreferenceService(db).get(userId);
      if (pref.timeZone && isValidTimeZone(pref.timeZone)) {
        return pref.timeZone;
      }
    }
    return "UTC";
  }

  return {
    assertEnabled,

    async listTemplates(
      companyId: string,
      filters?: ListRoutineTemplatesFilters,
      options: RoutineTemplateReadOptions = {},
    ): Promise<RoutineTemplateSummary[]> {
      await assertEnabled();
      const [bundledEntries, customRows, context] = await Promise.all([
        Promise.resolve(listBundledRoutineTemplates()),
        db
          .select()
          .from(companyRoutineTemplates)
          .where(eq(companyRoutineTemplates.companyId, companyId))
          .orderBy(desc(companyRoutineTemplates.createdAt), asc(companyRoutineTemplates.id)),
        loadCompanyContext(companyId, options),
      ]);
      const allItems: Array<{ entry: RoutineCatalogTemplateEntry; creator: RoutineTemplateCreator }> = [
        ...customRows.map((row) => {
          const source = companyTemplateRowToSource(row, context);
          return { entry: source.entry, creator: source.creator };
        }),
        ...bundledEntries.map((entry) => ({ entry, creator: PAPERCLIP_CREATOR })),
      ];
      return allItems
        .filter(({ entry, creator }) => matchesTemplateFilters(entry, creator, filters))
        .map(({ entry, creator }) => buildTemplateSummary(entry, context, creator));
    },

    async getTemplate(
      companyId: string,
      ref: string,
      options: RoutineTemplateReadOptions = {},
    ): Promise<RoutineTemplateDetail> {
      await assertEnabled();
      const context = await loadCompanyContext(companyId, options);
      const source = await resolveTemplateSource(companyId, ref, context);
      if (!source) {
        throw notFound("Routine template not found");
      }
      const summary = buildTemplateSummary(source.entry, context, source.creator);
      return {
        ...summary,
        instructions: source.instructions,
        rawMarkdown: source.rawMarkdown,
        sampleOutput: source.sampleOutput,
        setupFields: enrichSetupFields(source.entry.setupFields, context.connectionsByService),
        defaultPolicies: { ...source.entry.defaultPolicies },
      };
    },

    async createTemplate(
      companyId: string,
      rawInput: CreateRoutineTemplateInput,
      actor: RoutineTemplateActor,
    ): Promise<RoutineTemplateDetail> {
      await assertEnabled();
      const input = createRoutineTemplateSchema.parse(rawInput ?? {});
      const scheduleErrors = validateRoutineTemplateSchedule(input.defaultSchedule);
      if (scheduleErrors.length > 0) {
        throw unprocessable(scheduleErrors.join(" "), { code: "invalid_routine_template_schedule" });
      }
      const defaultCadenceLabel = formatRoutineTemplateCadence(input.defaultSchedule);

      const baseSlug = input.slug ?? slugifyTemplateName(input.name);
      const existingRows = await db
        .select({ slug: companyRoutineTemplates.slug })
        .from(companyRoutineTemplates)
        .where(eq(companyRoutineTemplates.companyId, companyId));
      const takenSlugs = new Set(existingRows.map((row) => row.slug));

      let slug = baseSlug;
      const isTaken = (candidate: string) =>
        takenSlugs.has(candidate) || Boolean(readBundledRoutineTemplateContent(candidate));

      if (isTaken(slug)) {
        if (input.slug) {
          throw conflict(`Routine template slug "${slug}" already exists`, {
            code: "routine_template_slug_exists",
          });
        }
        let suffix = 2;
        while (isTaken(`${baseSlug}-${suffix}`)) {
          suffix += 1;
        }
        slug = `${baseSlug}-${suffix}`;
      }

      const key = `company/${slug}`;
      const defaultPolicies = {
        priority: "medium",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        activityGatePolicy: "always",
      };
      const contentHash = createHash("sha256")
        .update(
          JSON.stringify({
            name: input.name,
            tagline: input.tagline,
            instructions: input.instructions,
            defaultSchedule: input.defaultSchedule,
          }),
        )
        .digest("hex");

      const [inserted] = await db
        .insert(companyRoutineTemplates)
        .values({
          companyId,
          key,
          slug,
          name: input.name,
          tagline: input.tagline,
          category: input.category,
          icon: input.icon,
          tags: input.tags,
          recommendedRole: input.recommendedRole ?? null,
          defaultSchedule: input.defaultSchedule,
          defaultCadenceLabel,
          instructions: input.instructions,
          requiredConnections: input.requiredConnections,
          optionalConnections: input.optionalConnections,
          recommendedSkills: input.recommendedSkills,
          setupFields: input.setupFields,
          defaultPolicies,
          contentHash,
          createdByAgentId: actor.agentId ?? null,
          createdByUserId: actor.userId ?? null,
        })
        .returning();

      const context = await loadCompanyContext(companyId, {
        viewerUserId: actor.userId ?? null,
        visibilityActor: actor.agentId
          ? { subjectType: "agent", subjectId: actor.agentId }
          : actor.userId
            ? { subjectType: "user", subjectId: actor.userId }
            : null,
      });
      const source = companyTemplateRowToSource(inserted!, context);
      const summary = buildTemplateSummary(source.entry, context, source.creator);
      return {
        ...summary,
        instructions: source.instructions,
        rawMarkdown: source.rawMarkdown,
        sampleOutput: source.sampleOutput,
        setupFields: enrichSetupFields(source.entry.setupFields, context.connectionsByService),
        defaultPolicies: { ...source.entry.defaultPolicies },
      };
    },

    async installTemplate(
      companyId: string,
      ref: string,
      rawInput: InstallRoutineTemplateInput,
      actor: RoutineTemplateActor,
    ): Promise<InstallRoutineTemplateResult> {
      await assertEnabled();
      const input = installRoutineTemplateSchema.parse(rawInput ?? {});
      const [timezone, context] = await Promise.all([
        resolveTimeZone(input.timezone, actor.userId ?? actor.actorResponsibleUserId ?? null),
        loadCompanyContext(companyId, {
          viewerUserId: actor.userId ?? null,
          visibilityActor: actor.agentId
            ? { subjectType: "agent", subjectId: actor.agentId }
            : actor.userId
              ? { subjectType: "user", subjectId: actor.userId }
              : null,
        }),
      ]);
      const content = await resolveTemplateSource(companyId, ref, context);
      if (!content) {
        throw notFound("Routine template not found");
      }
      const template = content.entry;

      const schedule = input.schedule ?? template.defaultSchedule;
      const scheduleErrors = validateRoutineTemplateSchedule(schedule);
      if (scheduleErrors.length > 0) {
        throw unprocessable(scheduleErrors.join(" "), { code: "invalid_routine_template_schedule" });
      }
      const cronExpression = routineTemplateScheduleToCron(schedule);
      const cadenceLabel = formatRoutineTemplateCadence(schedule);

      const enrichedFields = enrichSetupFields(template.setupFields, context.connectionsByService);
      const mergedSetupValues: Record<string, string> = {};
      for (const field of enrichedFields) {
        if (field.default !== undefined && field.default.trim().length > 0) {
          mergedSetupValues[field.key] = field.default.trim();
        }
        if (field.autoFillValue !== undefined && field.autoFillValue.trim().length > 0) {
          mergedSetupValues[field.key] = field.autoFillValue.trim();
        }
      }
      for (const [key, value] of Object.entries(input.setupValues ?? {})) {
        const trimmedKey = key.trim();
        if (!trimmedKey) continue;
        mergedSetupValues[trimmedKey] = value.trim();
      }

      const hasExplicitInstructions = typeof input.instructions === "string" && input.instructions.trim().length > 0;
      if (!hasExplicitInstructions) {
        const missingRequired = enrichedFields
          .filter((field) => field.required)
          .filter((field) => {
            const value = mergedSetupValues[field.key];
            return typeof value !== "string" || value.trim().length === 0;
          });
        if (missingRequired.length > 0) {
          throw unprocessable(
            `Missing required setup fields: ${missingRequired.map((field) => field.label).join(", ")}`,
            {
              code: "routine_template_missing_setup_fields",
              missingFields: missingRequired.map((field) => field.key),
            },
          );
        }
      }

      const renderedInstructions = hasExplicitInstructions
        ? input.instructions!.trim()
        : renderRoutineTemplateInstructions(content.instructions, mergedSetupValues, template.setupFields).rendered;

      const suggestedAgent = computeSuggestedAgent(
        template.recommendedRole,
        context.activeAgents,
        context.primaryAgentId,
      );
      const assigneeAgentId = input.assigneeAgentId !== undefined
        ? input.assigneeAgentId
        : (actor.agentId ?? suggestedAgent?.id ?? null);

      if (actor.agentId && !actor.userId && assigneeAgentId !== actor.agentId) {
        throw forbidden("Agents can only manage routines assigned to themselves");
      }

      const startPaused = Boolean(input.startPaused);
      const routineActor = {
        userId: actor.userId ?? null,
        agentId: actor.agentId ?? null,
        agentCompanyId: actor.agentCompanyId,
        actorResponsibleUserId: actor.actorResponsibleUserId ?? null,
        runId: actor.runId ?? null,
      };

      let routine: Awaited<ReturnType<typeof routinesSvc.create>> | null = null;
      let createdTrigger: Awaited<ReturnType<typeof routinesSvc.createTrigger>>;
      try {
        routine = await routinesSvc.create(
          companyId,
          createRoutineSchema.parse({
            title: input.title ?? template.name,
            description: renderedInstructions,
            assigneeAgentId,
            projectId: input.projectId ?? null,
            status: startPaused ? "paused" : "active",
            priority: template.defaultPolicies.priority,
            concurrencyPolicy: template.defaultPolicies.concurrencyPolicy,
            catchUpPolicy: template.defaultPolicies.catchUpPolicy,
            activityGatePolicy: template.defaultPolicies.activityGatePolicy,
          }),
          routineActor,
          {
            origin: {
              kind: ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
              id: template.key,
              unique: false,
            },
          },
        );
        createdTrigger = await routinesSvc.createTrigger(
          routine.id,
          createRoutineTriggerSchema.parse({
            kind: "schedule",
            label: cadenceLabel,
            cronExpression,
            timezone,
            enabled: true,
          }),
          { ...routineActor, requester: null },
        );
      } catch (error) {
        if (routine) {
          const half = routine;
          await routinesSvc.update(half.id, { status: "archived" }, routineActor).catch((archiveError) => {
            logger.warn({ err: archiveError, routineId: half.id }, "Could not archive routine template install whose trigger failed");
          });
        }
        throw error;
      }

      try {
        const telemetryClient = getTelemetryClient();
        if (telemetryClient) {
          const person = resolveTelemetryPerson({ runOwnerUserId: actor.userId ?? actor.actorResponsibleUserId ?? null });
          withTelemetryActor({ companyId, person }, () => trackRoutineCreated(telemetryClient));
        }
      } catch (err) {
        logger.warn({ err, routineId: routine.id }, "failed to emit routine.created telemetry for template install");
      }

      return {
        routine: {
          id: routine.id,
          title: routine.title,
          status: routine.status,
          originKind: routine.originKind ?? ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
          originId: routine.originId ?? template.key,
        },
        triggerId: createdTrigger.trigger.id,
        cadenceLabel,
        timezone,
        startPaused: startPaused || routine.status === "paused",
      };
    },
  };
}
