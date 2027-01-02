import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { agents, heartbeatRuns, issues, issueWorkProducts, projects, projectWorkspaces, type Db } from "@paperclipai/db";
import { isLowTrustPullRequestProposalToolAllowed, isUuidLike } from "@paperclipai/shared";
import { badRequest, forbidden, unprocessable } from "../../errors.js";
import { logActivity } from "../activity-log.js";
import { resolveGitHubPullRequestProposalCredentials } from "../github-operation-credentials.js";
import { assertLowTrustTaskWriteAllowed } from "../low-trust-privacy.js";
import { resolveCoreTrustPreset } from "../trust-preset-resolver.js";
import { workProductService } from "../work-products.js";
import {
  createPluginGitPatchExtractor,
  createRemoteGitPatchExtractor,
  extractLocalWorkspaceGitPatch,
  parseNumstatAndRaw,
  type ExtractedWorkspaceGitPatch,
  type RemoteGitPatchExtractor,
} from "./propose-pull-request-extractors.js";
import {
  ensureLowTrustPullRequestLabel,
  findExistingLowTrustDraftPullRequest,
  parseGitHubRepositoryUrl,
  publishLowTrustDraftPullRequest,
  type DraftPullRequestLabelApplier,
  type DraftPullRequestPublisher,
  type DraftPullRequestReconciler,
  type ParsedGitHubRepo,
  type PublishedDraftPullRequest,
} from "./propose-pull-request-github.js";
import {
  buildLowTrustProposalBranchName,
  buildLowTrustPullRequestBody,
  deriveShortProposalId,
  LOW_TRUST_PR_LABEL,
  validateBaseBranchName,
  validateProposedPullRequestPatch,
  type ProposedPatchValidationSummary,
} from "./propose-pull-request-safety.js";

export {
  createPluginGitPatchExtractor,
  createRemoteGitPatchExtractor,
  ensureLowTrustPullRequestLabel,
  extractLocalWorkspaceGitPatch,
  findExistingLowTrustDraftPullRequest,
  parseGitHubRepositoryUrl,
  parseNumstatAndRaw,
  publishLowTrustDraftPullRequest,
  type DraftPullRequestLabelApplier,
  type DraftPullRequestPublisher,
  type DraftPullRequestReconciler,
  type ExtractedWorkspaceGitPatch,
  type ParsedGitHubRepo,
  type PublishedDraftPullRequest,
  type RemoteGitPatchExtractor,
};

export const PROPOSE_PULL_REQUEST = "propose_pull_request" as const;

export const proposePullRequestSchema = z.object({
  title: z.string().trim().min(1).max(200).describe("Short, descriptive pull request title."),
  body: z.string().trim().min(1).max(30_000).describe("Pull request description explaining the change and verification."),
  branchSlug: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .describe("Short lowercase slug for the proposal branch. The controller enforces the low-trust/<slug>-<id> prefix."),
  baseBranch: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe("Target base branch in the repository. Defaults to the repository's configured base branch."),
  projectId: z
    .uuid()
    .optional()
    .describe("Authorized Paperclip project UUID. Defaults to the active task's project."),
  repository: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe("Optional GitHub repository disambiguator (owner/repo, HTTPS URL, or workspace name) when a project has multiple repositories."),
  workspacePath: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe("Optional workspace-relative path to the git checkout if it is in a subdirectory of the task workspace."),
  patchPath: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe("Optional workspace-relative path to a unified git diff file (used in plugin-backed sandboxes that expose a file-read channel)."),
}).strict();

export type ProposePullRequestInput = z.infer<typeof proposePullRequestSchema>;

