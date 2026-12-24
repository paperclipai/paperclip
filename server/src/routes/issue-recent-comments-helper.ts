import type { Db } from "@paperclipai/db";
import { type Request } from "express";
import { applyAntigravitySwarmMarkers, loadAntigravitySwarmCommentMarkers } from "../services/antigravity-swarm.js";
import { getActorInfo } from "./authz.js";
import { isLowTrustQuarantined, sanitizeQuarantinedCommentForHigherTrust } from "../services/source-trust.js";
import type { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  db: Db;
  runRedactions: ReturnType<typeof createRunSecretRedactionRegistry>;
  shouldRedactLowTrustForHeartbeatContext: (...args: any[]) => Promise<any>;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function createIssueRecentCommentsHelper(ctx: Ctx) {
  const { db, runRedactions, shouldRedactLowTrustForHeartbeatContext, svc } = ctx;
  /** `GET /issues/:id/recent-comments`, shared with the chat bootstrap. */
  async function readRecentComments(
    issue: {
      id: string;
      companyId: string;
      projectId?: string | null;
      executionPolicy?: unknown;
      description?: string | null;
      conversationAgentId?: string | null;
    },
    req?: Request,
  ) {
    const window = await svc.listRecentCommentWindow(issue);
    const hasSwarmCandidate = window.comments.some((comment: any) => Boolean(comment.authorUserId && !comment.authorAgentId));
    const hasQuarantinedComment =
      req?.actor.type === "agent" && window.comments.some((comment: any) => isLowTrustQuarantined(comment.sourceTrust));
    // Keep secret redaction lookup after the comment window read so a secret
    // registered before a newly written comment is always seen and masked.
    const [swarmMarkers, redactForIssue, redactLowTrust] = await Promise.all([
      hasSwarmCandidate
        ? loadAntigravitySwarmCommentMarkers(db, issue.companyId, issue.id)
        : Promise.resolve(new Set<string>() as ReadonlySet<string>),
      runRedactions.prepareRedactorForIssues(
        issue.companyId,
        window.comments.length > 0 ? [issue.id] : [],
      ),
      hasQuarantinedComment && req
        ? shouldRedactLowTrustForHeartbeatContext(issue, getActorInfo(req))
        : Promise.resolve(false),
    ]);
    const visibleComments = redactLowTrust
      ? window.comments.map(sanitizeQuarantinedCommentForHigherTrust)
      : window.comments;
    const comments = applyAntigravitySwarmMarkers(visibleComments, swarmMarkers);
    const payload = window.conversation
      ? {
          comments,
          latestCommentId: window.latestCommentId,
          oldestCommentId: window.oldestCommentId,
          hasMore: window.hasMore,
        }
      : {
          comments,
          latestCommentId: window.latestCommentId,
          hasMore: window.hasMore,
        };
    return redactForIssue(issue.id, payload);
  }
  return { readRecentComments };
}
