import type { Request } from "express";
import { isStandardTrustRequest } from "./agent-person-authz.js";
import { and, eq, inArray } from "drizzle-orm";
import { channels } from "@paperclipai/db";
import { findInaccessibleChannelIds, resolveHeadlessActor } from "../services/headless-common.js";
import { getActorInfo } from "./authz.js";
import { isLowTrustQuarantined, sanitizeQuarantinedDocumentForHigherTrust, sanitizeQuarantinedWorkProductForHigherTrust } from "../services/source-trust.js";

export function createIssueCoreReadHelpers(ctx: Record<string, any>) {
  const { db, documentsSvc, shouldRedactLowTrustForHeartbeatContext, workProductsSvc } = ctx as any;

  function stripIssueClaimTokenHash<T extends Record<string, unknown>>(
    row: T,
  ): Omit<T, "claimTokenHash"> {
    if (!("claimTokenHash" in row)) {
      return row as Omit<T, "claimTokenHash">;
    }
    const { claimTokenHash: _claimTokenHash, ...safe } = row as T & {
      claimTokenHash?: unknown;
    };
    return safe;
  }

  async function resolveVisibleChannelPathsForIssues(
    req: Request,
    companyId: string,
    rows: ReadonlyArray<{ channelId?: string | null }>,
  ): Promise<Map<string, string>> {
    const channelIds = [
      ...new Set(
        rows
          .map((row) => row.channelId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];
    if (channelIds.length === 0) {
      return new Map();
    }

    const channelRows = await db
      .select({
        id: channels.id,
        companyId: channels.companyId,
        path: channels.path,
        visibility: channels.visibility,
        createdByUserId: channels.createdByUserId,
        createdByAgentId: channels.createdByAgentId,
      })
      .from(channels)
      .where(
        and(eq(channels.companyId, companyId), inArray(channels.id, channelIds)),
      );
    if (channelRows.length === 0) {
      return new Map();
    }

    let headlessActor: Awaited<ReturnType<typeof resolveHeadlessActor>>;
    try {
      headlessActor = await resolveHeadlessActor(db, req, companyId, {
        requiredAction: "read",
      });
    } catch {
      return new Map();
    }

    const inaccessibleIds = new Set(
      await findInaccessibleChannelIds(db, companyId, headlessActor, channelRows),
    );
    const visible = new Map<string, string>();
    for (const channel of channelRows) {
      if (!inaccessibleIds.has(channel.id)) {
        visible.set(channel.id, channel.path);
      }
    }
    return visible;
  }

  async function resolveVisibleChannelPathForIssue(
    req: Request,
    issue: { companyId: string; channelId?: string | null },
  ): Promise<string | null> {
    if (!issue.channelId) return null;
    const paths = await resolveVisibleChannelPathsForIssues(
      req,
      issue.companyId,
      [issue],
    );
    return paths.get(issue.channelId) ?? null;
  }

  /** `GET /issues/:id?view=core`, shared with the chat bootstrap. */
  async function readIssueCore<
    T extends Parameters<typeof documentsSvc.getIssueDocumentPayload>[0] & {
      id: string;
      companyId: string;
      projectId?: string | null;
      channelId?: string | null;
    },
  >(
    req: Request,
    issue: T,
    time: <R>(phase: "documents" | "work_products", read: () => Promise<R>) => Promise<R> = (_phase, read) => read(),
    preloaded?: {
      documentPayload?: Awaited<ReturnType<typeof documentsSvc.getIssueDocumentPayload>>;
      workProducts?: Awaited<ReturnType<typeof workProductsSvc.listForIssue>>;
      channelPath?: string | null;
      redactLowTrust?: boolean;
    },
  ) {
    const [documentPayload, workProducts, channelPath, standardTrust] = await Promise.all([
      preloaded?.documentPayload !== undefined
        ? Promise.resolve(preloaded.documentPayload)
        : time("documents", () => documentsSvc.getIssueDocumentPayload(issue)),
      preloaded?.workProducts !== undefined
        ? Promise.resolve(preloaded.workProducts)
        : time("work_products", () => workProductsSvc.listForIssue(issue.id, { companyId: issue.companyId })),
      preloaded && "channelPath" in preloaded
        ? Promise.resolve(preloaded.channelPath ?? null)
        : resolveVisibleChannelPathForIssue(req, issue),
      isStandardTrustRequest(db, req, issue.companyId),
    ]);
    const hasQuarantinedArtifact =
      isLowTrustQuarantined(documentPayload?.planDocument?.sourceTrust) ||
      (documentPayload?.documentSummaries ?? []).some((summary: any) => isLowTrustQuarantined(summary.sourceTrust)) ||
      (workProducts ?? []).some((wp: any) => isLowTrustQuarantined(wp.sourceTrust));
    const redactLowTrust =
      hasQuarantinedArtifact && req.actor.type === "agent"
        ? preloaded?.redactLowTrust ?? (await shouldRedactLowTrustForHeartbeatContext(issue, getActorInfo(req)))
        : false;
    const visibleDocumentPayload = redactLowTrust
      ? {
          ...documentPayload,
          planDocument: documentPayload?.planDocument
            ? sanitizeQuarantinedDocumentForHigherTrust(documentPayload.planDocument)
            : null,
          documentSummaries: (documentPayload?.documentSummaries ?? []).map((summary: any) => sanitizeQuarantinedDocumentForHigherTrust(summary)),
        }
      : documentPayload;
    const visibleWorkProducts = redactLowTrust
      ? (workProducts ?? []).map((wp: any) => sanitizeQuarantinedWorkProductForHigherTrust(wp))
      : workProducts;
    return {
      ...stripIssueClaimTokenHash(issue),
      ...(standardTrust ? {} : { goalId: null }),
      ...visibleDocumentPayload,
      workProducts: visibleWorkProducts,
      channelPath,
    };
  }
  return { stripIssueClaimTokenHash, resolveVisibleChannelPathsForIssues, resolveVisibleChannelPathForIssue, readIssueCore };
}
