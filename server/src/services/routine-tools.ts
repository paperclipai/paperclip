import {
  createCoordinatedTasksSchema,
  createRoutineTemplateOfferSchema,
  createRoutineTemplateSchema,
  decideRecordReviewSchema,
  inspectWorkFrontierQuerySchema,
  ISSUE_PRIORITIES,
  requestRecordReviewSchema,
  ROUTINE_STATUSES,
  routineSuggestionCadenceLabel,
  routineSuggestionCadenceSchema,
  routineSuggestionCronExpression,
  routineTemplateCategorySchema,
  routineTemplateScheduleSchema,
  setRecordRequirementsSchema,
  updateRequirementSchema,
  upsertRequirementSchema,
  type CompanyRecordDetail,
  type CreateCoordinatedTasksResponse,
  type InspectWorkFrontierResponse,
  type RecommendRoutineTemplatePayload,
  type RecordDatabaseDetail,
  type RecordRequirementDto,
  type RequirementDto,
  type RoutineDetail,
  type RoutineListItem,
  type RoutineTemplateDetail,
  type RoutineTemplateSummary,
  type RoutineTrigger,
} from "@paperclipai/shared";
import { z } from "zod";
import { badRequest, HttpError } from "../errors.js";
import { fetchPaperclipApi } from "./paperclip-api-loopback.js";
import { RECORD_TOOL_UUID_RE, recordHref } from "./record-tools-schemas.js";

/**
 * Native agent tools for routines. Like the responsibility tools they call the
 * authenticated HTTP API with the run's agent token, so the routine routes'
 * rules apply: an agent manages its own routines and those of the person who
 * directed its run (when that person is responsible for them). A change to a
 * routine and its schedule is one routine revision the person can restore;
 * filing it under a responsibility is saved in their Dashboard history.
 */
export const ROUTINE_TEMPLATE_TOOL_NAMES = [
  "search_routine_templates",
  "get_routine_template",
  "recommend_routine_template",
  "create_routine_template",
] as const;
export type RoutineTemplateToolName = (typeof ROUTINE_TEMPLATE_TOOL_NAMES)[number];

export function isRoutineTemplateTool(name: string): name is RoutineTemplateToolName {
  return (ROUTINE_TEMPLATE_TOOL_NAMES as readonly string[]).includes(name);
}

export const INSTALLABLE_ROUTINES_DISABLED_CODE = "installable_routines_disabled" as const;

export function routineTemplateToolsDisabledError() {
  return new HttpError(
    404,
    "Installable routines are turned off on this instance. Enable Installable Routines in Experimental settings to use routine template tools.",
    { code: INSTALLABLE_ROUTINES_DISABLED_CODE },
  );
}

export const ROUTINE_TOOL_NAMES = [
  "list_routines",
  "update_routine",
  ...ROUTINE_TEMPLATE_TOOL_NAMES,
] as const;
export type RoutineToolName = (typeof ROUTINE_TOOL_NAMES)[number];

export function isRoutineTool(name: string): name is RoutineToolName {
  return (ROUTINE_TOOL_NAMES as readonly string[]).includes(name);
}

const uuid = z.string().guid();

export const searchRoutineTemplatesToolInput = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  category: routineTemplateCategorySchema.optional(),
  connection: z.string().trim().min(1).max(100).optional(),
  role: z.string().trim().min(1).max(100).optional(),
  limit: z.number().int().min(1).max(25).optional().default(10),
}).strict();

export const getRoutineTemplateToolInput = z.object({
  templateRef: z.string().trim().min(1).max(200),
}).strict();

export const recommendRoutineTemplateToolInput = z.object({
  templateRef: z.string().trim().min(1).max(200),
  reason: z.string().trim().min(1).max(1000),
  idempotencyKey: z.string().trim().min(1).max(255),
  taskId: z.string().trim().min(1).max(200).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  assigneeAgentId: uuid.nullable().optional(),
  projectId: uuid.nullable().optional(),
  schedule: routineTemplateScheduleSchema.optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  setupValues: z.record(z.string().trim().min(1).max(120), z.string().max(4000)).optional(),
  customizedInstructions: z.string().trim().min(1).max(50_000).optional(),
}).strict();

