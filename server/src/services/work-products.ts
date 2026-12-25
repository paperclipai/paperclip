import { notifyNativeStatusReassessment } from "./native-status-reassessment-notifications.js";
import { assertAgentInteraction } from "./agent-interaction-policy.js";
import { notifyApprovalQueueWork } from "./approval-work-notifications.js";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { preparedStatement, supportsPreparedStatements } from "./prepared-statements.js";
import { executionWorkspaces, heartbeatRunEvents, issues, issueWorkProducts, workspaceRuntimeServices } from "@paperclipai/db";
import type { IssueWorkProduct } from "@paperclipai/shared";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { unprocessable } from "../errors.js";
import { insertRowsInChunks } from "./batch-insert.js";
import { notifyTerminalWorkspaceWork } from "./terminal-workspace-work.js";
import {
  createPullRequestMergeDetailsResolver,
  extractGitHubPullRequestReferences,
  type PullRequestMergeDetailsResolver,
} from "./github-pull-request-merge.js";
import {
  createGitHubCommitDiffDetailsResolver,
  extractGitHubCommitReference,
  type GitHubCommitDiffDetailsResolver,
} from "./github-commit-details.js";
import type { ImportIssueWorkProductRow } from "./import-write-types.js";
import { emitArtifactCreatedAfterCommit } from "./product-telemetry.js";
import { logger } from "../middleware/logger.js";

type IssueWorkProductRow = typeof issueWorkProducts.$inferSelect;
type WorkProductTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function lockWorkProductIssues(tx: WorkProductTransaction, scopes: Array<{ companyId: string; issueId: string }>) {
  const unique = [...new Map(scopes.map(scope => [`${scope.companyId}:${scope.issueId}`, scope])).values()];
  const rows = await tx.select({ id: issues.id }).from(issues).where(or(...unique.map(scope =>
    and(eq(issues.id, scope.issueId), eq(issues.companyId, scope.companyId)))))
    .orderBy(issues.id).for("update");
  if (rows.length !== unique.length) throw unprocessable("Work product tasks must exist in their bound companies.");
}

async function validateExecutionWorkspace(
  tx: WorkProductTransaction,
  companyId: string,
  executionWorkspaceId: string | null | undefined,
): Promise<void> {
  if (!executionWorkspaceId) return;
  const [workspace] = await tx
    .select({ id: executionWorkspaces.id })
    .from(executionWorkspaces)
    .where(and(
      eq(executionWorkspaces.id, executionWorkspaceId),
      eq(executionWorkspaces.companyId, companyId),
    ))
    // Keep a concurrent delete from invalidating the reference before the write.
    .for("key share");
  if (!workspace) {
    throw unprocessable(
      "executionWorkspaceId must identify an execution workspace in this company. " +
      "Project workspace IDs are not execution workspace IDs. Omit this field when no execution workspace is available.",
    );
  }
}

export interface WorkProductDiffSummary {
  additions: number | null;
  deletions: number | null;
  changedFiles: number;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function workProductDiffSummaryFromEventPayload(payload: unknown): WorkProductDiffSummary | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const outer = payload as Record<string, unknown>;
  const wrappedEvent = outer.prpEvent && typeof outer.prpEvent === "object" && !Array.isArray(outer.prpEvent)
    ? outer.prpEvent as Record<string, unknown>
    : null;
  const eventPayload = wrappedEvent?.payload ?? (outer.schema === "paperclip.prp.event.v1" ? outer.payload : outer);
  if (!eventPayload || typeof eventPayload !== "object" || Array.isArray(eventPayload)) return null;
  const totals = (eventPayload as Record<string, unknown>).totals;
  if (!totals || typeof totals !== "object" || Array.isArray(totals)) return null;
  const values = totals as Record<string, unknown>;
  const changedFiles = nonNegativeInteger(values.files);
  if (changedFiles === null) return null;
  return {
    additions: values.additions === null ? null : nonNegativeInteger(values.additions),
    deletions: values.deletions === null ? null : nonNegativeInteger(values.deletions),
    changedFiles,
  };
}

