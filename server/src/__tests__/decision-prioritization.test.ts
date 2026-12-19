import { describe, expect, it } from "vitest";
import type { AttentionItem } from "@paperclipai/shared";
import {
  attentionUserPriorityFeature,
  buildDeterministicProfileDigest,
  cardChangeFingerprint,
  comparePriorityItems,
} from "../services/decision-prioritization.js";

function makeItem(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id: overrides.id ?? "item-1",
    companyId: "company-1",
    sourceKind: "issue_thread_interaction",
    subject: {
      kind: "issue",
      id: overrides.subject?.id ?? "00000000-0000-4000-8000-000000000001",
      companyId: "company-1",
      title: "Default card",
      identifier: "PAP-1",
      status: "in_review",
      href: "/PAP/issues/PAP-1",
      metadata: {},
    },
    whyNow: "Needs review",
    decisionVerbs: [{ id: "approve", label: "Approve", description: null }],
    inlineResolvable: true,
    entryRule: "open",
    exitRule: "answered",
    dedupKey: "dedup-1",
    dismissalKey: "dismiss-1",
    dismissal: null,
    severity: "medium",
    rank: 1,
    activityAt: "2026-12-18T12:00:00.000Z",
    createdAt: "2026-12-18T12:00:00.000Z",
    updatedAt: "2026-12-18T12:00:00.000Z",
    relatedIssue: null,
    audience: {
      kind: "user",
      userId: "user-1",
      reason: "addressee",
    },
    stale: null,
    required: false,
    changeFingerprint: "fp-1",
    closeModes: [],
    obligationKey: null,
    obligationLeadId: null,
    expiresAt: null,
    ruleKey: null,
    originAgentName: null,
    project: null,
    workspace: null,
    queues: [],
    shelf: false,
    retentionDays: 30,
    keep: false,
    archivedAt: null,
    retentionVersion: 1,
    decideBy: null,
    decideByAttribution: null,
    snoozedUntil: null,
    detail: null,
    trainingExampleId: null,
    priority: null,
    ...overrides,
  };
}

