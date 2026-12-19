import { and, eq } from "drizzle-orm";
import {
  agents,
  heartbeatRuns,
  issues,
  projects,
  type RecordColumnRow,
} from "@paperclipai/db";
import {
  projectRecordPropertiesOutput,
  type CompanyRecord,
  type CompanyRecordDetail,
  type RecordChangeEntryDiff,
  type RecordColumnKind,
  type RecordDocumentSummary,
  type RecordHydratedAttachment,
  type SourceTrustMetadata,
} from "@paperclipai/shared";
import { readObject } from "../../lib/objects.js";
import type { AuthorizationActor } from "../authorization.js";
import {
  buildLowTrustSourceTrust,
  isLowTrustQuarantined,
  LOW_TRUST_QUARANTINED_BODY,
} from "../source-trust.js";
import { resolveCoreTrustPreset } from "../trust-preset-resolver.js";
import type { DbOrTx, RecordServiceActor } from "./common.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const UNTRUSTED_RECORD_COLUMN_KINDS: ReadonlySet<RecordColumnKind> = new Set<RecordColumnKind>([
  "text",
  "url",
  "email",
  "json",
  "files",
]);

export interface ResolvedRecordAgentTrust {
  agentRole: string | null;
  trustPreset: "standard" | "low_trust_review";
  isPositivelyLowTrust: boolean;
  unverifiedRun: boolean;
  sourceIssueId: string | null;
  trustDeniedDetail: string | null;
}

export async function resolveAgentTrustForRecords(
  db: DbOrTx,
  authActor: AuthorizationActor,
  companyId: string,
): Promise<ResolvedRecordAgentTrust> {
  const agentId = authActor.type === "agent" ? (authActor.agentId ?? null) : null;
  const rawRunId = authActor.type === "agent" ? (authActor.runId ?? null) : null;
  const runId = rawRunId && UUID_RE.test(rawRunId) ? rawRunId : null;

  const [agent, run] = await Promise.all([
    agentId
      ? db
          .select({
            role: agents.role,
            companyId: agents.companyId,
            permissions: agents.permissions,
          })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
    runId
      ? db
          .select({
            companyId: heartbeatRuns.companyId,
            agentId: heartbeatRuns.agentId,
            issueId: heartbeatRuns.issueId,
            contextSnapshot: heartbeatRuns.contextSnapshot,
          })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);

  const agentRole = agent?.role ?? null;
  const unverifiedRun = Boolean(
    runId && (!run || run.companyId !== companyId || !agentId || run.agentId !== agentId),
  );
  const verifiedRun = unverifiedRun ? null : run;

  const runContext = readObject(verifiedRun?.contextSnapshot);
  const runExecutionPolicy = readObject(runContext?.executionPolicy);
  const candidateIssueId =
    verifiedRun?.issueId ??
    (typeof runContext?.issueId === "string" && UUID_RE.test(runContext.issueId)
      ? runContext.issueId
      : typeof runContext?.taskId === "string" && UUID_RE.test(runContext.taskId)
        ? runContext.taskId
        : null);

  const issue = candidateIssueId
    ? await db
        .select({
          companyId: issues.companyId,
          projectId: issues.projectId,
          executionPolicy: issues.executionPolicy,
        })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, candidateIssueId)))
        .limit(1)
        .then((rows) => rows[0] ?? null)
    : null;

  const project = issue?.projectId
    ? await db
        .select({
          companyId: projects.companyId,
          executionWorkspacePolicy: projects.executionWorkspacePolicy,
        })
        .from(projects)
        .where(and(eq(projects.companyId, companyId), eq(projects.id, issue.projectId)))
        .limit(1)
        .then((rows) => rows[0] ?? null)
    : null;

  const resolution = resolveCoreTrustPreset({
    companyId,
    agent,
    project,
    issue,
    run: verifiedRun
      ? {
          companyId: verifiedRun.companyId,
          executionPolicy: runExecutionPolicy,
        }
      : null,
  });

  if (resolution.kind === "denied") {
    return {
      agentRole,
      trustPreset: "low_trust_review",
      isPositivelyLowTrust: false,
      unverifiedRun,
      sourceIssueId: candidateIssueId,
      trustDeniedDetail: resolution.detail,
    };
  }

  if (resolution.kind === "low_trust_review") {
    return {
      agentRole,
      trustPreset: "low_trust_review",
      isPositivelyLowTrust: !unverifiedRun,
      unverifiedRun,
      sourceIssueId: candidateIssueId ?? resolution.boundary.rootIssueId ?? null,
      trustDeniedDetail: null,
    };
  }

  return {
    agentRole,
    trustPreset: "standard",
    isPositivelyLowTrust: false,
    unverifiedRun,
    sourceIssueId: candidateIssueId,
    trustDeniedDetail: null,
  };
}

export function isLowTrustRecordActor(actor: RecordServiceActor | undefined): boolean {
  return actor?.actorType === "agent" && actor.trustPreset === "low_trust_review";
}

export function isPositivelyLowTrustRecordActor(actor: RecordServiceActor | undefined): boolean {
  return (
    actor?.actorType === "agent" &&
    actor.trustPreset === "low_trust_review" &&
    Boolean(actor.isPositivelyLowTrust) &&
    !actor.unverifiedRun &&
    !actor.trustDeniedDetail
  );
}

