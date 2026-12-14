import {
  createCoordinatedTasksSchema,
  decideRecordReviewSchema,
  inspectWorkFrontierQuerySchema,
  requestRecordReviewSchema,
  setRecordRequirementsSchema,
  updateRequirementSchema,
  upsertRequirementSchema,
  type CompanyRecordDetail,
  type CreateCoordinatedTasksResponse,
  type InspectWorkFrontierResponse,
  type RecordDatabaseDetail,
  type RecordRequirementDto,
  type RequirementDto,
} from "@paperclipai/shared";
import { z } from "zod";
import { badRequest, HttpError } from "../errors.js";
import { fetchPaperclipApi } from "./paperclip-api-loopback.js";
import { RECORD_TOOL_UUID_RE, recordHref } from "./record-tools-schemas.js";

export const COORDINATION_TOOL_NAMES = [
  "upsert_requirement",
  "set_record_requirements",
  "inspect_work_frontier",
  "create_coordinated_tasks",
] as const;

export type CoordinationToolName = (typeof COORDINATION_TOOL_NAMES)[number];

export function isCoordinationTool(name: string): name is CoordinationToolName {
  return (COORDINATION_TOOL_NAMES as readonly string[]).includes(name);
}

export interface CoordinationToolInput {
  name: CoordinationToolName;
  arguments: unknown;
  apiUrl: string;
  token: string;
  companyId: string;
  issueId: string;
  agentId?: string | null;
  runId?: string | null;
  companyPrefix?: string | null;
}

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type ApiCall = <T = unknown>(method: HttpMethod, path: string, body?: unknown) => Promise<T>;

