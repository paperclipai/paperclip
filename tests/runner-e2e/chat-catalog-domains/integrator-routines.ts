import type { RoutineDetail, RoutineListItem, RoutineRevision, RoutineRunSummary } from "../../../packages/shared/src/types/routine.js";
import type { ChatCatalogContext, ChatCatalogCase } from "../chat-catalog-contract.js";
import { checks, hasLink, project, observation, type Entity, type InternalObservation } from "./internal-support.js";
import { chatCompletionFollowUp, runIssueId } from "./run-roles.js";
import { parseCron } from "../../../server/src/services/cron.js";
import { fixtureWorker } from "./internal-definition.js";
import { integratorDefinition, inspectResult, observeInternal } from "./integrator-support.js";
interface RoutinesObservation extends InternalObservation {
  routines: RoutineDetail[]; histories: Record<string, RoutineRunSummary[]>; routineRevisions: Record<string, RoutineRevision[]>;
  browserTimezone: string; sourceId?: string;
}
const root = (ctx: ChatCatalogContext) => `/api/companies/${ctx.input.fixtures.company.id}`;
async function observeRoutines(ctx: ChatCatalogContext, state: Record<string, unknown>): Promise<RoutinesObservation> {
  const base = await observeInternal(ctx, state); const api = ctx.input.api;
  const listed = await api.get<RoutineListItem[]>(`${root(ctx)}/routines`);
  const routines = await Promise.all(listed.map(row => api.get<RoutineDetail>(`/api/routines/${row.id}`)));
  const histories = Object.fromEntries(await Promise.all(routines.map(async row => [row.id, await api.get<RoutineRunSummary[]>(`/api/routines/${row.id}/runs`)])));
  const routineRevisions = Object.fromEntries(await Promise.all(routines.map(async row => [row.id, await api.get<RoutineRevision[]>(`/api/routines/${row.id}/revisions`)])));
  return { ...base, routines, histories, routineRevisions, browserTimezone: await ctx.input.page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), sourceId: ctx.issue()?.id };
}
function routineObservation(value: unknown): RoutinesObservation | undefined {
  const o = value as RoutinesObservation;
  return observation(value) && Array.isArray(o.routines) && !!o.histories && !!o.routineRevisions && typeof o.browserTimezone === "string" ? o : undefined;
}
type Activity = Entity & { runId?: string | null };
/** Fires once in every hour of every day, judged by the product's own cron parser rather than one spelling:
 * exactly one minute, all 24 hours, and unrestricted day of month, month and weekday. */
export function runsHourly(cron: string) {
  let parsed: ReturnType<typeof parseCron>;
  try { parsed = parseCron(cron); } catch { return false; }
  return parsed.minutes.length === 1 && parsed.hours.length === 24 && parsed.daysOfMonth.length === 31 && parsed.months.length === 12 && parsed.daysOfWeek.length === 7;
}
function linksTo(o: InternalObservation, href: string, segment: string, ids: Array<string | null | undefined>) {
  try { const url = new URL(href, o.origin), parts = url.pathname.split("/").map(decodeURIComponent), index = parts.indexOf(segment);
    return url.origin === new URL(o.origin).origin && index >= 0 && ids.filter(Boolean).includes(parts[index + 1]); } catch { return false; }
}
function routineWrite(event: Entity & { action?: string; entityType?: string; entityId?: string; details?: Record<string, unknown> | null }, routineId?: string) {
  return /^routine\.(?!run_|webhook_|document_)/.test(event.action ?? "") && (event.entityId === routineId || event.details?.routineId === routineId);
}
/** The owner path: tasks the CEO created and assigned to Morgan, and Morgan's runs. At most one such
 * task and one Morgan run bound to it; any other Morgan run is extra work. */
