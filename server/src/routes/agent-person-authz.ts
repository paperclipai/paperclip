import type { Request } from "express";
import { and, eq, inArray, or } from "drizzle-orm";
import { agents, heartbeatRuns, issueComments, issues, projects, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { forbidden, unauthorized } from "../errors.js";
import { loadRunBoundIssue, runBoundIssueReference } from "../services/issue-creation-source.js";
import { resolveCoreTrustPreset } from "../services/trust-preset-resolver.js";

const directedRuns = new WeakMap<Request, Promise<boolean>>();
const standardTrustRoutineChecks = new WeakMap<Request, Map<string, Promise<void>>>();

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

/**
 * The person an agent's run works for, while they are an active member of
 * `companyId` and directed the run (see `agentRunDirectedByPerson`). An agent
 * acting for them may do some of what they could; each route says what.
 */
export async function agentPersonInCompany(db: Db, req: Request, companyId: string): Promise<{ userId: string; role: string | null } | null> {
  if (req.actor.type !== "agent" || !req.actor.onBehalfOfUserId) return null;
  const membership = req.actor.onBehalfOfMemberships?.find((item) => item.companyId === companyId && item.status === "active");
  if (!membership || !(await agentRunDirectedByPerson(db, req))) return null;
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

const LOW_TRUST_ROUTINE_MUTATION_ERROR =
  "Low-trust agents cannot create, edit, or run routines";

const UNVERIFIED_RUN_ROUTINE_MUTATION_ERROR =
  "Routine mutations by agents require a verified heartbeat run";

type RoutineTrustRunRow = {
  companyId: string;
  agentId: string;
  issueId: string | null;
  nativeIssueId: string | null;
  contextSnapshot: Record<string, unknown> | null;
};

type RoutineTrustIssueRow = {
  id: string;
  identifier: string | null;
  companyId: string;
  projectId: string | null;
  executionPolicy: unknown;
};

type RoutineTrustProjectRow = {
  id: string;
  companyId: string;
  executionWorkspacePolicy: unknown;
};

function evaluateRunTrustIsStandard(
  companyId: string,
  agent: { companyId: string; permissions: unknown },
  run: RoutineTrustRunRow,
  boundIssueRef: string | null,
  boundIssue: RoutineTrustIssueRow | null,
  boundProject: RoutineTrustProjectRow | null,
): { ok: true } | { ok: false; message: string } {
  if (boundIssueRef && !boundIssue) {
    return { ok: false, message: UNVERIFIED_RUN_ROUTINE_MUTATION_ERROR };
  }

  const runContext = asRecord(run.contextSnapshot);
  const runExecutionPolicy =
    runContext.executionPolicy &&
    typeof runContext.executionPolicy === "object" &&
    !Array.isArray(runContext.executionPolicy)
      ? runContext.executionPolicy
      : null;

  const resolution = resolveCoreTrustPreset({
    companyId,
    agent,
    run: runExecutionPolicy ? { companyId: run.companyId, executionPolicy: runExecutionPolicy } : null,
    issue: boundIssue
      ? { companyId: boundIssue.companyId, executionPolicy: boundIssue.executionPolicy }
      : null,
    project: boundProject
      ? {
          companyId: boundProject.companyId,
          executionWorkspacePolicy: boundProject.executionWorkspacePolicy,
        }
      : null,
  });

  if (resolution.kind !== "standard") {
    return { ok: false, message: LOW_TRUST_ROUTINE_MUTATION_ERROR };
  }
  return { ok: true };
}

async function assertRunsHaveStandardTrust(
  db: Db,
  companyId: string,
  agent: { companyId: string; permissions: unknown },
  runs: RoutineTrustRunRow[],
): Promise<void> {
  if (runs.length === 0) return;

  const refsByRun = runs.map((run) => runBoundIssueReference(run, { includeTaskKey: false }));
  const issueIds = [...new Set(refsByRun.filter((ref): ref is string => Boolean(ref && isUuidLike(ref))))];
  const issueIdentifiers = [
    ...new Set(
      refsByRun
        .filter((ref): ref is string => Boolean(ref && !isUuidLike(ref)))
        .map((ref) => ref.toUpperCase()),
    ),
  ];

  const issuePredicates = [
    ...(issueIds.length > 0 ? [inArray(issues.id, issueIds)] : []),
    ...(issueIdentifiers.length > 0 ? [inArray(issues.identifier, issueIdentifiers)] : []),
  ];

  const loadedIssues: RoutineTrustIssueRow[] =
    issuePredicates.length > 0
      ? await db
          .select({
            id: issues.id,
            identifier: issues.identifier,
            companyId: issues.companyId,
            projectId: issues.projectId,
            executionPolicy: issues.executionPolicy,
          })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, companyId),
              issuePredicates.length === 1 ? issuePredicates[0]! : or(...issuePredicates),
            ),
          )
      : [];

  const issueById = new Map<string, RoutineTrustIssueRow>();
  const issueByIdentifier = new Map<string, RoutineTrustIssueRow>();
  for (const issue of loadedIssues) {
    issueById.set(issue.id, issue);
    if (issue.identifier) issueByIdentifier.set(issue.identifier.toUpperCase(), issue);
  }

  const projectIds = [
    ...new Set(
      loadedIssues
        .map((issue) => issue.projectId)
        .filter((projectId): projectId is string => typeof projectId === "string" && isUuidLike(projectId)),
    ),
  ];

  const loadedProjects: RoutineTrustProjectRow[] =
    projectIds.length > 0
      ? await db
          .select({
            id: projects.id,
            companyId: projects.companyId,
            executionWorkspacePolicy: projects.executionWorkspacePolicy,
          })
          .from(projects)
          .where(and(eq(projects.companyId, companyId), inArray(projects.id, projectIds)))
      : [];

  const projectById = new Map<string, RoutineTrustProjectRow>();
  for (const project of loadedProjects) {
    projectById.set(project.id, project);
  }

  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i]!;
    const boundIssueRef = refsByRun[i] ?? null;
    const boundIssue = boundIssueRef
      ? isUuidLike(boundIssueRef)
        ? (issueById.get(boundIssueRef) ?? null)
        : (issueByIdentifier.get(boundIssueRef.toUpperCase()) ?? null)
      : null;
    const boundProject = boundIssue?.projectId ? (projectById.get(boundIssue.projectId) ?? null) : null;
    const check = evaluateRunTrustIsStandard(companyId, agent, run, boundIssueRef, boundIssue, boundProject);
    if (!check.ok) {
      throw forbidden(check.message);
    }
  }
}

