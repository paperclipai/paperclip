import { writeToolReviewChange } from "../../tool-review-work-notifications.js";
import { and, desc, eq, inArray, ne, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  authUsers,
  heartbeatRuns,
  issues,
  toolApplications,
  toolActionRequests,
  toolCatalogEntries,
  toolConnections,
  toolInvocations,
} from "@paperclipai/db";
import {
  agentAvatarUrl,
  deriveAgentUrlKey,
  resolveAgentAppearance,
  type ToolActionRequestListItem,
  type ToolActionRequestStatus,
} from "@paperclipai/shared";
import { inTextArray, inUuidArray } from "../../../database-id-filter.js";
import { filterReadableAgentsForPrivacy } from "../../agent-privacy.js";
import { issueReadSqlCondition, type AuthorizationActor } from "../../authorization.js";
import { readSignedToolArgumentsPayload, TOOL_ACTION_REQUEST_SIGNING_GRACE_MS } from "../../tool-content-guards.js";
import { toToolActionRequest, userFallbackName } from "./projection.js";
import { googleWorkspaceCatalogToolTitle } from "../../google-workspace-rest-dispatch.js";

function resolveDisplayAgentId(
  request: typeof toolActionRequests.$inferSelect,
  invocation: typeof toolInvocations.$inferSelect | undefined,
): string | null {
  if (request.requestedByAgentId) return request.requestedByAgentId;
  if (!request.requestedByUserId && invocation?.actorType === "agent") {
    return invocation.agentId ?? null;
  }
  return null;
}