export const listRoutinesToolInput = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  status: z.enum(ROUTINE_STATUSES).optional(),
  assigneeAgentId: uuid.optional(),
  projectId: uuid.optional(),
  responsibleUserId: z.string().trim().min(1).max(200).optional(),
  responsibilityId: uuid.optional(),
  unfiled: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional().default(50),
}).strict();

/** A cadence (the same one routine offers use) plus an optional IANA time zone. */
function parseSchedule(value: unknown) {
  const { timezone, ...cadence } = z.object({ timezone: z.string().trim().min(1).max(100).optional() }).loose().parse(value);
  return { ...routineSuggestionCadenceSchema.parse(cadence), timezone };
}

export const updateRoutineToolInput = z.object({
  routineId: uuid,
  title: z.string().trim().min(1).max(200).optional(),
  instructions: z.string().max(200_000).nullable().optional(),
  assigneeAgentId: uuid.nullable().optional(),
  projectId: uuid.nullable().optional(),
  status: z.enum(ROUTINE_STATUSES).optional(),
  priority: z.enum(ISSUE_PRIORITIES).optional(),
  schedule: z.unknown().optional(),
  fileUnder: uuid.optional(),
  eventTriggers: z.array(z.record(z.string(), z.unknown())).max(20).optional(),
  deleteEventTriggerIds: z.array(uuid).max(20).optional(),
}).strict();

/** What a write reports beside its body: the Dashboard version it saved, if any, and whose Dashboard it is. */
type ApiMeta = { version?: string | null; owner?: string | null };
type ApiCall = (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown, meta?: ApiMeta) => Promise<unknown>;

function apiCaller(input: { apiUrl: string; token: string; runId?: string | null }, fetcher: typeof fetch): ApiCall {
  const headers = input.runId ? { "X-Paperclip-Run-Id": input.runId } : undefined;
  return async (method, path, body, meta) => {
    const response = await fetchPaperclipApi({ ...input, method, path, body, headers, fetcher });
    const result = await response.json().catch(() => ({}));
    if (meta) {
      meta.version = response.headers.get("x-paperclip-dashboard-version");
      meta.owner = response.headers.get("x-paperclip-dashboard-owner");
    }
    if (!response.ok) {
      throw new HttpError(response.status, typeof result?.error === "string" ? result.error : `Routine tool failed (${response.status})`,
        typeof result?.code === "string" ? { code: result.code } : undefined);
    }
    return result;
  };
}

function pageHref(prefix: string | null | undefined, path: string) {
  return prefix ? `/${encodeURIComponent(prefix)}${path}` : null;
}

type ScheduleTrigger = Pick<RoutineTrigger, "id" | "kind" | "enabled" | "cronExpression" | "timezone" | "nextRunAt"> & { label?: string | null; archived?: boolean };

function schedules(triggers: readonly ScheduleTrigger[]) {
  return triggers.filter((trigger) => !trigger.archived).map((trigger) => ({
    triggerId: trigger.id, kind: trigger.kind, enabled: trigger.enabled,
    cronExpression: trigger.cronExpression, timezone: trigger.timezone, nextRunAt: trigger.nextRunAt,
  }));
}

function activeTask(issue: RoutineDetail["activeIssue"] | undefined, prefix: string | null | undefined) {
  return issue ? {
    identifier: issue.identifier, title: issue.title, status: issue.status,
    href: pageHref(prefix, `/issues/${encodeURIComponent(issue.identifier ?? issue.id)}`),
  } : null;
}

