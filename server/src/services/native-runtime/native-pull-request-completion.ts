import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { agents, heartbeatRuns, issues, issueWorkProducts, nativeRunFinalizations, nativeRunResults, projects, type Db } from "@paperclipai/db";
import { isConversation } from "../agent-conversations.js";
import { createPullRequestMergeStateResolver, extractGitHubPullRequestReferences } from "../github-pull-request-merge.js";
import { GIT_CREDENTIAL_TOKEN_ENV_KEY, resolveGitHubApiCredential, type GitHubApiCredential } from "../git-credentials.js";
import { resolveGitHubCompletionCredentials } from "../github-operation-credentials.js";
import { resolveCoreTrustPreset } from "../trust-preset-resolver.js";
import { parseWorkProductReference } from "../work-product-references.js";
import { getNativeReviewAssignment, readNativeReviewAssignmentContext } from "./native-review-participant.js";
import { LOW_TRUST_PR_BRANCH_PREFIX } from "./propose-pull-request-safety.js";

export class NativePullRequestCompletionError extends Error {}

const MAX_VERIFIABLE_PULL_REQUESTS = 100;
const VERIFY_PULL_REQUEST_CONCURRENCY = 10;

type Binding = { companyId: string; issueId: string; runId: string; lockSources?: boolean };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function extractVerifiedLowTrustProposalReceipts(resultJson: unknown): {
  workProductIds: Set<string>;
  prKeysByWorkProductId: Map<string, string>;
} {
  const workProductIds = new Set<string>();
  const prKeysByWorkProductId = new Map<string, string>();
  const receipts = record(record(resultJson).proposePullRequestReceipts);
  for (const rawReceipt of Object.values(receipts)) {
    const receipt = record(rawReceipt);
    if (receipt.state !== "completed") continue;
    const res = record(receipt.result);
    if (res.outcome !== "proposed") continue;
    const workProductId = typeof res.workProductId === "string" ? res.workProductId.trim().toLowerCase() : "";
    const pr = record(res.pullRequest);
    if (!workProductId || pr.draft !== true) continue;
    if (typeof pr.headRef !== "string" || !pr.headRef.startsWith(LOW_TRUST_PR_BRANCH_PREFIX)) continue;
    const refs = extractGitHubPullRequestReferences([
      pr.url,
      typeof pr.repo === "string" && typeof pr.number === "number" ? `${pr.repo}#${pr.number}` : null,
    ]);
    if (refs.length !== 1) continue;
    workProductIds.add(workProductId);
    prKeysByWorkProductId.set(workProductId, nativePullRequestCompletionKey(refs[0]!));
  }
  return { workProductIds, prKeysByWorkProductId };
}

function isLowTrustProposedDraftPullRequestProduct(
  product: {
    id: string;
    url: string | null;
    status: string;
    metadata: unknown;
  },
  verifiedReceipts: ReturnType<typeof extractVerifiedLowTrustProposalReceipts>,
): boolean {
  if (product.status !== "draft") return false;
  const normalizedId = product.id.trim().toLowerCase();
  const expectedPrKey = verifiedReceipts.prKeysByWorkProductId.get(normalizedId);
  if (!expectedPrKey) return false;
  const metadata = record(product.metadata);
  const repo = metadata.repo ?? metadata.repository;
  const identities = extractGitHubPullRequestReferences([
    product.url,
    metadata.url,
    typeof repo === "string" && typeof metadata.number === "number" ? `${repo}#${metadata.number}` : null,
  ]);
  if (identities.length !== 1) return false;
  return (
    nativePullRequestCompletionKey(identities[0]!) === expectedPrKey &&
    metadata.proposedByLowTrust === true &&
    metadata.draft === true &&
    typeof metadata.headRef === "string" &&
    metadata.headRef.startsWith(LOW_TRUST_PR_BRANCH_PREFIX)
  );
}