function resolveResponsibleUserId(
  request: typeof toolActionRequests.$inferSelect,
  run: { responsibleUserId: string | null } | undefined,
  issue:
    | {
        responsibleUserId: string | null;
        conversationUserId: string | null;
        createdByUserId: string | null;
      }
    | undefined,
): string | null {
  return (
    run?.responsibleUserId ??
    issue?.responsibleUserId ??
    issue?.conversationUserId ??
    request.requestedByUserId ??
    issue?.createdByUserId ??
    null
  );
}
function resolveReviewBrandKey(
  connection: typeof toolConnections.$inferSelect | undefined,
  application: typeof toolApplications.$inferSelect | undefined,
): string | null {
  const connConfig = connection?.config as Record<string, unknown> | null | undefined;
  const connTransport = connection?.transportConfig as Record<string, unknown> | null | undefined;
  const appMeta = application?.metadata as Record<string, unknown> | null | undefined;
  const candidates = [
    connConfig?.sourceTemplateKey,
    connTransport?.sourceTemplateKey,
    appMeta?.sourceTemplateKey,
    appMeta?.galleryKey,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  const appKey = application?.applicationKey?.trim();
  if (appKey) {
    const galleryPrefix = "app-gallery:";
    if (appKey.startsWith(galleryPrefix)) {
      const slug = appKey.slice(galleryPrefix.length).split(":")[0]?.trim() || null;
      if (slug && slug !== "link") return slug;
    } else if (!appKey.startsWith("plugin:")) {
      return appKey;
    }
  }
  const appName = application?.name?.trim();
  return appName || null;
}

/** Pending requests stay hidden until signing completes; invalid signatures are cancelled. */
export function createToolActionReviewQueue(db: Db) {
  return {
    /**
     * List "Ask first" action requests for the review queue, enriched with the
     * connection/app context the prosumer card renders. Defaults to pending.
     */
    listActionRequests: async (
      companyId: string,
      status: ToolActionRequestStatus = "pending",
      options?: {
        actor?: AuthorizationActor;
        issueReadCondition?: SQL<boolean>;
      },
    ): Promise<ToolActionRequestListItem[]> => {
      const requests = await db
        .select()
        .from(toolActionRequests)
        .where(
          and(
            eq(toolActionRequests.companyId, companyId),
            eq(toolActionRequests.status, status),
          ),
        )
        .orderBy(desc(toolActionRequests.createdAt));
      if (requests.length === 0) return [];

      const invocationIds = [
        ...new Set(requests.map((request) => request.invocationId)),
      ];
      const invocations = await db
        .select()
        .from(toolInvocations)
        .where(
          and(
            eq(toolInvocations.companyId, companyId),
            inArray(toolInvocations.id, invocationIds),
          ),
        );
      const invocationById = new Map(
        invocations.map((invocation) => [invocation.id, invocation]),
      );
      let visibleRequests = requests;
      if (status === "pending") {
        // A pending request that the creator has not signed yet is still being
        // set up. The gateway creates the row (signedArguments = null) and signs
        // it in a second step, so a review-queue read can observe the row inside
        // that window. Hide such a request from the queue, but do not cancel it —
        // cancelling here races the two-step create and makes the later approve
        // fail with action_not_pending. Only cancel a request that carries a
        // signature we cannot verify (secret rotation or tampering), or an
        // unsigned row whose creator has exceeded the signing grace period.
        const unsignedRequestIds = new Set<string>();
        const invalidRequestIds: string[] = [];
        for (const request of requests) {
          const invocation = invocationById.get(request.invocationId);
          if (!invocation) {
            invalidRequestIds.push(request.id);
            continue;
          }
          if (request.signedArguments === null) {
            if (
              Date.now() - request.createdAt.getTime() >=
              TOOL_ACTION_REQUEST_SIGNING_GRACE_MS
            ) {
              invalidRequestIds.push(request.id);
            } else {
              unsignedRequestIds.add(request.id);
            }
            continue;
          }
          let readable = false;
          try {
            readable = Boolean(
              readSignedToolArgumentsPayload({
                signedArguments: request.signedArguments,
                invocationId: invocation.id,
                toolName: invocation.toolName,
              }),
            );
          } catch {
            readable = false;
          }
          if (!readable) invalidRequestIds.push(request.id);
        }
        if (invalidRequestIds.length > 0) {
          await writeToolReviewChange(db, companyId, tx => tx
            .update(toolActionRequests)
            .set({
              status: "cancelled",
              resolvedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(toolActionRequests.companyId, companyId),
                eq(toolActionRequests.status, "pending"),
                inArray(toolActionRequests.id, invalidRequestIds),
              ),
            ));
        }
        const hiddenIds = new Set([
          ...invalidRequestIds,
          ...unsignedRequestIds,
        ]);
        if (hiddenIds.size > 0) {
          visibleRequests = requests.filter(
            (request) => !hiddenIds.has(request.id),
          );
        }
      }
      if (visibleRequests.length === 0) return [];

      const visibleInvocations = visibleRequests
        .map((request) => invocationById.get(request.invocationId))
        .filter(
          (invocation): invocation is typeof toolInvocations.$inferSelect =>
            Boolean(invocation),
        );
      const connectionIds = [
        ...new Set(
          visibleInvocations
            .map((invocation) => invocation.connectionId)
            .filter(Boolean),
        ),
      ] as string[];
      const catalogEntryIds = [
        ...new Set(
          visibleInvocations
            .map((invocation) => invocation.catalogEntryId)
            .filter(Boolean),
        ),
      ] as string[];
      const agentIds = [
        ...new Set(
          visibleRequests
            .map((request) =>
              resolveDisplayAgentId(request, invocationById.get(request.invocationId)),
            )
            .filter(Boolean),
        ),
      ] as string[];
      const issueIds = [
        ...new Set(
          visibleRequests
            .flatMap((request) => [
              request.issueId,
              invocationById.get(request.invocationId)?.issueId,
            ])
            .filter(Boolean),
        ),
      ] as string[];
      const runIds = [
        ...new Set(
          visibleInvocations
            .map((invocation) => invocation.runId)
            .filter(Boolean),
        ),
      ] as string[];

      const issueReadCondition =
        issueIds.length > 0
          ? (options?.issueReadCondition ??
              (options?.actor
                ? await issueReadSqlCondition(db, options.actor)
                : ne(issues.visibility, "private")))
          : undefined;

      const [connections, catalogEntries, agentRows, issueRows, runRows] =
        await Promise.all([
          connectionIds.length
            ? db
                .select()
                .from(toolConnections)
                .where(
                  and(
                    eq(toolConnections.companyId, companyId),
                    inUuidArray(toolConnections.id, connectionIds),
                  ),
                )
            : Promise.resolve([]),
          catalogEntryIds.length
            ? db
                .select()
                .from(toolCatalogEntries)
                .where(inUuidArray(toolCatalogEntries.id, catalogEntryIds))
            : Promise.resolve([]),
          agentIds.length
            ? db
                .select({
                  id: agents.id,
                  companyId: agents.companyId,
                  name: agents.name,
                  status: agents.status,
                  appearance: agents.appearance,
                  visibility: agents.visibility,
                  privacyOwnerUserId: agents.privacyOwnerUserId,
                  ownerTeamId: agents.ownerTeamId,
                })
                .from(agents)
                .where(
                  and(
                    eq(agents.companyId, companyId),
                    inUuidArray(agents.id, agentIds),
                  ),
                )
            : Promise.resolve([]),
          issueIds.length
            ? db
                .select({
                  id: issues.id,
                  identifier: issues.identifier,
                  title: issues.title,
                  status: issues.status,
                  projectId: issues.projectId,
                  responsibleUserId: issues.responsibleUserId,
                  conversationUserId: issues.conversationUserId,
                  createdByUserId: issues.createdByUserId,
                })
                .from(issues)
                .where(
                  and(
                    eq(issues.companyId, companyId),
                    inUuidArray(issues.id, issueIds),
                    issueReadCondition,
                  ),
                )
            : Promise.resolve([]),
          runIds.length
            ? db
                .select({
                  id: heartbeatRuns.id,
                  responsibleUserId: heartbeatRuns.responsibleUserId,
                })
                .from(heartbeatRuns)
                .where(
                  and(
                    eq(heartbeatRuns.companyId, companyId),
                    inUuidArray(heartbeatRuns.id, runIds),
                  ),
                )
            : Promise.resolve([]),
        ]);

      const readableAgentRows = options?.actor
        ? await filterReadableAgentsForPrivacy(db, companyId, options.actor, agentRows)
        : agentRows.filter((row) => row.visibility !== "private");

      const connectionById = new Map(
        connections.map((connection) => [connection.id, connection]),
      );
      const catalogById = new Map(
        catalogEntries.map((entry) => [entry.id, entry]),
      );
      const agentById = new Map(readableAgentRows.map((agent) => [agent.id, agent]));
      const issueById = new Map(issueRows.map((issue) => [issue.id, issue]));
      const runById = new Map(runRows.map((run) => [run.id, run]));

      const requestContexts = visibleRequests.map((request) => {
        const invocation = invocationById.get(request.invocationId);
        const displayAgentId = resolveDisplayAgentId(request, invocation);
        const issueId = request.issueId ?? invocation?.issueId ?? null;
        const issue = issueId ? issueById.get(issueId) : undefined;
        const run = invocation?.runId
          ? runById.get(invocation.runId)
          : undefined;
        const responsibleUserId = resolveResponsibleUserId(request, run, issue);
        return {
          request,
          invocation,
          displayAgentId,
          issue,
          responsibleUserId,
        };
      });

      const applicationIds = [
        ...new Set(
          connections
            .map((connection) => connection.applicationId)
            .filter(Boolean),
        ),
      ] as string[];
      const responsibleUserIds = [
        ...new Set(
          requestContexts
            .map((context) => context.responsibleUserId)
            .filter(Boolean),
        ),
      ] as string[];

      const [applications, userRows] = await Promise.all([
        applicationIds.length
          ? db
              .select()
              .from(toolApplications)
              .where(inUuidArray(toolApplications.id, applicationIds))
          : Promise.resolve([]),
        responsibleUserIds.length
          ? db
              .select({
                id: authUsers.id,
                name: authUsers.name,
                email: authUsers.email,
                image: authUsers.image,
              })
              .from(authUsers)
              .where(inTextArray(authUsers.id, responsibleUserIds))
          : Promise.resolve([]),
      ]);

      const applicationById = new Map(
        applications.map((application) => [application.id, application]),
      );
      const userById = new Map(userRows.map((user) => [user.id, user]));

      return requestContexts.map(({ request, invocation, displayAgentId, issue, responsibleUserId }) => {
        const connection = invocation?.connectionId
          ? connectionById.get(invocation.connectionId)
          : undefined;
        const application = connection?.applicationId
          ? applicationById.get(connection.applicationId)
          : undefined;
        const catalogEntry = invocation?.catalogEntryId
          ? catalogById.get(invocation.catalogEntryId)
          : undefined;
        const agent = displayAgentId ? agentById.get(displayAgentId) : undefined;
        const user = responsibleUserId
          ? userById.get(responsibleUserId)
          : undefined;

        return {
          request: toToolActionRequest(request),
          toolName: invocation?.toolName ?? catalogEntry?.toolName ?? "",
          toolTitle: googleWorkspaceCatalogToolTitle(
            connection?.config?.sourceTemplateKey,
            catalogEntry?.toolName ?? invocation?.toolName ?? "",
            catalogEntry?.title,
          ),
          connectionId: connection?.id ?? invocation?.connectionId ?? null,
          connectionName: connection?.name ?? null,
          applicationName: application?.name ?? null,
          brandKey: resolveReviewBrandKey(connection, application),
          riskLevel: catalogEntry?.riskLevel ?? null,
          requestedByAgentId: request.requestedByAgentId ?? null,
          requestedByAgent: agent
            ? {
                id: agent.id,
                name: agent.name,
                urlKey: deriveAgentUrlKey(agent.name, agent.id),
                status: agent.status,
                appearance: agent.appearance ?? null,
                avatarUrl: agentAvatarUrl(
                  resolveAgentAppearance(agent.appearance, agent.id),
                ),
              }
            : null,
          responsibleUser: responsibleUserId
            ? {
                id: responsibleUserId,
                name:
                  user?.name?.trim() ||
                  user?.email?.trim() ||
                  userFallbackName(responsibleUserId),
                avatarUrl: user?.image ?? null,
              }
            : null,
          task: issue
            ? {
                id: issue.id,
                identifier: issue.identifier ?? null,
                title: issue.title,
                status: issue.status ?? null,
                projectId: issue.projectId ?? null,
              }
            : null,
          runId: invocation?.runId ?? null,
        };
      });
    }
  };
}