async function listRoutines(call: ApiCall, companyId: string, args: unknown, prefix: string | null | undefined) {
  const input = listRoutinesToolInput.parse(args);
  // Every filter runs in the routine list's query, so nothing is cut before it is matched.
  const params = new URLSearchParams();
  if (input.query) params.set("q", input.query);
  for (const key of ["status", "assigneeAgentId", "projectId", "responsibleUserId", "responsibilityId"] as const) {
    const value = input[key];
    if (value) params.set(key, value);
  }
  if (input.unfiled) params.set("unfiled", "true");
  const query = params.toString() ? `?${params}` : "";
  const matches = await call("GET", `/companies/${encodeURIComponent(companyId)}/routines${query}`) as RoutineListItem[];
  return {
    total: matches.length,
    routines: matches.slice(0, input.limit).map((routine) => ({
      id: routine.id,
      title: routine.title,
      status: routine.status,
      assigneeAgentId: routine.assigneeAgentId,
      projectId: routine.projectId,
      responsibleUserId: routine.responsibleUserId,
      triggers: schedules(routine.triggers),
      lastRun: routine.lastRun ? { status: routine.lastRun.status, at: routine.lastRun.triggeredAt } : null,
      activeTask: activeTask(routine.activeIssue, prefix),
      href: pageHref(prefix, `/routines/${encodeURIComponent(routine.id)}`),
    })),
    truncated: matches.length > input.limit,
  };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function updateRoutine(call: ApiCall, companyId: string, args: unknown, prefix: string | null | undefined) {
  const input = updateRoutineToolInput.parse(args);
  const schedule = input.schedule === undefined || input.schedule === null ? input.schedule : parseSchedule(input.schedule);
  const id = encodeURIComponent(input.routineId);
  const hasEventTriggerMutations = Boolean(input.eventTriggers?.length || input.deleteEventTriggerIds?.length);
  const before = await call("GET", `/routines/${id}`) as RoutineDetail;
  const patch: Record<string, unknown> = {};
  if (input.title !== undefined) patch.title = input.title;
  if (input.instructions !== undefined) patch.description = input.instructions;
  for (const key of ["assigneeAgentId", "projectId", "status", "priority"] as const) {
    if (input[key] !== undefined) patch[key] = input[key];
  }
  if (schedule !== undefined) {
    // Without a zone the server keeps the current schedule's, else uses the person's own.
    patch.schedule = schedule === null ? null
      : { cronExpression: routineSuggestionCronExpression(schedule), ...(schedule.timezone ? { timezone: schedule.timezone } : {}) };
  }
  if (Object.keys(patch).length === 0 && !input.fileUnder && !hasEventTriggerMutations) {
    throw new HttpError(422, "Send at least one field to change");
  }
  // The fields and the schedule are one change and one revision; a change made since `before` makes it fail instead of mixing.
  if (Object.keys(patch).length > 0) {
    await call("PATCH", `/routines/${id}`, { ...patch, baseRevisionId: before.latestRevisionId });
  }
  // Filing is a separate change in the person's Dashboard history. If it fails after the routine changed, say what was saved.
  let filedUnder: Record<string, unknown> | null = null;
  if (input.fileUnder) {
    const meta: ApiMeta = {};
    try {
      await call("POST", `/responsibilities/${encodeURIComponent(input.fileUnder)}/file`, { items: [{ kind: "routine", id: input.routineId }] }, meta);
      filedUnder = {
        responsibilityId: input.fileUnder,
        undo: meta.version
          ? "Saved as a version in the Dashboard history of the person in dashboardOwnerUserId, where they can undo it; remove_from_responsibility also unfiles it."
          : "Not in the person's Dashboard history; remove_from_responsibility unfiles it.",
        ...(meta.version ? { dashboardVersionId: meta.version, dashboardOwnerUserId: meta.owner ?? null } : {}),
      };
    } catch (error) {
      if (Object.keys(patch).length === 0 && !hasEventTriggerMutations) throw error;
      filedUnder = { responsibilityId: input.fileUnder, failed: true, error: errorMessage(error), note: "The routine change above was saved; only the filing failed." };
    }
  }
  for (const triggerId of input.deleteEventTriggerIds ?? []) {
    await call("DELETE", `/routines/${id}/event-triggers/${encodeURIComponent(triggerId)}`);
  }
  const savedEventTriggers: unknown[] = [];
  for (const rawTrigger of input.eventTriggers ?? []) {
    const payload: Record<string, unknown> = { ...rawTrigger };
    if (typeof payload.watchDatabase === "string" && payload.watchDatabase.trim()) {
      const dbRef = payload.watchDatabase.trim();
      delete payload.watchDatabase;
      if (uuid.safeParse(dbRef).success) {
        payload.watchDatabaseId = dbRef;
      } else {
        const db = await call("GET", `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}`) as { id: string };
        payload.watchDatabaseId = db.id;
      }
    }
    const res = await call("POST", `/routines/${id}/event-triggers`, payload) as {
      eventTrigger?: unknown;
      trigger?: unknown;
    };
    savedEventTriggers.push(res.eventTrigger ?? res.trigger);
  }
  const after = await call("GET", `/routines/${id}`) as RoutineDetail;
  const enabledSchedules = (triggers: readonly ScheduleTrigger[]) =>
    triggers.filter((trigger) => trigger.kind === "schedule" && trigger.enabled && !trigger.archived);
  const current = enabledSchedules(after.triggers)[0];
  return {
    routine: {
      id: after.id, title: after.title, status: after.status, assigneeAgentId: after.assigneeAgentId,
      projectId: after.projectId, priority: after.priority, responsibleUserId: after.responsibleUserId,
      triggers: schedules(after.triggers), revision: after.latestRevisionNumber,
      activeTask: activeTask(after.activeIssue, prefix),
      href: pageHref(prefix, `/routines/${encodeURIComponent(after.id)}`),
    },
    ...(schedule === null ? { schedule: { turnedOff: enabledSchedules(before.triggers).length } } : {}),
    ...(schedule && current ? {
      schedule: { label: routineSuggestionCadenceLabel(schedule), cronExpression: current.cronExpression, timezone: current.timezone },
    } : {}),
    ...(filedUnder ? { filedUnder } : {}),
    ...(savedEventTriggers.length > 0 ? { eventTriggers: savedEventTriggers } : {}),
    ...(input.deleteEventTriggerIds?.length ? { deletedEventTriggerIds: input.deleteEventTriggerIds } : {}),
    ...(after.latestRevisionNumber !== before.latestRevisionNumber ? {
      undo: `The routine${schedule !== undefined ? " and its schedule" : ""} saved as revision ${after.latestRevisionNumber}; restoring revision ${before.latestRevisionNumber} from the routine's history undoes that${input.fileUnder ? " (not the filing; see filedUnder)" : ""}.`,
    } : {}),
  };
}

async function searchRoutineTemplates(
  call: ApiCall,
  companyId: string,
  args: unknown,
  prefix: string | null | undefined,
) {
  const input = searchRoutineTemplatesToolInput.parse(args ?? {});
  const params = new URLSearchParams();
  if (input.query) params.set("q", input.query);
  if (input.category) params.set("category", input.category);
  if (input.connection) params.set("connection", input.connection);
  if (input.role) params.set("role", input.role);
  const query = params.toString() ? `?${params}` : "";
  const raw = await call("GET", `/companies/${encodeURIComponent(companyId)}/routine-templates${query}`) as
    | RoutineTemplateSummary[]
    | { templates?: RoutineTemplateSummary[] };
  const matches = Array.isArray(raw) ? raw : Array.isArray(raw?.templates) ? raw.templates : [];
  return {
    total: matches.length,
    templates: matches.slice(0, input.limit).map((template) => ({
      key: template.key,
      slug: template.slug,
      name: template.name,
      tagline: template.tagline,
      category: template.category,
      icon: template.icon,
      tags: template.tags,
      recommendedRole: template.recommendedRole ?? null,
      defaultSchedule: template.defaultSchedule,
      defaultCadenceLabel: template.defaultCadenceLabel,
      requiredConnections: template.requiredConnections,
      optionalConnections: template.optionalConnections,
      connections: template.connections,
      setupFieldsCount: template.setupFieldsCount,
      alreadyInstalled: template.alreadyInstalled,
      installedRoutines: template.installedRoutines.map((copy) => ({
        id: copy.id,
        title: copy.title,
        status: copy.status,
        href: pageHref(prefix, `/routines/${encodeURIComponent(copy.id)}`),
      })),
      suggestedAgent: template.suggestedAgent
        ? { id: template.suggestedAgent.id, name: template.suggestedAgent.name, reason: template.suggestedAgent.reason }
        : null,
      hasSampleOutput: template.hasSampleOutput,
    })),
    truncated: matches.length > input.limit,
  };
}

async function getRoutineTemplate(
  call: ApiCall,
  companyId: string,
  args: unknown,
  prefix: string | null | undefined,
) {
  const input = getRoutineTemplateToolInput.parse(args ?? {});
  const template = await call(
    "GET",
    `/companies/${encodeURIComponent(companyId)}/routine-templates/${encodeURIComponent(input.templateRef)}`,
  ) as RoutineTemplateDetail;
  return {
    key: template.key,
    slug: template.slug,
    name: template.name,
    tagline: template.tagline,
    category: template.category,
    icon: template.icon,
    tags: template.tags,
    recommendedRole: template.recommendedRole ?? null,
    defaultSchedule: template.defaultSchedule,
    defaultCadenceLabel: template.defaultCadenceLabel,
    estimatedReadMinutes: template.estimatedReadMinutes,
    requiredConnections: template.requiredConnections,
    optionalConnections: template.optionalConnections,
    recommendedSkills: template.recommendedSkills,
    connections: template.connections,
    setupFields: template.setupFields,
    defaultPolicies: template.defaultPolicies,
    instructions: template.instructions,
    sampleOutput: template.sampleOutput,
    alreadyInstalled: template.alreadyInstalled,
    installedRoutines: template.installedRoutines.map((copy) => ({
      id: copy.id,
      title: copy.title,
      status: copy.status,
      href: pageHref(prefix, `/routines/${encodeURIComponent(copy.id)}`),
    })),
    suggestedAgent: template.suggestedAgent
      ? { id: template.suggestedAgent.id, name: template.suggestedAgent.name, reason: template.suggestedAgent.reason }
      : null,
  };
}

async function recommendRoutineTemplate(
  call: ApiCall,
  defaultIssueId: string | null | undefined,
  args: unknown,
) {
  const input = recommendRoutineTemplateToolInput.parse(args ?? {});
  const targetIssueId = input.taskId ?? defaultIssueId;
  if (!targetIssueId) {
    throw badRequest("No active task ID available; pass taskId or call from an active task or chat.");
  }
  const body = createRoutineTemplateOfferSchema.parse({
    templateRef: input.templateRef,
    reason: input.reason,
    idempotencyKey: input.idempotencyKey,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.assigneeAgentId !== undefined ? { assigneeAgentId: input.assigneeAgentId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
    ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
    ...(input.setupValues !== undefined ? { setupValues: input.setupValues } : {}),
    ...(input.customizedInstructions !== undefined ? { customizedInstructions: input.customizedInstructions } : {}),
  });
  const raw = await call(
    "POST",
    `/issues/${encodeURIComponent(targetIssueId)}/routine-template-offers`,
    body,
  ) as {
    id?: string;
    issueId?: string;
    status?: string;
    payload?: Partial<RecommendRoutineTemplatePayload>;
    interaction?: {
      id?: string;
      issueId?: string;
      status?: string;
      payload?: Partial<RecommendRoutineTemplatePayload>;
    };
  };
  const interaction = raw?.interaction ?? raw;
  const payload = interaction?.payload;
  return {
    interactionId: interaction?.id ?? null,
    issueId: interaction?.issueId ?? targetIssueId,
    status: interaction?.status ?? "pending",
    templateKey: payload?.templateKey ?? null,
    templateSlug: payload?.templateSlug ?? null,
    recommendedTitle: payload?.recommendedTitle ?? input.title ?? null,
    cadenceLabel: payload?.cadenceLabel ?? null,
    timezone: payload?.timezone ?? input.timezone ?? null,
    note: "Posted an inline routine template recommendation card. The person can review, customize, and install or dismiss it without waking you.",
  };
}

async function createRoutineTemplate(
  call: ApiCall,
  companyId: string,
  args: unknown,
  prefix: string | null | undefined,
) {
  const input = createRoutineTemplateSchema.parse(args ?? {});
  const created = await call(
    "POST",
    `/companies/${encodeURIComponent(companyId)}/routine-templates`,
    input,
  ) as RoutineTemplateDetail;
  return {
    key: created.key,
    slug: created.slug,
    name: created.name,
    tagline: created.tagline,
    category: created.category,
    icon: created.icon,
    tags: created.tags,
    defaultSchedule: created.defaultSchedule,
    defaultCadenceLabel: created.defaultCadenceLabel,
    creator: created.creator ?? null,
    href: pageHref(prefix, `/routines/directory?template=${encodeURIComponent(created.slug)}`),
  };
}

/** All transports use the normal authenticated API, including its validation and audit path. */
export async function callRoutineTool(input: {
  name: RoutineToolName;
  arguments: Record<string, unknown>;
  apiUrl: string;
  token: string;
  companyId: string;
  /** Active task or chat ID; used by task-scoped tools like recommend_routine_template when taskId is omitted. */
  issueId?: string | null;
  /** Active run ID forwarded as X-Paperclip-Run-Id for mutation audit trails. */
  runId?: string | null;
  /** The company's issue prefix; results then carry page hrefs. */
  companyPrefix?: string | null;
}, fetcher: typeof fetch = fetch) {
  const call = apiCaller(input, fetcher);
  switch (input.name) {
    case "list_routines": return listRoutines(call, input.companyId, input.arguments, input.companyPrefix);
    case "update_routine": return updateRoutine(call, input.companyId, input.arguments, input.companyPrefix);
    case "search_routine_templates": return searchRoutineTemplates(call, input.companyId, input.arguments, input.companyPrefix);
    case "get_routine_template": return getRoutineTemplate(call, input.companyId, input.arguments, input.companyPrefix);
    case "recommend_routine_template": return recommendRoutineTemplate(call, input.issueId, input.arguments);
    case "create_routine_template": return createRoutineTemplate(call, input.companyId, input.arguments, input.companyPrefix);
  }
}

export const COORDINATION_TOOL_NAMES = [
  "upsert_requirement",
  "set_record_requirements",
  "inspect_work_frontier",
  "create_coordinated_tasks",
] as const;

export type CoordinationToolName = (typeof COORDINATION_TOOL_NAMES)[number];

export function isCoordinationTool(name: string): name is CoordinationToolName {
  return (COORDINATION_TOOL_NAMES as readonly string[]).includes(name);
}

export interface CoordinationToolInput {
  name: CoordinationToolName;
  arguments: unknown;
  apiUrl: string;
  token: string;
  companyId: string;
  issueId: string;
  agentId?: string | null;
  runId?: string | null;
  companyPrefix?: string | null;
}

type CoordHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type CoordApiCall = <T = unknown>(method: CoordHttpMethod, path: string, body?: unknown) => Promise<T>;

function createCoordinationApiCaller(
  input: { apiUrl: string; token: string; runId?: string | null },
  fetcher: typeof fetch,
): CoordApiCall {
  const headers = input.runId ? { "X-Paperclip-Run-Id": input.runId } : undefined;
  return async <T = unknown>(method: CoordHttpMethod, path: string, body?: unknown): Promise<T> => {
    const response = await fetchPaperclipApi({
      apiUrl: input.apiUrl,
      token: input.token,
      method,
      path,
      body,
      headers,
      fetcher,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new HttpError(
        response.status,
        typeof result?.error === "string"
          ? result.error
          : `Coordination tool request failed (${response.status})`,
        typeof result?.code === "string" ? { code: result.code } : undefined,
      );
    }
    return result as T;
  };
}

function requirementHref(prefix: string | null | undefined, requirementId: string): string | null {
  return prefix ? `/${encodeURIComponent(prefix)}/requirements/${encodeURIComponent(requirementId)}` : null;
}

async function resolveCoordDatabaseId(call: CoordApiCall, companyId: string, dbRef: string): Promise<string> {
  const trimmed = dbRef.trim();
  if (RECORD_TOOL_UUID_RE.test(trimmed)) return trimmed;
  const detail = await call<RecordDatabaseDetail>(
    "GET",
    `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(trimmed)}`,
  );
  return detail.id;
}

async function resolveCoordRecordId(
  call: CoordApiCall,
  companyId: string,
  recordRef: string,
  databaseRef?: string,
): Promise<string> {
  const trimmed = recordRef.trim();
  if (RECORD_TOOL_UUID_RE.test(trimmed)) return trimmed;
  if (!databaseRef?.trim()) {
    throw badRequest("Provide 'database' when referencing a record by recordKey instead of UUID");
  }
  const detail = await call<CompanyRecordDetail>(
    "GET",
    `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(databaseRef.trim())}/records/${encodeURIComponent(trimmed)}`,
  );
  return detail.id;
}

const upsertRequirementToolInput = z
  .object({
    requirementId: z.string().uuid().optional(),
    key: z.string().trim().min(1).max(120).optional(),
    title: z.string().trim().min(1).max(300).optional(),
    kind: z.enum(["existence", "state", "quantity", "quality", "temporal"]).optional(),
    strength: z.enum(["required", "expected", "optional"]).optional(),
    scope: z.enum(["reusable", "record_local"]).optional(),
    responsibilityId: z.string().uuid().nullable().optional(),
    database: z.string().trim().min(1).max(200).nullable().optional(),
    localRecordId: z.string().uuid().nullable().optional(),
    description: z.string().max(50_000).nullable().optional(),
    blocksWhenCel: z.string().nullable().optional(),
    predicate: z.record(z.string(), z.unknown()).nullable().optional(),
    reviewConfig: z.record(z.string(), z.unknown()).nullable().optional(),
    autoAttach: z.record(z.string(), z.unknown()).nullable().optional(),
    archived: z.boolean().optional(),
  })
  .strict();

const setRecordRequirementsToolInput = z
  .object({
    record: z.string().trim().min(1).max(200),
    database: z.string().trim().min(1).max(200).optional(),
    mode: z.enum(["merge", "replace"]).optional(),
    items: z.array(z.record(z.string(), z.unknown())).max(100).optional(),
    requestReview: z.record(z.string(), z.unknown()).optional(),
    reviewDecision: z
      .object({
        recordRequirementId: z.string().uuid().optional(),
        requirementKey: z.string().trim().min(1).max(120).optional(),
        decision: z.enum(["approved", "changes_requested", "waived"]),
        note: z.string().max(4000).nullable().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export async function callCoordinationTool(
  input: CoordinationToolInput,
  fetcher: typeof fetch = fetch,
) {
  const call = createCoordinationApiCaller(input, fetcher);
  const companyId = input.companyId;

  switch (input.name) {
    case "upsert_requirement": {
      const parsed = upsertRequirementToolInput.parse(input.arguments ?? {});

      if (parsed.requirementId && !parsed.key && !parsed.kind) {
        const patchBody = updateRequirementSchema.parse({
          ...(parsed.title !== undefined ? { title: parsed.title } : {}),
          ...(parsed.description !== undefined ? { description: parsed.description } : {}),
          ...(parsed.strength !== undefined ? { strength: parsed.strength } : {}),
          ...(parsed.blocksWhenCel !== undefined ? { blocksWhenCel: parsed.blocksWhenCel } : {}),
          ...(parsed.predicate !== undefined ? { predicate: parsed.predicate } : {}),
          ...(parsed.reviewConfig !== undefined ? { reviewConfig: parsed.reviewConfig } : {}),
          ...(parsed.archived !== undefined ? { archived: parsed.archived } : {}),
        });
        const res = await call<{ requirement: RequirementDto }>(
          "PATCH",
          `/companies/${encodeURIComponent(companyId)}/requirements/${encodeURIComponent(parsed.requirementId)}`,
          patchBody,
        );
        return {
          requirement: res.requirement,
          href: requirementHref(input.companyPrefix, res.requirement.id),
        };
      }

      const ownerDatabaseId =
        parsed.database === null
          ? null
          : parsed.database
            ? await resolveCoordDatabaseId(call, companyId, parsed.database)
            : undefined;

      let autoAttach: Record<string, unknown> | null | undefined = parsed.autoAttach;
      if (autoAttach && typeof autoAttach.database === "string") {
        const { database: attachDbRef, ...rest } = autoAttach;
        const resolvedAttachDbId = await resolveCoordDatabaseId(call, companyId, attachDbRef);
        autoAttach = { ...rest, databaseId: resolvedAttachDbId };
      }

      const body = upsertRequirementSchema.parse({
        ...(parsed.requirementId ? { requirementId: parsed.requirementId } : {}),
        ...(parsed.scope ? { scope: parsed.scope } : {}),
        ...(parsed.responsibilityId !== undefined
          ? { ownerResponsibilityId: parsed.responsibilityId }
          : {}),
        ...(ownerDatabaseId !== undefined ? { ownerDatabaseId } : {}),
        ...(parsed.localRecordId !== undefined ? { localRecordId: parsed.localRecordId } : {}),
        key: parsed.key,
        title: parsed.title,
        ...(parsed.description !== undefined ? { description: parsed.description } : {}),
        kind: parsed.kind,
        ...(parsed.strength ? { strength: parsed.strength } : {}),
        ...(parsed.blocksWhenCel !== undefined ? { blocksWhenCel: parsed.blocksWhenCel } : {}),
        ...(parsed.predicate !== undefined ? { predicate: parsed.predicate } : {}),
        ...(parsed.reviewConfig !== undefined ? { reviewConfig: parsed.reviewConfig } : {}),
        ...(autoAttach !== undefined ? { autoAttach } : {}),
      });

      const res = await call<{ requirement: RequirementDto }>(
        "POST",
        `/companies/${encodeURIComponent(companyId)}/requirements`,
        body,
      );
      return {
        requirement: res.requirement,
        href: requirementHref(input.companyPrefix, res.requirement.id),
      };
    }

    case "set_record_requirements": {
      const parsed = setRecordRequirementsToolInput.parse(input.arguments ?? {});
      const recordId = await resolveCoordRecordId(call, companyId, parsed.record, parsed.database);

      if (!parsed.items?.length && !parsed.requestReview && !parsed.reviewDecision) {
        throw badRequest("Specify at least one of items, requestReview, or reviewDecision");
      }

      let latestRequirements: RecordRequirementDto[] | undefined;

      if (parsed.items && parsed.items.length > 0) {
        const body = setRecordRequirementsSchema.parse({
          mode: parsed.mode ?? "merge",
          items: parsed.items,
        });
        const res = await call<{ requirements: RecordRequirementDto[] }>(
          "PUT",
          `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/requirements`,
          body,
        );
        latestRequirements = res.requirements;
      }

      if (parsed.requestReview) {
        const reviewBody = requestRecordReviewSchema.parse(parsed.requestReview);
        const res = await call<{ requirements: RecordRequirementDto[] }>(
          "POST",
          `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/reviews/request`,
          reviewBody,
        );
        latestRequirements = res.requirements;
      }

      if (parsed.reviewDecision) {
        let targetRrId = parsed.reviewDecision.recordRequirementId;
        if (!targetRrId && parsed.reviewDecision.requirementKey) {
          const current =
            latestRequirements ??
            (
              await call<{ requirements: RecordRequirementDto[] }>(
                "GET",
                `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/requirements`,
              )
            ).requirements;
          const match = current.find(
            (r) => r.requirement.key === parsed.reviewDecision!.requirementKey,
          );
          if (!match) {
            throw badRequest(
              `Requirement '${parsed.reviewDecision.requirementKey}' is not attached to record ${recordId}`,
            );
          }
          targetRrId = match.id;
        }
        if (!targetRrId) {
          throw badRequest("reviewDecision requires recordRequirementId or requirementKey");
        }

        const decisionBody = decideRecordReviewSchema.parse({
          decision: parsed.reviewDecision.decision,
          note: parsed.reviewDecision.note ?? null,
        });
        await call<{ recordRequirement: RecordRequirementDto }>(
          "POST",
          `/companies/${encodeURIComponent(companyId)}/record-requirements/${encodeURIComponent(targetRrId)}/review-decision`,
          decisionBody,
        );
      }

      const finalRes = await call<{ requirements: RecordRequirementDto[] }>(
        "GET",
        `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/requirements`,
      );

      return {
        recordId,
        href: recordHref(input.companyPrefix, recordId),
        requirements: finalRes.requirements,
      };
    }

    case "inspect_work_frontier": {
      const query = inspectWorkFrontierQuerySchema.parse(input.arguments ?? {});
      const params = new URLSearchParams();
      if (query.responsibilityId) params.set("responsibilityId", query.responsibilityId);
      if (query.database) params.set("database", query.database);
      if (query.recordId) params.set("recordId", query.recordId);
      params.set("depth", String(query.depth));

      return call<InspectWorkFrontierResponse>(
        "GET",
        `/companies/${encodeURIComponent(companyId)}/coordination/frontier?${params.toString()}`,
      );
    }

    case "create_coordinated_tasks": {
      const body = createCoordinatedTasksSchema.parse(input.arguments ?? {});
      return call<CreateCoordinatedTasksResponse>(
        "POST",
        `/companies/${encodeURIComponent(companyId)}/coordination/tasks`,
        body,
      );
    }
  }
}
