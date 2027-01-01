import { and, eq, inArray } from "drizzle-orm";
import { companyMemberships, plugins, teamMembers, type Db } from "@paperclipai/db";
import type { TeamMemberRole, TeamMemberSubjectType } from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { logger } from "../middleware/logger.js";
import type { AuthorizationActor } from "./authorization.js";
import { resolveActorResponsibleUserIds } from "./authorization-read-scope.js";
import { areAgentsPositivelyLowTrust } from "./low-trust-privacy.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";

export type TeamPolicyAction =
  | "team.create"
  | "team.update"
  | "team.archive"
  | "team_member.add"
  | "team_member.update"
  | "team_member.remove"
  | "team_grant.add";

export type TeamPolicyDecision = {
  allowed: boolean;
  reason?: string | null;
  source?: string | null;
};

export type TeamPolicyHookInput = {
  action: TeamPolicyAction;
  actor: AuthorizationActor;
  companyId: string;
  teamId?: string | null;
  memberId?: string | null;
  subjectType?: TeamMemberSubjectType | null;
  subjectId?: string | null;
  role?: TeamMemberRole | null;
  target?: Record<string, unknown> | null;
};

export type TeamPolicyHook = (
  input: TeamPolicyHookInput,
) => Promise<TeamPolicyDecision> | TeamPolicyDecision;

export type TeamServiceOptions = {
  policyHook?: TeamPolicyHook | null;
  policyHookTimeoutMs?: number;
};

export const DEFAULT_POLICY_HOOK_TIMEOUT_MS = 5_000;

const registeredTeamPolicyHooks = new WeakMap<object, TeamPolicyHook>();

/**
 * Registers a default `TeamPolicyHook` bound to a `Db` instance so every
 * `teamService(db)` call (including routes and resource-grant checks) runs
 * through the same policy provider without passing options everywhere.
 */
export function registerTeamPolicyHook(db: Db, hook: TeamPolicyHook | null): void {
  if (hook) {
    registeredTeamPolicyHooks.set(db, hook);
  } else {
    registeredTeamPolicyHooks.delete(db);
  }
}

export function getRegisteredTeamPolicyHook(db: Db): TeamPolicyHook | null {
  return registeredTeamPolicyHooks.get(db) ?? null;
}

const CONFIGURED_POLICY_PLUGIN_STATUSES = [
  "installed",
  "ready",
  "error",
  "upgrade_pending",
] as const;

function createPluginTeamPolicyHook(db: Db): TeamPolicyHook {
  return async (input: TeamPolicyHookInput): Promise<TeamPolicyDecision> => {
    const workerManager = getRegisteredPluginWorkerManager(db);
    const runningWorkers = workerManager?.listRunningWorkers?.() ?? [];
    const runningPolicyIds = new Set(
      runningWorkers
        .filter((worker) => worker.manifest?.capabilities?.includes("teams.policy.provide"))
        .map((worker) => worker.pluginId),
    );

    const configuredPolicyIds = new Set<string>(runningPolicyIds);
    if (typeof (db as { select?: unknown })?.select === "function") {
      const pluginRows = await db
        .select({
          id: plugins.id,
          manifestJson: plugins.manifestJson,
        })
        .from(plugins)
        .where(inArray(plugins.status, [...CONFIGURED_POLICY_PLUGIN_STATUSES]));
      for (const row of pluginRows) {
        if (row.manifestJson?.capabilities?.includes("teams.policy.provide")) {
          configuredPolicyIds.add(row.id);
        }
      }
    }

    if (configuredPolicyIds.size === 0) {
      return { allowed: true, source: "no_policy_plugin" };
    }

    const providerIds = [...configuredPolicyIds];
    for (const pluginId of providerIds) {
      if (!workerManager || !runningPolicyIds.has(pluginId)) {
        return {
          allowed: false,
          reason: "team_policy_provider_unavailable",
          source: `plugin:${pluginId}`,
        };
      }
      const response = (await workerManager.call(pluginId, "teams.policy.evaluate", {
        action: input.action,
        companyId: input.companyId,
        teamId: input.teamId ?? null,
        memberId: input.memberId ?? null,
        subjectType: input.subjectType ?? null,
        subjectId: input.subjectId ?? null,
        role: input.role ?? null,
        target: input.target ?? null,
        actor: {
          type: input.actor.type,
          userId: input.actor.userId ?? null,
          agentId: input.actor.agentId ?? null,
          onBehalfOfUserId: input.actor.onBehalfOfUserId ?? null,
          authorizingUserId: input.actor.authorizingUserId ?? null,
          source: input.actor.source ?? null,
        },
      })) as Partial<TeamPolicyDecision> | null | undefined;
      if (!response || response.allowed !== true) {
        return {
          allowed: false,
          reason: typeof response?.reason === "string" ? response.reason : "plugin_policy_denied",
          source: typeof response?.source === "string" ? response.source : `plugin:${pluginId}`,
        };
      }
    }
    return {
      allowed: true,
      source: `plugin:${providerIds.join(",")}`,
    };
  };
}

