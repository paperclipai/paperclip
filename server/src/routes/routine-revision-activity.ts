import type { Request } from "express";
import { and, eq } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { logActivity } from "../services/index.js";
import { getActorInfo } from "./authz.js";

const RUN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resolveRoutineSourceIssueId(
  db: Db,
  req: Request,
  companyId: string,
): Promise<string | null> {
  const actor = getActorInfo(req);
  if (!actor.runId || !RUN_UUID_RE.test(actor.runId)) return null;
  if (typeof (db as { select?: unknown })?.select !== "function") return null;
  const [existingRun] = await db
    .select({
      issueId: heartbeatRuns.issueId,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.id, actor.runId),
        eq(heartbeatRuns.companyId, companyId),
        ...(actor.agentId ? [eq(heartbeatRuns.agentId, actor.agentId)] : []),
      ),
    )
    .limit(1);
  if (!existingRun) return null;
  const snapshotIssueId =
    existingRun.contextSnapshot &&
    typeof existingRun.contextSnapshot === "object" &&
    typeof (existingRun.contextSnapshot as Record<string, unknown>).issueId === "string"
      ? ((existingRun.contextSnapshot as Record<string, unknown>).issueId as string)
      : null;
  const candidate = existingRun.nativeIssueId ?? existingRun.issueId ?? snapshotIssueId;
  return candidate && RUN_UUID_RE.test(candidate) ? candidate : null;
}

export async function logRoutineRevisionCreated(
  db: Db,
  req: Request,
  input: {
    companyId: string;
    routineId: string;
    routineTitle?: string | null;
    revisionId: string | null;
    revisionNumber: number;
    previousRevisionId?: string | null;
    previousRevisionNumber?: number | null;
    changeSummary?: string | null;
    triggerCount?: number | null;
  },
) {
  if (!input.revisionId) return;
  const actor = getActorInfo(req);
  const sourceIssueId = await resolveRoutineSourceIssueId(db, req, input.companyId);
  await logActivity(db, {
    companyId: input.companyId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    agentId: actor.agentId,
    runId: actor.runId,
    agentApiKeyId: actor.agentApiKeyId,
    ...(sourceIssueId ? { issueId: sourceIssueId } : {}),
    action: "routine.revision_created",
    entityType: "routine",
    entityId: input.routineId,
    details: {
      revisionId: input.revisionId,
      revisionNumber: input.revisionNumber,
      previousRevisionId: input.previousRevisionId ?? null,
      previousRevisionNumber: input.previousRevisionNumber ?? null,
      routineTitle: input.routineTitle ?? null,
      sourceIssueId,
      changeSummary: input.changeSummary ?? null,
      triggerCount: input.triggerCount ?? null,
    },
  });
}
