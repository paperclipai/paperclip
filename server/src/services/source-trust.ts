import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, documents, heartbeatRuns, issueComments, issueDocuments, issues, projects } from "@paperclipai/db";
import {
  isUuidLike,
  LOW_TRUST_REVIEW_PRESET,
  type SchemaBlock,
  type SourceTrustArtifactKind,
  type SourceTrustMetadata,
} from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { forbidden } from "../errors.js";
import { readObject } from "../lib/objects.js";
import { preparedStatement, supportsPreparedStatements } from "./prepared-statements.js";
import {
  isAgentLowTrustPreset,
  loadTeamDerivedLowTrustBoundary,
  resolveCoreTrustPreset,
} from "./trust-preset-resolver.js";

const sourceTrustAgentStatement = preparedStatement((db: Db) =>
  db
    .select({
      companyId: agents.companyId,
      permissions: agents.permissions,
    })
    .from(agents)
    .where(and(eq(agents.id, sql.placeholder("agentId")), eq(agents.companyId, sql.placeholder("companyId"))))
    .prepare("source_trust_agent"),
);

const sourceTrustProjectStatement = preparedStatement((db: Db) =>
  db
    .select({
      companyId: projects.companyId,
      executionWorkspacePolicy: projects.executionWorkspacePolicy,
    })
    .from(projects)
    .where(and(eq(projects.id, sql.placeholder("projectId")), eq(projects.companyId, sql.placeholder("companyId"))))
    .prepare("source_trust_project"),
);

