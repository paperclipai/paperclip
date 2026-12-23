import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { documents, heartbeatRuns } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import {
  buildLowTrustSourceTrust,
  resolveActorSourceTrustForIssue,
  type SourceTrustIssueContext,
} from "./source-trust.js";

type DocumentSourceTrust = typeof documents.$inferInsert.sourceTrust;

export async function resolveDocumentCreatedByRunId(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  runId: string | null | undefined,
): Promise<string | null> {
  const normalized = typeof runId === "string" ? runId.trim() : "";
  if (!normalized || !isUuidLike(normalized)) return null;
  const existing = await dbOrTx
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, normalized), eq(heartbeatRuns.companyId, companyId)))
    .then((rows) => rows[0] ?? null);
  return existing?.id ?? null;
}

export async function resolveDocumentWriteSourceTrust(input: {
  db: Db;
  issue: SourceTrustIssueContext;
  createdByAgentId?: string | null;
  createdByRunId?: string | null;
  explicitSourceTrust?: DocumentSourceTrust;
}): Promise<{ createdByRunId: string | null; sourceTrust: DocumentSourceTrust }> {
  const createdByRunId = await resolveDocumentCreatedByRunId(
    input.db,
    input.issue.companyId,
    input.createdByRunId,
  );
  if (input.explicitSourceTrust !== undefined) {
    return { createdByRunId, sourceTrust: input.explicitSourceTrust };
  }
  if (!input.createdByAgentId) {
    return { createdByRunId, sourceTrust: null };
  }
  const sourceTrust = await resolveActorSourceTrustForIssue({
    db: input.db,
    issue: input.issue,
    actor: {
      actorType: "agent",
      actorId: input.createdByAgentId,
      agentId: input.createdByAgentId,
      runId: createdByRunId,
    },
  });
  return { createdByRunId, sourceTrust };
}

export async function resolveDocumentRestoreSourceTrust(input: {
  db: Db;
  issue: SourceTrustIssueContext;
  restoringAgentId?: string | null;
  restoringUserId?: string | null;
  restoringRunId?: string | null;
  originalRevisionAgentId?: string | null;
  originalRevisionRunId?: string | null;
}): Promise<{
  sourceTrust: DocumentSourceTrust;
  revisionCreatedByAgentId: string | null;
  revisionCreatedByUserId: string | null;
  revisionCreatedByRunId: string | null;
}> {
  const createdByRunId = await resolveDocumentCreatedByRunId(
    input.db,
    input.issue.companyId,
    input.restoringRunId,
  );
  const actorSourceTrust = input.restoringAgentId
    ? await resolveActorSourceTrustForIssue({
        db: input.db,
        issue: input.issue,
        actor: {
          actorType: "agent",
          actorId: input.restoringAgentId,
          agentId: input.restoringAgentId,
          runId: createdByRunId,
        },
      })
    : null;

  const normalizedOriginalRunId = input.originalRevisionAgentId
    ? await resolveDocumentCreatedByRunId(input.db, input.issue.companyId, input.originalRevisionRunId)
    : null;
  let restoredRevisionSourceTrust: DocumentSourceTrust = null;
  if (!actorSourceTrust && input.originalRevisionAgentId) {
    try {
      restoredRevisionSourceTrust = await resolveActorSourceTrustForIssue({
        db: input.db,
        issue: input.issue,
        actor: {
          actorType: "agent",
          actorId: input.originalRevisionAgentId,
          agentId: input.originalRevisionAgentId,
          runId: input.originalRevisionRunId ?? null,
        },
      });
    } catch (error) {
      // If the original revision author's policy changed and now conflicts (403),
      // do not block the restore — fail closed by treating the restored content as quarantined.
      if (error instanceof HttpError && error.status === 403) {
        restoredRevisionSourceTrust = buildLowTrustSourceTrust({
          issueId: input.issue.id,
          runId: normalizedOriginalRunId,
          agentId: input.originalRevisionAgentId,
        });
      } else {
        throw error;
      }
    }
  }

  const preserveQuarantinedProvenance = Boolean(!actorSourceTrust && restoredRevisionSourceTrust);
  return {
    sourceTrust: actorSourceTrust ?? restoredRevisionSourceTrust ?? null,
    revisionCreatedByAgentId: preserveQuarantinedProvenance
      ? (input.originalRevisionAgentId ?? null)
      : (input.restoringAgentId ?? null),
    revisionCreatedByUserId: preserveQuarantinedProvenance
      ? null
      : (input.restoringUserId ?? null),
    revisionCreatedByRunId: preserveQuarantinedProvenance
      ? normalizedOriginalRunId
      : createdByRunId,
  };
}
