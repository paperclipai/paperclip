import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import {
  agents,
  companySecretBindings,
  companySecrets,
  heartbeatRuns,
  issueAccessGrants,
  issues,
  projectAccessMembers,
  projects,
  teamMembers,
  type Db,
} from "@paperclipai/db";
import {
  DEFAULT_TRUST_PRESET,
  LOW_TRUST_REVIEW_PRESET,
  type LowTrustBoundary,
  type TrustPreset,
  isUuidLike,
  lowTrustBoundarySchema,
  lowTrustReviewPresetPolicySchema,
  trustAuthorizationPolicySchema,
  trustPresetSchema,
} from "@paperclipai/shared";
import { getActorTeamIds, readOncePerRequest } from "./authorization-read-scope.js";
import { loadRunBoundIssue } from "./issue-creation-source.js";

type DbOrTx = Pick<Db, "select">;

type JsonRecord = Record<string, unknown>;

export const LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH = 12;

export type TrustPresetPolicySource = "agent" | "project" | "workspace_source_project" | "issue" | "run";

export type ResolveCoreTrustPresetInput = {
  companyId: string;
  agent?: {
    companyId?: string | null;
    permissions?: unknown;
  } | null;
  project?: {
    companyId?: string | null;
    executionWorkspacePolicy?: unknown;
  } | null;
  workspaceSourceProject?: {
    companyId?: string | null;
    executionWorkspacePolicy?: unknown;
  } | null;
  issue?: {
    companyId?: string | null;
    executionPolicy?: unknown;
  } | null;
  run?: {
    companyId?: string | null;
    executionPolicy?: unknown;
  } | null;
  /**
   * Dynamic boundary derived from a `low_trust_review` agent's single active team.
   * Intersected with any narrower explicit agent/project/issue/run boundaries.
   */
  teamBoundary?: LowTrustBoundary | null;
};

export const TRUST_PRESET_DENY_REASONS = [
  "unsupported_trust_preset",
  "invalid_authorization_policy",
  "invalid_low_trust_boundary",
  "cross_company_boundary",
  "conflicting_low_trust_boundary",
  "missing_low_trust_boundary_scope",
] as const;

export type TrustPresetDenyReason = (typeof TRUST_PRESET_DENY_REASONS)[number];

export const MISSING_LOW_TRUST_BOUNDARY_SCOPE_DETAIL =
  "Low-trust review requires a concrete project, root issue, or issue-id boundary.";

export type TrustPresetResolution =
  | {
    kind: "standard";
    preset: typeof DEFAULT_TRUST_PRESET;
    boundary: null;
    sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>;
  }
  | {
    kind: "low_trust_review";
    preset: typeof LOW_TRUST_REVIEW_PRESET;
    /** Server-derived authority for this run's exact task; never a policy input. */
    humanDirectedIssueId?: string;
    boundary: LowTrustBoundary & { companyId: string };
    sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>;
  }
  | {
    kind: "denied";
    reason: TrustPresetDenyReason;
    source: TrustPresetPolicySource | null;
    detail: string;
    sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>;
  };

type ParsedPolicySource = {
  source: TrustPresetPolicySource;
  companyId: string | null;
  rawPolicy: JsonRecord | null;
  authorizationPolicy: JsonRecord | null;
  trustPreset: TrustPreset | null;
  boundary: LowTrustBoundary | null;
  impliesLowTrust: boolean;
};

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

function deny(
  reason: TrustPresetDenyReason,
  source: TrustPresetPolicySource | null,
  detail: string,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): TrustPresetResolution {
  return { kind: "denied", reason, source, detail, sourcePresets };
}

function isTrustPresetResolution(value: unknown): value is TrustPresetResolution {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === "standard" || kind === "low_trust_review" || kind === "denied";
}