export const PROPOSE_PULL_REQUEST_DEFINITION = {
  name: PROPOSE_PULL_REQUEST,
  description:
    "Propose a Draft Pull Request from your isolated workspace changes using controller-managed GitHub credentials. "
    + "The controller reads and validates your diff (blocking .github/workflows/**, .git/**, binary files, oversized diffs, and secret patterns), "
    + "pushes to a controller-enforced low-trust/* branch, opens a Draft PR with the low-trust-proposed provenance banner/label, "
    + "and registers it as a quarantined pull_request work product on this task. Low-trust agents never receive GitHub tokens and cannot mark PRs ready or merge them.",
  inputSchema: z.toJSONSchema(proposePullRequestSchema),
};

export interface PublishedProposalReceiptPayload {
  readonly published: PublishedDraftPullRequest;
  readonly repoFullName: string;
  readonly targetProjectId: string;
  readonly title: string;
  readonly summary: ProposedPatchValidationSummary;
  readonly hostname?: string;
  readonly owner?: string;
  readonly repo?: string;
  readonly repoUrl?: string;
}

export interface UncertainProposalReceiptPayload {
  readonly hostname: string;
  readonly owner: string;
  readonly repo: string;
  readonly repoFullName: string;
  readonly repoUrl: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly targetProjectId: string;
  readonly title: string;
  readonly summary: ProposedPatchValidationSummary;
}