export function isLowTrustRecordScopeAllowed(
  actor: RecordServiceActor,
  scopeDecision: { allowed: boolean; reason?: string },
): boolean {
  if (scopeDecision.allowed) return true;
  return (
    scopeDecision.reason === "deny_low_trust_boundary" &&
    isLowTrustRecordActor(actor) &&
    !actor.trustDeniedDetail
  );
}

export function resolveRecordWriteSourceTrust(
  actor: RecordServiceActor | undefined,
): SourceTrustMetadata | null {
  if (!isLowTrustRecordActor(actor) && !actor?.unverifiedRun) return null;
  return buildLowTrustSourceTrust({
    issueId: actor?.sourceIssueId ?? null,
    runId: actor?.runId ?? null,
    agentId: actor?.agentId ?? null,
  });
}

export function shouldRedactQuarantinedRecordForActor(
  sourceTrust: SourceTrustMetadata | null | undefined,
  actor: RecordServiceActor | undefined,
): boolean {
  if (!isLowTrustQuarantined(sourceTrust)) return false;
  if (!actor || actor.actorType !== "agent") return false;
  return !isPositivelyLowTrustRecordActor(actor);
}

export function redactQuarantinedRecordValues(
  rawValues: Readonly<Record<string, unknown>>,
  activeColumns: readonly RecordColumnRow[],
): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const col of activeColumns) {
    if (!Object.prototype.hasOwnProperty.call(rawValues, col.id)) continue;
    const val = rawValues[col.id];
    if (col.kind === "files") {
      redacted[col.id] = [];
    } else if (UNTRUSTED_RECORD_COLUMN_KINDS.has(col.kind)) {
      if (val === null || val === undefined || val === "") {
        redacted[col.id] = val;
      } else {
        redacted[col.id] = LOW_TRUST_QUARANTINED_BODY;
      }
    } else {
      redacted[col.id] = val;
    }
  }
  return redacted;
}

export function redactQuarantinedAttachmentsByColumnId(
  activeColumns: readonly RecordColumnRow[],
): Record<string, RecordHydratedAttachment[]> {
  const out: Record<string, RecordHydratedAttachment[]> = {};
  for (const col of activeColumns) {
    if (col.kind === "files") {
      out[col.id] = [];
    }
  }
  return out;
}

export function redactQuarantinedCompanyRecord(
  record: CompanyRecord,
  activeColumns: readonly RecordColumnRow[],
): CompanyRecord {
  const redactedRawValues = redactQuarantinedRecordValues(record.rawValues, activeColumns);
  const redactedAttachmentsByColumnId = redactQuarantinedAttachmentsByColumnId(activeColumns);
  const redactedProperties = projectRecordPropertiesOutput(
    activeColumns,
    redactedRawValues,
    record.relationsByColumnId ?? {},
    redactedAttachmentsByColumnId,
  );
  return {
    ...record,
    title: LOW_TRUST_QUARANTINED_BODY,
    properties: redactedProperties,
    rawValues: redactedRawValues,
    attachmentsByColumnId: redactedAttachmentsByColumnId,
    ...(record.attachments !== undefined ? { attachments: [] } : {}),
    ...(record.body !== undefined
      ? { body: record.body !== null ? LOW_TRUST_QUARANTINED_BODY : null }
      : {}),
    externalRef: record.externalRef ? { ...record.externalRef, url: null } : null,
  };
}

export function redactQuarantinedDocumentSummary(
  doc: RecordDocumentSummary | null,
): RecordDocumentSummary | null {
  if (!doc) return null;
  return {
    ...doc,
    body: LOW_TRUST_QUARANTINED_BODY,
  };
}

export function redactQuarantinedCompanyRecordDetail(
  detail: CompanyRecordDetail,
  activeColumns: readonly RecordColumnRow[],
): CompanyRecordDetail {
  const base = redactQuarantinedCompanyRecord(detail, activeColumns);
  return {
    ...detail,
    ...base,
    body: detail.body !== null ? LOW_TRUST_QUARANTINED_BODY : null,
    document: redactQuarantinedDocumentSummary(detail.document),
    attachments: [],
  };
}

export function redactQuarantinedHistoryChanges(
  changes: readonly RecordChangeEntryDiff[],
): RecordChangeEntryDiff[] {
  return changes.map((diff) => {
    if ("field" in diff) {
      if (diff.field === "title") {
        return {
          ...diff,
          from: diff.from !== null ? LOW_TRUST_QUARANTINED_BODY : null,
          to: diff.to !== null ? LOW_TRUST_QUARANTINED_BODY : null,
        };
      }
      if (diff.field === "externalRef") {
        return {
          ...diff,
          from: diff.from ? { ...diff.from, url: null } : null,
          to: diff.to ? { ...diff.to, url: null } : null,
        };
      }
      if (diff.field === "document") {
        return {
          ...diff,
          changeSummary: null,
        };
      }
      if (diff.field === "attachments") {
        return {
          ...diff,
          added: [],
          removed: [],
        };
      }
      return diff;
    }
    if (diff.kind === "files") {
      if ("added" in diff) {
        return { ...diff, added: [], removed: [] };
      }
      return { ...diff, from: [], to: [] };
    }
    if (UNTRUSTED_RECORD_COLUMN_KINDS.has(diff.kind)) {
      if ("added" in diff) {
        return { ...diff, added: [], removed: [] };
      }
      return {
        ...diff,
        from: diff.from !== null && diff.from !== undefined ? LOW_TRUST_QUARANTINED_BODY : diff.from,
        to: diff.to !== null && diff.to !== undefined ? LOW_TRUST_QUARANTINED_BODY : diff.to,
      };
    }
    return diff;
  });
}
