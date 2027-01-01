import { assertAgentInteraction } from "./agent-interaction-policy.js";
import { notifyIssueRecovery, notifyIssueGraphRecovery } from "./issue-recovery-notifications.js";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { documentRevisions, documents, heartbeatRuns, issueDocuments, issues, teams } from "@paperclipai/db";
import type { AuthorizationActor } from "./authorization.js";
import { getActorTeamIds } from "./authorization-read-scope.js";
import { ISSUE_DOCUMENT_BATCH_MAX_IDS, isSystemIssueDocumentKey, isUuidLike, issueDocumentKeySchema } from "@paperclipai/shared";
import { conflict, notFound, payloadTooLarge, unprocessable } from "../errors.js";
import { isUniqueViolation } from "../db-errors.js";
import { insertRowsInChunks } from "./batch-insert.js";
import type { ImportIssueDocumentRow } from "./import-write-types.js";
import { emitPlanCreatedAfterCommit } from "./product-telemetry.js";
import type { DocumentLiveStamp, DocumentLiveTypedStamp } from "@paperclipai/shared/document-live";
import { documentLiveRooms } from "./document-live-rooms.js";
import { mergeIntoOpenDocument } from "./document-merge.js";
import { reconstructDocumentRevisionBodiesInTx } from "./document-revision-delta.js";

// Stay below download_artifact's 10 MiB limit, including JSON escaping and metadata.
export const ISSUE_DOCUMENT_BATCH_MAX_BYTES = 8 * 1024 * 1024;

async function resolveVerifiedRunId(
  tx: Pick<Db, "select">,
  companyId: string,
  runId: string | null | undefined,
): Promise<string | null> {
  if (!runId || !isUuidLike(runId)) return null;
  const [row] = await tx
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId)))
    .limit(1);
  return row ? row.id : null;
}

/**
 * Locks a document row and returns its current revision head.
 *
 * Writers read the document before the agent-interaction gate, so that
 * snapshot can be stale by the time they insert a revision. Re-reading the
 * head under `FOR UPDATE` serializes writers on the document: a second writer
 * sees the first writer's committed revision instead of reusing its number.
 */
async function lockDocumentRevisionHead(tx: Pick<Db, "select">, documentId: string) {
  return tx
    .select({
      title: documents.title,
      latestBody: documents.latestBody,
      latestRevisionId: documents.latestRevisionId,
      latestRevisionNumber: documents.latestRevisionNumber,
      lockedAt: documents.lockedAt,
      lockedByAgentId: documents.lockedByAgentId,
      lockedByUserId: documents.lockedByUserId,
    })
    .from(documents)
    .where(eq(documents.id, documentId))
    .for("update")
    .then((rows) => rows[0] ?? null);
}

function normalizeDocumentKey(key: string) {
  const normalized = key.trim().toLowerCase();
  const parsed = issueDocumentKeySchema.safeParse(normalized);
  if (!parsed.success) {
    throw unprocessable("Invalid document key", parsed.error.issues);
  }
  return parsed.data;
}

function nextAvailableDocumentKey(sourceKey: string, existingKeys: string[]) {
  const usedKeys = new Set(existingKeys);
  for (let index = 2; index < 1000; index += 1) {
    const suffix = `-${index}`;
    const baseMaxLength = 64 - suffix.length;
    const base = sourceKey.slice(0, baseMaxLength).replace(/[-_]+$/g, "") || "document";
    const candidate = `${base}${suffix}`;
    if (!usedKeys.has(candidate) && issueDocumentKeySchema.safeParse(candidate).success) {
      return candidate;
    }
  }
  throw conflict("Unable to choose a new document key for locked document", { key: sourceKey });
}

export function extractLegacyPlanBody(description: string | null | undefined) {
  if (!description) return null;
  const match = /<plan>\s*([\s\S]*?)\s*<\/plan>/i.exec(description);
  if (!match) return null;
  const body = match[1]?.trim();
  return body ? body : null;
}