function parsePreset(
  value: unknown,
  source: TrustPresetPolicySource,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): TrustPresetResolution | TrustPreset | null {
  if (value === undefined || value === null) return null;
  const parsed = trustPresetSchema.safeParse(value);
  if (!parsed.success) {
    return deny(
      "unsupported_trust_preset",
      source,
      `Unsupported trust preset in ${source} policy.`,
      sourcePresets,
    );
  }
  return parsed.data;
}

function parseReviewPresetId(
  value: unknown,
  source: TrustPresetPolicySource,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): TrustPresetResolution | TrustPreset | null {
  if (value === undefined || value === null) return null;
  const parsed = lowTrustReviewPresetPolicySchema.safeParse(value);
  if (!parsed.success) {
    return deny(
      "unsupported_trust_preset",
      source,
      `Unsupported review preset in ${source} policy.`,
      sourcePresets,
    );
  }
  return parsed.data.id;
}

function parseAuthorizationPolicy(
  value: unknown,
  source: TrustPresetPolicySource,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): TrustPresetResolution | JsonRecord | null {
  if (value === undefined || value === null) return null;
  const parsed = trustAuthorizationPolicySchema.safeParse(value);
  if (!parsed.success) {
    return deny(
      "invalid_authorization_policy",
      source,
      `Invalid authorization policy in ${source} policy.`,
      sourcePresets,
    );
  }
  return parsed.data as JsonRecord;
}

function parseBoundary(
  value: unknown,
  source: TrustPresetPolicySource,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): TrustPresetResolution | LowTrustBoundary | null {
  if (value === undefined || value === null) return null;
  const parsed = lowTrustBoundarySchema.safeParse(value);
  if (!parsed.success) {
    return deny(
      "invalid_low_trust_boundary",
      source,
      `Invalid low-trust boundary in ${source} policy.`,
      sourcePresets,
    );
  }
  return parsed.data;
}

function parseSource(
  source: TrustPresetPolicySource,
  companyId: string | null | undefined,
  rawPolicy: JsonRecord | null,
  authorizationPolicyInput: unknown,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): ParsedPolicySource | TrustPresetResolution {
  const topPreset = parsePreset(rawPolicy?.trustPreset, source, sourcePresets);
  if (isTrustPresetResolution(topPreset)) return topPreset;

  const topReviewPreset = parseReviewPresetId(rawPolicy?.reviewPreset, source, sourcePresets);
  if (isTrustPresetResolution(topReviewPreset)) return topReviewPreset;

  const authorizationPolicy = parseAuthorizationPolicy(authorizationPolicyInput, source, sourcePresets);
  if (isTrustPresetResolution(authorizationPolicy)) return authorizationPolicy;

  const authPreset = parsePreset(authorizationPolicy?.trustPreset, source, sourcePresets);
  if (isTrustPresetResolution(authPreset)) return authPreset;

  const authReviewPreset = parseReviewPresetId(authorizationPolicy?.reviewPreset, source, sourcePresets);
  if (isTrustPresetResolution(authReviewPreset)) return authReviewPreset;

  const boundary = parseBoundary(authorizationPolicy?.trustBoundary, source, sourcePresets);
  if (isTrustPresetResolution(boundary)) return boundary;

  const trustPreset = topPreset ?? topReviewPreset ?? authPreset ?? authReviewPreset;
  if (trustPreset) sourcePresets[source] = trustPreset;

  return {
    source,
    companyId: companyId ?? null,
    rawPolicy,
    authorizationPolicy,
    trustPreset,
    boundary,
    impliesLowTrust: trustPreset === LOW_TRUST_REVIEW_PRESET || Boolean(boundary),
  };
}

function normalizeSet(values: readonly string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined;
  return [...new Set(values)].sort();
}

function intersectSets(left: string[] | undefined, right: string[] | undefined): string[] | undefined {
  const normalizedRight = normalizeSet(right);
  if (normalizedRight === undefined) return left;
  const normalizedLeft = normalizeSet(left);
  if (normalizedLeft === undefined) return normalizedRight;
  const rightSet = new Set(normalizedRight);
  return normalizedLeft.filter((value) => rightSet.has(value));
}