export function enrichWorkProductMetadataWithDiff(
  metadata: Record<string, unknown> | null | undefined,
  summary: WorkProductDiffSummary | null,
): Record<string, unknown> | null {
  if (!summary) return metadata ?? null;
  return {
    ...(metadata ?? {}),
    ...(summary.additions === null ? {} : { additions: summary.additions }),
    ...(summary.deletions === null ? {} : { deletions: summary.deletions }),
    changedFiles: summary.changedFiles,
  };
}

export async function refreshPullRequestWorkProductMetadata(
  products: IssueWorkProduct[],
  resolvePullRequestDetails: PullRequestMergeDetailsResolver,
): Promise<IssueWorkProduct[]> {
  return await Promise.all(products.map(async (product) => {
    if (product.type !== "pull_request") return product;
    const metadata = product.metadata ?? {};
    if (metadata.state === "merged") return product;
    const repo = typeof metadata.repo === "string" ? metadata.repo
      : typeof metadata.repository === "string" ? metadata.repository : null;
    const number = nonNegativeInteger(metadata.number);
    const references = extractGitHubPullRequestReferences([
      product.url,
      typeof metadata.url === "string" ? metadata.url : null,
      repo && number ? `${repo}#${number}` : null,
    ]);
    const reference = references[0];
    if (!reference) return product;
    try {
      const details = await resolvePullRequestDetails(product.companyId, reference);
      if (!details.workProductState) return product;
      return {
        ...product,
        metadata: {
          ...metadata,
          repo: repo ?? `${reference.owner}/${reference.repo}`,
          number: number ?? reference.number,
          ...(details.baseRef ? { baseRef: details.baseRef } : {}),
          ...(details.headRef ? { headRef: details.headRef } : {}),
          ...(nonNegativeInteger(details.additions) === null ? {} : { additions: details.additions }),
          ...(nonNegativeInteger(details.deletions) === null ? {} : { deletions: details.deletions }),
          ...(nonNegativeInteger(details.changedFiles) === null ? {} : { changedFiles: details.changedFiles }),
          state: details.workProductState,
          draft: details.workProductState === "draft" || details.draft === true,
        },
      };
    } catch {
      return product;
    }
  }));
}

