import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { isUuidLike } from "@paperclipai/shared";
import {
  agents,
  heartbeatRuns,
  issues,
  projects,
  projectWorkspaces,
  runIdentityContexts,
  toolConnectionInstalls,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { forbidden } from "../errors.js";
import { captureRunCompletionIdentity, captureRunIdentity, type RunIdentityContext } from "./run-identity.js";
import {
  buildGitAuthInvocation,
  resolveManagedGitHubCredential,
} from "./git-credentials.js";
import { normalizeProjectRepositoryUrl } from "./project-repositories.js";
import { secretService } from "./secrets.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";
import { isLowTrustQuarantined } from "./source-trust.js";

export type GitHubCredentialSummary = {
  status: "available" | "absent" | "unavailable";
  source?: "personal" | "dedicated";
  login?: string;
  reason?: string;
  connectionId?: string;
  grantId?: string;
  authenticationMode?: "managed" | "host" | "anonymous";
};

type GitHubCredentialRun = Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "agentId" | "nativeIssueId" | "contextSnapshot">;

/** A raw GitHub token cannot enforce the low-trust read-only tool boundary. */
async function allowsGitHubCredentialExport(
  db: Db,
  run: GitHubCredentialRun,
) {
  const issueId =
    run.contextSnapshot?.issueId ??
    run.contextSnapshot?.taskId ??
    run.nativeIssueId;
  if (
    issueId !== undefined &&
    issueId !== null &&
    (typeof issueId !== "string" || !isUuidLike(issueId))
  )
    return false;
  const [agent] = await db
    .select({ companyId: agents.companyId, permissions: agents.permissions })
    .from(agents)
    .where(
      and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)),
    );
  if (!agent) return false;
  const [issue] =
    typeof issueId === "string"
      ? await db
          .select({
            companyId: issues.companyId,
            projectId: issues.projectId,
            executionPolicy: issues.executionPolicy,
            sourceTrust: issues.sourceTrust,
          })
          .from(issues)
          .where(
            and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)),
          )
      : [];
  if (issueId !== undefined && issueId !== null && !issue) return false;
  if (isLowTrustQuarantined(issue?.sourceTrust)) return false;
  const projectId = issue?.projectId ?? run.contextSnapshot?.projectId;
  if (
    projectId !== undefined &&
    projectId !== null &&
    (typeof projectId !== "string" || !isUuidLike(projectId))
  )
    return false;
  const [project] =
    typeof projectId === "string"
      ? await db
          .select({
            companyId: projects.companyId,
            executionWorkspacePolicy: projects.executionWorkspacePolicy,
          })
          .from(projects)
          .where(
            and(
              eq(projects.id, projectId),
              eq(projects.companyId, run.companyId),
            ),
          )
      : [];
  if (projectId !== undefined && projectId !== null && !project) return false;
  return (
    resolveCoreTrustPreset({
      companyId: run.companyId,
      agent,
      project,
      issue,
      run: {
        companyId: run.companyId,
        executionPolicy: run.contextSnapshot?.executionPolicy,
      },
    }).kind === "standard"
  );
}

async function saveGitHubSummary(
  db: Db,
  context: RunIdentityContext,
  summary: GitHubCredentialSummary,
) {
  if (isDeepStrictEqual(context.github, JSON.parse(JSON.stringify(summary)))) return;
  await db
    .update(runIdentityContexts)
    .set({ github: summary })
    .where(eq(runIdentityContexts.id, context.id));
}

/** No company secrets or ambient credentials are consulted by this path. */
export async function resolveGitHubOperationCredentials(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    runId: string;
  },
) {
  const { run, context } = await captureRunIdentity(db, input, { readScope: "github_credentials" });
  if (!context) throw forbidden("This run predates managed GitHub credentials");
  return resolveCapturedGitHubCredentials(db, run, context);
}

/**
 * Controller-only workspace-prepare credentials. For low-trust runs, this allows
 * a transient clone of a repository explicitly configured on a project inside
 * the run's trust boundary when `git.read` is permitted. Runtime agent shells
 * still use `resolveGitHubOperationCredentials`, which remains denied.
 */