function mergeBoundary(
  current: (LowTrustBoundary & { companyId: string }) | null,
  next: LowTrustBoundary,
  companyId: string,
  source: TrustPresetPolicySource,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): (LowTrustBoundary & { companyId: string }) | TrustPresetResolution {
  if (next.companyId && next.companyId !== companyId) {
    return deny(
      "cross_company_boundary",
      source,
      "Low-trust boundary refers to a different company.",
      sourcePresets,
    );
  }

  const base = current ?? { mode: LOW_TRUST_REVIEW_PRESET, companyId };
  if (base.rootIssueId && next.rootIssueId && base.rootIssueId !== next.rootIssueId) {
    return deny(
      "conflicting_low_trust_boundary",
      source,
      "Low-trust boundary root issue scopes do not overlap.",
      sourcePresets,
    );
  }

  return {
    ...base,
    projectIds: intersectSets(base.projectIds, next.projectIds),
    rootIssueId: base.rootIssueId ?? next.rootIssueId,
    issueIds: intersectSets(base.issueIds, next.issueIds),
    allowedAgentIds: intersectSets(base.allowedAgentIds, next.allowedAgentIds),
    allowedSecretBindingIds: intersectSets(base.allowedSecretBindingIds, next.allowedSecretBindingIds),
    allowedToolClasses: intersectSets(base.allowedToolClasses, next.allowedToolClasses),
    outputPromotionTarget: next.outputPromotionTarget ?? base.outputPromotionTarget,
  };
}

function hasBoundaryScope(boundary: LowTrustBoundary): boolean {
  return Boolean(boundary.rootIssueId)
    || Boolean(boundary.projectIds?.length)
    || Boolean(boundary.issueIds?.length);
}

export function resolveCoreTrustPreset(input: ResolveCoreTrustPresetInput): TrustPresetResolution {
  const sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>> = {};
  const sources: ParsedPolicySource[] = [];

  const agentPermissions = asRecord(input.agent?.permissions);
  const agent = parseSource("agent", input.agent?.companyId, agentPermissions, agentPermissions?.authorizationPolicy, sourcePresets);
  if ("kind" in agent) return agent;
  sources.push(agent);

  const projectPolicy = asRecord(input.project?.executionWorkspacePolicy);
  const project = parseSource("project", input.project?.companyId, projectPolicy, projectPolicy?.authorizationPolicy, sourcePresets);
  if ("kind" in project) return project;
  sources.push(project);

  const workspaceSourcePolicy = asRecord(input.workspaceSourceProject?.executionWorkspacePolicy);
  const workspaceSource = parseSource("workspace_source_project", input.workspaceSourceProject?.companyId,
    workspaceSourcePolicy, workspaceSourcePolicy?.authorizationPolicy, sourcePresets);
  if ("kind" in workspaceSource) return workspaceSource;
  sources.push(workspaceSource);

  const issuePolicy = asRecord(input.issue?.executionPolicy);
  const issue = parseSource("issue", input.issue?.companyId, issuePolicy, issuePolicy?.authorizationPolicy, sourcePresets);
  if ("kind" in issue) return issue;
  sources.push(issue);

  const runPolicy = asRecord(input.run?.executionPolicy);
  const run = parseSource("run", input.run?.companyId, runPolicy, runPolicy?.authorizationPolicy, sourcePresets);
  if ("kind" in run) return run;
  sources.push(run);

  for (const source of sources) {
    if (source.companyId && source.companyId !== input.companyId) {
      return deny(
        "cross_company_boundary",
        source.source,
        "Policy source belongs to a different company.",
        sourcePresets,
      );
    }
  }

  const effectivePreset = sources.some((source) => source.impliesLowTrust)
    ? LOW_TRUST_REVIEW_PRESET
    : DEFAULT_TRUST_PRESET;

  if (effectivePreset === DEFAULT_TRUST_PRESET) {
    return {
      kind: "standard",
      preset: DEFAULT_TRUST_PRESET,
      boundary: null,
      sourcePresets,
    };
  }

  let boundary: (LowTrustBoundary & { companyId: string }) | null = null;
  const hasExplicitBoundary = sources.some((source) => source.boundary !== null);
  if (input.teamBoundary) {
    const parsedTeamBoundary = parseBoundary(input.teamBoundary, "agent", sourcePresets);
    if (isTrustPresetResolution(parsedTeamBoundary)) return parsedTeamBoundary;
    if (parsedTeamBoundary) {
      const merged = mergeBoundary(boundary, parsedTeamBoundary, input.companyId, "agent", sourcePresets);
      if (isTrustPresetResolution(merged)) return merged;
      boundary = merged;
    }
  }
  for (const source of sources) {
    if (!source.boundary) continue;
    const merged = mergeBoundary(boundary, source.boundary, input.companyId, source.source, sourcePresets);
    if (isTrustPresetResolution(merged)) return merged;
    boundary = merged;
  }

  const teamProvidesEmptyProjectScope =
    Boolean(input.teamBoundary) && !hasExplicitBoundary && boundary !== null;
  if (!boundary || (!hasBoundaryScope(boundary) && !teamProvidesEmptyProjectScope)) {
    return deny(
      "missing_low_trust_boundary_scope",
      null,
      MISSING_LOW_TRUST_BOUNDARY_SCOPE_DETAIL,
      sourcePresets,
    );
  }

  return {
    kind: "low_trust_review",
    preset: LOW_TRUST_REVIEW_PRESET,
    boundary,
    sourcePresets,
  };
}