describe("decision-prioritization", () => {
  const now = Date.parse("2026-12-18T15:00:00.000Z");
  const fallbackCompare = (a: AttentionItem, b: AttentionItem) =>
    Date.parse(b.activityAt) - Date.parse(a.activityAt);

  it("registers attention.user_priority as a background decision feature", () => {
    expect(attentionUserPriorityFeature.id).toBe("attention.user_priority");
    expect(attentionUserPriorityFeature.background).toBe(true);
  });

  it("pins Tier 0 hard guardrails above high Jev priority scores and keeps stale/shelf at the bottom", () => {
    const dueToday = makeItem({
      id: "due-today",
      decideBy: "today",
      priority: { score: 0.4, quickUnblock: false, quickUnblockProb: 0.1, scoredAt: "2026-12-18T14:00:00.000Z", profileVersion: 1 },
    });
    const imminentExpiry = makeItem({
      id: "imminent",
      expiresAt: "2026-12-18T16:30:00.000Z",
      priority: { score: 0.5, quickUnblock: false, quickUnblockProb: 0.1, scoredAt: "2026-12-18T14:00:00.000Z", profileVersion: 1 },
    });
    const budgetStop = makeItem({
      id: "budget",
      sourceKind: "budget_alert",
      priority: { score: 0.2, quickUnblock: false, quickUnblockProb: 0.1, scoredAt: "2026-12-18T14:00:00.000Z", profileVersion: 1 },
    });
    const highJev = makeItem({
      id: "high-jev",
      priority: { score: 2.8, quickUnblock: false, quickUnblockProb: 0.2, scoredAt: "2026-12-18T14:00:00.000Z", profileVersion: 1 },
    });
    const quickTieBreak = makeItem({
      id: "quick-tie",
      priority: { score: 2.75, quickUnblock: true, quickUnblockProb: 0.9, scoredAt: "2026-12-18T14:00:00.000Z", profileVersion: 1 },
    });
    const unscored = makeItem({
      id: "unscored",
      priority: null,
    });
    const lowJev = makeItem({
      id: "low-jev",
      priority: { score: 0.3, quickUnblock: false, quickUnblockProb: 0.05, scoredAt: "2026-12-18T14:00:00.000Z", profileVersion: 1 },
    });
    const staleHigh = makeItem({
      id: "stale",
      stale: { reason: "aged" },
      priority: { score: 3.0, quickUnblock: true, quickUnblockProb: 1.0, scoredAt: "2026-12-18T14:00:00.000Z", profileVersion: 1 },
    });

    const sorted = [staleHigh, lowJev, unscored, highJev, quickTieBreak, budgetStop, imminentExpiry, dueToday].sort(
      (a, b) => comparePriorityItems(a, b, now, fallbackCompare),
    );

    expect(sorted.map((item) => item.id)).toEqual([
      "due-today",
      "imminent",
      "budget",
      "quick-tie",
      "high-jev",
      "unscored",
      "low-jev",
      "stale",
    ]);
  });

  it("keeps blocker weight strictly within priority tiers so heavy undated blockers never beat due-today deadlines", () => {
    const dueTodayLightBlocker = makeItem({
      id: "due-light-blocker",
      sourceKind: "blocker_attention",
      decideBy: "today",
      detail: { kind: "blocker", blockingIssue: null, blockedTaskCount: 1, images: [] },
    });
    const dueTodayHeavyBlocker = makeItem({
      id: "due-heavy-blocker",
      sourceKind: "blocker_attention",
      decideBy: "today",
      detail: { kind: "blocker", blockingIssue: null, blockedTaskCount: 4, images: [] },
    });
    const ordinaryHigh = makeItem({
      id: "ordinary-high",
      priority: { score: 2.9, quickUnblock: false, quickUnblockProb: 0.2, scoredAt: "2026-12-18T14:00:00.000Z", profileVersion: 1 },
    });
    const undatedHeavyBlocker = makeItem({
      id: "undated-heavy-blocker",
      sourceKind: "blocker_attention",
      detail: { kind: "blocker", blockingIssue: null, blockedTaskCount: 12, images: [] },
      priority: { score: 1.5, quickUnblock: false, quickUnblockProb: 0.1, scoredAt: "2026-12-18T14:00:00.000Z", profileVersion: 1 },
    });
    const undatedLightBlocker = makeItem({
      id: "undated-light-blocker",
      sourceKind: "blocker_attention",
      detail: { kind: "blocker", blockingIssue: null, blockedTaskCount: 2, images: [] },
      priority: { score: 1.5, quickUnblock: false, quickUnblockProb: 0.1, scoredAt: "2026-12-18T14:00:00.000Z", profileVersion: 1 },
    });

    const sorted = [
      undatedLightBlocker,
      undatedHeavyBlocker,
      ordinaryHigh,
      dueTodayLightBlocker,
      dueTodayHeavyBlocker,
    ].sort((a, b) => comparePriorityItems(a, b, now, fallbackCompare));

    expect(sorted.map((item) => item.id)).toEqual([
      "due-heavy-blocker",
      "due-light-blocker",
      "ordinary-high",
      "undated-heavy-blocker",
      "undated-light-blocker",
    ]);
  });

  it("maintains strict transitivity when blockers mix with ordinary cards in the same tier", () => {
    const oldHeavyBlocker = makeItem({
      id: "old-heavy-blocker",
      sourceKind: "blocker_attention",
      activityAt: "2026-12-18T10:00:00.000Z",
      detail: { kind: "blocker", blockingIssue: null, blockedTaskCount: 10, images: [] },
      priority: null,
    });
    const midOrdinary = makeItem({
      id: "mid-ordinary",
      sourceKind: "issue_thread_interaction",
      activityAt: "2026-12-18T11:00:00.000Z",
      priority: null,
    });
    const newLightBlocker = makeItem({
      id: "new-light-blocker",
      sourceKind: "blocker_attention",
      activityAt: "2026-12-18T12:00:00.000Z",
      detail: { kind: "blocker", blockingIssue: null, blockedTaskCount: 1, images: [] },
      priority: null,
    });

    const permutations = [
      [oldHeavyBlocker, midOrdinary, newLightBlocker],
      [oldHeavyBlocker, newLightBlocker, midOrdinary],
      [midOrdinary, oldHeavyBlocker, newLightBlocker],
      [midOrdinary, newLightBlocker, oldHeavyBlocker],
      [newLightBlocker, oldHeavyBlocker, midOrdinary],
      [newLightBlocker, midOrdinary, oldHeavyBlocker],
    ];

    for (const input of permutations) {
      const sorted = [...input].sort((a, b) => comparePriorityItems(a, b, now, fallbackCompare));
      expect(sorted.map((item) => item.id)).toEqual([
        "old-heavy-blocker",
        "new-light-blocker",
        "mid-ordinary",
      ]);
    }
  });

  it("maintains strict transitivity across close scores with varying quickUnblockProb", () => {
    const itemA = makeItem({
      id: "A",
      priority: { score: 2.0, quickUnblock: true, quickUnblockProb: 0.9, scoredAt: "2026-12-18T14:00:00.000Z", profileVersion: 1 },
    });
    const itemB = makeItem({
      id: "B",
      priority: { score: 2.1, quickUnblock: false, quickUnblockProb: 0.5, scoredAt: "2026-12-18T14:00:00.000Z", profileVersion: 1 },
    });
    const itemC = makeItem({
      id: "C",
      priority: { score: 2.2, quickUnblock: false, quickUnblockProb: 0.1, scoredAt: "2026-12-18T14:00:00.000Z", profileVersion: 1 },
    });

    const permutations = [
      [itemA, itemB, itemC],
      [itemA, itemC, itemB],
      [itemB, itemA, itemC],
      [itemB, itemC, itemA],
      [itemC, itemA, itemB],
      [itemC, itemB, itemA],
    ];

    const expectedOrder = [...permutations[0]!].sort((a, b) =>
      comparePriorityItems(a, b, now, fallbackCompare),
    ).map((item) => item.id);

    for (const input of permutations) {
      const sorted = [...input].sort((a, b) => comparePriorityItems(a, b, now, fallbackCompare));
      expect(sorted.map((item) => item.id)).toEqual(expectedOrder);
    }
  });

  it("changes card fingerprint when updatedAt or retentionVersion changes", () => {
    const base = makeItem({ retentionVersion: 1, updatedAt: "2026-12-18T12:00:00.000Z" });
    const updated = makeItem({ retentionVersion: 1, updatedAt: "2026-12-18T13:00:00.000Z" });
    const bumped = makeItem({ retentionVersion: 2, updatedAt: "2026-12-18T12:00:00.000Z" });

    expect(cardChangeFingerprint(base)).not.toBe(cardChangeFingerprint(updated));
    expect(cardChangeFingerprint(base)).not.toBe(cardChangeFingerprint(bumped));
  });

  it("synthesizes a grounded deterministic fallback profile from behavioral events", () => {
    expect(buildDeterministicProfileDigest([])).toContain("No prior decision history yet");

    const digest = buildDeterministicProfileDigest([
      { action: "resolved", cardType: "review_plan", title: "Billing webhook fix", projectName: "Core Billing", requesterLabel: "@mayer", skippedAboveCount: 3 },
      { action: "claimed", cardType: "blocked_task", title: "Auth outage unblock", projectName: "Core Billing", requesterLabel: "@mayer", skippedAboveCount: 0 },
      { action: "archived", cardType: "review_deliverable", title: "Blog copy draft", projectName: "Marketing", requesterLabel: "@writer", skippedAboveCount: 0 },
      { action: "transferred", cardType: "review_deliverable", title: "Landing page tweak", projectName: "Marketing", requesterLabel: "@writer", skippedAboveCount: 0 },
    ]);

    expect(digest).toContain("Core Billing");
    expect(digest).toContain("review_plan");
    expect(digest).toContain("Marketing");
    expect(digest).toContain("Frequently archives, snoozes, or transfers");
  });
});