export async function resolveGitHubWorkspacePrepareCredentials(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    runId: string;
    remoteUrl: string;
  },
) {
  const { run, context } = await captureRunIdentity(db, input, { readScope: "github_credentials" });
  if (!context) throw forbidden("This run predates managed GitHub credentials");
  if (await allowsGitHubCredentialExport(db, run)) {
    return resolveCapturedGitHubCredentials(db, run, context);
  }
  const prepareAllowed = await allowsLowTrustWorkspacePrepareCheckout(db, run, input.remoteUrl);
  if (!prepareAllowed) {
    return {
      identityContextId: context.id,
      revision: context.revision,
      status: "unavailable" as const,
      reason:
        "GitHub credentials are not available to low-trust or unverified executions; use authorized read-only tools.",
      env: {} as Record<string, string>,
    };
  }
  const pat = await resolveAgentInstalledGitHubPat(db, run, context);
  if (pat) {
    return {
      identityContextId: context.id,
      revision: context.revision,
      status: "available" as const,
      source: "dedicated" as const,
      connectionId: pat.connectionId,
      authenticationMode: "managed" as const,
      env: buildGitAuthInvocation({ token: pat.token, source: "managed_connection", secretName: null }).env,
    };
  }
  try {
    const resolved = await resolveManagedGitHubCredential(
      db,
      secretService(db),
      run.companyId,
      {
        agentId: run.agentId,
        heartbeatRunId: run.id,
        allowStandingDelegation: false,
        responsibleUserId:
          context.cause === "company_default"
            ? null
            : (context.responsibleUserId ?? null),
        issueId:
          typeof run.contextSnapshot?.issueId === "string"
            ? run.contextSnapshot.issueId
            : null,
      },
    );
    if (resolved.credential) {
      return {
        identityContextId: context.id,
        revision: context.revision,
        status: "available" as const,
        source: resolved.credential.identitySource,
        login: resolved.credential.githubIdentity?.login,
        connectionId: resolved.credential.connectionId,
        grantId: resolved.credential.grantId,
        authenticationMode: "managed" as const,
        env: buildGitAuthInvocation(resolved.credential).env,
      };
    }
    return {
      identityContextId: context.id,
      revision: context.revision,
      status: (resolved.configured ? "unavailable" : "absent") as "unavailable" | "absent",
      source: resolved.identitySource ?? ("personal" as const),
      reason: resolved.error ?? "No GitHub identity connected",
      env: {} as Record<string, string>,
    };
  } catch {
    return {
      identityContextId: context.id,
      revision: context.revision,
      status: "unavailable" as const,
      reason: "GitHub credentials are temporarily unavailable",
      env: {} as Record<string, string>,
    };
  }
}

async function allowsLowTrustWorkspacePrepareCheckout(
  db: Db,
  run: GitHubCredentialRun,
  remoteUrl: string,
): Promise<boolean> {
  let normalizedRemote: string;
  try {
    normalizedRemote = normalizeProjectRepositoryUrl(remoteUrl).url.toLowerCase();
  } catch {
    return false;
  }
  const issueId =
    run.contextSnapshot?.issueId ??
    run.contextSnapshot?.taskId ??
    run.nativeIssueId;
  if (
    issueId !== undefined &&
    issueId !== null &&
    (typeof issueId !== "string" || !isUuidLike(issueId))
  ) {
    return false;
  }
  const [agent] = await db
    .select({ companyId: agents.companyId, permissions: agents.permissions })
    .from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!agent) return false;
  const [issue] =
    typeof issueId === "string"
      ? await db
          .select({
            companyId: issues.companyId,
            projectId: issues.projectId,
            executionPolicy: issues.executionPolicy,
          })
          .from(issues)
          .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)))
      : [];
  if (issueId !== undefined && issueId !== null && !issue) return false;
  const projectId = issue?.projectId ?? run.contextSnapshot?.projectId;
  if (typeof projectId !== "string" || !isUuidLike(projectId)) return false;
  const [project] = await db
    .select({
      companyId: projects.companyId,
      executionWorkspacePolicy: projects.executionWorkspacePolicy,
    })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.companyId, run.companyId)));
  if (!project) return false;

  const trust = resolveCoreTrustPreset({
    companyId: run.companyId,
    agent,
    project,
    issue,
    run: {
      companyId: run.companyId,
      executionPolicy: run.contextSnapshot?.executionPolicy,
    },
  });
  if (trust.kind !== "low_trust_review") return false;
  if (!(trust.boundary.allowedToolClasses ?? []).includes("git.read")) return false;
  if (!(trust.boundary.projectIds ?? []).includes(projectId)) return false;

  const workspaces = await db
    .select({ repoUrl: projectWorkspaces.repoUrl })
    .from(projectWorkspaces)
    .where(
      and(
        eq(projectWorkspaces.companyId, run.companyId),
        eq(projectWorkspaces.projectId, projectId),
      ),
    );
  return workspaces.some((ws) => {
    if (!ws.repoUrl) return false;
    try {
      return normalizeProjectRepositoryUrl(ws.repoUrl).url.toLowerCase() === normalizedRemote;
    } catch {
      return false;
    }
  });
}