/**
 * Checks whether an agent's own permissions declare the `low_trust_review` preset.
 */
export function isAgentLowTrustPreset(companyId: string, permissions: unknown): boolean {
  const resolution = resolveCoreTrustPreset({
    companyId,
    agent: { companyId, permissions },
  });
  return (
    resolution.kind === "low_trust_review" ||
    resolution.sourcePresets.agent === LOW_TRUST_REVIEW_PRESET
  );
}

/**
 * Dynamically derives a `LowTrustBoundary` for a `low_trust_review` agent
 * belonging to a single active team `T`:
 *  - All projects owned by or shared with Team `T`
 *  - All other `low_trust_review` agents in Team `T` (NEVER standard-trust agents)
 *  - All secrets owned by Team `T` (`scope = 'team'`, `ownerTeamId = T`)
 *
 * Returns `null` if the agent is not in an active team, or belongs to more than
 * one active team (fail-closed for single-team invariant).
 */
export async function loadTeamDerivedLowTrustBoundary(
  db: DbOrTx,
  input: {
    companyId: string;
    agentId: string;
  },
): Promise<LowTrustBoundary | null> {
  const { companyId, agentId } = input;
  const activeTeamIds = await getActorTeamIds(db, companyId, "agent", agentId);
  if (activeTeamIds.length !== 1) return null;
  const teamId = activeTeamIds[0]!;

  return readOncePerRequest(
    `team_low_trust_boundary:${companyId}:${teamId}:${agentId}`,
    async () => {
      const [ownedProjects, sharedProjects, sharedIssues, teamAgentMembers, teamSecrets] = await Promise.all([
        db
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.companyId, companyId), eq(projects.ownerTeamId, teamId))),
        db
          .select({ projectId: projectAccessMembers.projectId })
          .from(projectAccessMembers)
          .where(
            and(
              eq(projectAccessMembers.companyId, companyId),
              eq(projectAccessMembers.subjectType, "team"),
              eq(projectAccessMembers.subjectId, teamId),
            ),
          ),
        db
          .select({ issueId: issueAccessGrants.issueId })
          .from(issueAccessGrants)
          .innerJoin(
            issues,
            and(eq(issues.id, issueAccessGrants.issueId), eq(issues.companyId, companyId)),
          )
          .where(
            and(
              eq(issueAccessGrants.subjectType, "team"),
              eq(issueAccessGrants.subjectId, teamId),
              isNull(issueAccessGrants.revokedAt),
            ),
          ),
        db
          .select({ subjectId: teamMembers.subjectId })
          .from(teamMembers)
          .where(
            and(
              eq(teamMembers.companyId, companyId),
              eq(teamMembers.teamId, teamId),
              eq(teamMembers.subjectType, "agent"),
            ),
          ),
        db
          .select({ id: companySecretBindings.id })
          .from(companySecretBindings)
          .innerJoin(
            companySecrets,
            and(
              eq(companySecrets.id, companySecretBindings.secretId),
              eq(companySecrets.companyId, companySecretBindings.companyId),
            ),
          )
          .where(
            and(
              eq(companySecretBindings.companyId, companyId),
              eq(companySecrets.status, "active"),
              isNull(companySecrets.deletedAt),
              or(
                and(eq(companySecrets.scope, "team"), eq(companySecrets.ownerTeamId, teamId)),
                and(
                  eq(companySecrets.visibility, "private"),
                  or(
                    eq(companySecrets.ownerTeamId, teamId),
                    sql`exists (
                      select 1 from company_secret_access_members csam
                      where csam.company_id = ${companyId}::uuid
                        and csam.secret_id = ${companySecrets.id}
                        and csam.subject_type = 'team'
                        and csam.subject_id = ${teamId}::text
                    )`,
                  ),
                ),
              ),
            ),
          ),
      ]);

      const peerAgentIds = [
        ...new Set(teamAgentMembers.map((row) => row.subjectId).filter((id) => id !== agentId)),
      ];
      let allowedAgentIds: string[] = [];
      if (peerAgentIds.length > 0) {
        const peerAgents = await db
          .select({
            id: agents.id,
            companyId: agents.companyId,
            permissions: agents.permissions,
          })
          .from(agents)
          .where(
            and(
              eq(agents.companyId, companyId),
              inArray(agents.id, peerAgentIds),
              ne(agents.status, "terminated"),
            ),
          );
        allowedAgentIds = peerAgents
          .filter((peer) => isAgentLowTrustPreset(companyId, peer.permissions))
          .map((peer) => peer.id)
          .sort();
      }

      const projectIds = [
        ...new Set([
          ...ownedProjects.map((row) => row.id),
          ...sharedProjects.map((row) => row.projectId),
        ]),
      ].sort();
      const issueIds = [...new Set(sharedIssues.map((row) => row.issueId))].sort();
      const allowedSecretBindingIds = [...new Set(teamSecrets.map((row) => row.id))].sort();

      return {
        mode: LOW_TRUST_REVIEW_PRESET,
        companyId,
        projectIds,
        ...(issueIds.length > 0 ? { issueIds } : {}),
        allowedAgentIds,
        allowedSecretBindingIds,
      };
    },
  );
}

