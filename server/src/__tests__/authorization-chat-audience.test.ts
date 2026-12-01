import { PgDialect } from "drizzle-orm/pg-core";
import {
  chatConversations,
  chatDeliveries,
  chatIdentityLinks,
  companyMemberships,
  issues,
  type Db,
} from "@paperclipai/db";
import { describe, expect, it } from "vitest";
import { canPublishIssueToChatAudience } from "../services/authorization.js";

const dialect = new PgDialect();

function createAudienceTx(state: {
  issue: {
    id: string;
    companyId: string;
    originKind: string;
    originId: string | null;
    visibility: string;
    privacyRootIssueId: string | null;
    responsibleUserId: string | null;
    createdByUserId: string | null;
    assigneeUserId: string | null;
    assigneeAgentId: string | null;
    projectId: string | null;
  };
  conversation: {
    id: string;
    companyId: string;
    endpointId: string;
    isDirectMessage: boolean;
  };
  deliveries: Array<{
    conversationId: string;
    companyId: string;
    eventKind: string;
    principalId: string | null;
  }>;
  links: Array<{
    companyId: string;
    endpointId: string;
    principalId: string;
    paperclipUserId: string;
    status: string;
    revokedAt: Date | null;
  }>;
  memberUserIds: string[];
}) {
  const queryResult = (rows: unknown[]) => {
    const chain = Promise.resolve(rows) as Promise<unknown[]> & {
      limit: () => Promise<unknown[]>;
    };
    chain.limit = () => Promise.resolve(rows.slice(0, 1));
    return chain;
  };

  const handleSelect = () => ({
    from: (table: unknown) => ({
      where: (condition: unknown) => {
        const query = condition
          ? dialect.sqlToQuery(condition as Parameters<PgDialect["sqlToQuery"]>[0])
          : { sql: "", params: [] as unknown[] };
        if (table === issues) {
          if (!query.sql.includes("privacy_ancestors")) {
            return queryResult([state.issue]);
          }
          const ownerId = state.issue.responsibleUserId;
          if (ownerId && query.params.includes(ownerId)) {
            return queryResult([state.issue]);
          }
          return queryResult([]);
        }
        if (table === chatConversations) {
          return queryResult([state.conversation]);
        }
        if (table === chatDeliveries) {
          const matched = state.deliveries
            .filter(
              (delivery) =>
                delivery.conversationId === state.conversation.id
                && delivery.companyId === state.conversation.companyId
                && query.params.slice(2).includes(delivery.eventKind),
            )
            .map((delivery) => ({ principalId: delivery.principalId }));
          return queryResult(matched);
        }
        if (table === chatIdentityLinks) {
          const matched = state.links.filter(
            (link) =>
              link.companyId === state.conversation.companyId
              && link.endpointId === state.conversation.endpointId
              && link.status === "linked"
              && link.revokedAt === null
              && query.params.includes(link.principalId),
          );
          return queryResult(matched);
        }
        if (table === companyMemberships) {
          const matched = state.memberUserIds
            .filter((userId) => query.params.includes(userId))
            .map((userId) => ({
              companyId: state.issue.companyId,
              principalType: "user",
              principalId: userId,
              status: "active",
              membershipRole: "operator",
            }));
          return queryResult(matched);
        }
        return queryResult([]);
      },
    }),
  });

  return {
    select: handleSelect,
    selectDistinct: handleSelect,
  } as unknown as Db;
}

describe("canPublishIssueToChatAudience", () => {
  const companyId = "company-1";
  const endpointId = "endpoint-1";
  const conversationId = "conversation-1";
  const issueId = "issue-1";
  const publication = { companyId, endpointId, conversationId, issueId };

  const baseIssue = {
    id: issueId,
    companyId,
    originKind: "chat",
    originId: null,
    visibility: "private",
    privacyRootIssueId: issueId,
    responsibleUserId: "user-owner",
    createdByUserId: "user-owner",
    assigneeUserId: null,
    assigneeAgentId: "agent-1",
    projectId: null,
  };

  it("allows publishing a private issue to a 1:1 DM recorded with direct_message deliveries for its authorized owner", async () => {
    const tx = createAudienceTx({
      issue: baseIssue,
      conversation: { id: conversationId, companyId, endpointId, isDirectMessage: true },
      deliveries: [
        { conversationId, companyId, eventKind: "direct_message", principalId: "principal-owner" },
      ],
      links: [
        {
          companyId,
          endpointId,
          principalId: "principal-owner",
          paperclipUserId: "user-owner",
          status: "linked",
          revokedAt: null,
        },
      ],
      memberUserIds: ["user-owner", "user-outsider"],
    });

    await expect(canPublishIssueToChatAudience(tx, publication)).resolves.toBe(true);
  });

  it("keeps rejecting private issue publication to a DM recipient without issue read access or revoked link", async () => {
    const unauthorizedTx = createAudienceTx({
      issue: baseIssue,
      conversation: { id: conversationId, companyId, endpointId, isDirectMessage: true },
      deliveries: [
        { conversationId, companyId, eventKind: "direct_message", principalId: "principal-outsider" },
      ],
      links: [
        {
          companyId,
          endpointId,
          principalId: "principal-outsider",
          paperclipUserId: "user-outsider",
          status: "linked",
          revokedAt: null,
        },
      ],
      memberUserIds: ["user-owner", "user-outsider"],
    });

    await expect(canPublishIssueToChatAudience(unauthorizedTx, publication)).resolves.toBe(false);

    const revokedTx = createAudienceTx({
      issue: baseIssue,
      conversation: { id: conversationId, companyId, endpointId, isDirectMessage: true },
      deliveries: [
        { conversationId, companyId, eventKind: "direct_message", principalId: "principal-owner" },
      ],
      links: [
        {
          companyId,
          endpointId,
          principalId: "principal-owner",
          paperclipUserId: "user-owner",
          status: "linked",
          revokedAt: new Date("2026-11-01T00:00:00.000Z"),
        },
      ],
      memberUserIds: ["user-owner", "user-outsider"],
    });

    await expect(canPublishIssueToChatAudience(revokedTx, publication)).resolves.toBe(false);

    const nonDmTx = createAudienceTx({
      issue: baseIssue,
      conversation: { id: conversationId, companyId, endpointId, isDirectMessage: false },
      deliveries: [
        { conversationId, companyId, eventKind: "direct_message", principalId: "principal-owner" },
      ],
      links: [
        {
          companyId,
          endpointId,
          principalId: "principal-owner",
          paperclipUserId: "user-owner",
          status: "linked",
          revokedAt: null,
        },
      ],
      memberUserIds: ["user-owner"],
    });

    await expect(canPublishIssueToChatAudience(nonDmTx, publication)).resolves.toBe(false);

    const anonymousDeliveryTx = createAudienceTx({
      issue: baseIssue,
      conversation: { id: conversationId, companyId, endpointId, isDirectMessage: true },
      deliveries: [
        { conversationId, companyId, eventKind: "direct_message", principalId: null },
      ],
      links: [],
      memberUserIds: ["user-owner"],
    });

    await expect(canPublishIssueToChatAudience(anonymousDeliveryTx, publication)).resolves.toBe(false);
  });
});