function toIssueWorkProduct(row: IssueWorkProductRow): IssueWorkProduct {
  return {
    id: row.id,
    companyId: row.companyId,
    projectId: row.projectId ?? null,
    issueId: row.issueId,
    executionWorkspaceId: row.executionWorkspaceId ?? null,
    runtimeServiceId: row.runtimeServiceId ?? null,
    type: row.type as IssueWorkProduct["type"],
    provider: row.provider,
    externalId: row.externalId ?? null,
    title: row.title,
    url: row.url ?? null,
    status: row.status,
    reviewState: row.reviewState as IssueWorkProduct["reviewState"],
    isPrimary: row.isPrimary,
    healthStatus: row.healthStatus as IssueWorkProduct["healthStatus"],
    summary: row.summary ?? null,
    metadata: (row.metadata as Record<string, unknown> | null) ?? null,
    sourceTrust: row.sourceTrust ?? null,
    createdByRunId: row.createdByRunId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Refresh runtime-service work products from the live runtime rows they point at
 * (PAP-17572).
 *
 * A runtime URL is only valid for as long as the process holds that port. A
 * managed restart can relocate it, which used to leave a user-facing preview link
 * that answers with somebody else's service or nothing at all. The runtime row is
 * the authoritative publication record, so it wins over the stored copy.
 *
 * Read-path only and deliberately non-destructive: a work product whose runtime
 * row is gone keeps its recorded URL and is reported closed rather than silently
 * blanked, so the history of what was published survives.
 */
export function reconcileRuntimeServiceWorkProducts(
  products: IssueWorkProduct[],
  liveRuntimeServices: Array<{
    id: string;
    url: string | null;
    status: string;
    healthStatus: string;
  }>,
): IssueWorkProduct[] {
  if (products.length === 0) return products;
  const liveById = new Map(liveRuntimeServices.map((service) => [service.id, service]));
  return products.map((product) => {
    if (product.type !== "runtime_service" || !product.runtimeServiceId) return product;
    const live = liveById.get(product.runtimeServiceId);
    if (!live) {
      return product.status === "closed" && product.healthStatus === "unhealthy"
        ? product
        : { ...product, status: "closed", healthStatus: "unhealthy" };
    }
    const isServing = live.status === "running" && live.healthStatus === "healthy";
    const url = live.url ?? product.url;
    const status = live.status === "running" ? product.status : "closed";
    const healthStatus: IssueWorkProduct["healthStatus"] = isServing ? "healthy" : "unhealthy";
    if (product.url === url && product.status === status && product.healthStatus === healthStatus) return product;
    return { ...product, url, status, healthStatus };
  });
}

type WorkProductWithRuntimeServiceRow = {
  product: IssueWorkProductRow;
  runtimeService: {
    id: string;
    url: string | null;
    status: string;
    healthStatus: string;
  } | null;
};

function reconcileJoinedWorkProductRows(
  rows: WorkProductWithRuntimeServiceRow[],
): IssueWorkProduct[] {
  if (rows.length === 0) return [];
  const products = rows.map((row) => toIssueWorkProduct(row.product));
  const hasRuntimeServiceProduct = products.some(
    (product) => product.type === "runtime_service" && Boolean(product.runtimeServiceId),
  );
  if (!hasRuntimeServiceProduct) return products;
  const liveRuntimeServices = rows
    .map((row) => row.runtimeService)
    .filter(
      (service): service is NonNullable<WorkProductWithRuntimeServiceRow["runtimeService"]> =>
        Boolean(service?.id),
    );
  return reconcileRuntimeServiceWorkProducts(products, liveRuntimeServices);
}

const workProductWithRuntimeServiceSelect = {
  product: issueWorkProducts,
  runtimeService: {
    id: workspaceRuntimeServices.id,
    url: workspaceRuntimeServices.url,
    status: workspaceRuntimeServices.status,
    healthStatus: workspaceRuntimeServices.healthStatus,
  },
};

function runtimeServiceJoinCondition() {
  return and(
    eq(issueWorkProducts.type, "runtime_service"),
    eq(workspaceRuntimeServices.id, issueWorkProducts.runtimeServiceId),
    eq(workspaceRuntimeServices.companyId, issueWorkProducts.companyId),
  );
}

const listPullRequestsForIssuesStatement = preparedStatement((db: Db) =>
  db
    .select()
    .from(issueWorkProducts)
    .where(and(
      eq(issueWorkProducts.companyId, sql.placeholder("companyId")),
      sql`${issueWorkProducts.issueId} = any(${sql.placeholder("issueIds")}::uuid[])`,
      eq(issueWorkProducts.type, "pull_request"),
    ))
    .orderBy(desc(issueWorkProducts.isPrimary), desc(issueWorkProducts.updatedAt))
    .prepare("issue_work_products_list_prs_for_issues"),
);

const listWorkProductsForIssuesStatement = preparedStatement((db: Db) =>
  db
    .select(workProductWithRuntimeServiceSelect)
    .from(issueWorkProducts)
    .leftJoin(workspaceRuntimeServices, runtimeServiceJoinCondition())
    .where(and(
      eq(issueWorkProducts.companyId, sql.placeholder("companyId")),
      sql`${issueWorkProducts.issueId} = any(${sql.placeholder("issueIds")}::uuid[])`,
    ))
    .orderBy(desc(issueWorkProducts.isPrimary), desc(issueWorkProducts.updatedAt))
    .prepare("issue_work_products_list_for_issues"),
);

const listWorkProductsForIssueWithCompanyStatement = preparedStatement((db: Db) =>
  db
    .select(workProductWithRuntimeServiceSelect)
    .from(issueWorkProducts)
    .leftJoin(workspaceRuntimeServices, runtimeServiceJoinCondition())
    .where(and(
      eq(issueWorkProducts.companyId, sql.placeholder("companyId")),
      eq(issueWorkProducts.issueId, sql.placeholder("issueId")),
    ))
    .orderBy(desc(issueWorkProducts.isPrimary), desc(issueWorkProducts.updatedAt))
    .prepare("issue_work_products_list_for_issue_company"),
);

const listWorkProductsForIssueStatement = preparedStatement((db: Db) =>
  db
    .select(workProductWithRuntimeServiceSelect)
    .from(issueWorkProducts)
    .leftJoin(workspaceRuntimeServices, runtimeServiceJoinCondition())
    .where(eq(issueWorkProducts.issueId, sql.placeholder("issueId")))
    .orderBy(desc(issueWorkProducts.isPrimary), desc(issueWorkProducts.updatedAt))
    .prepare("issue_work_products_list_for_issue"),
);

export function workProductService(
  db: Db,
  opts: {
    resolvePullRequestDetails?: PullRequestMergeDetailsResolver;
    resolveCommitDetails?: GitHubCommitDiffDetailsResolver;
  } = {},
) {
  const resolvePullRequestDetails = opts.resolvePullRequestDetails ?? createPullRequestMergeDetailsResolver(db);
  const resolveCommitDetails = opts.resolveCommitDetails ?? createGitHubCommitDiffDetailsResolver(db);
  return {
    listPullRequestsForIssues: async (companyId: string, issueIds: string[]) => {
      const byIssue = new Map<string, IssueWorkProduct[]>(issueIds.map((id) => [id, []]));
      if (byIssue.size === 0) return byIssue;
      const rows = supportsPreparedStatements(db)
        ? await listPullRequestsForIssuesStatement(db).execute({ companyId, issueIds })
        : await db
          .select()
          .from(issueWorkProducts)
          .where(and(
            eq(issueWorkProducts.companyId, companyId),
            inArray(issueWorkProducts.issueId, issueIds),
            eq(issueWorkProducts.type, "pull_request"),
          ))
          .orderBy(desc(issueWorkProducts.isPrimary), desc(issueWorkProducts.updatedAt));
      for (const row of rows) {
        byIssue.get(row.issueId)?.push(toIssueWorkProduct(row));
      }
      return byIssue;
    },

    listForIssues: async (companyId: string, issueIds: readonly string[]) => {
      const uniqueIds = [...new Set(issueIds)];
      const byIssue = new Map<string, IssueWorkProduct[]>(uniqueIds.map((id) => [id, []]));
      if (uniqueIds.length === 0) return byIssue;
      const rows = await retryIdempotentDatabaseOperation(() =>
        supportsPreparedStatements(db)
          ? listWorkProductsForIssuesStatement(db).execute({ companyId, issueIds: uniqueIds })
          : db
            .select(workProductWithRuntimeServiceSelect)
            .from(issueWorkProducts)
            .leftJoin(workspaceRuntimeServices, runtimeServiceJoinCondition())
            .where(and(
              eq(issueWorkProducts.companyId, companyId),
              inArray(issueWorkProducts.issueId, uniqueIds),
            ))
            .orderBy(desc(issueWorkProducts.isPrimary), desc(issueWorkProducts.updatedAt)));
      const reconciled = reconcileJoinedWorkProductRows(rows);
      for (const product of reconciled) {
        byIssue.get(product.issueId)?.push(product);
      }
      return byIssue;
    },

    listForIssue: async (
      issueId: string,
      options: { refreshPullRequests?: boolean; companyId?: string } = {},
    ) => {
      // The select is read-only, so a dropped or timed-out pooled connection
      // can replay it. The pull-request refresh is not replayed.
      const rows = await retryIdempotentDatabaseOperation(() =>
        supportsPreparedStatements(db)
          ? (options.companyId
            ? listWorkProductsForIssueWithCompanyStatement(db).execute({ companyId: options.companyId, issueId })
            : listWorkProductsForIssueStatement(db).execute({ issueId }))
          : db
            .select(workProductWithRuntimeServiceSelect)
            .from(issueWorkProducts)
            .leftJoin(workspaceRuntimeServices, runtimeServiceJoinCondition())
            .where(options.companyId
              ? and(eq(issueWorkProducts.companyId, options.companyId), eq(issueWorkProducts.issueId, issueId))
              : eq(issueWorkProducts.issueId, issueId))
            .orderBy(desc(issueWorkProducts.isPrimary), desc(issueWorkProducts.updatedAt)));
      const reconciled = reconcileJoinedWorkProductRows(rows);
      return options.refreshPullRequests
        ? refreshPullRequestWorkProductMetadata(reconciled, resolvePullRequestDetails)
        : reconciled;
    },

    latestRunDiffSummary: async (runId: string): Promise<WorkProductDiffSummary | null> => {
      const rows = await db
        .select({ payload: heartbeatRunEvents.payload })
        .from(heartbeatRunEvents)
        .where(and(
          eq(heartbeatRunEvents.runId, runId),
          inArray(heartbeatRunEvents.eventType, ["workspace.change.updated", "workspace.diff.recorded"]),
        ))
        .orderBy(desc(heartbeatRunEvents.seq))
        .limit(20);
      for (const row of rows) {
        const summary = workProductDiffSummaryFromEventPayload(row.payload);
        if (summary) return summary;
      }
      return null;
    },

    resolveCommitDiffSummary: async (
      companyId: string,
      input: { provider: string; url?: string | null; metadata?: Record<string, unknown> | null },
    ): Promise<WorkProductDiffSummary | null> => {
      if (input.provider.toLowerCase() !== "github") return null;
      const metadata = input.metadata ?? {};
      const repo = typeof metadata.repo === "string" ? metadata.repo : null;
      const sha = typeof metadata.sha === "string" ? metadata.sha : null;
      const reference = extractGitHubCommitReference([
        input.url,
        repo && sha ? `${repo}@${sha}` : null,
      ]);
      return reference ? await resolveCommitDetails(companyId, reference) : null;
    },

    getById: async (id: string) => {
      const row = await db
        .select()
        .from(issueWorkProducts)
        .where(eq(issueWorkProducts.id, id))
        .then((rows) => rows[0] ?? null);
      return row ? toIssueWorkProduct(row) : null;
    },

    createForIssue: async (issueId: string, companyId: string, data: Omit<typeof issueWorkProducts.$inferInsert, "issueId" | "companyId">, actorAgentId?: string | null) => {
      const row = await db.transaction(async (tx) => {
        await assertAgentInteraction(tx, { companyId, actorAgentId, operation: "edit", issueId,
          texts: [data.title, data.summary ?? ""], lock: true });
        await notifyNativeStatusReassessment(tx, { companyId, issueId });
        if (data.type === "pull_request") {
          await notifyTerminalWorkspaceWork(tx, `issue:${issueId}`);
          await notifyApprovalQueueWork(tx, companyId);
        }
        await validateExecutionWorkspace(tx, companyId, data.executionWorkspaceId);
        if (data.isPrimary) {
          await tx
            .update(issueWorkProducts)
            .set({ isPrimary: false, updatedAt: new Date() })
            .where(
              and(
                eq(issueWorkProducts.companyId, companyId),
                eq(issueWorkProducts.issueId, issueId),
                eq(issueWorkProducts.type, data.type),
              ),
            );
        }
        const created = await tx
          .insert(issueWorkProducts)
          .values({
            ...data,
            companyId,
            issueId,
          })
          .returning()
          .then((rows) => rows[0] ?? null);
        if (created) {
          const task = await tx.transaction(async (read) => (await read
            .select({ createdByUserId: issues.createdByUserId, responsibleUserId: issues.responsibleUserId })
            .from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))))[0] ?? null)
            .catch((err: unknown) => {
              logger.warn({ err, issueId }, "failed to read task owner for artifact telemetry");
              return null;
            });
          emitArtifactCreatedAfterCommit({ companyId, type: created.type, provider: created.provider, creationFlow: "direct",
            taskId: issueId, task, runOwnerUserId: null });
        }
        return created;
      });
      return row ? toIssueWorkProduct(row) : null;
    },

    update: async (id: string, patch: Partial<typeof issueWorkProducts.$inferInsert>, actorAgentId?: string | null) => {
      const row = await db.transaction(async (tx) => {
        const [location] = await tx.select({ companyId: issueWorkProducts.companyId, issueId: issueWorkProducts.issueId })
          .from(issueWorkProducts).where(eq(issueWorkProducts.id, id));
        if (!location) return null;
        await lockWorkProductIssues(tx, [location, {
          companyId: patch.companyId ?? location.companyId, issueId: patch.issueId ?? location.issueId,
        }]);
        const existing = await tx
          .select()
          .from(issueWorkProducts)
          .where(and(eq(issueWorkProducts.id, id), eq(issueWorkProducts.companyId, location.companyId),
            eq(issueWorkProducts.issueId, location.issueId)))
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!existing) return null;
        await assertAgentInteraction(tx, { companyId: existing.companyId, actorAgentId, operation: "edit", issueId: existing.issueId,
          texts: [
            ...(patch.title !== undefined && patch.title !== existing.title ? [patch.title] : []),
            ...(patch.summary !== undefined && patch.summary !== existing.summary ? [patch.summary ?? ""] : []),
          ], lock: true });
        if ((patch.issueId && patch.issueId !== existing.issueId) || (patch.companyId && patch.companyId !== existing.companyId)) {
          await assertAgentInteraction(tx, { companyId: patch.companyId ?? existing.companyId, actorAgentId,
            operation: "edit", issueId: patch.issueId ?? existing.issueId, lock: true });
        }
        await notifyNativeStatusReassessment(tx, { companyId: existing.companyId, issueId: existing.issueId });
        if ((patch.companyId && patch.companyId !== existing.companyId) || (patch.issueId && patch.issueId !== existing.issueId)) {
          await notifyNativeStatusReassessment(tx, { companyId: patch.companyId ?? existing.companyId, issueId: patch.issueId ?? existing.issueId });
        }

        if (existing.type === "pull_request" || patch.type === "pull_request") {
          await notifyTerminalWorkspaceWork(tx, `issue:${existing.issueId}`);
          await notifyApprovalQueueWork(tx, existing.companyId);
        }

        await validateExecutionWorkspace(tx, existing.companyId, patch.executionWorkspaceId);

        if (patch.isPrimary === true) {
          await tx
            .update(issueWorkProducts)
            .set({ isPrimary: false, updatedAt: new Date() })
            .where(
              and(
                eq(issueWorkProducts.companyId, existing.companyId),
                eq(issueWorkProducts.issueId, existing.issueId),
                eq(issueWorkProducts.type, existing.type),
              ),
            );
        }

        return await tx
          .update(issueWorkProducts)
          .set({ ...patch, updatedAt: new Date() })
          .where(eq(issueWorkProducts.id, id))
          .returning()
          .then((rows) => rows[0] ?? null);
      });
      return row ? toIssueWorkProduct(row) : null;
    },

    /**
     * Batched work-product insert for company import.
     *
     * {@link createForIssue} clears the prior primary of the same type on every
     * call; imported issues are brand new, so the only primaries in play are the
     * imported rows themselves. We reproduce "last primary wins" within each
     * (issue, type) group and insert the whole batch in chunked statements.
     */
    createManyForImport: async (rows: ImportIssueWorkProductRow[], actorAgentId?: string | null, actorCompanyId?: string | null): Promise<void> => {
      if (rows.length === 0) return;
      const lastPrimaryIndexByGroup = new Map<string, number>();
      rows.forEach((row, index) => {
        if (row.isPrimary) lastPrimaryIndexByGroup.set(`${row.issueId}:${row.type}`, index);
      });
      const values = rows.map((row, index) => ({
        companyId: row.companyId,
        issueId: row.issueId,
        projectId: row.projectId ?? null,
        type: row.type,
        provider: row.provider,
        externalId: row.externalId ?? null,
        title: row.title,
        url: row.url ?? null,
        status: row.status,
        reviewState: row.reviewState,
        isPrimary: row.isPrimary
          ? lastPrimaryIndexByGroup.get(`${row.issueId}:${row.type}`) === index
          : false,
        healthStatus: row.healthStatus,
        summary: row.summary ?? null,
        metadata: row.metadata ?? null,
        executionWorkspaceId: row.executionWorkspaceId ?? null,
        runtimeServiceId: row.runtimeServiceId ?? null,
        createdByRunId: row.createdByRunId ?? null,
        sourceTrust: row.sourceTrust ?? null,
      }));
      // Chunked writes are wrapped in a single transaction so a large import
      // that spans multiple insert statements is atomic: if a later chunk
      // fails, the earlier chunks roll back rather than leaving a partial
      // prefix behind (which a retry would then duplicate). Mirrors the
      // per-writer transaction the batched issue/document writers use.
      await db.transaction(async (tx) => {
        for (const row of rows) await assertAgentInteraction(tx, { companyId: row.companyId, actorAgentId, actorCompanyId: actorCompanyId ?? undefined,
          operation: "mention", issueId: row.issueId, texts: [row.title, row.summary ?? ""], lock: true });
        for (const scope of new Map(values.map(value => [value.issueId, { companyId: value.companyId, issueId: value.issueId }])).values()) {
          await notifyNativeStatusReassessment(tx, scope);
        }
        for (const companyId of new Set(values.filter(value => value.type === "pull_request").map(value => value.companyId))) {
          await notifyApprovalQueueWork(tx, companyId);
        }
        for (const value of values) {
          if (value.type === "pull_request") await notifyTerminalWorkspaceWork(tx, `issue:${value.issueId}`);
        }
        await insertRowsInChunks(tx, issueWorkProducts, values);
      });
    },

    remove: async (id: string, actorAgentId?: string | null) => {
      const row = await db.transaction(async tx => {
        const [existing] = await tx.select({ type: issueWorkProducts.type, issueId: issueWorkProducts.issueId, companyId: issueWorkProducts.companyId })
          .from(issueWorkProducts).where(eq(issueWorkProducts.id, id));
        if (existing) await assertAgentInteraction(tx, { companyId: existing.companyId, actorAgentId,
          operation: "edit", issueId: existing.issueId, lock: true });
        if (existing) await notifyNativeStatusReassessment(tx, { companyId: existing.companyId, issueId: existing.issueId });
        if (existing?.type === "pull_request") {
          await notifyTerminalWorkspaceWork(tx, `issue:${existing.issueId}`);
          await notifyApprovalQueueWork(tx, existing.companyId);
        }
        return tx.delete(issueWorkProducts).where(eq(issueWorkProducts.id, id))
          .returning().then(rows => rows[0] ?? null);
      });
      return row ? toIssueWorkProduct(row) : null;
    },
  };
}

export { toIssueWorkProduct };