export async function finalizePublishedLowTrustPullRequest(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    runId: string;
    agentId: string;
    payload: PublishedProposalReceiptPayload;
  },
) {
  const { published, repoFullName, targetProjectId, title, summary } = input.payload;
  const externalId = `${repoFullName}#${published.number}`;
  const [issue] = await db
    .select({
      executionWorkspaceId: issues.executionWorkspaceId,
    })
    .from(issues)
    .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)))
    .limit(1);

  const { workProductId, createdNew } = await db.transaction(async (tx) => {
    const lockKey = `propose_pr_wp:${input.companyId}:${input.issueId}:${externalId}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const [existingProduct] = await tx
      .select({ id: issueWorkProducts.id, metadata: issueWorkProducts.metadata })
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.companyId, input.companyId),
          eq(issueWorkProducts.issueId, input.issueId),
          eq(issueWorkProducts.type, "pull_request"),
          eq(issueWorkProducts.externalId, externalId),
        ),
      )
      .limit(1);

    if (existingProduct) {
      const existingMeta =
        existingProduct.metadata && typeof existingProduct.metadata === "object" && !Array.isArray(existingProduct.metadata)
          ? (existingProduct.metadata as Record<string, unknown>)
          : {};
      if (published.labelApplied && existingMeta.labelApplied !== true) {
        await tx
          .update(issueWorkProducts)
          .set({
            metadata: { ...existingMeta, labelApplied: true },
            updatedAt: new Date(),
          })
          .where(and(eq(issueWorkProducts.id, existingProduct.id), eq(issueWorkProducts.companyId, input.companyId)));
      }
      return { workProductId: existingProduct.id, createdNew: false };
    }

    await assertLowTrustTaskWriteAllowed(
      tx as unknown as Db,
      input.companyId,
      { id: input.issueId },
      { type: "agent", agentId: input.agentId, runId: input.runId },
      { lockForUpdate: true },
    );

    const created = await workProductService(tx as unknown as Db).createForIssue(
      input.issueId,
      input.companyId,
      {
        projectId: targetProjectId,
        executionWorkspaceId: issue?.executionWorkspaceId ?? null,
        type: "pull_request",
        provider: "github",
        externalId,
        title,
        url: published.url,
        status: "draft",
        reviewState: "none",
        isPrimary: true,
        healthStatus: "unknown",
        summary: `Low-trust Draft PR proposal on ${published.headRef} -> ${published.baseRef} (${summary.changedFiles} files, +${summary.additions}/-${summary.deletions})`,
        metadata: {
          repo: repoFullName,
          number: published.number,
          baseRef: published.baseRef,
          headRef: published.headRef,
          draft: true,
          state: "draft",
          proposedByLowTrust: true,
          label: LOW_TRUST_PR_LABEL,
          labelApplied: published.labelApplied,
          commitSha: published.commitSha,
          changedFiles: summary.changedFiles,
          additions: summary.additions,
          deletions: summary.deletions,
        },
        createdByRunId: input.runId,
      },
      input.agentId,
    );
    if (!created) {
      throw new Error(`Failed to register proposed pull request work product for issue ${input.issueId}.`);
    }
    return { workProductId: created.id, createdNew: true };
  });

  if (createdNew) {
    await logActivity(db, {
      companyId: input.companyId,
      actorType: "agent",
      actorId: input.agentId,
      runId: input.runId,
      action: "runner.propose_pull_request",
      entityType: "issue",
      entityId: input.issueId,
      details: {
        workProductId,
        repo: repoFullName,
        number: published.number,
        url: published.url,
        headRef: published.headRef,
        baseRef: published.baseRef,
        draft: true,
        labelApplied: published.labelApplied,
        changedFiles: summary.changedFiles,
        additions: summary.additions,
        deletions: summary.deletions,
      },
    });
  }

  return {
    outcome: "proposed" as const,
    workProductId,
    workProductRef: `work_product:${workProductId}`,
    pullRequest: {
      repo: repoFullName,
      number: published.number,
      url: published.url,
      headRef: published.headRef,
      baseRef: published.baseRef,
      draft: true as const,
      label: LOW_TRUST_PR_LABEL,
      labelApplied: published.labelApplied,
      commitSha: published.commitSha,
    },
    diff: {
      changedFiles: summary.changedFiles,
      additions: summary.additions,
      deletions: summary.deletions,
      paths: summary.paths,
    },
    guidance:
      "Draft PR opened and registered as a quarantined pull_request work product. Cite work_product:" +
      `${workProductId} in paperclip_finish. Do not attempt to mark this PR ready for review or merge it.`,
  };
}

export async function executeProposePullRequest(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    runId: string;
    agentId: string;
    callId: string;
    args: ProposePullRequestInput;
    workspaceRoot: string;
    executionTargetKind: "local" | "remote";
    extractRemoteGitPatch?: RemoteGitPatchExtractor;
    publishDraftPullRequest?: DraftPullRequestPublisher;
    authorizeProject?: (projectId: string) => Promise<void>;
    authorizeBeforePublish?: () => Promise<void>;
    onPublishStarted?: (payload: UncertainProposalReceiptPayload) => Promise<void>;
    onPublished?: (payload: PublishedProposalReceiptPayload) => Promise<void>;
  },
) {
  const [agent] = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      permissions: agents.permissions,
    })
    .from(agents)
    .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)))
    .limit(1);
  if (!agent) throw forbidden("Agent is unavailable.");

  const [issue] = await db
    .select({
      id: issues.id,
      companyId: issues.companyId,
      identifier: issues.identifier,
      projectId: issues.projectId,
      executionWorkspaceId: issues.executionWorkspaceId,
      executionPolicy: issues.executionPolicy,
    })
    .from(issues)
    .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)))
    .limit(1);
  if (!issue) throw forbidden("Active task is unavailable.");

  const [run] = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)))
    .limit(1);
  if (!run) throw forbidden("Active run is unavailable.");

  const targetProjectId = input.args.projectId ?? issue.projectId;
  if (!targetProjectId || !isUuidLike(targetProjectId)) {
    throw badRequest("propose_pull_request requires a projectId (either on the task or as an explicit argument).");
  }

  const [boundIssueProject] = issue.projectId
    ? await db
        .select({
          id: projects.id,
          companyId: projects.companyId,
          executionWorkspacePolicy: projects.executionWorkspacePolicy,
        })
        .from(projects)
        .where(and(eq(projects.id, issue.projectId), eq(projects.companyId, input.companyId)))
        .limit(1)
    : [];

  const [targetProject] =
    boundIssueProject && boundIssueProject.id === targetProjectId
      ? [boundIssueProject]
      : await db
          .select({
            id: projects.id,
            companyId: projects.companyId,
            executionWorkspacePolicy: projects.executionWorkspacePolicy,
          })
          .from(projects)
          .where(and(eq(projects.id, targetProjectId), eq(projects.companyId, input.companyId)))
          .limit(1);
  if (!targetProject) throw forbidden("Target project is unavailable.");

  const trust = resolveCoreTrustPreset({
    companyId: input.companyId,
    agent,
    project: boundIssueProject ?? null,
    issue,
    run: {
      companyId: run.companyId,
      executionPolicy: run.contextSnapshot?.executionPolicy,
    },
  });
  if (trust.kind === "denied") {
    throw forbidden(trust.detail);
  }

  if (trust.kind === "low_trust_review") {
    if (!isLowTrustPullRequestProposalToolAllowed(trust.boundary)) {
      throw forbidden("This low-trust agent boundary does not permit git.pr.propose.");
    }
    if (!(trust.boundary.projectIds ?? []).includes(targetProjectId)) {
      throw forbidden("Target project is outside this low-trust agent's project boundary.");
    }
  } else if (targetProjectId !== issue.projectId) {
    if (input.authorizeProject) {
      await input.authorizeProject(targetProjectId);
    } else {
      throw forbidden("Target project is not bound to this task.");
    }
  }

  const configuredWorkspaces = await db
    .select({
      id: projectWorkspaces.id,
      name: projectWorkspaces.name,
      repoUrl: projectWorkspaces.repoUrl,
      repoRef: projectWorkspaces.repoRef,
      defaultRef: projectWorkspaces.defaultRef,
      isPrimary: projectWorkspaces.isPrimary,
    })
    .from(projectWorkspaces)
    .where(
      and(
        eq(projectWorkspaces.companyId, input.companyId),
        eq(projectWorkspaces.projectId, targetProjectId),
      ),
    );

  const githubWorkspaces = configuredWorkspaces
    .map((ws) => ({
      ...ws,
      parsed: ws.repoUrl ? parseGitHubRepositoryUrl(ws.repoUrl) : null,
    }))
    .filter((ws): ws is typeof ws & { parsed: ParsedGitHubRepo } => ws.parsed !== null);

  if (githubWorkspaces.length === 0) {
    throw unprocessable("No GitHub repository is configured on the target project.");
  }

  let selectedWorkspace = githubWorkspaces.find((ws) => ws.isPrimary) ?? githubWorkspaces[0]!;
  if (input.args.repository) {
    const requestedParsed = parseGitHubRepositoryUrl(input.args.repository);
    const requestedLower = input.args.repository.trim().toLowerCase();
    const matched = githubWorkspaces.find(
      (ws) =>
        (requestedParsed && ws.parsed.fullName.toLowerCase() === requestedParsed.fullName.toLowerCase()) ||
        ws.name.toLowerCase() === requestedLower ||
        ws.id.toLowerCase() === requestedLower,
    );
    if (!matched) {
      throw forbidden("Requested repository is not configured on the authorized project.");
    }
    selectedWorkspace = matched;
  } else if (githubWorkspaces.length > 1 && !githubWorkspaces.some((ws) => ws.isPrimary)) {
    throw badRequest(
      `Multiple GitHub repositories are configured on this project (${githubWorkspaces.map((ws) => ws.parsed.fullName).join(", ")}). Specify the repository parameter.`,
    );
  }

  const baseBranch = validateBaseBranchName(
    input.args.baseBranch ?? selectedWorkspace.defaultRef ?? selectedWorkspace.repoRef ?? "main",
  );

  const extracted =
    input.executionTargetKind === "remote"
      ? await (async () => {
          if (!input.extractRemoteGitPatch) {
            throw unprocessable("Remote workspace diff extraction is unavailable for this execution target.");
          }
          return input.extractRemoteGitPatch({
            workspacePath: input.args.workspacePath,
            baseBranch,
            patchPath: input.args.patchPath,
          });
        })()
      : await extractLocalWorkspaceGitPatch({
          workspaceRoot: input.workspaceRoot,
          workspacePath: input.args.workspacePath,
          baseBranch,
        });

  const validation = validateProposedPullRequestPatch({
    files: extracted.files,
    patch: extracted.patch,
  });
  if (!validation.ok) {
    await logActivity(db, {
      companyId: input.companyId,
      actorType: "agent",
      actorId: input.agentId,
      runId: input.runId,
      action: "runner.propose_pull_request_rejected",
      entityType: "issue",
      entityId: input.issueId,
      details: {
        code: validation.code,
        reason: validation.reason,
        ...(validation.details ?? {}),
        repo: selectedWorkspace.parsed.fullName,
      },
    });
    throw unprocessable(`Pull request proposal rejected by safety gate (${validation.code}): ${validation.reason}`, {
      code: validation.code,
      ...(validation.details ?? {}),
    });
  }

  const credential = await resolveGitHubPullRequestProposalCredentials(db, {
    companyId: input.companyId,
    agentId: input.agentId,
    runId: input.runId,
    projectId: targetProjectId,
    remoteUrl: selectedWorkspace.parsed.httpsUrl,
    projectAuthorized: targetProjectId !== issue.projectId,
  });
  if (credential.status !== "available") {
    throw forbidden(credential.reason);
  }

  const shortId = deriveShortProposalId(`${input.runId}:${input.callId}:${input.args.branchSlug}`);
  const branchName = buildLowTrustProposalBranchName(input.args.branchSlug, shortId);
  const fullBody = buildLowTrustPullRequestBody(input.args.body, {
    issueIdentifier: issue.identifier,
    issueId: issue.id,
    agentName: agent.name,
    agentId: agent.id,
    branchName,
    baseBranch,
    changedFiles: validation.summary.changedFiles,
    additions: validation.summary.additions,
    deletions: validation.summary.deletions,
  });

  if (input.authorizeBeforePublish) {
    await input.authorizeBeforePublish();
  }

  const uncertainPayload: UncertainProposalReceiptPayload = {
    hostname: selectedWorkspace.parsed.hostname,
    owner: selectedWorkspace.parsed.owner,
    repo: selectedWorkspace.parsed.repo,
    repoFullName: selectedWorkspace.parsed.fullName,
    repoUrl: selectedWorkspace.parsed.httpsUrl,
    branchName,
    baseBranch,
    targetProjectId,
    title: input.args.title,
    summary: validation.summary,
  };
  if (input.onPublishStarted) {
    await input.onPublishStarted(uncertainPayload);
  }

  const publisher = input.publishDraftPullRequest ?? publishLowTrustDraftPullRequest;
  const published = await publisher({
    repoUrl: selectedWorkspace.parsed.httpsUrl,
    hostname: selectedWorkspace.parsed.hostname,
    owner: selectedWorkspace.parsed.owner,
    repo: selectedWorkspace.parsed.repo,
    baseBranch,
    baseSha: extracted.baseSha,
    branchName,
    title: input.args.title,
    body: fullBody,
    patch: extracted.patch,
    token: credential.token,
    authorName: agent.name || "Paperclip Low-Trust Agent",
    authorEmail: "paperclip-low-trust[bot]@users.noreply.github.com",
    authorizeBeforeRemoteWrite: input.authorizeBeforePublish,
  });

  const publishedPayload: PublishedProposalReceiptPayload = {
    published,
    repoFullName: selectedWorkspace.parsed.fullName,
    targetProjectId,
    title: input.args.title,
    summary: published.summary ?? validation.summary,
    hostname: selectedWorkspace.parsed.hostname,
    owner: selectedWorkspace.parsed.owner,
    repo: selectedWorkspace.parsed.repo,
    repoUrl: selectedWorkspace.parsed.httpsUrl,
  };
  if (input.onPublished) {
    await input.onPublished(publishedPayload);
  }

  return finalizePublishedLowTrustPullRequest(db, {
    companyId: input.companyId,
    issueId: input.issueId,
    runId: input.runId,
    agentId: input.agentId,
    payload: publishedPayload,
  });
}