async function resolveAgentInstalledGitHubPat(
  db: Db,
  run: GitHubCredentialRun,
  context: RunIdentityContext,
): Promise<{ connectionId: string; token: string } | null> {
  const installs = await db
    .select({ connectionId: toolConnectionInstalls.connectionId })
    .from(toolConnectionInstalls)
    .where(
      and(
        eq(toolConnectionInstalls.companyId, run.companyId),
        eq(toolConnectionInstalls.targetType, "agent"),
        eq(toolConnectionInstalls.targetId, run.agentId),
      ),
    );
  if (installs.length === 0) return null;
  const connections = await db
    .select({
      id: toolConnections.id,
      authKind: toolConnections.authKind,
      enabled: toolConnections.enabled,
      status: toolConnections.status,
      config: toolConnections.config,
      transportConfig: toolConnections.transportConfig,
      credentialRefs: toolConnections.credentialRefs,
    })
    .from(toolConnections)
    .where(
      and(
        eq(toolConnections.companyId, run.companyId),
        inArray(toolConnections.id, installs.map((install) => install.connectionId)),
        eq(toolConnections.authKind, "api_key"),
        eq(toolConnections.enabled, true),
        eq(toolConnections.status, "active"),
        or(
          sql`${toolConnections.config}->'sourceTemplateKey' = '"github"'::jsonb`,
          sql`${toolConnections.transportConfig}->'sourceTemplateKey' = '"github"'::jsonb`,
        ),
      ),
    );
  const matching = connections.filter((connection) =>
    connection.credentialRefs.some(
      (ref) => ref.placement === "header" && ref.key.toLowerCase() === "authorization",
    ),
  );
  if (matching.length !== 1) return null;
  const connection = matching[0]!;
  const authRef = connection.credentialRefs.find(
    (ref) => ref.placement === "header" && ref.key.toLowerCase() === "authorization",
  )!;
  try {
    const raw = await secretService(db).resolveSecretValue(
      run.companyId,
      authRef.secretId,
      authRef.version ?? "latest",
      {
        accessContext: {
          consumerType: "system",
          consumerId: "workspace-git-credential",
          actorType: "system",
          actorId: run.agentId,
          issueId: typeof run.contextSnapshot?.issueId === "string" ? run.contextSnapshot.issueId : null,
          heartbeatRunId: run.id,
          responsibleUserId: context.responsibleUserId ?? null,
        },
      },
    );
    const token = raw.trim().replace(/^(?:Bearer|token)\s+/i, "").trim();
    if (!token) return null;
    return { connectionId: connection.id, token };
  } catch {
    return null;
  }
}

export async function resolveGitHubCompletionCredentials(
  db: Db,
  input: { companyId: string; issueId: string; runId: string },
) {
  const [source] = await db.select({ agentId: heartbeatRuns.agentId })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId),
    eq(heartbeatRuns.nativeIssueId, input.issueId))).limit(1);
  if (!source) throw forbidden("GitHub completion requires the bound task run");
  const { run, context } = await captureRunCompletionIdentity(db, { ...input, agentId: source.agentId });
  if (!run.activeIdentityContextId && !context) return { status: "absent" as const, env: {} as Record<string, string> };
  if (!context || context.companyId !== run.companyId || context.status !== "accepted") {
    throw forbidden("GitHub completion requires the run's accepted identity");
  }
  return resolveCapturedGitHubCredentials(db, run, context);
}

async function resolveCapturedGitHubCredentials(db: Db, run: GitHubCredentialRun, context: RunIdentityContext) {
  let summary: GitHubCredentialSummary;
  let env: Record<string, string> = {};
  // A sponsored guest's responsible person is an internal accountability field,
  // not authorization to export that person's (or a dedicated bot's) token.
  // Re-read every policy source for each operation, including a run's retained
  // boundary after task policy edits. Deny before touching the credential store.
  if (!(await allowsGitHubCredentialExport(db, run))) {
    summary = {
      status: "unavailable",
      reason:
        "GitHub credentials are not available to low-trust or unverified executions; use authorized read-only tools.",
    };
    await saveGitHubSummary(db, context, summary);
    return {
      identityContextId: context.id,
      revision: context.revision,
      ...summary,
      env,
    };
  }
  try {
    const resolved = await resolveManagedGitHubCredential(
      db,
      secretService(db),
      run.companyId,
      {
        agentId: run.agentId,
        heartbeatRunId: run.id,
        allowStandingDelegation: false,
        responsibleUserId:
          context?.cause === "company_default"
            ? null
            : (context?.responsibleUserId ?? null),
        issueId:
          typeof run.contextSnapshot?.issueId === "string"
            ? run.contextSnapshot.issueId
            : null,
      },
    );
    if (resolved.credential) {
      summary = {
        status: "available",
        source: resolved.credential.identitySource,
        login: resolved.credential.githubIdentity?.login,
        connectionId: resolved.credential.connectionId,
        grantId: resolved.credential.grantId,
        authenticationMode: "managed",
      };
      env = buildGitAuthInvocation(resolved.credential).env;
    } else {
      summary = {
        status: resolved.configured ? "unavailable" : "absent",
        source: resolved.identitySource ?? "personal",
        reason: resolved.error ?? "No GitHub identity connected",
      };
    }
  } catch {
    // Provider/secret errors can contain sensitive response bodies. Never persist them.
    summary = {
      status: "unavailable",
      reason: "GitHub credentials are temporarily unavailable",
    };
  }
  if (context) await saveGitHubSummary(db, context, summary);
  return {
    identityContextId: context?.id ?? null,
    revision: context?.revision ?? null,
    ...summary,
    env,
  };
}
