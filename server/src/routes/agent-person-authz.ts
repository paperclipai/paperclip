import type { Request } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { agents, heartbeatRuns, issueComments, projects, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { loadRunBoundIssue } from "../services/issue-creation-source.js";
import { resolveCoreTrustPreset, type TrustPresetResolution } from "../services/trust-preset-resolver.js";

const directedRuns = new WeakMap<Request, Promise<boolean>>();
const requestTrustCache = new WeakMap<Request, Map<string, Promise<TrustPresetResolution>>>();
const STANDARD_TRUST_RESOLUTION: TrustPresetResolution = {
  kind: "standard",
  preset: "standard",
  boundary: null,
  sourcePresets: {},
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function wakeCommentIds(context: Record<string, unknown>): string[] {
  const ids = Array.isArray(context.wakeCommentIds) ? context.wakeCommentIds : [];
  return [...ids, context.wakeCommentId].filter((id): id is string => typeof id === "string" && isUuidLike(id));
}

async function resolveDirectedByPerson(db: Db, req: Request): Promise<boolean> {
  const actor = req.actor;
  if (actor.type !== "agent" || !actor.agentId || !actor.runId || !actor.onBehalfOfUserId || !isUuidLike(actor.runId)) return false;
  const personUserId = actor.onBehalfOfUserId;
  const [run] = await db
    .select({
      companyId: heartbeatRuns.companyId,
      issueId: heartbeatRuns.issueId,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, actor.runId), eq(heartbeatRuns.agentId, actor.agentId)));
  if (!run || (actor.companyId && run.companyId !== actor.companyId)) return false;

  // The person wrote a message that woke this run.
  const commentIds = wakeCommentIds(asRecord(run.contextSnapshot));
  if (commentIds.length > 0) {
    const [byPerson] = await db
      .select({ id: issueComments.id })
      .from(issueComments)
      .where(and(
        eq(issueComments.companyId, run.companyId),
        inArray(issueComments.id, commentIds),
        eq(issueComments.authorUserId, personUserId),
      ))
      .limit(1);
    if (byPerson) return true;
  }

  // The run's own task is one the person made (their chat, or a task they made). Parents do not count:
  // an agent can move a task it made under someone's task, and the task tree is not evidence of who asked.
  const issue = await loadRunBoundIssue(db, run);
  return issue?.createdByUserId === personUserId;
}

/**
 * Whether the person an agent's run works for directed that run: they wrote a
 * message that woke it, or its own task is one they made, such as their chat.
 * Both are recorded by the server, not by the agent. A run also works for a
 * person another member named as a task's responsible person, a routine's
 * person, or the company default, and for the person of a subtask an agent
 * made; those runs do not borrow that person's authority.
 */
export function agentRunDirectedByPerson(db: Db, req: Request): Promise<boolean> {
  let directed = directedRuns.get(req);
  if (!directed) {
    directed = resolveDirectedByPerson(db, req);
    directedRuns.set(req, directed);
  }
  return directed;
}

async function computeAgentRequestTrust(
  db: Db,
  req: Request,
  companyId: string,
): Promise<TrustPresetResolution> {
  const actor = req.actor;
  if (actor.type !== "agent" || !actor.agentId || !isUuidLike(actor.agentId)) {
    return STANDARD_TRUST_RESOLUTION;
  }
  const hasValidRunId = Boolean(actor.runId && isUuidLike(actor.runId));
  const [[agent], [run]] = await Promise.all([
    db
      .select({
        companyId: agents.companyId,
        permissions: agents.permissions,
      })
      .from(agents)
      .where(eq(agents.id, actor.agentId))
      .limit(1),
    hasValidRunId
      ? db
          .select({
            companyId: heartbeatRuns.companyId,
            agentId: heartbeatRuns.agentId,
            issueId: heartbeatRuns.issueId,
            nativeIssueId: heartbeatRuns.nativeIssueId,
            contextSnapshot: heartbeatRuns.contextSnapshot,
          })
          .from(heartbeatRuns)
          .where(and(
            eq(heartbeatRuns.id, actor.runId!),
            eq(heartbeatRuns.companyId, companyId),
            eq(heartbeatRuns.agentId, actor.agentId),
          ))
          .limit(1)
      : Promise.resolve([]),
  ]);
  const issue = run ? await loadRunBoundIssue(db, run) : null;
  const project = issue?.projectId
    ? (
        await db
          .select({
            companyId: projects.companyId,
            executionWorkspacePolicy: projects.executionWorkspacePolicy,
          })
          .from(projects)
          .where(and(eq(projects.id, issue.projectId), eq(projects.companyId, companyId)))
          .limit(1)
      )[0] ?? null
    : null;
  const runPolicy = run ? asRecord(run.contextSnapshot).executionPolicy : undefined;
  return resolveCoreTrustPreset({
    companyId,
    agent: agent ?? null,
    project,
    issue: issue ? { companyId: issue.companyId, executionPolicy: issue.executionPolicy } : null,
    run: run ? { companyId: run.companyId, executionPolicy: runPolicy } : null,
  });
}

/**
 * Resolves and caches the effective trust preset for an agent request within `companyId`.
 * Non-agent requests resolve to `standard`.
 */
export function resolveAgentRequestTrust(
  db: Db,
  req: Request,
  companyId: string,
): Promise<TrustPresetResolution> {
  if (req.actor.type !== "agent") return Promise.resolve(STANDARD_TRUST_RESOLUTION);
  let byCompany = requestTrustCache.get(req);
  if (!byCompany) {
    byCompany = new Map();
    requestTrustCache.set(req, byCompany);
  }
  let cached = byCompany.get(companyId);
  if (!cached) {
    cached = computeAgentRequestTrust(db, req, companyId);
    byCompany.set(companyId, cached);
  }
  return cached;
}

/**
 * Whether a routine is readable by an agent with the resolved trust preset.
 * Low-trust agents may only read routines assigned to themselves within their
 * resolved project boundary; denied trust fails closed.
 */
export function isRoutineReadableForTrust(
  trust: TrustPresetResolution,
  actorAgentId: string | null | undefined,
  routine: { assigneeAgentId: string | null; projectId: string | null },
): boolean {
  if (trust.kind === "standard") return true;
  if (trust.kind !== "low_trust_review" || !actorAgentId) return false;
  if (routine.assigneeAgentId !== actorAgentId) return false;
  if (!routine.projectId) return false;
  return Boolean(trust.boundary.projectIds?.includes(routine.projectId));
}

export async function isRoutineReadableByRequest(
  db: Db,
  req: Request,
  routine: { companyId: string; assigneeAgentId: string | null; projectId: string | null },
): Promise<boolean> {
  if (req.actor.type !== "agent") return true;
  const trust = await resolveAgentRequestTrust(db, req, routine.companyId);
  return isRoutineReadableForTrust(trust, req.actor.agentId, routine);
}

/**
 * Whether the request carries standard trust (non-agent requests always do).
 */
export async function isStandardTrustRequest(
  db: Db,
  req: Request,
  companyId: string,
): Promise<boolean> {
  if (req.actor.type !== "agent") return true;
  const trust = await resolveAgentRequestTrust(db, req, companyId);
  return trust.kind === "standard";
}

/**
 * Throws 403 when an agent request does not resolve to standard trust.
 */
export async function assertStandardTrustAgent(
  db: Db,
  req: Request,
  companyId: string,
  message: string,
): Promise<void> {
  if (!(await isStandardTrustRequest(db, req, companyId))) {
    throw forbidden(message);
  }
}

/**
 * Low-trust agents cannot create, modify, restore, or trigger routines (even
 * their own), preventing persistent instruction injection and cross-agent
 * privilege escalation.
 */
export async function assertAgentCanMutateRoutines(
  db: Db,
  req: Request,
  companyId: string,
): Promise<void> {
  await assertStandardTrustAgent(
    db,
    req,
    companyId,
    "Low-trust agents cannot create, modify, or trigger routines",
  );
}

/**
 * The person an agent's run works for, while they are an active member of
 * `companyId` and directed the run (see `agentRunDirectedByPerson`). An agent
 * acting for them may do some of what they could; each route says what.
 * Low-trust (and denied-trust) agents never borrow a person's authority.
 */
export async function agentPersonInCompany(db: Db, req: Request, companyId: string): Promise<{ userId: string; role: string | null } | null> {
  if (req.actor.type !== "agent" || !req.actor.onBehalfOfUserId) return null;
  const membership = req.actor.onBehalfOfMemberships?.find((item) => item.companyId === companyId && item.status === "active");
  if (!membership) return null;
  const [trust, directed] = await Promise.all([
    resolveAgentRequestTrust(db, req, companyId),
    agentRunDirectedByPerson(db, req),
  ]);
  if (trust.kind !== "standard" || !directed) return null;
  return { userId: req.actor.onBehalfOfUserId, role: membership.membershipRole ?? null };
}

/**
 * A directed agent run may manage the dashboard of the person who directed it.
 */
export async function agentActsForResponsibilityOwner(db: Db, req: Request, companyId: string, ownerUserId: string): Promise<string | null> {
  const person = await agentPersonInCompany(db, req, companyId);
  if (!person) return null;
  return person.userId === ownerUserId && (!req.actor.authorizingUserId || req.actor.authorizingUserId === ownerUserId) ? person.userId : null;
}

/** Why an agent may not act for a person here, for its error messages. */
export const AGENT_PERSON_RULE =
  "An agent acts for a person only in that person's own chat or task, or when their message woke the run";
