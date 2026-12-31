import { and, asc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  assets,
  documents,
  issueAttachments,
  issueDocuments,
  issues,
  issueWorkProducts,
  projectContextItems,
} from "@paperclipai/db";
import type {
  ProjectContextArtifactSource,
  ProjectContextInput,
  ProjectContextItem,
} from "@paperclipai/shared";
import { inUuidArray, sqlPositiveIntLiteral } from "../database-id-filter.js";
import { forbidden, unprocessable } from "../errors.js";
import type { ActivityPublication } from "./activity-log.js";
import { authorizationService, issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import { issueService } from "./issues.js";

export interface ProjectContextPage {
  items: ProjectContextItem[];
  hasMore: boolean;
  nextOffset: number | null;
}

function isUniqueConstraintViolation(error: unknown, constraintName: string): boolean {
  const candidates = [
    error as { code?: unknown; constraint?: unknown; constraint_name?: unknown; cause?: unknown } | null,
    (error as { cause?: { code?: unknown; constraint?: unknown; constraint_name?: unknown } } | null)?.cause ?? null,
  ];
  return candidates.some(
    (entry) =>
      entry &&
      entry.code === "23505" &&
      (entry.constraint === constraintName || entry.constraint_name === constraintName),
  );
}

export interface ProjectContextActivityActor {
  actorType: "user" | "agent";
  actorId: string;
  agentId?: string | null;
  runId?: string | null;
  agentApiKeyId?: string | null;
  actorSource?: string | null;
}

export interface TaskProjectContextSummaryItem {
  id: string;
  kind: ProjectContextItem["kind"];
  title: string;
  relativePath?: string;
  contentPath?: string;
  issueId?: string;
  issueIdentifier?: string;
  artifactSource?: ProjectContextArtifactSource;
  artifactSourceId?: string;
  href?: string;
}

function sanitizeRelativePath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = raw
    .replaceAll("\\", "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== "." && segment !== "..")
    .join("/");
  return normalized.length > 0 ? normalized.slice(0, 1000) : null;
}

function isActorDraftAssetOwner(
  actor: AuthorizationActor,
  asset: { createdByUserId: string | null; createdByAgentId: string | null },
): boolean {
  if (actor.type === "board") {
    return (
      actor.source === "local_implicit" ||
      Boolean(actor.isInstanceAdmin) ||
      Boolean(actor.userId && asset.createdByUserId === actor.userId)
    );
  }
  return (
    actor.type === "agent" &&
    Boolean(actor.agentId && asset.createdByAgentId === actor.agentId) &&
    (!asset.createdByUserId || actor.onBehalfOfUserId === asset.createdByUserId)
  );
}

function mapProjectContextRow(row: {
  item: typeof projectContextItems.$inferSelect;
  assetContentType: string | null;
  assetByteSize: number | null;
  assetOriginalFilename: string | null;
  issueTitle: string | null;
  issueIdentifier: string | null;
  issueScope: string | null;
}): ProjectContextItem {
  const { item } = row;
  const meta = item.metadata ?? null;
  return {
    id: item.id,
    companyId: item.companyId,
    projectId: item.projectId,
    kind: item.kind as ProjectContextItem["kind"],
    title:
      item.kind === "chat"
        ? row.issueTitle ?? item.title
        : item.kind === "file"
          ? item.title || row.assetOriginalFilename || "Uploaded file"
          : item.title,
    assetId: item.assetId ?? null,
    relativePath: item.relativePath ?? null,
    contentType: row.assetContentType ?? null,
    byteSize: row.assetByteSize ?? null,
    contentPath: item.assetId ? `/api/assets/${item.assetId}/content` : null,
    issueId: item.issueId ?? null,
    issueIdentifier: row.issueIdentifier ?? null,
    issueScope: row.issueScope ?? null,
    artifactSource: (item.artifactSource as ProjectContextArtifactSource | null) ?? null,
    artifactSourceId: item.artifactSourceId ?? null,
    mediaKind: typeof meta?.mediaKind === "string" ? meta.mediaKind : null,
    href:
      typeof meta?.href === "string" && meta.href.trim().length > 0
        ? meta.href
        : item.kind === "artifact" && item.issueId
          ? item.artifactSource === "attachment" && item.artifactSourceId
            ? `/issues/${encodeURIComponent(row.issueIdentifier ?? item.issueId)}#attachment-${encodeURIComponent(item.artifactSourceId)}`
            : item.artifactSource === "work_product" && item.artifactSourceId
              ? `/issues/${encodeURIComponent(row.issueIdentifier ?? item.issueId)}#work-product-${encodeURIComponent(item.artifactSourceId)}`
              : `/issues/${encodeURIComponent(row.issueIdentifier ?? item.issueId)}`
          : null,
    metadata: meta,
    createdByUserId: item.createdByUserId ?? null,
    createdByAgentId: item.createdByAgentId ?? null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export async function getProjectContextFileByAssetId(
  db: Db,
  companyId: string,
  projectId: string,
  assetId: string,
): Promise<ProjectContextItem | null> {
  const [row] = await db
    .select({
      item: projectContextItems,
      assetContentType: assets.contentType,
      assetByteSize: assets.byteSize,
      assetOriginalFilename: assets.originalFilename,
      issueTitle: issues.title,
      issueIdentifier: issues.identifier,
      issueScope: issues.scope,
    })
    .from(projectContextItems)
    .leftJoin(assets, eq(assets.id, projectContextItems.assetId))
    .leftJoin(issues, eq(issues.id, projectContextItems.issueId))
    .where(
      and(
        eq(projectContextItems.companyId, companyId),
        eq(projectContextItems.projectId, projectId),
        eq(projectContextItems.kind, "file"),
        eq(projectContextItems.assetId, assetId),
      ),
    )
    .limit(1);
  return row ? mapProjectContextRow(row) : null;
}

export async function listProjectContextPage(
  db: Db,
  companyId: string,
  projectId: string,
  actor: AuthorizationActor,
  options?: { limit?: number; offset?: number },
): Promise<ProjectContextPage> {
  const limit = Math.min(Math.max(Math.trunc(options?.limit ?? 50), 1), 200);
  const startOffset = Math.max(Math.trunc(options?.offset ?? 0), 0);
  const access = authorizationService(db);
  const readCondition = await issueReadSqlCondition(db, actor);
  const result: ProjectContextItem[] = [];

  // Push issue visibility/privacy filtering into SQL before OFFSET/LIMIT so raw
  // pagination metadata never discloses counts or positions of hidden items.
  // For non-board actors (e.g., low-trust or scoped agents whose per-issue read
  // policy can be stricter than issueReadSqlCondition), scan from DB offset 0 so
  // offset/hasMore/nextOffset remain strictly over authorized items.
  const mayPostFilter = actor.type !== "board";
  let dbOffset = mayPostFilter ? 0 : startOffset;
  let authorizedSkipped = mayPostFilter ? 0 : startOffset;
  let hasMoreAuthorized = false;
  const MAX_SCAN_CHUNKS = 20;

  for (let chunk = 0; chunk < MAX_SCAN_CHUNKS; chunk += 1) {
    const remainingToSkip = Math.max(0, startOffset - authorizedSkipped);
    const remainingNeeded = limit - result.length + 1;
    const fetchSize = Math.min(Math.max(remainingToSkip + remainingNeeded, limit + 1), 201);
    const pageLimit = sqlPositiveIntLiteral(fetchSize) as unknown as number;

    const rawRows = await db
      .select({
        item: projectContextItems,
        assetContentType: assets.contentType,
        assetByteSize: assets.byteSize,
        assetOriginalFilename: assets.originalFilename,
        issueTitle: issues.title,
        issueIdentifier: issues.identifier,
        issueScope: issues.scope,
      })
      .from(projectContextItems)
      .leftJoin(assets, eq(assets.id, projectContextItems.assetId))
      .leftJoin(issues, eq(issues.id, projectContextItems.issueId))
      .where(
        and(
          eq(projectContextItems.companyId, companyId),
          eq(projectContextItems.projectId, projectId),
          or(
            isNull(projectContextItems.issueId),
            and(
              isNotNull(issues.id),
              eq(issues.companyId, companyId),
              readCondition,
            ),
          ),
        ),
      )
      .orderBy(asc(projectContextItems.createdAt), asc(projectContextItems.id))
      .limit(pageLimit)
      .offset(dbOffset);

    if (rawRows.length === 0) {
      hasMoreAuthorized = false;
      break;
    }

    const distinctIssueIds = [
      ...new Set(
        rawRows
          .map((row) => row.item.issueId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];

    const readableIssueIds = new Set<string>();
    if (distinctIssueIds.length > 0) {
      const decisions = await access.decideReads(
        actor,
        distinctIssueIds.map((issueId) => ({ type: "issue" as const, companyId, issueId })),
        { requireExistingIssues: true },
      );
      for (let index = 0; index < distinctIssueIds.length; index += 1) {
        if (decisions[index]?.allowed) {
          readableIssueIds.add(distinctIssueIds[index]!);
        }
      }
    }

    for (const row of rawRows) {
      if (row.item.issueId && !readableIssueIds.has(row.item.issueId)) {
        continue;
      }
      if (authorizedSkipped < startOffset) {
        authorizedSkipped += 1;
        continue;
      }
      if (result.length < limit) {
        result.push(mapProjectContextRow(row));
      } else {
        hasMoreAuthorized = true;
        break;
      }
    }

    if (hasMoreAuthorized) {
      break;
    }
    if (rawRows.length < fetchSize) {
      hasMoreAuthorized = false;
      break;
    }
    dbOffset += rawRows.length;
  }

  return {
    items: result,
    hasMore: hasMoreAuthorized,
    nextOffset: hasMoreAuthorized ? startOffset + result.length : null,
  };
}

export async function listProjectContext(
  db: Db,
  companyId: string,
  projectId: string,
  actor: AuthorizationActor,
): Promise<ProjectContextItem[]> {
  const page = await listProjectContextPage(db, companyId, projectId, actor, { limit: 200, offset: 0 });
  return page.items;
}

export async function loadAuthorizedTaskProjectContext(
  db: Db,
  input: {
    companyId: string;
    projectId: string | null | undefined;
    actor: AuthorizationActor;
  },
): Promise<TaskProjectContextSummaryItem[]> {
  if (!input.projectId) return [];
  const [decision] = await authorizationService(db).decideReads(input.actor, [
    { type: "project", companyId: input.companyId, projectId: input.projectId },
  ]);
  if (!decision?.allowed) return [];
  const page = await listProjectContextPage(db, input.companyId, input.projectId, input.actor, {
    limit: 50,
    offset: 0,
  });
  return page.items.map((item) => ({
    id: item.id,
    kind: item.kind,
    title: item.title,
    ...(item.relativePath ? { relativePath: item.relativePath } : {}),
    ...(item.contentPath ? { contentPath: item.contentPath } : {}),
    ...(item.issueId ? { issueId: item.issueId } : {}),
    ...(item.issueIdentifier ? { issueIdentifier: item.issueIdentifier } : {}),
    ...(item.artifactSource ? { artifactSource: item.artifactSource } : {}),
    ...(item.artifactSourceId ? { artifactSourceId: item.artifactSourceId } : {}),
    ...(item.href ? { href: item.href } : {}),
  }));
}

export async function attachProjectContextInTransaction(
  tx: Db,
  input: {
    companyId: string;
    projectId: string;
    actor: AuthorizationActor;
    createdByUserId: string | null;
    createdByAgentId: string | null;
    actorInfo?: ProjectContextActivityActor;
    postCommitActivityPublications?: ActivityPublication[];
    context: ProjectContextInput;
  },
): Promise<{ fileCount: number; chatCount: number; artifactCount: number }> {
  const {
    companyId,
    projectId,
    actor,
    createdByUserId,
    createdByAgentId,
    actorInfo,
    postCommitActivityPublications,
    context,
  } = input;
  const access = authorizationService(tx);
  const issuesSvc = issueService(tx);

  let fileCount = 0;
  let chatCount = 0;
  let artifactCount = 0;

  const fileUploads = context.fileUploads ?? [];
  if (fileUploads.length > 0) {
    const assetIds = [...new Set(fileUploads.map((f) => f.assetId))].sort();
    const lockKeys = assetIds.map((assetId) => `project-context-asset:${companyId}:${assetId}`);
    // Acquire all advisory locks in deterministic sorted order in a single statement
    // so concurrent transactions never deadlock and batches never issue per-item queries.
    await tx.execute(
      sql`with ordered_keys as materialized (
        select k
        from unnest(${sql.param(lockKeys)}::text[]) with ordinality as t(k, ord)
        order by ord
      )
      select pg_advisory_xact_lock(hashtextextended(k, 0))
      from ordered_keys`,
    );

    const [assetRows, existingBindings, existingIssueAttachments] = await Promise.all([
      tx
        .select()
        .from(assets)
        .where(and(eq(assets.companyId, companyId), inUuidArray(assets.id, assetIds))),
      tx
        .select({ assetId: projectContextItems.assetId, projectId: projectContextItems.projectId })
        .from(projectContextItems)
        .where(
          and(
            eq(projectContextItems.companyId, companyId),
            inUuidArray(projectContextItems.assetId, assetIds),
          ),
        ),
      tx
        .select({ assetId: issueAttachments.assetId })
        .from(issueAttachments)
        .where(
          and(
            eq(issueAttachments.companyId, companyId),
            inUuidArray(issueAttachments.assetId, assetIds),
          ),
        ),
    ]);

    const assetsById = new Map(assetRows.map((row) => [row.id, row]));
    const boundElsewhere = new Set(
      existingBindings.filter((row) => row.projectId !== projectId).map((row) => row.assetId),
    );
    const boundHere = new Set(
      existingBindings.filter((row) => row.projectId === projectId).map((row) => row.assetId),
    );
    const issueBoundAssets = new Set(existingIssueAttachments.map((row) => row.assetId));

    const values: Array<typeof projectContextItems.$inferInsert> = [];
    const seenInBatch = new Set<string>();
    for (const upload of fileUploads) {
      const asset = assetsById.get(upload.assetId);
      if (!asset) {
        throw unprocessable(`Uploaded file ${upload.assetId} was not found in this company`);
      }
      const parts = asset.objectKey.split("/");
      const isProjectNamespace =
        parts[1] === "assets" &&
        parts[2] === "projects" &&
        (parts[3] === "drafts" || parts[3] === projectId);
      if (!isProjectNamespace) {
        throw forbidden("Only project context uploads can be attached as project files");
      }
      if (!isActorDraftAssetOwner(actor, asset)) {
        throw forbidden("You do not have permission to attach this uploaded file");
      }
      if (boundElsewhere.has(asset.id) || issueBoundAssets.has(asset.id)) {
        throw forbidden("Uploaded file is already attached to another resource");
      }
      if (boundHere.has(asset.id) || seenInBatch.has(asset.id)) {
        continue;
      }
      seenInBatch.add(asset.id);
      const relativePath = sanitizeRelativePath(upload.relativePath) ?? sanitizeRelativePath(asset.originalFilename);
      const displayTitle =
        upload.title?.trim() ||
        asset.originalFilename?.trim() ||
        relativePath?.split("/").pop() ||
        "Uploaded file";
      values.push({
        companyId,
        projectId,
        kind: "file",
        title: displayTitle.slice(0, 500),
        assetId: asset.id,
        relativePath,
        metadata: {
          contentType: asset.contentType,
          byteSize: asset.byteSize,
          ...(relativePath && relativePath.includes("/")
            ? { folderName: relativePath.split("/")[0] }
            : {}),
        },
        createdByUserId,
        createdByAgentId,
      });
    }

    if (values.length > 0) {
      try {
        await tx.insert(projectContextItems).values(values);
      } catch (error) {
        if (isUniqueConstraintViolation(error, "project_context_items_asset_uq")) {
          throw forbidden("Uploaded file is already attached to another resource");
        }
        throw error;
      }
      fileCount = values.length;
    }
  }

  const chatIssueIds = [...new Set(context.chatIssueIds ?? [])];
  if (chatIssueIds.length > 0) {
    const [issueRows, readDecisions] = await Promise.all([
      tx
        .select({
          id: issues.id,
          title: issues.title,
          scope: issues.scope,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          projectId: issues.projectId,
          goalId: issues.goalId,
          identifier: issues.identifier,
        })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), inUuidArray(issues.id, chatIssueIds)))
        // Start the single-rowset select before multi-step authorization reads so
        // it always settles first on the shared transaction connection.
        .execute(),
      access.decideReads(
        actor,
        chatIssueIds.map((issueId) => ({ type: "issue" as const, companyId, issueId })),
        { requireExistingIssues: true },
      ),
    ]);

    const issuesById = new Map(issueRows.map((row) => [row.id, row]));

    const movableBoardIssueIds: string[] = [];
    const values: Array<typeof projectContextItems.$inferInsert> = [];
    for (let index = 0; index < chatIssueIds.length; index += 1) {
      const issueId = chatIssueIds[index]!;
      const issue = issuesById.get(issueId);
      const read = Boolean(readDecisions[index]?.allowed);
      if (!issue || !read) {
        throw unprocessable("One or more selected chats or tasks could not be accessed");
      }
      values.push({
        companyId,
        projectId,
        kind: "chat",
        title: issue.title,
        issueId: issue.id,
        metadata: {
          identifier: issue.identifier,
          scope: issue.scope,
        },
        createdByUserId,
        createdByAgentId,
      });
      if (issue.scope === "board" && issue.projectId === null) {
        movableBoardIssueIds.push(issue.id);
      }
    }

    // Move eligible projectless board tasks BEFORE inserting project_context_items so the
    // company privacy advisory lock and issue row locks are acquired before any FK lock on issues.
    if (movableBoardIssueIds.length > 0) {
      const updateDecisions = await access.decideIssueActions(
        actor,
        "issue:mutate",
        movableBoardIssueIds.map((issueId) => {
          const issue = issuesById.get(issueId)!;
          return {
            type: "issue" as const,
            companyId,
            issueId,
            status: issue.status,
            assigneeAgentId: issue.assigneeAgentId,
            assigneeUserId: issue.assigneeUserId,
          };
        }),
      );
      const allowedMoveIds = movableBoardIssueIds.filter((_, index) => updateDecisions[index]?.allowed);
      if (allowedMoveIds.length > 0) {
        await issuesSvc.assignUnassignedBoardIssuesToProject(
          {
            companyId,
            projectId,
            issueIds: allowedMoveIds,
            actor: {
              actorType: actorInfo?.actorType ?? (createdByAgentId ? "agent" : "user"),
              actorId: actorInfo?.actorId ?? createdByUserId ?? createdByAgentId ?? "system",
              userId: createdByUserId,
              agentId: actorInfo?.agentId ?? createdByAgentId ?? null,
              runId: actorInfo?.runId ?? actor.runId ?? null,
              authSource: actor.source ?? actorInfo?.actorSource ?? null,
              agentApiKeyId: actorInfo?.agentApiKeyId ?? null,
            },
            activitySource: "project_context_attach",
          },
          tx,
          postCommitActivityPublications,
        );
      }
    }

    if (values.length > 0) {
      await tx.insert(projectContextItems).values(values).onConflictDoNothing();
      chatCount = values.length;
    }
  }

  const artifacts = context.artifacts ?? [];
  if (artifacts.length > 0) {
    const artifactIssueIds = [...new Set(artifacts.map((a) => a.issueId))];
    const [issueRows, readDecisions] = await Promise.all([
      tx
        .select({ id: issues.id, identifier: issues.identifier })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), inUuidArray(issues.id, artifactIssueIds)))
        // Start the single-rowset select before multi-step authorization reads so
        // it always settles first on the shared transaction connection.
        .execute(),
      access.decideReads(
        actor,
        artifactIssueIds.map((issueId) => ({ type: "issue" as const, companyId, issueId })),
        { requireExistingIssues: true },
      ),
    ]);
    const artifactIssuesById = new Map(issueRows.map((row) => [row.id, row]));
    const readableIssueIds = new Set<string>();
    for (let index = 0; index < artifactIssueIds.length; index += 1) {
      if (readDecisions[index]?.allowed) {
        readableIssueIds.add(artifactIssueIds[index]!);
      }
    }

    const docIds = artifacts.filter((a) => a.source === "document").map((a) => a.sourceId);
    const attIds = artifacts.filter((a) => a.source === "attachment").map((a) => a.sourceId);
    const wpIds = artifacts.filter((a) => a.source === "work_product").map((a) => a.sourceId);

    const [docRows, attRows, wpRows] = await Promise.all([
      docIds.length > 0
        ? tx
            .select({
              documentId: issueDocuments.documentId,
              issueId: issueDocuments.issueId,
              title: documents.title,
              key: issueDocuments.key,
            })
            .from(issueDocuments)
            .innerJoin(documents, eq(documents.id, issueDocuments.documentId))
            .where(
              and(
                eq(issueDocuments.companyId, companyId),
                inUuidArray(issueDocuments.documentId, docIds),
              ),
            )
        : Promise.resolve([]),
      attIds.length > 0
        ? tx
            .select({
              id: issueAttachments.id,
              issueId: issueAttachments.issueId,
              originalFilename: assets.originalFilename,
              contentType: assets.contentType,
            })
            .from(issueAttachments)
            .innerJoin(assets, eq(assets.id, issueAttachments.assetId))
            .where(
              and(
                eq(issueAttachments.companyId, companyId),
                inUuidArray(issueAttachments.id, attIds),
              ),
            )
        : Promise.resolve([]),
      wpIds.length > 0
        ? tx
            .select({
              id: issueWorkProducts.id,
              issueId: issueWorkProducts.issueId,
              title: issueWorkProducts.title,
              type: issueWorkProducts.type,
            })
            .from(issueWorkProducts)
            .where(
              and(
                eq(issueWorkProducts.companyId, companyId),
                inUuidArray(issueWorkProducts.id, wpIds),
              ),
            )
        : Promise.resolve([]),
    ]);

    const docsByKey = new Map(docRows.map((row) => [`${row.issueId}:${row.documentId}`, row]));
    const attsByKey = new Map(attRows.map((row) => [`${row.issueId}:${row.id}`, row]));
    const wpsByKey = new Map(wpRows.map((row) => [`${row.issueId}:${row.id}`, row]));

    const values: Array<typeof projectContextItems.$inferInsert> = [];
    for (const artifact of artifacts) {
      const artifactIssue = artifactIssuesById.get(artifact.issueId);
      if (!artifactIssue || !readableIssueIds.has(artifact.issueId)) {
        throw unprocessable("One or more selected artifacts could not be accessed");
      }
      const key = `${artifact.issueId}:${artifact.sourceId}`;
      const issueRef = encodeURIComponent(artifactIssue.identifier ?? artifact.issueId);
      let resolvedTitle = artifact.title?.trim() ?? "";
      let fallbackHref: string;
      if (artifact.source === "document") {
        const doc = docsByKey.get(key);
        if (!doc) throw unprocessable("Selected document artifact was not found");
        resolvedTitle = resolvedTitle || doc.title || doc.key || "Document";
        fallbackHref = `/issues/${issueRef}#document-${encodeURIComponent(doc.key)}`;
      } else if (artifact.source === "attachment") {
        const att = attsByKey.get(key);
        if (!att) throw unprocessable("Selected attachment artifact was not found");
        resolvedTitle = resolvedTitle || att.originalFilename || "Attachment";
        fallbackHref = `/issues/${issueRef}#attachment-${encodeURIComponent(att.id)}`;
      } else {
        const wp = wpsByKey.get(key);
        if (!wp) throw unprocessable("Selected work product artifact was not found");
        resolvedTitle = resolvedTitle || wp.title || wp.type || "Artifact";
        fallbackHref = `/issues/${issueRef}#work-product-${encodeURIComponent(wp.id)}`;
      }
      const resolvedHref = artifact.href?.trim() || fallbackHref;

      values.push({
        companyId,
        projectId,
        kind: "artifact",
        title: resolvedTitle.slice(0, 500),
        issueId: artifact.issueId,
        artifactSource: artifact.source,
        artifactSourceId: artifact.sourceId,
        metadata: {
          ...(artifact.mediaKind ? { mediaKind: artifact.mediaKind } : {}),
          href: resolvedHref,
        },
        createdByUserId,
        createdByAgentId,
      });
    }

    if (values.length > 0) {
      await tx.insert(projectContextItems).values(values).onConflictDoNothing();
      artifactCount = values.length;
    }
  }

  return { fileCount, chatCount, artifactCount };
}