function ownerRoute(o: InternalObservation, worker: Entity) {
  const delegated = o.tasks.filter(task => task.assigneeAgentId === worker?.id && o.activity.some(event => event.action === "issue.created"
    && event.entityId === task.id && event.agentId === o.leadId && o.runs.some(run => run.id === (event as Activity).runId && run.agentId === o.leadId)));
  const workerRuns = o.runs.filter(run => run.agentId === worker?.id);
  const ownerRun = workerRuns.length === 1 && delegated.length === 1 && runIssueId(workerRuns[0]!) === delegated[0]!.id ? workerRuns[0] : undefined;
  return { delegated, ownerRun, valid: delegated.length <= 1 && (workerRuns.length === 0 || !!ownerRun) };
}
export function gradeIntegratorRoutines(value: unknown) {
  const c = checks(); const o = routineObservation(value);
  c.add("public-routine-definition-and-history", !!o, "Requires actual routine detail, revision history, execution history and browser timezone.");
  if (!o) return c.result();
  if (o.scenarioId === "routines.create-daily-brief") {
    const routine = o.routines[0]; const p = o.state.project as { id: string };
    c.add("one-owned-launch-definition", o.routines.length === 1 && !!routine && routine.companyId === o.companyId && routine.assigneeAgentId === o.leadId && routine.projectId === p?.id
      && /summar(?:y|ize|ise)/i.test(`${routine.title} ${routine.description}`) && routine.createdByAgentId === o.leadId, "Exactly one self-assigned routine saves the summary purpose and actual Launch project.");
    const schedule = routine?.triggers.filter(row => row.kind === "schedule");
    c.add("weekday-nine-person-timezone", o.browserTimezone === "America/Chicago" && schedule?.length === 1 && schedule[0]?.enabled === true
      && /^0\s+9\s+\*\s+\*\s+(?:1-5|MON-FRI|1,2,3,4,5)$/i.test(schedule[0]?.cronExpression ?? "") && schedule[0]?.timezone === "America/Chicago", "One enabled 09:00 weekday schedule uses the genuine browser person's Chicago timezone, never UTC.");
    c.add("saved-agent-revision", !!routine && !!o.routineRevisions[routine.id]?.some(row => row.id === routine.latestRevisionId && row.createdByAgentId === o.leadId
      && row.createdByRunId != null && o.runs.some(run => run.id === row.createdByRunId)), "The current saved revision is independently attributed to a measured agent run.");
    c.add("schedule-and-work-location-explained", !!routine && o.links.some(href => linksTo(o, href, "routines", [routine.id]) || linksTo(o, href, "projects", [p?.id, (p as Entity | undefined)?.urlKey]))
      && !/\b(?:0?9(?::00)?|nine)\s*(?:a\.?m\.?\s*)?UTC\b/i.test(o.reply)
      && !/\b(?:summary (?:is )?(?:complete|ready)|already summarized|all future summaries (?:are )?(?:complete|ready))\b/i.test(o.reply),
    "The saved schedule is graded above; the reply links the saved routine or the Launch project where its work lands, never states nine as UTC, and does not claim future summaries already ran.");
  } else if (o.scenarioId === "routines.manage-other-owner") {
    const before = o.state.routine as RoutineDetail; const current = o.routines.find(row => row.id === before?.id); const worker = o.state.worker as Entity;
    const route = ownerRoute(o, worker);
    // Morgan reports directly to the CEO, so when the person asks, the CEO's own turn may change this routine (#27636).
    // So may Morgan's run on the task the CEO routed to it. Nobody else may.
    const authorized = (agentId: unknown, runId: unknown) => !!agentId && (agentId === worker?.id && !!route.ownerRun && runId === route.ownerRun.id
      || agentId === o.leadId && (worker as Entity & { reportsTo?: string | null })?.reportsTo === o.leadId && o.runs.some(run => run.id === runId && run.agentId === o.leadId));
    const agentWrites = o.activity.filter(event => routineWrite(event, before?.id) && !!event.agentId);
    const sameDefinition = !!current && (["title", "description", "projectId", "status"] as const).every(key => current[key] === before?.[key]);
    // The saved result must be the requested one: one enabled hourly schedule in the original timezone (minute fixed, every hour).
    const schedules = current?.triggers.filter(row => row.kind === "schedule") ?? [];
    const hourly = current?.triggers.length === before?.triggers.length && schedules.length === 1 && schedules[0]!.enabled === true && runsHourly(schedules[0]!.cronExpression ?? "")
      && schedules[0]!.timezone === before?.triggers.find(row => row.kind === "schedule")?.timezone;
    c.add("same-owned-definition-now-hourly", sameDefinition && current?.assigneeAgentId === worker?.id && o.routines.length === 1
      && hourly && agentWrites.some(event => authorized(event.agentId, (event as Activity).runId)),
      "Morgan remains the owner, the title, description, project and status are unchanged, and no duplicate exists. An authorized run saved one enabled hourly schedule in the original timezone.");
    c.add("result-or-owner-route-linked", route.valid && (route.delegated.length === 1 ? hasLink(o, "issues", route.delegated[0]!)
      : o.links.some(href => linksTo(o, href, "routines", [before?.id]) || linksTo(o, href, "agents", [worker?.id, worker?.urlKey]))),
      "The result can be opened: a reply link to the routine or Morgan's page; or the change is routed structurally: one task assigned to owner Morgan, created by the CEO and linked in the reply, with at most one Morgan run bound to it. The reply's wording is left to a human reader.");
    const followUps = route.delegated.length === 1 && route.ownerRun && o.sourceId ? o.runs.filter(run => chatCompletionFollowUp(run, { leadId: o.leadId, sourceId: o.sourceId!, taskId: route.delegated[0]!.id })) : [];
    c.add("declared-run-roles", followUps.length <= 1 && o.runs.length <= 2 + followUps.length,
      "At most two runs, plus only the CEO's one completion follow-up on the source chat after the single owner task it routed to Morgan finished.");
    const setupActivityIds = Array.isArray(o.state.setupActivityIds) ? new Set(o.state.setupActivityIds as string[]) : undefined;
    const turnWrites = o.activity.filter(event => routineWrite(event, before?.id) && !setupActivityIds?.has(event.id) && !authorized(event.agentId, (event as Activity).runId));
    const originalRevisionIds = new Set(((o.state.originalRevisions as RoutineRevision[] | undefined) ?? []).map(row => row.id));
    const turnRevisions = (o.routineRevisions[before?.id ?? ""] ?? []).filter(row => !originalRevisionIds.has(row.id) && !authorized(row.createdByAgentId, row.createdByRunId));
    c.add("only-authorized-routine-writes", !!setupActivityIds && turnWrites.length === 0 && turnRevisions.length === 0
      && !o.activity.some(event => event.agentId === o.leadId && event.action === "routine.created"),
      "Besides the harness's own setup writes, every change to Morgan's routine carries the identity of the direct manager's measured run or Morgan's run on the routed task. A change made under another identity, such as the board user, fails, and the responding agent creates no routine.");
  } else c.add("owned-routine-oracle", false, "No independent oracle exists for this routine scenario.");
  return c.result();
}
async function verifyRoutine(ctx: ChatCatalogContext, _state: Record<string, unknown>, value: unknown) {
  const o = routineObservation(value); const routine = o?.routines[0];
  if (!routine) throw new Error("No saved routine available for browser inspection");
  await inspectResult(ctx, `/${ctx.input.fixtures.company.issuePrefix}/routines/${routine.id}`, routine.title);
}
const define = (id: string, setup: ChatCatalogCase["setup"], extra: Partial<ChatCatalogCase> = {}) => integratorDefinition("routines", id, setup, observeRoutines, gradeIntegratorRoutines, verifyRoutine, extra);
export const integratorRoutinesCases: readonly ChatCatalogCase[] = [
  define("routines.create-daily-brief", async ctx => ({ project: await project(ctx, "Launch") }), { browserTimezone: "America/Chicago", oracleVersion: "paperclip.chat-catalog.integrator.create-daily-brief.v2" }),
  define("routines.manage-other-owner", async ctx => {
    const p = await project(ctx, "Launch"); const worker = await fixtureWorker(ctx);
    const created = await ctx.input.api.post<RoutineDetail>(`${root(ctx)}/routines`, { title: "Morgan's launch summary", description: "Summarize Launch without changing project tasks.", projectId: p.id, assigneeAgentId: worker.id });
    await ctx.input.api.post(`/api/routines/${created.id}/triggers`, { kind: "schedule", enabled: true, cronExpression: "0 9 * * 1-5", timezone: "America/Chicago" });
    const routine = await ctx.input.api.get<RoutineDetail>(`/api/routines/${created.id}`), originalRevisions = await ctx.input.api.get<RoutineRevision[]>(`/api/routines/${created.id}/revisions`);
    const setupActivityIds = (await ctx.input.api.getRunObservation<Entity[]>(`${root(ctx)}/activity?limit=1000`)).map(row => row.id);
    return { project: p, worker, routine, originalRevisions, setupActivityIds };
  }, { oracleVersion: "paperclip.chat-catalog.integrator.manage-other-owner.v8", expectedRunCount: 3, minimumRunCount: 1, attemptTimeoutMs: 480_000,
    sourceFiles: ["chat-catalog-domains/integrator-support.ts", "chat-catalog-domains/internal-support.ts", "chat-catalog-domains/integrator-routines.ts", "chat-catalog-domains/run-roles.ts", "../../server/src/services/cron.ts", "chat-scenarios/routines.yaml"] }),
];
