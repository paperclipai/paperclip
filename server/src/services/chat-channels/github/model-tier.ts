import { and, eq } from "drizzle-orm";
import {
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatEndpoints,
  chatGitHubConfigurations,
  chatMessageLinks,
  heartbeatRuns,
  type Db,
} from "@paperclipai/db";
import type { ModelTierSelection } from "@paperclipai/shared";
import { githubBotRepositoryClient, type GitHubBotRepositoryRequest } from "../../chat-github-client.js";
import { effectiveGitHubReviewPolicy } from "../../chat-github-review-policy.js";
import { chatRunSourceMessageId } from "../run-origin.js";
import { scoreModelTier, type ScoredPullRequestFile } from "./model-tier-scoring.js";

type Run = typeof heartbeatRuns.$inferSelect;

type GitHubFile = {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
};

const PULL_REQUEST_THREAD = /^github:([^:]+):([1-9][0-9]*)(?::rc:[1-9][0-9]*)?$/;
const FILES_PER_PAGE = 100;
const MAX_FILE_PAGES = 30;

function toScoredFile(file: GitHubFile): ScoredPullRequestFile {
  return {
    filename: file.filename,
    previousFilename: file.previous_filename ?? null,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch ?? null,
  };
}

async function pullRequestFiles(request: GitHubBotRepositoryRequest, prefix: string, number: number, changedFiles: number) {
  const files: GitHubFile[] = [];
  for (let page = 1; page <= MAX_FILE_PAGES; page++) {
    const rows = await request<GitHubFile[]>(`${prefix}/pulls/${number}/files?per_page=${FILES_PER_PAGE}&page=${page}`);
    files.push(...rows);
    if (rows.length < FILES_PER_PAGE) break;
  }
  return { files, truncated: files.length < changedFiles };
}

async function runGitHubSource(db: Db, run: Run, issueId: string) {
  const commentId = await chatRunSourceMessageId(db, run, { allowLegacyWakeComment: true, provider: "github" });
  if (typeof commentId !== "string") return null;
  const [source] = await db
    .select({
      conversation: chatConversations,
      delivery: chatDeliveries,
      endpoint: chatEndpoints,
      resource: chatEndpointResources,
      config: chatGitHubConfigurations,
    })
    .from(chatMessageLinks)
    .innerJoin(chatDeliveries, eq(chatDeliveries.id, chatMessageLinks.deliveryId))
    .innerJoin(chatConversations, eq(chatConversations.id, chatMessageLinks.conversationId))
    .innerJoin(chatEndpoints, eq(chatEndpoints.id, chatConversations.endpointId))
    .innerJoin(chatEndpointResources, eq(chatEndpointResources.id, chatConversations.resourceId))
    .innerJoin(chatGitHubConfigurations, eq(chatGitHubConfigurations.endpointId, chatEndpoints.id))
    .where(and(
      eq(chatMessageLinks.companyId, run.companyId),
      eq(chatMessageLinks.commentId, commentId),
      eq(chatConversations.issueId, issueId),
      eq(chatEndpoints.assignedAgentId, run.agentId),
      eq(chatEndpoints.provider, "github"),
    ));
  return source ?? null;
}

function unavailableSelection(now: Date, detail: string): ModelTierSelection {
  return {
    tier: "high",
    source: "scoring_unavailable",
    reasons: [{ signal: "unverified", category: "scoring_failed", detail, files: [] }],
    scoredHeadSha: null,
    scoredBaseSha: null,
    escalations: 0,
    decidedAt: now.toISOString(),
  };
}

/**
 * Scores the starting model tier of a run that reviews a GitHub pull request, or returns null for any other run.
 * Every review, a follow-up push included, is scored on the whole pull request: its assessment covers the whole change.
 * When GitHub cannot be read the review starts on high: an unread change is never assumed to be safe.
 */
export async function resolveGitHubRunModelTier(db: Db, input: {
  run: Run;
  issueId: string;
  now: Date;
  fetchImpl?: typeof fetch;
}): Promise<ModelTierSelection | null> {
  const source = await runGitHubSource(db, input.run, input.issueId);
  if (!source) return null;
  const thread = PULL_REQUEST_THREAD.exec(source.conversation.externalThreadId);
  const repositoryId = String(source.resource.metadata?.providerRepositoryId ?? "");
  const repository = source.resource.providerResourceId;
  if (!thread || thread[1]!.toLowerCase() !== repository.toLowerCase() || !/^[1-9][0-9]*$/.test(repositoryId)) return null;
  const pullNumber = Number(thread[2]);
  const policy = effectiveGitHubReviewPolicy(source.config.configuration, repositoryId);

  try {
    const request = await githubBotRepositoryClient(db, source.endpoint.companyId, source.endpoint.id, repositoryId, input.fetchImpl);
    const prefix = `/repos/${repository.split("/").map(encodeURIComponent).join("/")}`;
    // A follow-up push gets a new assessment of the whole pull request, so it is scored on the whole pull request too.
    const pull = await request<{ head: { sha: string }; changed_files: number }>(`${prefix}/pulls/${pullNumber}`);
    const headSha = pull.head.sha;
    const scored = await pullRequestFiles(request, prefix, pullNumber, pull.changed_files);
    const score = scoreModelTier({
      files: scored.files.map(toScoredFile),
      rules: policy.modelTierRules,
      ignoredPaths: policy.ignoredPaths,
      truncated: scored.truncated,
    });
    return {
      tier: score.tier,
      source: "rules",
      reasons: score.reasons.slice(0, 40),
      scoredHeadSha: headSha,
      scoredBaseSha: null,
      escalations: 0,
      decidedAt: input.now.toISOString(),
    };
  } catch (error) {
    const status = typeof (error as { status?: unknown })?.status === "number" ? ` (HTTP ${(error as { status: number }).status})` : "";
    return unavailableSelection(input.now, `The pull request changes could not be read from GitHub${status}`);
  }
}