export async function nativePullRequestCompletionReferences(db: Db, binding: Binding, result: unknown) {
  const conversation = sql`${issues.conversationAgentId} is not null and nullif(${issues.conversationUserId}, '') is not null`;
  const sourceQuery = db.select({
    issue: issues,
    context: sql`case when ${conversation} then null else ${heartbeatRuns.contextSnapshot} end`.mapWith(heartbeatRuns.contextSnapshot),
    resultJson: sql`case when ${conversation} then null else ${heartbeatRuns.resultJson} end`.mapWith(heartbeatRuns.resultJson),
    agentId: heartbeatRuns.agentId,
  }).from(issues)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId),
      eq(heartbeatRuns.nativeIssueId, binding.issueId)))
    .where(and(eq(issues.id, binding.issueId), eq(issues.companyId, binding.companyId))).limit(1);
  const [source] = await (binding.lockSources ? sourceQuery.for("share", { noWait: true }) : sourceQuery);
  if (!source) throw new NativePullRequestCompletionError("Pull request completion source is unavailable.");
  if (["done", "cancelled"].includes(source.issue.status)) return [];
  if (isConversation(source.issue)) return [];
  if (readNativeReviewAssignmentContext(source.context) && await getNativeReviewAssignment(db, {
    ...binding, agentId: source.agentId, contextSnapshot: source.context, allowResolvedByRunId: binding.runId,
  })) return [];
  const query = db.select({
    id: issueWorkProducts.id,
    url: issueWorkProducts.url,
    status: issueWorkProducts.status,
    metadata: issueWorkProducts.metadata,
    createdByRunId: issueWorkProducts.createdByRunId,
  }).from(issueWorkProducts)
    .where(and(eq(issueWorkProducts.companyId, binding.companyId), eq(issueWorkProducts.issueId, binding.issueId),
      eq(issueWorkProducts.type, "pull_request"), ne(issueWorkProducts.status, "archived"))).limit(MAX_VERIFIABLE_PULL_REQUESTS + 1);
  const products = await (binding.lockSources ? query.for("share", { noWait: true }) : query);
  if (products.length > MAX_VERIFIABLE_PULL_REQUESTS) throw new NativePullRequestCompletionError("Too many pull request deliverables to verify. Keep the task active and verify a bounded delivery scope.");

  const verifiedReceipts = extractVerifiedLowTrustProposalReceipts(source.resultJson);
  const originatingRunIds = Array.from(
    new Set(
      products
        .filter(
          p =>
            p.status === "draft" &&
            typeof p.createdByRunId === "string" &&
            p.createdByRunId !== binding.runId &&
            record(p.metadata).proposedByLowTrust === true,
        )
        .map(p => p.createdByRunId!),
    ),
  );
  if (originatingRunIds.length > 0) {
    const originatingRunsQuery = db.select({
      resultJson: heartbeatRuns.resultJson,
    }).from(heartbeatRuns)
      .where(and(
        inArray(heartbeatRuns.id, originatingRunIds),
        eq(heartbeatRuns.companyId, binding.companyId),
        eq(heartbeatRuns.nativeIssueId, binding.issueId),
      ));
    const originatingRuns = await (binding.lockSources
      ? originatingRunsQuery.for("share", { noWait: true })
      : originatingRunsQuery);
    for (const originatingRun of originatingRuns) {
      const priorReceipts = extractVerifiedLowTrustProposalReceipts(originatingRun.resultJson);
      for (const wpId of priorReceipts.workProductIds) {
        verifiedReceipts.workProductIds.add(wpId);
      }
      for (const [wpId, prKey] of priorReceipts.prKeysByWorkProductId) {
        if (!verifiedReceipts.prKeysByWorkProductId.has(wpId)) {
          verifiedReceipts.prKeysByWorkProductId.set(wpId, prKey);
        }
      }
    }
  }
  let isLowTrustRun = false;
  if (verifiedReceipts.workProductIds.size > 0 && products.some(p => isLowTrustProposedDraftPullRequestProduct(p, verifiedReceipts))) {
    const [agent] = await db.select({ companyId: agents.companyId, permissions: agents.permissions })
      .from(agents)
      .where(and(eq(agents.id, source.agentId), eq(agents.companyId, binding.companyId)))
      .limit(1);
    const [project] = source.issue.projectId
      ? await db.select({ companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy })
          .from(projects)
          .where(and(eq(projects.id, source.issue.projectId), eq(projects.companyId, binding.companyId)))
          .limit(1)
      : [];
    const trust = resolveCoreTrustPreset({
      companyId: binding.companyId,
      agent,
      project,
      issue: source.issue,
      run: {
        companyId: binding.companyId,
        executionPolicy: record(source.context).executionPolicy,
      },
    });
    isLowTrustRun = trust.kind === "low_trust_review";
  }

  const lowTrustProposedPrKeys = new Set<string>();
  const sourcesById = new Map(products.map(product => {
    const metadata = record(product.metadata);
    const repo = metadata.repo ?? metadata.repository;
    const values = [product.url, metadata.url, typeof repo === "string" && typeof metadata.number === "number"
      ? `${repo}#${metadata.number}` : null];
    const isLowTrustProposal = isLowTrustRun && isLowTrustProposedDraftPullRequestProduct(product, verifiedReceipts);
    if (isLowTrustProposal) {
      const identities = extractGitHubPullRequestReferences(values);
      if (identities.length === 1) {
        lowTrustProposedPrKeys.add(nativePullRequestCompletionKey(identities[0]!));
      }
    }
    return [product.id, { values, isLowTrustProposal }] as const;
  }));
  const artifacts = record(result).artifacts;
  const references = extractGitHubPullRequestReferences([
    ...(Array.isArray(artifacts) ? artifacts.flatMap(value => {
      const artifact = record(value);
      const ref = typeof value === "string" ? value : artifact.ref;
      if (artifact.kind === "pull_request") {
        const productId = typeof ref === "string" ? parseWorkProductReference(ref.trim()) : undefined;
        if (productId !== undefined) {
          const entry = sourcesById.get(productId.trim().toLowerCase());
          if (!entry) throw new NativePullRequestCompletionError(
            "A declared PR artifact work product is unavailable. Cite a registered PR on this task or its canonical GitHub URL.",
          );
          const identities = extractGitHubPullRequestReferences(entry.values);
          if (identities.length > 1) throw new NativePullRequestCompletionError(
            "A declared PR artifact work product has conflicting GitHub identities. Correct the registered URL and metadata so they identify the same PR.",
          );
          if (identities.length === 1) return [];
        } else if (extractGitHubPullRequestReferences([ref]).length === 1) {
          return [ref];
        }
        throw new NativePullRequestCompletionError("A declared PR artifact has no verifiable GitHub identity. Cite its canonical GitHub URL or a registered PR on this task with a single GitHub identity.");
      }
      if (artifact.kind === "review_comment" ||
          (typeof ref === "string" && /\/pull\/[1-9][0-9]*(?:[/?][^#\s]*)?#[^\s]+/u.test(ref))) return [];
      return [ref];
    }) : []),
    ...Array.from(sourcesById.values()).flatMap(({ values, isLowTrustProposal }) => {
      if (extractGitHubPullRequestReferences(values).length === 0) throw new NativePullRequestCompletionError(
        "A task pull request deliverable has no verifiable GitHub identity. Register its canonical PR URL before completing the task.",
      );
      return isLowTrustProposal ? [] : values;
    }),
  ]).filter(reference => !lowTrustProposedPrKeys.has(nativePullRequestCompletionKey(reference)));
  if (references.length > MAX_VERIFIABLE_PULL_REQUESTS) throw new NativePullRequestCompletionError("Too many pull request deliverables to verify. Keep the task active and verify a bounded delivery scope.");
  return references;
}

export function nativePullRequestCompletionKey(reference: { owner: string; repo: string; number: number }) {
  return `${reference.owner.toLowerCase()}/${reference.repo.toLowerCase()}#${reference.number}`;
}

async function resolveCompletionCredential(db: Db, binding: Binding): Promise<GitHubApiCredential | null> {
  const credential = await resolveGitHubCompletionCredentials(db, binding);
  if (credential.status !== "absent") {
    const token = credential.env[GIT_CREDENTIAL_TOKEN_ENV_KEY]?.trim();
    if (credential.status !== "available" || !token) {
      throw new NativePullRequestCompletionError("The run's GitHub connection is unavailable.");
    }
    return { token, source: "managed_connection", secretName: null };
  }
  return resolveGitHubApiCredential(db, binding.companyId);
}

export async function verifyNativePullRequestCompletion(db: Db, binding: Binding, result?: unknown): Promise<ReadonlySet<string>> {
  if (result === undefined) {
    const [saved] = await db.select({ envelope: nativeRunResults.resultJson }).from(nativeRunFinalizations)
      .innerJoin(nativeRunResults, and(eq(nativeRunResults.id, nativeRunFinalizations.resultId),
        eq(nativeRunResults.companyId, binding.companyId), eq(nativeRunResults.issueId, binding.issueId),
        eq(nativeRunResults.runId, binding.runId), eq(nativeRunResults.schemaStatus, "accepted")))
      .where(and(eq(nativeRunFinalizations.companyId, binding.companyId), eq(nativeRunFinalizations.issueId, binding.issueId),
        eq(nativeRunFinalizations.runId, binding.runId))).limit(1);
    if (!saved) throw new NativePullRequestCompletionError("Pull request completion result is unavailable.");
    result = record(saved.envelope).result;
  }
  const references = await nativePullRequestCompletionReferences(db, binding, result);
  if (references.length === 0) return new Set();
  let credential: Promise<GitHubApiCredential | null> | undefined;
  const resolve = createPullRequestMergeStateResolver(db, {
    credentialProvider: () => credential ??= resolveCompletionCredential(db, binding),
  });
  const states: string[] = [];
  for (let offset = 0; offset < references.length; offset += VERIFY_PULL_REQUEST_CONCURRENCY) {
    const batch = references.slice(offset, offset + VERIFY_PULL_REQUEST_CONCURRENCY);
    const signal = AbortSignal.timeout(10_000);
    const batchStates = await Promise.all(batch.map(async reference => {
      try { return await resolve(binding.companyId, reference, signal); } catch { return "unknown"; }
    }));
    states.push(...batchStates);
  }
  const pending = references.filter((_, index) => states[index] !== "merged");
  if (pending.length) throw new NativePullRequestCompletionError(
    `Task pull request deliverables have not been verified as merged: ${pending.map(nativePullRequestCompletionKey).join(", ")}. ` +
    "Keep the task active through CI, review, and merge. Fix actionable failures within your authority. Use the existing task monitor for an external wait, or report a concrete blocker. An open, draft, closed-unmerged, or unavailable PR cannot complete the task. Do not request a generic completion approval.",
  );
  return new Set(references.map(nativePullRequestCompletionKey));
}
