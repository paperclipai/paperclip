import type { RequestHandler } from "express";
import { eq, sql } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { isUuidLike, normalizeIssueIdentifier } from "@paperclipai/shared";
import { forbidden } from "../errors.js";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const ISSUE_PATH = /^\/issues\/([^/]+)(?:\/(.*))?$/i;
const RUN_CONTROL_PATH = /^\/heartbeat-runs\/([^/]+)\/(?:cancel|runtime-requests\/.+)\/?$/i;
const OPEN_TO_OTHERS = /^(?:read|inbox-archive|feedback-votes|admin\/force-release|recovery-actions\/.+)\/?$/i;

function decodedRef(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function projectChatConversationGuard(db: Db): RequestHandler {
  return async (req, _res, next) => {
    try {
      if (READ_METHODS.has(req.method) || req.actor?.type !== "board") return next();
      const run = RUN_CONTROL_PATH.exec(req.path);
      const match = run ?? ISSUE_PATH.exec(req.path);
      if (!match || (!run && OPEN_TO_OTHERS.test(match[2] ?? ""))) return next();
      let ref = decodedRef(match[1]!);
      if (run && isUuidLike(ref)) {
        const [row] = await db.select({ issueId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'issueId'` })
          .from(heartbeatRuns).where(eq(heartbeatRuns.id, ref));
        ref = row?.issueId ?? "";
      }
      const identifier = run ? null : normalizeIssueIdentifier(ref);
      if (!identifier && !isUuidLike(ref)) return next();
      const [issue] = await db.select({
        projectId: issues.conversationProjectId, userId: issues.conversationUserId,
      }).from(issues).where(identifier ? eq(issues.identifier, identifier) : eq(issues.id, ref)).limit(1);
      if (issue?.projectId && issue.userId !== req.actor.userId) {
        throw forbidden("Only the person in this conversation can write to it or change it");
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