const sourceTrustRunStatement = preparedStatement((db: Db) =>
  db
    .select({
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object('executionPolicy', ${heartbeatRuns.contextSnapshot}->'executionPolicy')`,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, sql.placeholder("runId")), eq(heartbeatRuns.companyId, sql.placeholder("companyId"))))
    .prepare("source_trust_run"),
);

export const LOW_TRUST_QUARANTINED_BODY =
  "[Quarantined low-trust output omitted from higher-trust agent context. A trusted reviewer can inspect and promote a sanitized artifact.]";

export type SourceTrustActor = {
  actorType: "agent" | "user";
  actorId: string;
  agentId: string | null;
  runId: string | null;
};

export type SourceTrustIssueContext = {
  id: string;
  companyId: string;
  projectId?: string | null;
  executionPolicy?: unknown;
};

export function isLowTrustQuarantined(sourceTrust: SourceTrustMetadata | null | undefined): boolean {
  return sourceTrust?.preset === LOW_TRUST_REVIEW_PRESET && sourceTrust.disposition === "quarantined";
}

export type MaterializableSchemaBlockCandidate = {
  block: SchemaBlock;
  sourceTrust?: SourceTrustMetadata | null;
  authoredInCurrentRequest?: boolean;
};

/**
 * Decides whether a schema block candidate may satisfy a completion gate (`readable`)
 * and whether it may be materialized onto higher-trust `issues.schemaBlocks` (`materializable`).
 */
export function evaluateSchemaBlockCandidateTrust(input: {
  sourceTrust?: SourceTrustMetadata | null;
  authoredInCurrentRequest?: boolean;
  actorSourceTrust?: SourceTrustMetadata | null;
}): { readable: boolean; materializable: boolean } {
  if (isLowTrustQuarantined(input.actorSourceTrust)) {
    return { readable: true, materializable: false };
  }
  if (input.authoredInCurrentRequest) {
    return { readable: true, materializable: true };
  }
  const candidateTrusted = !isLowTrustQuarantined(input.sourceTrust);
  return { readable: candidateTrusted, materializable: candidateTrusted };
}

export function selectMaterializableResultBlock<
  T extends {
    sourceTrust?: SourceTrustMetadata | null;
    authoredInCurrentRequest?: boolean;
  },
>(
  candidates: readonly T[],
  options: { actorSourceTrust?: SourceTrustMetadata | null },
): { selected: T | null; materializable: T | null } {
  for (const candidate of candidates) {
    const trust = evaluateSchemaBlockCandidateTrust({
      sourceTrust: candidate.sourceTrust,
      authoredInCurrentRequest: candidate.authoredInCurrentRequest,
      actorSourceTrust: options.actorSourceTrust,
    });
    if (!trust.readable) continue;
    return {
      selected: candidate,
      materializable: trust.materializable ? candidate : null,
    };
  }
  return { selected: null, materializable: null };
}

export function redactQuarantinedBodyForHigherTrust<T extends { body?: string | null; sourceTrust?: SourceTrustMetadata | null }>(
  value: T,
): T {
  if (!isLowTrustQuarantined(value.sourceTrust)) return value;
  return {
    ...value,
    body: LOW_TRUST_QUARANTINED_BODY,
  } as T;
}

export function sanitizeQuarantinedDocumentForHigherTrust<
  T extends {
    body?: string | null;
    title?: string | null;
    sourceTrust?: SourceTrustMetadata | null;
  },
>(doc: T): T {
  if (!isLowTrustQuarantined(doc.sourceTrust)) return doc;
  return {
    ...doc,
    ...("body" in doc && doc.body !== undefined ? { body: LOW_TRUST_QUARANTINED_BODY } : {}),
    ...("title" in doc && doc.title !== undefined && doc.title !== null ? { title: LOW_TRUST_QUARANTINED_BODY } : {}),
  } as T;
}

export function sanitizeQuarantinedRevisionForHigherTrust<
  T extends {
    body?: string | null;
    title?: string | null;
    changeSummary?: string | null;
    sourceTrust?: SourceTrustMetadata | null;
  },
>(revision: T): T {
  if (!isLowTrustQuarantined(revision.sourceTrust)) return revision;
  return {
    ...revision,
    ...("body" in revision && revision.body !== undefined ? { body: LOW_TRUST_QUARANTINED_BODY } : {}),
    ...("title" in revision && revision.title !== undefined && revision.title !== null ? { title: LOW_TRUST_QUARANTINED_BODY } : {}),
    ...("changeSummary" in revision ? { changeSummary: null } : {}),
  } as T;
}

export function stripLowTrustExecutionPolicyForPromotion(
  executionPolicy: unknown,
): Record<string, unknown> | null {
  if (!executionPolicy || typeof executionPolicy !== "object" || Array.isArray(executionPolicy)) {
    return (executionPolicy as Record<string, unknown> | null) ?? null;
  }
  const policy = { ...(executionPolicy as Record<string, unknown>) };
  const isLowTrustPresetValue = (value: unknown): boolean =>
    value === LOW_TRUST_REVIEW_PRESET ||
    (typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      (value as Record<string, unknown>).id === LOW_TRUST_REVIEW_PRESET);

  if (isLowTrustPresetValue(policy.reviewPreset)) {
    delete policy.reviewPreset;
  }

  if (
    policy.authorizationPolicy &&
    typeof policy.authorizationPolicy === "object" &&
    !Array.isArray(policy.authorizationPolicy)
  ) {
    const authPolicy = { ...(policy.authorizationPolicy as Record<string, unknown>) };
    const hadLowTrustPreset =
      authPolicy.trustPreset === LOW_TRUST_REVIEW_PRESET ||
      isLowTrustPresetValue(authPolicy.reviewPreset);
    if (authPolicy.trustPreset === LOW_TRUST_REVIEW_PRESET) {
      delete authPolicy.trustPreset;
    }
    if (isLowTrustPresetValue(authPolicy.reviewPreset)) {
      delete authPolicy.reviewPreset;
    }
    const boundary = authPolicy.trustBoundary;
    if (
      hadLowTrustPreset ||
      (typeof boundary === "object" &&
        boundary !== null &&
        !Array.isArray(boundary) &&
        (boundary as Record<string, unknown>).mode === LOW_TRUST_REVIEW_PRESET)
    ) {
      delete authPolicy.trustBoundary;
    }
    if (Object.keys(authPolicy).length === 0) {
      delete policy.authorizationPolicy;
    } else {
      policy.authorizationPolicy = authPolicy;
    }
  }

  return Object.keys(policy).length === 0 ? null : policy;
}

export function sanitizeQuarantinedWorkProductForHigherTrust<
  T extends {
    provider?: string | null;
    externalId?: string | null;
    url?: string | null;
    title?: string | null;
    summary?: string | null;
    metadata?: unknown;
    sourceTrust?: SourceTrustMetadata | null;
  },
>(workProduct: T): T {
  if (!isLowTrustQuarantined(workProduct.sourceTrust)) return workProduct;
  return {
    ...workProduct,
    ...("provider" in workProduct && workProduct.provider !== undefined
      ? { provider: "quarantined" }
      : {}),
    ...("externalId" in workProduct ? { externalId: null } : {}),
    ...("url" in workProduct ? { url: null } : {}),
    ...("title" in workProduct && workProduct.title !== undefined && workProduct.title !== null
      ? { title: LOW_TRUST_QUARANTINED_BODY }
      : {}),
    ...("summary" in workProduct && workProduct.summary !== undefined && workProduct.summary !== null
      ? { summary: LOW_TRUST_QUARANTINED_BODY }
      : {}),
    ...("metadata" in workProduct ? { metadata: null } : {}),
  } as T;
}

export function sanitizeQuarantinedCommentForHigherTrust<
  T extends {
    body: string;
    presentation?: unknown;
    metadata?: unknown;
    schemaBlocks?: unknown;
    kvLabels?: unknown;
    actorProfile?: unknown;
    sourceTrust?: SourceTrustMetadata | null;
  },
>(comment: T): T {
  if (!isLowTrustQuarantined(comment.sourceTrust)) return comment;
  return {
    ...comment,
    body: LOW_TRUST_QUARANTINED_BODY,
    presentation: null,
    metadata: null,
    ...("schemaBlocks" in comment ? { schemaBlocks: [] } : {}),
    ...("kvLabels" in comment ? { kvLabels: {} } : {}),
    ...("actorProfile" in comment ? { actorProfile: null } : {}),
  };
}

export function buildLowTrustSourceTrust(input: {
  issueId?: string | null;
  runId?: string | null;
  agentId?: string | null;
}): SourceTrustMetadata {
  return {
    preset: LOW_TRUST_REVIEW_PRESET,
    disposition: "quarantined",
    sourceIssueId: input.issueId ?? null,
    sourceRunId: input.runId ?? null,
    sourceAgentId: input.agentId ?? null,
  };
}

export function buildPromotedSourceTrust(input: {
  sourceIssueId?: string | null;
  sourceArtifactKind: SourceTrustArtifactKind;
  sourceArtifactId: string;
  promotedByActorType: "agent" | "user" | "system";
  promotedByActorId: string;
  promotedAt?: Date;
}): SourceTrustMetadata {
  return {
    preset: LOW_TRUST_REVIEW_PRESET,
    disposition: "promoted",
    sourceIssueId: input.sourceIssueId ?? null,
    promotedFrom: {
      artifactKind: input.sourceArtifactKind,
      artifactId: input.sourceArtifactId,
      issueId: input.sourceIssueId ?? null,
    },
    promotedByActorType: input.promotedByActorType,
    promotedByActorId: input.promotedByActorId,
    promotedAt: (input.promotedAt ?? new Date()).toISOString(),
  };
}

export type ActorSourceTrustResolution =
  | { kind: "standard"; sourceTrust: null }
  | { kind: "low_trust_review"; sourceTrust: SourceTrustMetadata }
  | { kind: "unverified_run"; sourceTrust: SourceTrustMetadata };

export async function resolveActorSourceTrustStateForIssue(input: {
  db: Db;
  issue: SourceTrustIssueContext;
  actor: SourceTrustActor;
}): Promise<ActorSourceTrustResolution> {
  if (input.actor.actorType !== "agent" || !input.actor.agentId) {
    return { kind: "standard", sourceTrust: null };
  }

  const usePrepared = supportsPreparedStatements(input.db);
  const [agent, project, run] = await Promise.all([
    (usePrepared
      ? sourceTrustAgentStatement(input.db).execute({
          agentId: input.actor.agentId,
          companyId: input.issue.companyId,
        })
      : input.db
          .select({
            companyId: agents.companyId,
            permissions: agents.permissions,
          })
          .from(agents)
          .where(and(eq(agents.id, input.actor.agentId), eq(agents.companyId, input.issue.companyId)))
    ).then((rows) => rows[0] ?? null),
    input.issue.projectId
      ? (usePrepared
          ? sourceTrustProjectStatement(input.db).execute({
              projectId: input.issue.projectId,
              companyId: input.issue.companyId,
            })
          : input.db
              .select({
                companyId: projects.companyId,
                executionWorkspacePolicy: projects.executionWorkspacePolicy,
              })
              .from(projects)
              .where(and(eq(projects.id, input.issue.projectId), eq(projects.companyId, input.issue.companyId)))
        ).then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
    input.actor.runId
      ? (usePrepared
          ? sourceTrustRunStatement(input.db).execute({
              runId: input.actor.runId,
              companyId: input.issue.companyId,
            })
          : input.db
              .select({
                companyId: heartbeatRuns.companyId,
                agentId: heartbeatRuns.agentId,
                contextSnapshot: heartbeatRuns.contextSnapshot,
              })
              .from(heartbeatRuns)
              .where(and(eq(heartbeatRuns.id, input.actor.runId), eq(heartbeatRuns.companyId, input.issue.companyId)))
        ).then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);

  if (input.actor.runId && (!run || run.agentId !== input.actor.agentId)) {
    // Fail closed on writes: an unknown or mismatched run cannot prove higher trust, so tag the write as quarantined.
    // Callers on read paths use `kind` via `isPositivelyLowTrustReaderForIssue` so unverifiable runs also fail closed.
    return {
      kind: "unverified_run",
      sourceTrust: buildLowTrustSourceTrust({
        issueId: input.issue.id,
        runId: input.actor.runId,
        agentId: input.actor.agentId,
      }),
    };
  }

  const runContext = readObject(run?.contextSnapshot);
  const runExecutionPolicy = readObject(runContext?.executionPolicy);
  const teamBoundary =
    agent && isAgentLowTrustPreset(input.issue.companyId, agent.permissions)
      ? await loadTeamDerivedLowTrustBoundary(input.db, {
          companyId: input.issue.companyId,
          agentId: input.actor.agentId,
        })
      : null;

  const resolution = resolveCoreTrustPreset({
    companyId: input.issue.companyId,
    agent,
    project,
    issue: {
      companyId: input.issue.companyId,
      executionPolicy: input.issue.executionPolicy,
    },
    run: run
      ? {
          companyId: run.companyId,
          executionPolicy: runExecutionPolicy,
        }
      : null,
    teamBoundary,
  });

  if (resolution.kind === "denied") {
    throw forbidden(resolution.detail);
  }
  if (resolution.kind !== "low_trust_review") {
    return { kind: "standard", sourceTrust: null };
  }
  return {
    kind: "low_trust_review",
    sourceTrust: buildLowTrustSourceTrust({
      issueId: input.issue.id,
      runId: input.actor.runId,
      agentId: input.actor.agentId,
    }),
  };
}

export async function resolveActorSourceTrustForIssue(input: {
  db: Db;
  issue: SourceTrustIssueContext;
  actor: SourceTrustActor;
}): Promise<SourceTrustMetadata | null> {
  const resolved = await resolveActorSourceTrustStateForIssue(input);
  return resolved.sourceTrust;
}

export async function isPositivelyLowTrustReaderForIssue(input: {
  db: Db;
  issue: SourceTrustIssueContext;
  actor: SourceTrustActor;
}): Promise<boolean> {
  const resolved = await resolveActorSourceTrustStateForIssue(input);
  return resolved.kind === "low_trust_review";
}

export async function redactQuarantinedActivityRowsForAgent<
  T extends { details?: Record<string, unknown> | null },
>(
  db: Db,
  actor: { type: string; agentId?: string | null; runId?: string | null },
  companyId: string,
  rows: T[],
): Promise<T[]> {
  if (actor.type !== "agent" || rows.length === 0) return rows;
  const candidateCommentIds = [
    ...new Set(
      rows
        .map((row) => {
          const details = readObject(row.details);
          const commentId = typeof details?.commentId === "string" ? details.commentId : null;
          const bodySnippet = typeof details?.bodySnippet === "string" ? details.bodySnippet : null;
          return commentId && isUuidLike(commentId) && bodySnippet && bodySnippet !== LOW_TRUST_QUARANTINED_BODY
            ? commentId
            : null;
        })
        .filter((id): id is string => id !== null),
    ),
  ];
  const candidateDocumentIds = [
    ...new Set(
      rows
        .map((row) => {
          const details = readObject(row.details);
          const documentId = typeof details?.documentId === "string" ? details.documentId : null;
          const hasUnredactedTitle =
            (typeof details?.title === "string" && details.title !== LOW_TRUST_QUARANTINED_BODY) ||
            (typeof details?.documentTitle === "string" && details.documentTitle !== LOW_TRUST_QUARANTINED_BODY);
          return documentId && isUuidLike(documentId) && hasUnredactedTitle ? documentId : null;
        })
        .filter((id): id is string => id !== null),
    ),
  ];
  if (candidateCommentIds.length === 0 && candidateDocumentIds.length === 0) return rows;

  const [commentRows, documentRows] = await Promise.all([
    candidateCommentIds.length > 0
      ? db
          .select({
            id: issueComments.id,
            sourceTrust: issueComments.sourceTrust,
            projectId: issues.projectId,
          })
          .from(issueComments)
          .leftJoin(issues, and(eq(issues.id, issueComments.issueId), eq(issues.companyId, companyId)))
          .where(and(eq(issueComments.companyId, companyId), inUuidArray(issueComments.id, candidateCommentIds)))
      : Promise.resolve([]),
    candidateDocumentIds.length > 0
      ? db
          .select({
            id: documents.id,
            sourceTrust: documents.sourceTrust,
            projectId: issues.projectId,
          })
          .from(documents)
          .leftJoin(
            issueDocuments,
            and(eq(issueDocuments.documentId, documents.id), eq(issueDocuments.companyId, companyId)),
          )
          .leftJoin(issues, and(eq(issues.id, issueDocuments.issueId), eq(issues.companyId, companyId)))
          .where(and(eq(documents.companyId, companyId), inUuidArray(documents.id, candidateDocumentIds)))
      : Promise.resolve([]),
  ]);

  const quarantinedCommentsById = new Map<string, string | null>();
  for (const comment of commentRows) {
    if (isLowTrustQuarantined(comment.sourceTrust)) {
      quarantinedCommentsById.set(comment.id, comment.projectId ?? null);
    }
  }
  const quarantinedDocumentsById = new Map<string, string | null>();
  for (const doc of documentRows) {
    if (isLowTrustQuarantined(doc.sourceTrust)) {
      quarantinedDocumentsById.set(doc.id, doc.projectId ?? null);
    }
  }
  if (quarantinedCommentsById.size === 0 && quarantinedDocumentsById.size === 0) return rows;

  const actorAgentId = actor.agentId ?? null;
  const runId = actor.runId ?? null;
  const allProjectIds = new Set<string | null>([
    ...quarantinedCommentsById.values(),
    ...quarantinedDocumentsById.values(),
  ]);
  const distinctProjectIds = [...allProjectIds].filter(
    (projectId): projectId is string => typeof projectId === "string" && isUuidLike(projectId),
  );
  const [agentRow, runRow, projectRows] = await Promise.all([
    actorAgentId
      ? db
          .select({ companyId: agents.companyId, permissions: agents.permissions })
          .from(agents)
          .where(and(eq(agents.id, actorAgentId), eq(agents.companyId, companyId)))
          .then((result) => result[0] ?? null)
      : Promise.resolve(null),
    runId
      ? db
          .select({
            companyId: heartbeatRuns.companyId,
            agentId: heartbeatRuns.agentId,
            contextSnapshot: heartbeatRuns.contextSnapshot,
          })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId)))
          .then((result) => result[0] ?? null)
      : Promise.resolve(null),
    distinctProjectIds.length > 0
      ? db
          .select({
            id: projects.id,
            companyId: projects.companyId,
            executionWorkspacePolicy: projects.executionWorkspacePolicy,
          })
          .from(projects)
          .where(and(eq(projects.companyId, companyId), inUuidArray(projects.id, distinctProjectIds)))
      : Promise.resolve([]),
  ]);
  const runVerified = !runId || (runRow !== null && runRow.agentId === actorAgentId);
  const runSnapshot = readObject(runRow?.contextSnapshot);
  const runExecutionPolicy = readObject(runSnapshot?.executionPolicy);
  const projectsById = new Map(projectRows.map((project) => [project.id, project]));
  const teamBoundary =
    actorAgentId && agentRow && isAgentLowTrustPreset(companyId, agentRow.permissions)
      ? await loadTeamDerivedLowTrustBoundary(db, { companyId, agentId: actorAgentId })
      : null;

  const redactByProjectKey = new Map<string, boolean>();
  for (const projectId of allProjectIds) {
    const key = projectId ?? "";
    if (!actorAgentId || !runVerified) {
      redactByProjectKey.set(key, true);
      continue;
    }
    const projectRow = projectId ? (projectsById.get(projectId) ?? null) : null;
    const resolution = resolveCoreTrustPreset({
      companyId,
      agent: agentRow,
      project: projectRow,
      run: runRow ? { companyId: runRow.companyId, executionPolicy: runExecutionPolicy } : null,
      teamBoundary,
    });
    redactByProjectKey.set(key, resolution.kind !== "low_trust_review");
  }

  let changed = false;
  const nextRows = rows.map((row) => {
    const details = readObject(row.details);
    if (!details) return row;
    let nextDetails: Record<string, unknown> | null = null;
    const commentId = typeof details.commentId === "string" ? details.commentId : null;
    if (commentId && quarantinedCommentsById.has(commentId)) {
      const projectKey = quarantinedCommentsById.get(commentId) ?? "";
      if (redactByProjectKey.get(projectKey) ?? true) {
        nextDetails = { ...details, bodySnippet: LOW_TRUST_QUARANTINED_BODY };
      }
    }
    const documentId = typeof details.documentId === "string" ? details.documentId : null;
    if (documentId && quarantinedDocumentsById.has(documentId)) {
      const projectKey = quarantinedDocumentsById.get(documentId) ?? "";
      if (redactByProjectKey.get(projectKey) ?? true) {
        nextDetails = {
          ...(nextDetails ?? details),
          ...(typeof details.title === "string" ? { title: LOW_TRUST_QUARANTINED_BODY } : {}),
          ...(typeof details.documentTitle === "string" ? { documentTitle: LOW_TRUST_QUARANTINED_BODY } : {}),
        };
      }
    }
    if (!nextDetails) return row;
    changed = true;
    return { ...row, details: nextDetails };
  });
  return changed ? nextRows : rows;
}