async function resolveStandardTrustAgentForRoutineMutation(
  db: Db,
  req: Request,
  companyId: string,
): Promise<void> {
  if (req.actor.type !== "agent") return;
  if (!req.actor.agentId || !isUuidLike(req.actor.agentId)) throw unauthorized();

  const [agent] = await db
    .select({
      companyId: agents.companyId,
      permissions: agents.permissions,
    })
    .from(agents)
    .where(and(eq(agents.id, req.actor.agentId), eq(agents.companyId, companyId)))
    .limit(1);
  if (!agent) {
    throw forbidden(LOW_TRUST_ROUTINE_MUTATION_ERROR);
  }

  // Evaluate agent-level trust first so low_trust_review agents always receive
  // the clear low-trust denial even without a run header.
  const agentOnlyResolution = resolveCoreTrustPreset({ companyId, agent });
  if (agentOnlyResolution.kind !== "standard") {
    throw forbidden(LOW_TRUST_ROUTINE_MUTATION_ERROR);
  }

  // When a runId is supplied, verify ownership and fail closed if malformed,
  // unknown, owned by another agent, or bound to an unresolved issue.
  if (req.actor.runId !== undefined && req.actor.runId !== null && req.actor.runId !== "") {
    if (!isUuidLike(req.actor.runId)) {
      throw forbidden(UNVERIFIED_RUN_ROUTINE_MUTATION_ERROR);
    }
    const [run] = await db
      .select({
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        issueId: heartbeatRuns.issueId,
        nativeIssueId: heartbeatRuns.nativeIssueId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, req.actor.runId),
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, req.actor.agentId),
        ),
      )
      .limit(1);
    if (!run) {
      throw forbidden(UNVERIFIED_RUN_ROUTINE_MUTATION_ERROR);
    }
    await assertRunsHaveStandardTrust(db, companyId, agent, [run]);
    return;
  }

  // When no runId header is present (e.g. an agent API key call), still fail
  // closed if this agent has any active running heartbeat whose run/issue/project
  // boundary is non-standard, preventing x-paperclip-run-id header stripping.
  const activeRuns = await db
    .select({
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      issueId: heartbeatRuns.issueId,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.agentId, req.actor.agentId),
        eq(heartbeatRuns.status, "running"),
      ),
    );
  await assertRunsHaveStandardTrust(db, companyId, agent, activeRuns);
}

/**
 * Low-trust agents (or standard-trust agents running inside a low-trust
 * run/issue/project boundary) must never create, edit, restore, trigger,
 * annotate, or manually run routines — doing so allows confused-deputy
 * privilege escalation into standard-trust agents' scheduled routines.
 */
export function assertStandardTrustAgentForRoutineMutation(
  db: Db,
  req: Request,
  companyId: string,
): Promise<void> {
  if (req.actor.type !== "agent") return Promise.resolve();
  let byCompany = standardTrustRoutineChecks.get(req);
  if (!byCompany) {
    byCompany = new Map<string, Promise<void>>();
    standardTrustRoutineChecks.set(req, byCompany);
  }
  let check = byCompany.get(companyId);
  if (!check) {
    check = resolveStandardTrustAgentForRoutineMutation(db, req, companyId);
    byCompany.set(companyId, check);
  }
  return check;
}