export async function removeProjectContextItem(
  db: Db,
  companyId: string,
  projectId: string,
  itemId: string,
) {
  const [deleted] = await db
    .delete(projectContextItems)
    .where(
      and(
        eq(projectContextItems.companyId, companyId),
        eq(projectContextItems.projectId, projectId),
        eq(projectContextItems.id, itemId),
      ),
    )
    .returning();
  return deleted ?? null;
}

export async function removeProjectContextFolder(
  db: Db,
  companyId: string,
  projectId: string,
  rawFolderName: string,
): Promise<{ folder: string; deletedCount: number } | null> {
  const normalized = rawFolderName.trim().replace(/^\/+|\/+$/g, "");
  if (
    !normalized ||
    normalized.includes("/") ||
    normalized.includes("\\") ||
    normalized === "." ||
    normalized === ".."
  ) {
    return null;
  }
  const deleted = await db
    .delete(projectContextItems)
    .where(
      and(
        eq(projectContextItems.companyId, companyId),
        eq(projectContextItems.projectId, projectId),
        eq(projectContextItems.kind, "file"),
        sql`position('/' in ${projectContextItems.relativePath}) > 0`,
        sql`split_part(${projectContextItems.relativePath}, '/', 1) = ${normalized}`,
      ),
    )
    .returning({ id: projectContextItems.id });
  return { folder: normalized, deletedCount: deleted.length };
}