export function isIssueWithinLowTrustBoundary(
  boundary: LowTrustBoundary & { companyId: string },
  issue: { companyId: string; id?: string | null; projectId?: string | null },
): boolean {
  if (issue.companyId !== boundary.companyId) return false;
  if (issue.id && issue.id === boundary.rootIssueId) return true;
  if (issue.id && boundary.issueIds?.includes(issue.id)) return true;
  if (issue.projectId && boundary.projectIds?.includes(issue.projectId)) return true;
  return false;
}

export const LOW_TRUST_ROUTINE_TRIGGER_FORBIDDEN_MESSAGE =
  "Low-trust agents can only trigger routines assigned to themselves within their allowed project access";

/**
 * Whether a routine falls within an agent's resolved low-trust boundary:
 * standard trust always passes; low-trust review requires the routine to be
 * assigned to the actor and scoped to a non-null project in `trust.boundary.projectIds`.
 */
export function isRoutineWithinLowTrustBoundary(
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

/**
 * Whether a routine may be triggered by an agent under the resolved trust preset.
 * Standard-trust agents are governed by normal routine and assignment permissions.
 * Low-trust agents may trigger a routine if and only if they are already assigned
 * to that routine, keep themselves as the effective assignee, have boundary
 * access to both the routine's project and any overridden target project, and do
 * not supply workspace overrides.
 * Routines with `projectId == null` and denied trust resolutions fail closed.
 */
export function isRoutineTriggerableForTrust(
  trust: TrustPresetResolution,
  actorAgentId: string | null | undefined,
  routine: { assigneeAgentId: string | null; projectId: string | null },
  overrides?: {
    assigneeAgentId?: string | null;
    projectId?: string | null;
    executionWorkspaceId?: string | null;
    projectWorkspaceId?: string | null;
    executionWorkspacePreference?: string | null;
    executionWorkspaceSettings?: unknown;
  },
): boolean {
  if (trust.kind === "standard") return true;
  if (!isRoutineWithinLowTrustBoundary(trust, actorAgentId, routine)) return false;
  if (trust.kind !== "low_trust_review" || !actorAgentId) return false;
  const effectiveAssigneeAgentId = overrides?.assigneeAgentId ?? routine.assigneeAgentId;
  if (effectiveAssigneeAgentId !== actorAgentId) return false;
  const effectiveProjectId = overrides?.projectId ?? routine.projectId;
  if (!effectiveProjectId || !trust.boundary.projectIds?.includes(effectiveProjectId)) return false;
  if (
    overrides?.executionWorkspaceId != null ||
    overrides?.projectWorkspaceId != null ||
    overrides?.executionWorkspacePreference != null ||
    overrides?.executionWorkspaceSettings != null
  ) {
    return false;
  }
  return true;
}

const STANDARD_AGENT_TRUST_RESOLUTION: TrustPresetResolution = {
  kind: "standard",
  preset: DEFAULT_TRUST_PRESET,
  boundary: null,
  sourcePresets: {},
};

/**
 * Resolves the effective trust preset for an agent (and optional active run)
 * within `companyId`, including any team-derived low-trust boundary.
 */
export async function resolveAgentTrustForCompany(
  db: Db,
  input: {
    companyId: string;
    agentId: string | null | undefined;
    runId?: string | null;
  },
): Promise<TrustPresetResolution> {
  if (!input.agentId || !isUuidLike(input.agentId)) {
    return STANDARD_AGENT_TRUST_RESOLUTION;
  }
  const hasValidRunId = Boolean(input.runId && isUuidLike(input.runId));
  const [[agent], [run]] = await Promise.all([
    db
      .select({
        companyId: agents.companyId,
        permissions: agents.permissions,
      })
      .from(agents)
      .where(eq(agents.id, input.agentId))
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
            eq(heartbeatRuns.id, input.runId!),
            eq(heartbeatRuns.companyId, input.companyId),
            eq(heartbeatRuns.agentId, input.agentId),
          ))
          .limit(1)
      : Promise.resolve([]),
  ]);
  const [issue, teamBoundary] = await Promise.all([
    run ? loadRunBoundIssue(db, run) : Promise.resolve(null),
    agent && isAgentLowTrustPreset(input.companyId, agent.permissions)
      ? loadTeamDerivedLowTrustBoundary(db, {
          companyId: input.companyId,
          agentId: input.agentId,
        })
      : Promise.resolve(null),
  ]);
  const project = issue?.projectId
    ? (
        await db
          .select({
            companyId: projects.companyId,
            executionWorkspacePolicy: projects.executionWorkspacePolicy,
          })
          .from(projects)
          .where(and(eq(projects.id, issue.projectId), eq(projects.companyId, input.companyId)))
          .limit(1)
      )[0] ?? null
    : null;
  const runPolicy = run ? asRecord(run.contextSnapshot)?.executionPolicy : undefined;
  return resolveCoreTrustPreset({
    companyId: input.companyId,
    agent: agent ?? null,
    project,
    issue: issue ? { companyId: issue.companyId, executionPolicy: issue.executionPolicy } : null,
    run: run ? { companyId: run.companyId, executionPolicy: runPolicy } : null,
    teamBoundary,
  });
}