export function mapIssueDocumentRow(
  row: {
    id: string;
    companyId: string;
    issueId: string;
    key: string;
    title: string | null;
    format: string;
    latestBody: string;
    latestRevisionId: string | null;
    latestRevisionNumber: number;
    createdByAgentId: string | null;
    createdByUserId: string | null;
    updatedByAgentId: string | null;
    updatedByUserId: string | null;
    lockedAt: Date | null;
    lockedByAgentId: string | null;
    lockedByUserId: string | null;
    sourceTrust: typeof documents.$inferSelect.sourceTrust;
    createdAt: Date;
    updatedAt: Date;
  },
  includeBody: boolean,
) {
  return {
    id: row.id,
    companyId: row.companyId,
    issueId: row.issueId,
    key: row.key,
    title: row.title,
    format: row.format,
    ...(includeBody ? { body: row.latestBody } : {}),
    latestRevisionId: row.latestRevisionId ?? null,
    latestRevisionNumber: row.latestRevisionNumber,
    createdByAgentId: row.createdByAgentId,
    createdByUserId: row.createdByUserId,
    updatedByAgentId: row.updatedByAgentId,
    updatedByUserId: row.updatedByUserId,
    lockedAt: row.lockedAt,
    lockedByAgentId: row.lockedByAgentId,
    lockedByUserId: row.lockedByUserId,
    sourceTrust: row.sourceTrust ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export const issueDocumentSelect = {
  id: documents.id,
  companyId: documents.companyId,
  issueId: issueDocuments.issueId,
  key: issueDocuments.key,
  title: documents.title,
  format: documents.format,
  latestBody: documents.latestBody,
  latestRevisionId: documents.latestRevisionId,
  latestRevisionNumber: documents.latestRevisionNumber,
  createdByAgentId: documents.createdByAgentId,
  createdByUserId: documents.createdByUserId,
  updatedByAgentId: documents.updatedByAgentId,
  updatedByUserId: documents.updatedByUserId,
  lockedAt: documents.lockedAt,
  lockedByAgentId: documents.lockedByAgentId,
  lockedByUserId: documents.lockedByUserId,
  sourceTrust: documents.sourceTrust,
  createdAt: documents.createdAt,
  updatedAt: documents.updatedAt,
};

export function documentService(db: Db) {
  const filterSystemDocuments = <T extends { key: string }>(rows: T[], includeSystem: boolean) =>
    includeSystem ? rows : rows.filter((row) => !isSystemIssueDocumentKey(row.key));

  return {
    getIssueDocumentPayload: async (
      issue: { id: string; companyId?: string; description: string | null },
      options: { includeSystem?: boolean } = {},
    ) => {
      const rows = await db
        .select({
          ...issueDocumentSelect,
          latestBody: sql<string>`case when ${issueDocuments.key} = 'plan' then ${documents.latestBody} else '' end`,
        })
        .from(issueDocuments)
        .innerJoin(
          documents,
          issue.companyId
            ? and(eq(issueDocuments.documentId, documents.id), eq(documents.companyId, issue.companyId))
            : eq(issueDocuments.documentId, documents.id),
        )
        .where(issue.companyId
          ? and(eq(issueDocuments.companyId, issue.companyId), eq(issueDocuments.issueId, issue.id))
          : eq(issueDocuments.issueId, issue.id))
        .orderBy(asc(issueDocuments.key), desc(documents.updatedAt));
      const planDocument = rows.find((row) => row.key === "plan") ?? null;

      const legacyPlanBody = planDocument ? null : extractLegacyPlanBody(issue.description);

      return {
        planDocument: planDocument ? mapIssueDocumentRow(planDocument, true) : null,
        documentSummaries: filterSystemDocuments(rows, options.includeSystem ?? false)
          .map((row) => mapIssueDocumentRow(row, false)),
        legacyPlanDocument: legacyPlanBody
          ? {
              key: "plan" as const,
              body: legacyPlanBody,
              source: "issue_description" as const,
            }
          : null,
      };
    },

    getIssueDocumentPayloads: async (
      companyId: string,
      issuesList: ReadonlyArray<{ id: string; description: string | null }>,
      options: { includeSystem?: boolean } = {},
    ) => {
      const uniqueIds = [...new Set(issuesList.map((issue) => issue.id))];
      const rowsByIssue = new Map<string, Array<Parameters<typeof mapIssueDocumentRow>[0]>>();
      if (uniqueIds.length > 0) {
        const rows = await db
          .select({
            ...issueDocumentSelect,
            latestBody: sql<string>`case when ${issueDocuments.key} = 'plan' then ${documents.latestBody} else '' end`,
          })
          .from(issueDocuments)
          .innerJoin(documents, and(eq(issueDocuments.documentId, documents.id), eq(documents.companyId, companyId)))
          .where(and(eq(issueDocuments.companyId, companyId), inArray(issueDocuments.issueId, uniqueIds)))
          .orderBy(asc(issueDocuments.key), desc(documents.updatedAt));
        for (const row of rows) {
          const group = rowsByIssue.get(row.issueId);
          if (group) group.push(row);
          else rowsByIssue.set(row.issueId, [row]);
        }
      }
      const includeSystem = options.includeSystem ?? false;
      const payloads = new Map<
        string,
        {
          planDocument: ReturnType<typeof mapIssueDocumentRow> | null;
          documentSummaries: Array<ReturnType<typeof mapIssueDocumentRow>>;
          legacyPlanDocument: { key: "plan"; body: string; source: "issue_description" } | null;
        }
      >();
      for (const issue of issuesList) {
        if (payloads.has(issue.id)) continue;
        const rows = rowsByIssue.get(issue.id) ?? [];
        const planDocument = rows.find((row) => row.key === "plan") ?? null;
        const legacyPlanBody = planDocument ? null : extractLegacyPlanBody(issue.description);
        payloads.set(issue.id, {
          planDocument: planDocument ? mapIssueDocumentRow(planDocument, true) : null,
          documentSummaries: filterSystemDocuments(rows, includeSystem).map((row) => mapIssueDocumentRow(row, false)),
          legacyPlanDocument: legacyPlanBody
            ? {
                key: "plan" as const,
                body: legacyPlanBody,
                source: "issue_description" as const,
              }
            : null,
        });
      }
      return payloads;
    },

    listIssueDocuments: async (issueId: string, options: { includeSystem?: boolean; companyId?: string } = {}) => {
      const rows = await db
        .select(issueDocumentSelect)
        .from(issueDocuments)
        .innerJoin(
          documents,
          options.companyId
            ? and(eq(issueDocuments.documentId, documents.id), eq(documents.companyId, options.companyId))
            : eq(issueDocuments.documentId, documents.id),
        )
        .where(options.companyId
          ? and(eq(issueDocuments.companyId, options.companyId), eq(issueDocuments.issueId, issueId))
          : eq(issueDocuments.issueId, issueId))
        .orderBy(asc(issueDocuments.key), desc(documents.updatedAt));
      return filterSystemDocuments(rows, options.includeSystem ?? false).map((row) => mapIssueDocumentRow(row, true));
    },

    getIssueDocumentByKey: async (issueId: string, rawKey: string, options: { companyId?: string } = {}) => {
      const key = normalizeDocumentKey(rawKey);
      // With companyId the lookup seeks issue_documents_company_issue_key_uq on
      // its leading column instead of scanning issue_documents.
      const row = await db
        .select(issueDocumentSelect)
        .from(issueDocuments)
        .innerJoin(
          documents,
          options.companyId
            ? and(eq(issueDocuments.documentId, documents.id), eq(documents.companyId, options.companyId))
            : eq(issueDocuments.documentId, documents.id),
        )
        .where(and(
          ...(options.companyId ? [eq(issueDocuments.companyId, options.companyId)] : []),
          eq(issueDocuments.issueId, issueId),
          eq(issueDocuments.key, key),
        ))
        .then((rows) => rows[0] ?? null);
      return row ? mapIssueDocumentRow(row, true) : null;
    },

    /** Caller authorizes the task set first. One query reads only the requested key. */
    getIssueDocumentsByKey: async (companyId: string, issueIds: string[], rawKey: string, includeBody = true) => {
      const key = normalizeDocumentKey(rawKey);
      if (issueIds.length > ISSUE_DOCUMENT_BATCH_MAX_IDS) throw unprocessable("Too many issue document IDs");
      if (!issueIds.length) return [];
      const join = and(eq(issueDocuments.documentId, documents.id), eq(documents.companyId, companyId));
      const condition = and(eq(issueDocuments.companyId, companyId), inArray(issueDocuments.issueId, issueIds), eq(issueDocuments.key, key));
      const read = async (connection: Db) => {
        if (includeBody) {
          // PostgreSQL counts encoded JSON one body at a time; no bodies cross
          // into the app before the entire set fits. The same snapshot below
          // prevents a concurrent edit from growing the admitted response.
          const [size] = await connection.select({ bytes: sql<string>`coalesce(sum(octet_length(to_json(${documents.latestBody})::text)), 0)` })
            .from(issueDocuments).innerJoin(documents, join).where(condition);
          if (Number(size.bytes) > ISSUE_DOCUMENT_BATCH_MAX_BYTES) {
            throw payloadTooLarge("Document batch exceeds 8 MiB; split issueIds into smaller requests or use includeBody=false", { maxResponseBytes: ISSUE_DOCUMENT_BATCH_MAX_BYTES });
          }
        }
        const rows = await connection
          .select({ ...issueDocumentSelect, latestBody: includeBody ? documents.latestBody : sql<string>`''` })
          .from(issueDocuments).innerJoin(documents, join).where(condition);
        return rows.map(row => mapIssueDocumentRow(row, includeBody));
      };
      return includeBody
        ? db.transaction(tx => read(tx as unknown as Db), { isolationLevel: "repeatable read", accessMode: "read only" })
        : read(db);
    },

    /** Bounded receipt read: never load every historical body for one revision. */
    getIssueDocumentRevision: async (issueId: string, rawKey: string, revisionId: string) => {
      const key = normalizeDocumentKey(rawKey);
      const [revision] = await db.select({
        id: documentRevisions.id, companyId: documentRevisions.companyId,
        documentId: documentRevisions.documentId, issueId: issueDocuments.issueId, key: issueDocuments.key,
        revisionNumber: documentRevisions.revisionNumber, title: documentRevisions.title,
        format: documentRevisions.format, body: documentRevisions.body,
        storageMode: documentRevisions.storageMode, baseRevisionNumber: documentRevisions.baseRevisionNumber,
        changeSummary: documentRevisions.changeSummary,
        createdByAgentId: documentRevisions.createdByAgentId, createdByUserId: documentRevisions.createdByUserId,
        contributorUserIds: documentRevisions.contributorUserIds,
        createdByRunId: documentRevisions.createdByRunId, createdAt: documentRevisions.createdAt,
        latestRevisionId: documents.latestRevisionId, latestRevisionNumber: documents.latestRevisionNumber,
        sourceTrust: documents.sourceTrust,
      }).from(issueDocuments)
        .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
        .innerJoin(documentRevisions, and(eq(documentRevisions.documentId, documents.id), eq(documentRevisions.companyId, documents.companyId)))
        .where(and(eq(issueDocuments.issueId, issueId), eq(issueDocuments.key, key), eq(documentRevisions.id, revisionId))).limit(1);
      if (!revision) return null;
      const bodies = await reconstructDocumentRevisionBodiesInTx(db, revision.documentId, [revision]);
      const { storageMode: _sm, baseRevisionNumber: _brn, ...rest } = revision;
      return { ...rest, body: bodies.get(revision.id) ?? revision.body, isLatest: revision.latestRevisionId === revision.id };
    },

    listIssueDocumentRevisions: async (issueId: string, rawKey: string, options: { limit?: number; companyId?: string } = {}) => {
      const key = normalizeDocumentKey(rawKey);
      const query = db
        .select({
          id: documentRevisions.id,
          companyId: documentRevisions.companyId,
          documentId: documentRevisions.documentId,
          issueId: issueDocuments.issueId,
          key: issueDocuments.key,
          revisionNumber: documentRevisions.revisionNumber,
          title: documentRevisions.title,
          format: documentRevisions.format,
          body: documentRevisions.body,
          storageMode: documentRevisions.storageMode,
          baseRevisionNumber: documentRevisions.baseRevisionNumber,
          changeSummary: documentRevisions.changeSummary,
          createdByAgentId: documentRevisions.createdByAgentId,
          createdByUserId: documentRevisions.createdByUserId,
          contributorUserIds: documentRevisions.contributorUserIds,
          createdByRunId: documentRevisions.createdByRunId,
          createdAt: documentRevisions.createdAt,
          sourceTrust: documents.sourceTrust,
        })
        .from(issueDocuments)
        .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
        .innerJoin(documentRevisions, eq(documentRevisions.documentId, documents.id))
        .where(and(
          ...(options.companyId ? [eq(issueDocuments.companyId, options.companyId), eq(documents.companyId, options.companyId)] : []),
          eq(issueDocuments.issueId, issueId),
          eq(issueDocuments.key, key),
        ))
        .orderBy(desc(documentRevisions.revisionNumber));
      // Newest first, so a limit keeps the most recent revisions.
      const rows = await (options.limit === undefined ? query : query.limit(options.limit));
      if (rows.length === 0) return [];
      const bodies = await reconstructDocumentRevisionBodiesInTx(db, rows[0]!.documentId, rows);
      return rows.map(({ storageMode: _sm, baseRevisionNumber: _brn, ...row }) => ({
        ...row,
        body: bodies.get(row.id) ?? row.body,
      }));
    },

    upsertIssueDocument: async (input: {
      issueId: string;
      key: string;
      title?: string | null;
      format: string;
      body: string;
      changeSummary?: string | null;
      baseRevisionId?: string | null;
      createdByAgentId?: string | null;
      createdByUserId?: string | null;
      contributorUserIds?: string[];
      createdByRunId?: string | null;
      sourceTrust?: typeof documents.$inferInsert.sourceTrust;
      lockedDocumentStrategy?: "conflict" | "create_new_document";
      mergesIntoOpenDocument?: boolean;
      live?: DocumentLiveStamp;
      includesLive?: DocumentLiveTypedStamp;
      beforeLockedWrite?: (tx: Db) => Promise<void>;
      beforeRevisionWrite?: (tx: Db, documentId: string) => Promise<void>;
    }, options: { initialTaskCreation?: boolean } = {}) => {
      const key = normalizeDocumentKey(input.key);
      const issue = await db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          projectId: issues.projectId,
          executionPolicy: issues.executionPolicy,
          createdByUserId: issues.createdByUserId,
          responsibleUserId: issues.responsibleUserId,
        })
        .from(issues)
        .where(eq(issues.id, input.issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");

      const maxAttempts = input.lockedDocumentStrategy === "create_new_document" ? 3 : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          return await db.transaction(async (tx) => {
          if (input.beforeLockedWrite) {
            await input.beforeLockedWrite(tx as unknown as Db);
          }
          const now = new Date();
          const snapshot = await tx
            .select({
              id: documents.id,
              companyId: documents.companyId,
              issueId: issueDocuments.issueId,
              key: issueDocuments.key,
              title: documents.title,
              format: documents.format,
              latestBody: documents.latestBody,
              latestRevisionId: documents.latestRevisionId,
              latestRevisionNumber: documents.latestRevisionNumber,
              createdByAgentId: documents.createdByAgentId,
              createdByUserId: documents.createdByUserId,
              updatedByAgentId: documents.updatedByAgentId,
              updatedByUserId: documents.updatedByUserId,
              lockedAt: documents.lockedAt,
              lockedByAgentId: documents.lockedByAgentId,
              lockedByUserId: documents.lockedByUserId,
              sourceTrust: documents.sourceTrust,
              createdAt: documents.createdAt,
              updatedAt: documents.updatedAt,
            })
            .from(issueDocuments)
            .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
            .where(and(
              eq(issueDocuments.companyId, issue.companyId),
              eq(issueDocuments.issueId, issue.id),
              eq(issueDocuments.key, key),
            ))
            .then((rows) => rows[0] ?? null);

          await assertAgentInteraction(tx, {
            companyId: issue.companyId, actorAgentId: input.createdByAgentId,
            operation: options.initialTaskCreation && !snapshot ? "mention" : "edit", issueId: issue.id,
            texts: [
              ...(!snapshot || input.body !== snapshot.latestBody ? [input.body] : []),
              ...(input.title !== undefined && input.title !== snapshot?.title ? [input.title ?? ""] : []),
              input.changeSummary ?? "",
            ], lock: true,
          });

          let existing = snapshot;
          if (snapshot) {
            const head = await lockDocumentRevisionHead(tx, snapshot.id);
            if (!head) {
              throw conflict("Document was updated by someone else", { currentRevisionId: null });
            }
            existing = { ...snapshot, ...head };
          }

          const createdByRunId = await resolveVerifiedRunId(tx, issue.companyId, input.createdByRunId);
          const resolvedSourceTrust = null;

          if (existing) {
            if (existing.lockedAt) {
              if (input.lockedDocumentStrategy === "create_new_document") {
                const issueDocumentKeys = await tx
                  .select({ key: issueDocuments.key })
                  .from(issueDocuments)
                  .where(and(eq(issueDocuments.companyId, issue.companyId), eq(issueDocuments.issueId, issue.id)));
                const fallbackKey = nextAvailableDocumentKey(key, issueDocumentKeys.map((row) => row.key));

                await notifyIssueGraphRecovery(tx, { companyId: issue.companyId, issueId: issue.id });
                const [document] = await tx
                  .insert(documents)
                  .values({
                    companyId: issue.companyId,
                    title: input.title ?? null,
                    format: input.format,
                    latestBody: input.body,
                    latestRevisionId: null,
                    latestRevisionNumber: 1,
                    createdByAgentId: input.createdByAgentId ?? null,
                    createdByUserId: input.createdByUserId ?? null,
                    updatedByAgentId: input.createdByAgentId ?? null,
                    updatedByUserId: input.createdByUserId ?? null,
                    lockedAt: null,
                    lockedByAgentId: null,
                    lockedByUserId: null,
                    sourceTrust: resolvedSourceTrust ?? null,
                    createdAt: now,
                    updatedAt: now,
                  })
                  .returning();

                const [revision] = await tx
                  .insert(documentRevisions)
                  .values({
                    companyId: issue.companyId,
                    documentId: document.id,
                    revisionNumber: 1,
                    title: input.title ?? null,
                    format: input.format,
                    body: input.body,
                    changeSummary: input.changeSummary ?? null,
                    createdByAgentId: input.createdByAgentId ?? null,
                    createdByUserId: input.createdByUserId ?? null,
                    createdByRunId,
                    createdAt: now,
                  })
                  .returning();

                await tx
                  .update(documents)
                  .set({ latestRevisionId: revision.id })
                  .where(eq(documents.id, document.id));

                await tx.insert(issueDocuments).values({
                  companyId: issue.companyId,
                  issueId: issue.id,
                  documentId: document.id,
                  key: fallbackKey,
                  createdAt: now,
                  updatedAt: now,
                });

                return {
                  created: true as const,
                  redirectedFromLockedDocument: {
                    id: existing.id,
                    key: existing.key,
                  },
                  document: {
                    id: document.id,
                    companyId: issue.companyId,
                    issueId: issue.id,
                    key: fallbackKey,
                    title: document.title,
                    format: document.format,
                    body: document.latestBody,
                    latestRevisionId: revision.id,
                    latestRevisionNumber: 1,
                    createdByAgentId: document.createdByAgentId,
                    createdByUserId: document.createdByUserId,
                    updatedByAgentId: document.updatedByAgentId,
                    updatedByUserId: document.updatedByUserId,
                    lockedAt: null,
                    lockedByAgentId: null,
                    lockedByUserId: null,
                    sourceTrust: document.sourceTrust ?? null,
                    createdAt: document.createdAt,
                    updatedAt: document.updatedAt,
                  },
                };
              }

              throw conflict("Document is locked", {
                key: existing.key,
                documentId: existing.id,
                lockedAt: existing.lockedAt,
              });
            }

            if (!input.baseRevisionId) {
              throw conflict("Document update requires baseRevisionId. GET the current document, read its body and latestRevisionId, then set baseRevisionId to that latestRevisionId when updating.", {
                currentRevisionId: existing.latestRevisionId,
              });
            }
            const isStale = input.baseRevisionId !== existing.latestRevisionId;
            const followsLiveSave = isStale
              && documentLiveRooms.includesRevision(issue.companyId, existing.id, input.includesLive, existing.latestRevisionId);
            const merged = isStale && input.mergesIntoOpenDocument
              ? await mergeIntoOpenDocument(
                tx as unknown as Db,
                { companyId: issue.companyId, id: existing.id, title: existing.title, body: existing.latestBody },
                { baseRevisionId: input.baseRevisionId, title: input.title ?? null, body: input.body },
              )
              : null;
            if (isStale && !merged && !followsLiveSave) {
              throw conflict("Document was updated by someone else", {
                currentRevisionId: existing.latestRevisionId,
              });
            }

            const { title, body } = merged ?? { title: followsLiveSave ? existing.title : input.title ?? null, body: input.body };
            await input.beforeRevisionWrite?.(tx as unknown as Db, existing.id);
            await notifyIssueGraphRecovery(tx, { companyId: issue.companyId, issueId: issue.id });
            const nextRevisionNumber = existing.latestRevisionNumber + 1;
            const [revision] = await tx
              .insert(documentRevisions)
              .values({
                companyId: issue.companyId,
                documentId: existing.id,
                revisionNumber: nextRevisionNumber,
                title,
                format: input.format,
                body,
                changeSummary: input.changeSummary ?? null,
                createdByAgentId: input.createdByAgentId ?? null,
                createdByUserId: input.createdByUserId ?? null,
                contributorUserIds: input.contributorUserIds?.length ? input.contributorUserIds : null,
                createdByRunId,
                createdAt: now,
              })
              .returning();
            if (input.live) documentLiveRooms.noteSave({ companyId: issue.companyId, documentId: existing.id, stamp: input.live }, revision.id);
            else if (input.includesLive && input.createdByUserId) {
              documentLiveRooms.noteTypedSave(
                { companyId: issue.companyId, documentId: existing.id, stamp: input.includesLive, userId: input.createdByUserId },
                revision.id,
              );
            }

            await tx
              .update(documents)
              .set({
                title,
                format: input.format,
                latestBody: body,
                latestRevisionId: revision.id,
                latestRevisionNumber: nextRevisionNumber,
                updatedByAgentId: input.createdByAgentId ?? null,
                updatedByUserId: input.createdByUserId ?? null,
                sourceTrust: resolvedSourceTrust ?? null,
                updatedAt: now,
              })
              .where(eq(documents.id, existing.id));

            await tx
              .update(issueDocuments)
              .set({ updatedAt: now })
              .where(eq(issueDocuments.documentId, existing.id));

            const { latestBody: _previousBody, ...existingMetadata } = existing;
            return {
              created: false as const,
              hasMergedEdits: merged !== null,
              document: {
                ...existingMetadata,
                title,
                format: input.format,
                body,
                latestRevisionId: revision.id,
                latestRevisionNumber: nextRevisionNumber,
                updatedByAgentId: input.createdByAgentId ?? null,
                updatedByUserId: input.createdByUserId ?? null,
                lockedAt: existing.lockedAt,
                lockedByAgentId: existing.lockedByAgentId,
                lockedByUserId: existing.lockedByUserId,
                sourceTrust: resolvedSourceTrust ?? null,
                updatedAt: now,
              },
            };
          }

          if (input.baseRevisionId) {
            throw conflict("Document does not exist yet", { key });
          }

          await notifyIssueGraphRecovery(tx, { companyId: issue.companyId, issueId: issue.id });
          const [document] = await tx
            .insert(documents)
            .values({
              companyId: issue.companyId,
              title: input.title ?? null,
              format: input.format,
              latestBody: input.body,
              latestRevisionId: null,
              latestRevisionNumber: 1,
              createdByAgentId: input.createdByAgentId ?? null,
              createdByUserId: input.createdByUserId ?? null,
              updatedByAgentId: input.createdByAgentId ?? null,
              updatedByUserId: input.createdByUserId ?? null,
              lockedAt: null,
              lockedByAgentId: null,
              lockedByUserId: null,
              sourceTrust: resolvedSourceTrust ?? null,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          const [revision] = await tx
            .insert(documentRevisions)
            .values({
              companyId: issue.companyId,
              documentId: document.id,
              revisionNumber: 1,
              title: input.title ?? null,
              format: input.format,
              body: input.body,
              changeSummary: input.changeSummary ?? null,
              createdByAgentId: input.createdByAgentId ?? null,
              createdByUserId: input.createdByUserId ?? null,
              createdByRunId,
              createdAt: now,
            })
            .returning();

          await tx
            .update(documents)
            .set({ latestRevisionId: revision.id })
            .where(eq(documents.id, document.id));

          await tx.insert(issueDocuments).values({
            companyId: issue.companyId,
            issueId: issue.id,
            documentId: document.id,
            key,
            createdAt: now,
            updatedAt: now,
          });
          if (key === "plan") {
            emitPlanCreatedAfterCommit({
              companyId: issue.companyId,
              createdByAgentId: input.createdByAgentId,
              createdByUserId: input.createdByUserId,
              atTaskCreation: options.initialTaskCreation === true,
              task: issue,
            });
          }

          return {
            created: true as const,
            document: {
              id: document.id,
              companyId: issue.companyId,
              issueId: issue.id,
              key,
              title: document.title,
              format: document.format,
              body: document.latestBody,
              latestRevisionId: revision.id,
              latestRevisionNumber: 1,
              createdByAgentId: document.createdByAgentId,
              createdByUserId: document.createdByUserId,
              updatedByAgentId: document.updatedByAgentId,
              updatedByUserId: document.updatedByUserId,
              lockedAt: document.lockedAt,
              lockedByAgentId: document.lockedByAgentId,
              lockedByUserId: document.lockedByUserId,
              sourceTrust: document.sourceTrust ?? null,
              createdAt: document.createdAt,
              updatedAt: document.updatedAt,
            },
          };
          });
        } catch (error) {
          if (isUniqueViolation(error, "issue_documents_company_issue_key_uq")) {
            if (input.lockedDocumentStrategy === "create_new_document" && attempt < maxAttempts - 1) {
              continue;
            }
            throw conflict("Document key already exists on this issue", { key });
          }
          throw error;
        }
      }

      throw conflict("Unable to choose a new document key for locked document", { key });
    },

    /**
     * Batched issue-document insert for company import.
     *
     * Every imported document is a fresh create (the issue is brand new), so we
     * skip {@link upsertIssueDocument}'s per-row existence/lock/base-revision
     * dance and the follow-up latest-revision update: ids are pre-generated so
     * `latest_revision_id` can be written inline. Documents, their initial
     * revisions, and the issue links are each inserted in chunked statements.
     */
    createIssueDocumentsForImport: async (rows: ImportIssueDocumentRow[]): Promise<void> => {
      if (rows.length === 0) return;
      const now = new Date();
      const documentRows: Array<Record<string, unknown>> = [];
      const revisionRows: Array<Record<string, unknown>> = [];
      const linkRows: Array<Record<string, unknown>> = [];
      for (const row of rows) {
        const key = normalizeDocumentKey(row.key);
        const documentId = randomUUID();
        const revisionId = randomUUID();
        documentRows.push({
          id: documentId,
          companyId: row.companyId,
          title: row.title ?? null,
          format: row.format,
          latestBody: row.body,
          latestRevisionId: revisionId,
          latestRevisionNumber: 1,
          createdByAgentId: row.createdByAgentId ?? null,
          createdByUserId: row.createdByUserId ?? null,
          updatedByAgentId: row.createdByAgentId ?? null,
          updatedByUserId: row.createdByUserId ?? null,
          lockedAt: null,
          lockedByAgentId: null,
          lockedByUserId: null,
          sourceTrust: row.sourceTrust ?? null,
          createdAt: now,
          updatedAt: now,
        });
        revisionRows.push({
          id: revisionId,
          companyId: row.companyId,
          documentId,
          revisionNumber: 1,
          title: row.title ?? null,
          format: row.format,
          body: row.body,
          changeSummary: null,
          createdByAgentId: row.createdByAgentId ?? null,
          createdByUserId: row.createdByUserId ?? null,
          createdByRunId: row.createdByRunId ?? null,
          createdAt: now,
        });
        linkRows.push({
          companyId: row.companyId,
          issueId: row.issueId,
          documentId,
          key,
          createdAt: now,
          updatedAt: now,
        });
      }
      await db.transaction(async (tx) => {
        for (const companyId of new Set(rows.map(row => row.companyId))) {
          await notifyIssueRecovery(tx, { companyId });
        }
        await insertRowsInChunks(tx, documents, documentRows);
        await insertRowsInChunks(tx, documentRevisions, revisionRows);
        await insertRowsInChunks(tx, issueDocuments, linkRows);
      });
    },

    restoreIssueDocumentRevision: async (input: {
      issueId: string;
      key: string;
      revisionId: string;
      createdByAgentId?: string | null;
      createdByUserId?: string | null;
      createdByRunId?: string | null;
    }) => {
      const key = normalizeDocumentKey(input.key);
      return db.transaction(async (tx) => {
        const [existing, issue] = await Promise.all([
          tx
            .select(issueDocumentSelect)
            .from(issueDocuments)
            .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
            .where(and(eq(issueDocuments.issueId, input.issueId), eq(issueDocuments.key, key)))
            .then((rows) => rows[0] ?? null),
          tx
            .select({
              id: issues.id,
              companyId: issues.companyId,
              projectId: issues.projectId,
              executionPolicy: issues.executionPolicy,
            })
            .from(issues)
            .where(eq(issues.id, input.issueId))
            .then((rows) => rows[0] ?? null),
        ]);

        if (!existing || !issue) throw notFound("Document not found");
        if (existing.lockedAt) {
          throw conflict("Document is locked", {
            key: existing.key,
            documentId: existing.id,
            lockedAt: existing.lockedAt,
          });
        }

        const revisionRow = await tx
          .select({
            id: documentRevisions.id,
            companyId: documentRevisions.companyId,
            documentId: documentRevisions.documentId,
            revisionNumber: documentRevisions.revisionNumber,
            title: documentRevisions.title,
            format: documentRevisions.format,
            body: documentRevisions.body,
            storageMode: documentRevisions.storageMode,
            baseRevisionNumber: documentRevisions.baseRevisionNumber,
            createdByAgentId: documentRevisions.createdByAgentId,
            createdByRunId: documentRevisions.createdByRunId,
          })
          .from(documentRevisions)
          .where(and(eq(documentRevisions.id, input.revisionId), eq(documentRevisions.documentId, existing.id)))
          .then((rows) => rows[0] ?? null);

        if (!revisionRow) throw notFound("Document revision not found");
        const reconstructedBodies = await reconstructDocumentRevisionBodiesInTx(
          tx as unknown as Db,
          existing.id,
          [revisionRow],
        );
        const revision = {
          ...revisionRow,
          body: reconstructedBodies.get(revisionRow.id) ?? revisionRow.body,
        };
        await assertAgentInteraction(tx, {
          companyId: existing.companyId, actorAgentId: input.createdByAgentId,
          operation: "edit", issueId: input.issueId, texts: [revision.body, revision.title ?? ""], lock: true,
        });
        const head = await lockDocumentRevisionHead(tx, existing.id);
        if (!head) throw notFound("Document not found");
        Object.assign(existing, head);
        if (existing.lockedAt) {
          throw conflict("Document is locked", {
            key: existing.key,
            documentId: existing.id,
            lockedAt: existing.lockedAt,
          });
        }
        if (existing.latestRevisionId === revision.id) {
          throw conflict("Selected revision is already the latest revision", {
            currentRevisionId: existing.latestRevisionId,
          });
        }

        await notifyIssueGraphRecovery(tx, { companyId: existing.companyId, issueId: existing.issueId });
        const now = new Date();
        const nextRevisionNumber = existing.latestRevisionNumber + 1;
        const verifiedRunId = await resolveVerifiedRunId(tx, existing.companyId, input.createdByRunId);
        const [restoredRevision] = await tx
          .insert(documentRevisions)
          .values({
            companyId: existing.companyId,
            documentId: existing.id,
            revisionNumber: nextRevisionNumber,
            title: revision.title ?? null,
            format: revision.format,
            body: revision.body,
            changeSummary: `Restored from revision ${revision.revisionNumber}`,
            createdByAgentId: input.createdByAgentId ?? null,
            createdByUserId: input.createdByUserId ?? null,
            createdByRunId: verifiedRunId,
            createdAt: now,
          })
          .returning();

        await tx
          .update(documents)
          .set({
            title: revision.title ?? null,
            format: revision.format,
            latestBody: revision.body,
            latestRevisionId: restoredRevision.id,
            latestRevisionNumber: nextRevisionNumber,
            updatedByAgentId: input.createdByAgentId ?? null,
            updatedByUserId: input.createdByUserId ?? null,
            sourceTrust: null,
            updatedAt: now,
          })
          .where(eq(documents.id, existing.id));

        await tx
          .update(issueDocuments)
          .set({ updatedAt: now })
          .where(eq(issueDocuments.documentId, existing.id));

        const { latestBody: _previousBody, ...existingMetadata } = existing;
        return {
          restoredFromRevisionId: revision.id,
          restoredFromRevisionNumber: revision.revisionNumber,
          document: {
            ...existingMetadata,
            title: revision.title ?? null,
            format: revision.format,
            body: revision.body,
            latestRevisionId: restoredRevision.id,
            latestRevisionNumber: nextRevisionNumber,
            updatedByAgentId: input.createdByAgentId ?? null,
            updatedByUserId: input.createdByUserId ?? null,
            sourceTrust: null,
            updatedAt: now,
          },
        };
      });
    },

    lockIssueDocument: async (input: {
      issueId: string;
      key: string;
      lockedByAgentId?: string | null;
      lockedByUserId?: string | null;
    }) => {
      const key = normalizeDocumentKey(input.key);
      return db.transaction(async (tx) => {
        const existing = await tx
          .select(issueDocumentSelect)
          .from(issueDocuments)
          .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
          .where(and(eq(issueDocuments.issueId, input.issueId), eq(issueDocuments.key, key)))
          .then((rows) => rows[0] ?? null);

        if (!existing) throw notFound("Document not found");
        await assertAgentInteraction(tx, {
          companyId: existing.companyId, actorAgentId: input.lockedByAgentId,
          operation: "edit", issueId: input.issueId, lock: true,
        });
        if (existing.lockedAt) {
          return {
            changed: false as const,
            document: mapIssueDocumentRow(existing, true),
          };
        }

        await notifyIssueGraphRecovery(tx, { companyId: existing.companyId, issueId: existing.issueId });
        const now = new Date();
        await tx
          .update(documents)
          .set({
            lockedAt: now,
            lockedByAgentId: input.lockedByAgentId ?? null,
            lockedByUserId: input.lockedByUserId ?? null,
            updatedAt: now,
          })
          .where(eq(documents.id, existing.id));

        await tx
          .update(issueDocuments)
          .set({ updatedAt: now })
          .where(eq(issueDocuments.documentId, existing.id));

        return {
          changed: true as const,
          document: {
            ...mapIssueDocumentRow(existing, true),
            lockedAt: now,
            lockedByAgentId: input.lockedByAgentId ?? null,
            lockedByUserId: input.lockedByUserId ?? null,
            updatedAt: now,
          },
        };
      });
    },

    unlockIssueDocument: async (issueId: string, rawKey: string, actorAgentId?: string | null) => {
      const key = normalizeDocumentKey(rawKey);
      return db.transaction(async (tx) => {
        const existing = await tx
          .select(issueDocumentSelect)
          .from(issueDocuments)
          .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
          .where(and(eq(issueDocuments.issueId, issueId), eq(issueDocuments.key, key)))
          .then((rows) => rows[0] ?? null);

        if (!existing) throw notFound("Document not found");
        await assertAgentInteraction(tx, {
          companyId: existing.companyId, actorAgentId, operation: "edit", issueId, lock: true,
        });
        if (!existing.lockedAt) {
          return {
            changed: false as const,
            document: mapIssueDocumentRow(existing, true),
          };
        }

        await notifyIssueGraphRecovery(tx, { companyId: existing.companyId, issueId: existing.issueId });
        const now = new Date();
        await tx
          .update(documents)
          .set({
            lockedAt: null,
            lockedByAgentId: null,
            lockedByUserId: null,
            updatedAt: now,
          })
          .where(eq(documents.id, existing.id));

        await tx
          .update(issueDocuments)
          .set({ updatedAt: now })
          .where(eq(issueDocuments.documentId, existing.id));

        return {
          changed: true as const,
          document: {
            ...mapIssueDocumentRow(existing, true),
            lockedAt: null,
            lockedByAgentId: null,
            lockedByUserId: null,
            updatedAt: now,
          },
        };
      });
    },

    deleteIssueDocument: async (issueId: string, rawKey: string, actorAgentId?: string | null) => {
      const key = normalizeDocumentKey(rawKey);
      return db.transaction(async (tx) => {
        const existing = await tx
          .select(issueDocumentSelect)
          .from(issueDocuments)
          .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
          .where(and(eq(issueDocuments.issueId, issueId), eq(issueDocuments.key, key)))
          .then((rows) => rows[0] ?? null);

        if (!existing) return null;
        await assertAgentInteraction(tx, {
          companyId: existing.companyId, actorAgentId, operation: "edit", issueId, lock: true,
        });
        if (existing.lockedAt) {
          throw conflict("Document is locked", {
            key: existing.key,
            documentId: existing.id,
            lockedAt: existing.lockedAt,
          });
        }

        await notifyIssueGraphRecovery(tx, { companyId: existing.companyId, issueId: existing.issueId });
        await tx.delete(issueDocuments).where(eq(issueDocuments.documentId, existing.id));
        await tx.delete(documents).where(eq(documents.id, existing.id));

        return {
          ...existing,
          body: existing.latestBody,
          latestRevisionId: existing.latestRevisionId ?? null,
        };
      });
    },

    canActorReadStandaloneDocument: async (
      companyId: string,
      doc: Pick<typeof documents.$inferSelect, "id" | "visibility" | "ownerTeamId">,
      actor?: AuthorizationActor,
    ): Promise<boolean> => {
      if (!actor || doc.visibility !== "private") return true;
      if (actor.type === "board" && actor.source === "local_implicit") {
        return true;
      }
      if (doc.ownerTeamId) {
        if (actor.type === "agent" && actor.agentId) {
          const agentTeams = await getActorTeamIds(db, companyId, "agent", actor.agentId);
          if (agentTeams.includes(doc.ownerTeamId)) {
            const responsibleUserIds = [
              ...new Set(
                [actor.onBehalfOfUserId, actor.authorizingUserId].filter(
                  (id): id is string => Boolean(id),
                ),
              ),
            ];
            if (responsibleUserIds.length === 0) return true;
            const respTeamLists = await Promise.all(
              responsibleUserIds.map((uid) => getActorTeamIds(db, companyId, "user", uid)),
            );
            if (respTeamLists.every((list) => list.includes(doc.ownerTeamId!))) {
              return true;
            }
          }
        } else if (actor.type === "board" && actor.userId) {
          const userTeams = await getActorTeamIds(db, companyId, "user", actor.userId);
          if (userTeams.includes(doc.ownerTeamId)) return true;
        }
      }
      return false;
    },

    createStandaloneDocument: async (input: {
      companyId: string;
      title?: string | null;
      format?: string;
      body: string;
      visibility?: "open" | "private";
      ownerTeamId?: string | null;
      createdByAgentId?: string | null;
      createdByUserId?: string | null;
    }) => {
      const ownerTeamId = input.ownerTeamId ?? null;
      let visibility = input.visibility;
      if (ownerTeamId) {
        const [ownerTeam] = await db
          .select({ id: teams.id, defaultResourceVisibility: teams.defaultResourceVisibility })
          .from(teams)
          .where(
            and(
              eq(teams.companyId, input.companyId),
              eq(teams.id, ownerTeamId),
              isNull(teams.archivedAt),
            ),
          )
          .limit(1);
        if (!ownerTeam) {
          throw unprocessable("Owner team must be an active team in this company");
        }
        if (visibility === undefined) {
          visibility =
            ownerTeam.defaultResourceVisibility === "team_private" ? "private" : "open";
        }
      }
      const [created] = await db
        .insert(documents)
        .values({
          companyId: input.companyId,
          title: input.title ?? null,
          format: input.format ?? "markdown",
          latestBody: input.body,
          latestRevisionNumber: 1,
          visibility: visibility ?? "open",
          ownerTeamId,
          createdByAgentId: input.createdByAgentId ?? null,
          createdByUserId: input.createdByUserId ?? null,
          updatedByAgentId: input.createdByAgentId ?? null,
          updatedByUserId: input.createdByUserId ?? null,
        })
        .returning();
      return created!;
    },

    getStandaloneDocumentById: async (
      companyId: string,
      documentId: string,
      actor?: AuthorizationActor,
    ) => {
      const [doc] = await db
        .select()
        .from(documents)
        .where(and(eq(documents.companyId, companyId), eq(documents.id, documentId)))
        .limit(1);
      if (!doc) return null;
      const svc = documentService(db);
      if (!(await svc.canActorReadStandaloneDocument(companyId, doc, actor))) {
        return null;
      }
      return doc;
    },

    listStandaloneDocuments: async (
      companyId: string,
      actor?: AuthorizationActor,
    ) => {
      const rows = await db
        .select()
        .from(documents)
        .where(
          and(
            eq(documents.companyId, companyId),
            sql`not exists (select 1 from ${issueDocuments} idoc where idoc.document_id = ${documents.id})`,
          ),
        )
        .orderBy(desc(documents.updatedAt), desc(documents.id));
      if (!actor) return rows;
      const svc = documentService(db);
      const visible: Array<typeof documents.$inferSelect> = [];
      for (const row of rows) {
        if (await svc.canActorReadStandaloneDocument(companyId, row, actor)) {
          visible.push(row);
        }
      }
      return visible;
    },
  };
}