function createApiCaller(
  input: { apiUrl: string; token: string; runId?: string | null },
  fetcher: typeof fetch,
): ApiCall {
  const headers = input.runId ? { "X-Paperclip-Run-Id": input.runId } : undefined;
  return async <T = unknown>(method: HttpMethod, path: string, body?: unknown): Promise<T> => {
    const response = await fetchPaperclipApi({
      apiUrl: input.apiUrl,
      token: input.token,
      method,
      path,
      body,
      headers,
      fetcher,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new HttpError(
        response.status,
        typeof result?.error === "string"
          ? result.error
          : `Coordination tool request failed (${response.status})`,
        typeof result?.code === "string" ? { code: result.code } : undefined,
      );
    }
    return result as T;
  };
}

function requirementHref(prefix: string | null | undefined, requirementId: string): string | null {
  return prefix ? `/${encodeURIComponent(prefix)}/requirements/${encodeURIComponent(requirementId)}` : null;
}

async function resolveDatabaseId(
  call: ApiCall,
  companyId: string,
  dbRef: string,
): Promise<string> {
  const trimmed = dbRef.trim();
  if (RECORD_TOOL_UUID_RE.test(trimmed)) return trimmed;
  const detail = await call<RecordDatabaseDetail>(
    "GET",
    `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(trimmed)}`,
  );
  return detail.id;
}

async function resolveRecordId(
  call: ApiCall,
  companyId: string,
  recordRef: string,
  databaseRef?: string,
): Promise<string> {
  const trimmed = recordRef.trim();
  if (RECORD_TOOL_UUID_RE.test(trimmed)) return trimmed;
  if (!databaseRef?.trim()) {
    throw badRequest("Provide 'database' when referencing a record by recordKey instead of UUID");
  }
  const detail = await call<CompanyRecordDetail>(
    "GET",
    `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(databaseRef.trim())}/records/${encodeURIComponent(trimmed)}`,
  );
  return detail.id;
}

const upsertRequirementToolInput = z
  .object({
    requirementId: z.string().uuid().optional(),
    key: z.string().trim().min(1).max(120).optional(),
    title: z.string().trim().min(1).max(300).optional(),
    kind: z.enum(["existence", "state", "quantity", "quality", "temporal"]).optional(),
    strength: z.enum(["required", "expected", "optional"]).optional(),
    scope: z.enum(["reusable", "record_local"]).optional(),
    responsibilityId: z.string().uuid().nullable().optional(),
    database: z.string().trim().min(1).max(200).nullable().optional(),
    localRecordId: z.string().uuid().nullable().optional(),
    description: z.string().max(50_000).nullable().optional(),
    blocksWhenCel: z.string().nullable().optional(),
    predicate: z.record(z.string(), z.unknown()).nullable().optional(),
    reviewConfig: z.record(z.string(), z.unknown()).nullable().optional(),
    autoAttach: z.record(z.string(), z.unknown()).nullable().optional(),
    archived: z.boolean().optional(),
  })
  .strict();

const setRecordRequirementsToolInput = z
  .object({
    record: z.string().trim().min(1).max(200),
    database: z.string().trim().min(1).max(200).optional(),
    mode: z.enum(["merge", "replace"]).optional(),
    items: z.array(z.record(z.string(), z.unknown())).max(100).optional(),
    requestReview: z.record(z.string(), z.unknown()).optional(),
    reviewDecision: z
      .object({
        recordRequirementId: z.string().uuid().optional(),
        requirementKey: z.string().trim().min(1).max(120).optional(),
        decision: z.enum(["approved", "changes_requested", "waived"]),
        note: z.string().max(4000).nullable().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export async function callCoordinationTool(
  input: CoordinationToolInput,
  fetcher: typeof fetch = fetch,
) {
  const call = createApiCaller(input, fetcher);
  const companyId = input.companyId;

  switch (input.name) {
    case "upsert_requirement": {
      const parsed = upsertRequirementToolInput.parse(input.arguments ?? {});

      if (parsed.requirementId && !parsed.key && !parsed.kind) {
        const patchBody = updateRequirementSchema.parse({
          ...(parsed.title !== undefined ? { title: parsed.title } : {}),
          ...(parsed.description !== undefined ? { description: parsed.description } : {}),
          ...(parsed.strength !== undefined ? { strength: parsed.strength } : {}),
          ...(parsed.blocksWhenCel !== undefined ? { blocksWhenCel: parsed.blocksWhenCel } : {}),
          ...(parsed.predicate !== undefined ? { predicate: parsed.predicate } : {}),
          ...(parsed.reviewConfig !== undefined ? { reviewConfig: parsed.reviewConfig } : {}),
          ...(parsed.archived !== undefined ? { archived: parsed.archived } : {}),
        });
        const res = await call<{ requirement: RequirementDto }>(
          "PATCH",
          `/companies/${encodeURIComponent(companyId)}/requirements/${encodeURIComponent(parsed.requirementId)}`,
          patchBody,
        );
        return {
          requirement: res.requirement,
          href: requirementHref(input.companyPrefix, res.requirement.id),
        };
      }

      const ownerDatabaseId =
        parsed.database === null
          ? null
          : parsed.database
            ? await resolveDatabaseId(call, companyId, parsed.database)
            : undefined;

      let autoAttach: Record<string, unknown> | null | undefined = parsed.autoAttach;
      if (autoAttach && typeof autoAttach.database === "string") {
        const { database: attachDbRef, ...rest } = autoAttach;
        const resolvedAttachDbId = await resolveDatabaseId(call, companyId, attachDbRef);
        autoAttach = { ...rest, databaseId: resolvedAttachDbId };
      }

      const body = upsertRequirementSchema.parse({
        ...(parsed.requirementId ? { requirementId: parsed.requirementId } : {}),
        ...(parsed.scope ? { scope: parsed.scope } : {}),
        ...(parsed.responsibilityId !== undefined
          ? { ownerResponsibilityId: parsed.responsibilityId }
          : {}),
        ...(ownerDatabaseId !== undefined ? { ownerDatabaseId } : {}),
        ...(parsed.localRecordId !== undefined ? { localRecordId: parsed.localRecordId } : {}),
        key: parsed.key,
        title: parsed.title,
        ...(parsed.description !== undefined ? { description: parsed.description } : {}),
        kind: parsed.kind,
        ...(parsed.strength ? { strength: parsed.strength } : {}),
        ...(parsed.blocksWhenCel !== undefined ? { blocksWhenCel: parsed.blocksWhenCel } : {}),
        ...(parsed.predicate !== undefined ? { predicate: parsed.predicate } : {}),
        ...(parsed.reviewConfig !== undefined ? { reviewConfig: parsed.reviewConfig } : {}),
        ...(autoAttach !== undefined ? { autoAttach } : {}),
      });

      const res = await call<{ requirement: RequirementDto }>(
        "POST",
        `/companies/${encodeURIComponent(companyId)}/requirements`,
        body,
      );
      return {
        requirement: res.requirement,
        href: requirementHref(input.companyPrefix, res.requirement.id),
      };
    }

    case "set_record_requirements": {
      const parsed = setRecordRequirementsToolInput.parse(input.arguments ?? {});
      const recordId = await resolveRecordId(call, companyId, parsed.record, parsed.database);

      if (!parsed.items?.length && !parsed.requestReview && !parsed.reviewDecision) {
        throw badRequest("Specify at least one of items, requestReview, or reviewDecision");
      }

      let latestRequirements: RecordRequirementDto[] | undefined;

      if (parsed.items && parsed.items.length > 0) {
        const body = setRecordRequirementsSchema.parse({
          mode: parsed.mode ?? "merge",
          items: parsed.items,
        });
        const res = await call<{ requirements: RecordRequirementDto[] }>(
          "PUT",
          `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/requirements`,
          body,
        );
        latestRequirements = res.requirements;
      }

      if (parsed.requestReview) {
        const reviewBody = requestRecordReviewSchema.parse(parsed.requestReview);
        const res = await call<{ requirements: RecordRequirementDto[] }>(
          "POST",
          `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/reviews/request`,
          reviewBody,
        );
        latestRequirements = res.requirements;
      }

      if (parsed.reviewDecision) {
        let targetRrId = parsed.reviewDecision.recordRequirementId;
        if (!targetRrId && parsed.reviewDecision.requirementKey) {
          const current =
            latestRequirements ??
            (
              await call<{ requirements: RecordRequirementDto[] }>(
                "GET",
                `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/requirements`,
              )
            ).requirements;
          const match = current.find(
            (r) => r.requirement.key === parsed.reviewDecision!.requirementKey,
          );
          if (!match) {
            throw badRequest(
              `Requirement '${parsed.reviewDecision.requirementKey}' is not attached to record ${recordId}`,
            );
          }
          targetRrId = match.id;
        }
        if (!targetRrId) {
          throw badRequest(
            "reviewDecision requires recordRequirementId or requirementKey",
          );
        }

        const decisionBody = decideRecordReviewSchema.parse({
          decision: parsed.reviewDecision.decision,
          note: parsed.reviewDecision.note ?? null,
        });
        await call<{ recordRequirement: RecordRequirementDto }>(
          "POST",
          `/companies/${encodeURIComponent(companyId)}/record-requirements/${encodeURIComponent(targetRrId)}/review-decision`,
          decisionBody,
        );
      }

      const finalRes = await call<{ requirements: RecordRequirementDto[] }>(
        "GET",
        `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/requirements`,
      );

      return {
        recordId,
        href: recordHref(input.companyPrefix, recordId),
        requirements: finalRes.requirements,
      };
    }

    case "inspect_work_frontier": {
      const query = inspectWorkFrontierQuerySchema.parse(input.arguments ?? {});
      const params = new URLSearchParams();
      if (query.responsibilityId) params.set("responsibilityId", query.responsibilityId);
      if (query.database) params.set("database", query.database);
      if (query.recordId) params.set("recordId", query.recordId);
      params.set("depth", String(query.depth));

      return call<InspectWorkFrontierResponse>(
        "GET",
        `/companies/${encodeURIComponent(companyId)}/coordination/frontier?${params.toString()}`,
      );
    }

    case "create_coordinated_tasks": {
      const body = createCoordinatedTasksSchema.parse(input.arguments ?? {});
      return call<CreateCoordinatedTasksResponse>(
        "POST",
        `/companies/${encodeURIComponent(companyId)}/coordination/tasks`,
        body,
      );
    }
  }
}