export function resolveActiveTeamPolicyHook(
  db: Db,
  explicitHook?: TeamPolicyHook | null,
): TeamPolicyHook | null {
  if (explicitHook !== undefined) return explicitHook;
  return getRegisteredTeamPolicyHook(db) ?? createPluginTeamPolicyHook(db);
}

export async function evaluateTeamPolicyHook(
  hook: TeamPolicyHook | null | undefined,
  input: TeamPolicyHookInput,
  timeoutMs: number,
): Promise<TeamPolicyDecision | null> {
  if (!hook) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const decision = await Promise.race<TeamPolicyDecision>([
      Promise.resolve().then(() => hook(input)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`TeamPolicyHook timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
    return {
      allowed: decision?.allowed === true,
      reason: decision?.reason ?? null,
      source: decision?.source ?? "policy_hook",
    };
  } catch (err) {
    logger.warn(
      {
        err,
        action: input.action,
        companyId: input.companyId,
        teamId: input.teamId ?? null,
      },
      "team policy hook failed closed",
    );
    return {
      allowed: false,
      reason: "policy_hook_failed",
      source: "policy_hook",
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function assertBatchedTeamGrantsAuthorized(params: {
  db: Db;
  companyId: string;
  teamIds: readonly string[];
  actor: AuthorizationActor;
  target?: Record<string, unknown> | null;
  policyHook: TeamPolicyHook | null;
  policyHookTimeoutMs: number;
  isCompanyAdmin: (actor: AuthorizationActor, companyId: string) => Promise<boolean>;
}): Promise<void> {
  const uniqueTeamIds = [...new Set(params.teamIds.filter(Boolean))];
  if (uniqueTeamIds.length === 0) return;

  if (params.policyHook) {
    const decisions = await Promise.all(
      uniqueTeamIds.map((teamId) =>
        evaluateTeamPolicyHook(
          params.policyHook,
          {
            action: "team_grant.add",
            actor: params.actor,
            companyId: params.companyId,
            teamId,
            target: params.target ?? null,
          },
          params.policyHookTimeoutMs,
        ),
      ),
    );
    const denied = decisions.find((decision) => decision && !decision.allowed);
    if (denied) {
      throw forbidden(
        denied.reason
          ? `Team policy denied this request (${denied.reason})`
          : "Team policy denied this request",
      );
    }
  }

  if (await params.isCompanyAdmin(params.actor, params.companyId)) {
    return;
  }

  // Standard-trust agents managing a restricted Record Database or private agent
  // may grant access to a team when every responsible user is a company owner/admin
  // or a member of that team, without requiring the agent itself to be a team lead.
  const targetResourceType =
    params.target && typeof params.target.resourceType === "string"
      ? params.target.resourceType
      : null;
  if (
    params.actor.type === "agent" &&
    params.actor.agentId &&
    (targetResourceType === "record_database" || targetResourceType === "agent")
  ) {
    const responsibleUserIds = resolveActorResponsibleUserIds(params.actor);
    if (responsibleUserIds.length > 0) {
      const lowTrustMap = await areAgentsPositivelyLowTrust(
        params.db,
        params.companyId,
        [params.actor.agentId],
      );
      if (lowTrustMap.get(params.actor.agentId) !== true) {
        const [adminUserRows, responsibleTeamRows] = await Promise.all([
          params.db
            .select({
              principalId: companyMemberships.principalId,
              membershipRole: companyMemberships.membershipRole,
            })
            .from(companyMemberships)
            .where(
              and(
                eq(companyMemberships.companyId, params.companyId),
                eq(companyMemberships.principalType, "user"),
                inArray(companyMemberships.principalId, responsibleUserIds),
                eq(companyMemberships.status, "active"),
              ),
            ),
          params.db
            .select({
              subjectId: teamMembers.subjectId,
              teamId: teamMembers.teamId,
            })
            .from(teamMembers)
            .where(
              and(
                eq(teamMembers.companyId, params.companyId),
                inArray(teamMembers.teamId, uniqueTeamIds),
                eq(teamMembers.subjectType, "user"),
                inArray(teamMembers.subjectId, responsibleUserIds),
              ),
            ),
        ]);
        const adminUsers = new Set(
          adminUserRows
            .filter((row) => row.membershipRole === "owner" || row.membershipRole === "admin")
            .map((row) => row.principalId),
        );
        const teamsByUser = new Map<string, Set<string>>();
        for (const row of responsibleTeamRows) {
          let set = teamsByUser.get(row.subjectId);
          if (!set) {
            set = new Set();
            teamsByUser.set(row.subjectId, set);
          }
          set.add(row.teamId);
        }
        const allResponsibleUsersHaveTeamAccess = responsibleUserIds.every((userId) => {
          if (adminUsers.has(userId)) return true;
          const userTeams = teamsByUser.get(userId);
          return uniqueTeamIds.every((teamId) => userTeams?.has(teamId));
        });
        if (allResponsibleUsersHaveTeamAccess) {
          return;
        }
      }
    }
  }

  const principal =
    params.actor.type === "board" && params.actor.userId
      ? { subjectType: "user" as const, subjectId: params.actor.userId }
      : params.actor.type === "agent" && params.actor.agentId
        ? { subjectType: "agent" as const, subjectId: params.actor.agentId }
        : null;
  if (!principal) {
    throw forbidden("Team lead or company admin access is required");
  }

  const leadRows = await params.db
    .select({ teamId: teamMembers.teamId })
    .from(teamMembers)
    .where(
      and(
        eq(teamMembers.companyId, params.companyId),
        inArray(teamMembers.teamId, uniqueTeamIds),
        eq(teamMembers.subjectType, principal.subjectType),
        eq(teamMembers.subjectId, principal.subjectId),
        eq(teamMembers.role, "lead"),
      ),
    );
  const leadTeamIds = new Set(leadRows.map((row) => row.teamId));
  for (const teamId of uniqueTeamIds) {
    if (!leadTeamIds.has(teamId)) {
      throw forbidden("Team lead or company admin access is required");
    }
  }

  if (params.actor.type === "agent") {
    const responsibleUserIds = resolveActorResponsibleUserIds(params.actor);
    if (responsibleUserIds.length === 0) {
      throw forbidden(
        "An agent lead requires an authorized responsible user to manage team membership or settings",
      );
    }
    const [adminUserRows, responsibleLeadRows] = await Promise.all([
      params.db
        .select({
          principalId: companyMemberships.principalId,
          membershipRole: companyMemberships.membershipRole,
        })
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, params.companyId),
            eq(companyMemberships.principalType, "user"),
            inArray(companyMemberships.principalId, responsibleUserIds),
            eq(companyMemberships.status, "active"),
          ),
        ),
      params.db
        .select({
          subjectId: teamMembers.subjectId,
          teamId: teamMembers.teamId,
        })
        .from(teamMembers)
        .where(
          and(
            eq(teamMembers.companyId, params.companyId),
            inArray(teamMembers.teamId, uniqueTeamIds),
            eq(teamMembers.subjectType, "user"),
            inArray(teamMembers.subjectId, responsibleUserIds),
            eq(teamMembers.role, "lead"),
          ),
        ),
    ]);
    const adminUsers = new Set(
      adminUserRows
        .filter((row) => row.membershipRole === "owner" || row.membershipRole === "admin")
        .map((row) => row.principalId),
    );
    const leadTeamsByUser = new Map<string, Set<string>>();
    for (const row of responsibleLeadRows) {
      let set = leadTeamsByUser.get(row.subjectId);
      if (!set) {
        set = new Set();
        leadTeamsByUser.set(row.subjectId, set);
      }
      set.add(row.teamId);
    }
    for (const userId of responsibleUserIds) {
      if (adminUsers.has(userId)) continue;
      const userLeadTeams = leadTeamsByUser.get(userId);
      for (const teamId of uniqueTeamIds) {
        if (!userLeadTeams?.has(teamId)) {
          throw forbidden(
            "Responsible user must be a team lead or company admin to manage this team",
          );
        }
      }
    }
  }
}
