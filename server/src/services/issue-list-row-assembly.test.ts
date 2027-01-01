import { describe, expect, it, vi } from "vitest";
import {
  mergeLegacyLabelsIntoKvLabels,
  projectIssueTagLabelsFromCatalog,
} from "@paperclipai/shared";
import {
  assembleIssueListRows,
  attachIssueLabels,
} from "./issues.js";
import { redactIssueRelationEdgesRows } from "../routes/issues.js";

function makeLabel(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-12-01T00:00:00Z");
  return {
    id: "lbl-1",
    companyId: "company-1",
    name: "bug",
    color: "#ef4444",
    labelKey: "bug",
    labelValue: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as any;
}

function makePageRow(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-12-10T10:00:00Z");
  return {
    id: "issue-1",
    companyId: "company-1",
    projectId: "proj-1",
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    channelId: null,
    visibility: "company",
    privacyRootIssueId: null,
    title: "Test issue",
    titleNeedsGeneration: false,
    description: Buffer.from("Hello world description", "utf8").toString("base64"),
    descriptionTruncated: false,
    status: "in_progress",
    scope: "company",
    displayStatus: "in_progress",
    statusVersion: 1,
    lastStatusDecisionId: null,
    workMode: "default",
    harnessKind: null,
    priority: "high",
    reviewPolicy: "default",
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    checkoutRunId: "run-1",
    executionRunId: "run-1",
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: null,
    createdByUserId: "user-1",
    createdByProfile: null,
    responsibleUserId: null,
    kvLabels: { bug: "", env: "prod", "paperclip.pr": "" },
    schemaBlocks: [],
    resultSchemaRef: null,
    claimEpoch: 0,
    claimHolderAgentId: null,
    claimHolderUserId: null,
    claimHolderProfile: null,
    claimLeasedAt: null,
    claimLeaseExpiresAt: null,
    claimAttemptCount: 0,
    issueNumber: 42,
    identifier: "PAP-42",
    originKind: "manual",
    originId: null,
    originRunId: null,
    originIssueId: null,
    originIdentityContextId: null,
    continuationIdentityContextId: null,
    originFingerprint: "",
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionPolicy: null,
    executionState: null,
    monitorNextCheckAt: null,
    monitorWakeRequestedAt: null,
    monitorLastTriggeredAt: null,
    monitorAttemptCount: 0,
    monitorNotes: null,
    monitorScheduledBy: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    workspaceSelection: null,
    workspacePendingSelection: null,
    workspaceBindingRevision: 0,
    sourceTrust: "trusted",
    unblockDescriptor: null,
    blockedTransitionAt: null,
    blockedOwnerNotifiedAt: null,
    startedAt: now,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as any;
}

describe("assembleIssueListRows", () => {
  it("produces identical fields, strips claimTokenHash, and never mutates frozen inputs", () => {
    const bugLabel = Object.freeze(makeLabel({ id: "lbl-bug", name: "bug", labelKey: "bug" }));
    const legacyLabel = Object.freeze(makeLabel({ id: "lbl-legacy", name: "legacy", labelKey: "legacy" }));
    const valuedCatalogLabel = Object.freeze(
      makeLabel({ id: "lbl-env", name: "env=prod", labelKey: "env", labelValue: "prod" }),
    );
    const catalog = [bugLabel, valuedCatalogLabel, legacyLabel];
    const rowWithClaim = Object.freeze(
      makePageRow({
        id: "issue-with-claim",
        claimTokenHash: "secret-hash-must-be-stripped",
        kvLabels: Object.freeze({ bug: "", env: "prod", "paperclip.pr": "" }),
      }),
    );
    const rowWithoutClaim = Object.freeze(
      makePageRow({
        id: "issue-no-claim",
        executionRunId: null,
        kvLabels: Object.freeze({ env: "staging" }),
      }),
    );

    const activeRun = Object.freeze({
      id: "run-1",
      status: "running",
      agentId: "agent-1",
    }) as any;
    const watchdog = Object.freeze({ status: "ok" }) as any;
    const blockerAttention = Object.freeze({ covered: false, stalled: true }) as any;
    const reviewAttention = Object.freeze({ status: "waiting" }) as any;
    const blockedInboxAttention = Object.freeze({ reason: "approval" }) as any;
    const blockedByEdge = Object.freeze({
      id: "blocker-1",
      identifier: "PAP-1",
      title: "Blocker",
      status: "todo",
      priority: "high",
    }) as any;

    const latestCommentAt = new Date("2026-12-10T12:00:00Z");
    const archivedAt = new Date("2026-12-10T13:00:00Z");

    const rows = assembleIssueListRows({
      pageRows: [rowWithClaim, rowWithoutClaim],
      labelsByIssueId: new Map([["issue-with-claim", [legacyLabel]]]),
      catalogByCompanyId: new Map([["company-1", catalog]]),
      watchdogByIssueId: new Map([["issue-with-claim", watchdog]]),
      runMap: new Map([["run-1", activeRun]]),
      statsByIssueId: new Map([
        [
          "issue-with-claim",
          {
            issueId: "issue-with-claim",
            isUnreadForMe: true,
            myLastCommentAt: new Date("2026-12-10T11:00:00Z"),
            myLastReadAt: null,
            lastExternalCommentAt: latestCommentAt,
          },
        ],
      ]),
      lastActivityByIssueId: new Map([
        [
          "issue-with-claim",
          {
            issueId: "issue-with-claim",
            latestCommentAt,
            latestLogAt: null,
          },
        ],
      ]),
      archiveByIssueId: new Map([
        [
          "issue-with-claim",
          {
            issueId: "issue-with-claim",
            archivedAt,
            archivedByActorType: "user",
            archivedByAgentId: null,
            archivedByRunId: null,
          },
        ],
      ]),
      activeArchiveIds: new Set(["issue-with-claim"]),
      inboxArchive: { userId: "user-1", mode: "include" },
      includeBlockedBy: true,
      blockedByMap: new Map([["issue-with-claim", [blockedByEdge]]]),
      blockerAttentionByIssueId: new Map([["issue-with-claim", blockerAttention]]),
      reviewAttentionByIssueId: new Map([["issue-with-claim", reviewAttention]]),
      includeBlockedInboxAttention: true,
      blockedInboxAttentionByIssueId: new Map([["issue-with-claim", blockedInboxAttention]]),
      includeLiveDescendantSummary: true,
      liveDescendantCountByIssueId: new Map([["issue-with-claim", { live: 3, running: 1 }]]),
      contextUserId: "user-1",
    }) as any[];

    expect(rows).toHaveLength(2);

    const first = rows[0]!;
    expect("claimTokenHash" in first).toBe(false);
    expect(first.description).toBe("Hello world description");
    expect(first.kvLabels).toEqual(
      mergeLegacyLabelsIntoKvLabels(rowWithClaim.kvLabels, [legacyLabel]),
    );
    expect(first.labels).toEqual(
      projectIssueTagLabelsFromCatalog(first.kvLabels, catalog, [legacyLabel]),
    );
    expect(first.labelIds).toEqual(["lbl-legacy", "lbl-bug"]);
    expect(first.watchdog).toBe(watchdog);
    expect(first.activeRun).toBe(activeRun);
    expect(first.lastActivityAt).toEqual(latestCommentAt);
    expect(first.isArchivedForMe).toBe(true);
    expect(first.archivedAt).toEqual(archivedAt);
    expect(first.archivedByActorType).toBe("user");
    expect(first.blockedBy).toEqual([blockedByEdge]);
    expect(first.blockerAttention).toBe(blockerAttention);
    expect(first.reviewAttention).toBe(reviewAttention);
    expect(first.blockedInboxAttention).toBe(blockedInboxAttention);
    expect(first.liveDescendantCount).toBe(3);
    expect(first.runningDescendantCount).toBe(1);
    expect(first.isUnreadForMe).toBe(true);

    const second = rows[1]!;
    expect("claimTokenHash" in second).toBe(false);
    expect(second.kvLabels).toEqual({ env: "staging" });
    expect(second.kvLabels).not.toBe(rowWithoutClaim.kvLabels);
    expect(second.labels).toEqual([]);
    expect(second.labelIds).toEqual([]);
    expect(second.watchdog).toBeNull();
    expect(second.activeRun).toBeNull();
    expect(second.isArchivedForMe).toBe(false);
    expect("archivedAt" in second).toBe(false);
    expect(second.blockedBy).toEqual([]);
    expect("blockerAttention" in second).toBe(false);
    expect(second.blockedInboxAttention).toBeNull();
    expect(second.liveDescendantCount).toBe(0);
    expect(second.runningDescendantCount).toBe(0);
  });

  it("attaches externalChannelProvider only for chat channel rows present in the map", () => {
    const slackRow = Object.freeze(makePageRow({ id: "issue-slack", originKind: "chat_channel" }));
    const manualRow = Object.freeze(makePageRow({ id: "issue-manual", originKind: "manual" }));
    const rows = assembleIssueListRows({
      pageRows: [slackRow, manualRow],
      labelsByIssueId: new Map(),
      runMap: new Map(),
      statsByIssueId: new Map(),
      lastActivityByIssueId: new Map(),
      archiveByIssueId: new Map(),
      activeArchiveIds: null,
      includeBlockedBy: false,
      blockedByMap: new Map(),
      blockerAttentionByIssueId: new Map(),
      reviewAttentionByIssueId: new Map(),
      includeBlockedInboxAttention: false,
      blockedInboxAttentionByIssueId: new Map(),
      includeLiveDescendantSummary: false,
      liveDescendantCountByIssueId: new Map(),
      externalChannelProviderByIssueId: new Map([["issue-slack", "slack"]]),
      descriptionsDecoded: true,
    });

    expect((rows[0] as { externalChannelProvider?: string }).externalChannelProvider).toBe("slack");
    expect("externalChannelProvider" in rows[1]!).toBe(false);
  });

  it("matches projectIssueTagLabelsFromCatalog in attachIssueLabels and strips claimTokenHash", () => {
    const tagA = makeLabel({ id: "lbl-a", name: "alpha", labelKey: "alpha" });
    const tagB = makeLabel({ id: "lbl-b", name: "beta", labelKey: "beta" });
    const row = Object.freeze(
      makePageRow({
        id: "issue-tag",
        claimTokenHash: "secret",
        kvLabels: Object.freeze({ alpha: "", env: "dev" }),
      }),
    );

    const [attached] = attachIssueLabels(
      [row],
      new Map(),
      new Map(),
      new Map([["company-1", [tagA, tagB]]]),
    ) as any[];

    expect("claimTokenHash" in attached).toBe(false);
    expect(attached.labels).toEqual([tagA]);
    expect(attached.labelIds).toEqual(["lbl-a"]);
    expect(attached.kvLabels).toEqual({ alpha: "", env: "dev" });
    expect(attached.kvLabels).not.toBe(row.kvLabels);
  });
});

describe("redactIssueRelationEdgesRows", () => {
  it("skips readable lookup and avoids cloning when no rows have relation edges", async () => {
    const resolveReadableIds = vi.fn(async () => new Set<string>());
    const rowA = Object.freeze({ id: "i-1", title: "A" });
    const rowB = Object.freeze({ id: "i-2", title: "B", blockedBy: [] as any[] });
    const input = [rowA, rowB];

    const result = await redactIssueRelationEdgesRows(input, resolveReadableIds);

    expect(resolveReadableIds).not.toHaveBeenCalled();
    expect(result).toBe(input);
    expect(result[0]).toBe(rowA);
    expect(result[1]).toBe(rowB);
  });

  it("redacts unreadable edges and terminalBlockers without mutating input rows", async () => {
    const childLocked = Object.freeze({
      id: "secret-child",
      identifier: "PAP-99",
      title: "Secret",
      status: "todo",
      priority: "high",
    }) as any;
    const parentReadable = Object.freeze({
      id: "public-blocker",
      identifier: "PAP-10",
      title: "Public",
      status: "in_progress",
      priority: "medium",
      terminalBlockers: Object.freeze([childLocked]) as any,
    }) as any;
    const rowWithEdge = Object.freeze({
      id: "i-1",
      title: "Has blocker",
      blockedBy: Object.freeze([parentReadable]) as any,
    });
    const rowWithoutEdge = Object.freeze({
      id: "i-2",
      title: "No blocker",
      blockedBy: Object.freeze([]) as any,
    });

    const resolveReadableIds = vi.fn(async (ids: string[]) => {
      expect(new Set(ids)).toEqual(new Set(["public-blocker", "secret-child"]));
      return new Set(["public-blocker"]);
    });

    const result = await redactIssueRelationEdgesRows(
      [rowWithEdge, rowWithoutEdge],
      resolveReadableIds,
    );

    expect(resolveReadableIds).toHaveBeenCalledTimes(1);
    expect(result[1]).toBe(rowWithoutEdge);
    expect(result[0]).not.toBe(rowWithEdge);
    expect(result[0]!.blockedBy).toEqual([
      {
        id: "public-blocker",
        identifier: "PAP-10",
        title: "Public",
        status: "in_progress",
        priority: "medium",
        terminalBlockers: [
          {
            id: "secret-child",
            identifier: "PAP-99",
            locked: true,
          },
        ],
      },
    ]);
  });
});
