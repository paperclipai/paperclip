import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import {
  budgetPolicies,
  budgetReservations,
  companies,
  companyDecisionModels,
  companyFastResponses,
  companyMemberships,
  costEvents,
  createDb,
  decisionInvocations,
  issues,
  userAttentionScores,
  userDecisionBehaviorEvents,
  userDecisionProfileRuns,
  userDecisionProfiles,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import { aiConnectionService } from "../services/ai-connections.js";
import { decisionModelService } from "../services/decision-models.js";
import {
  attentionProfileDistillationFeature,
  attentionUserPriorityFeature,
  decisionPrioritizationService,
} from "../services/decision-prioritization.js";
import { decisionPrioritizationGuidanceService } from "../services/decision-prioritization-guidance.js";
import {
  fastResponseReceipt,
  type FastResponseOutcome,
} from "../services/fast-response-provider.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
let home: string;
let seq = 0;

beforeAll(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-dp-budget-")));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "dp-budget-fixture");
  database = await startEmbeddedPostgresTestDatabase("paperclip-dp-budget-db-");
  db = createDb(database.connectionString);
  await instanceSettingsService(db).updateExperimental({
    enableDecisionPrioritization: true,
  });
}, 90_000);

afterAll(async () => {
  await database?.cleanup();
  vi.unstubAllEnvs();
  if (home) await rm(home, { recursive: true, force: true });
});

async function setupCompanyFixture() {
  const companyId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: `DP Budget Co ${++seq}`,
    issuePrefix: `DPB${seq}`,
  });
  await db.insert(companyMemberships).values([
    {
      companyId,
      principalId: "alice",
      principalType: "user",
      status: "active",
      membershipRole: "owner",
    },
    {
      companyId,
      principalId: "bob",
      principalType: "user",
      status: "active",
      membershipRole: "owner",
    },
  ]);

  const connections = aiConnectionService(db);
  const binding = await connections.save(
    companyId,
    "alice",
    {
      provider: "openai",
      method: "api_key",
      name: "Decision key",
      ownership: "shared",
      apiKey: "fixture-key",
      agentIds: [],
      allAgents: true,
    },
    "fixture-key",
  );

  await decisionModelService(db).configure(companyId, "alice", {
    ...binding,
    enabled: true,
    allowBackground: true,
  });

  return { companyId, binding };
}

async function seedBehaviorEvents(companyId: string, userId: string, count = 5) {
  const rows = Array.from({ length: count }, (_, idx) => ({
    companyId,
    userId,
    sourceKind: "approval",
    sourceId: randomUUID(),
    action: "resolved",
    cardType: "approval",
    title: `Approve deploy #${idx + 1}`,
    projectName: "Core",
    requesterLabel: "Release Bot",
    skippedAboveCount: idx % 2,
    latencySeconds: 30,
  }));
  await db.insert(userDecisionBehaviorEvents).values(rows);
}

function makeTextOutcome(costCents = "0.0500000", text = "Prioritizes Core production deploys and quick unblocks over routine reviews."): FastResponseOutcome {
  return {
    text,
    receipt: {
      ...fastResponseReceipt(),
      inputTokens: 120,
      outputTokens: 35,
      costCents,
      costStatus: "reported",
      pricingProvenance: { source: "provider_reported", evidence: "fixture" },
    },
  };
}

describe("decision-prioritization budget reservation & security", () => {
  it("reserves budget atomically so overlapping distillations cannot exceed the company cap", async () => {
    const { companyId } = await setupCompanyFixture();
    await db.insert(budgetPolicies).values({
      companyId,
      scopeType: "company",
      scopeId: companyId,
      windowKind: "calendar_month_utc",
      amount: 1,
      reservationCents: "1",
      notifyEnabled: false,
    });

    await seedBehaviorEvents(companyId, "alice", 5);
    await seedBehaviorEvents(companyId, "bob", 5);

    let enteredFirst!: () => void;
    const firstInFlight = new Promise<void>((resolve) => {
      enteredFirst = resolve;
    });
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const textProvider = vi.fn().mockImplementation(async () => {
      enteredFirst();
      await gate;
      return makeTextOutcome("0.0500000");
    });

    const service = decisionPrioritizationService(db, { textProvider });

    const firstRun = service.distillDueProfiles(1);
    await firstInFlight;

    // While first call is in-flight, verify a held budget reservation exists.
    const heldWhileRunning = await db
      .select()
      .from(budgetReservations)
      .where(eq(budgetReservations.companyId, companyId));
    expect(heldWhileRunning).toHaveLength(1);
    expect(heldWhileRunning[0]!.state).toBe("held");
    expect(heldWhileRunning[0]!.amountCents).toBe("1.0000000");

    // Second overlapping distillation must be rejected by atomic budget reservation check
    // and fall back to deterministic digest without calling the provider.
    const secondRun = service.distillDueProfiles(2);
    releaseFirst();

    await Promise.all([firstRun, secondRun]);

    expect(textProvider).toHaveBeenCalledTimes(1);

    // Reservation must be settled after completion, with actual cost recorded in cost_events.
    const reservationsAfter = await db
      .select()
      .from(budgetReservations)
      .where(eq(budgetReservations.companyId, companyId));
    expect(reservationsAfter).toHaveLength(1);
    expect(reservationsAfter[0]!.state).toBe("settled");
    expect(reservationsAfter[0]!.settledAt).not.toBeNull();

    const events = await db
      .select()
      .from(costEvents)
      .where(eq(costEvents.companyId, companyId));
    expect(events).toHaveLength(1);
    expect(events[0]!.usageKind).toBe("decision");
  });

  it("rejects distillation when committed spend plus reservation exceeds the cap", async () => {
    const { companyId } = await setupCompanyFixture();
    await db.insert(budgetPolicies).values({
      companyId,
      scopeType: "company",
      scopeId: companyId,
      windowKind: "calendar_month_utc",
      amount: 2,
      reservationCents: "2",
      notifyEnabled: false,
    });
    // 1 cent already committed; 1 cent left < 2 cent reservation -> must reject.
    await db.insert(costEvents).values({
      companyId,
      usageKind: "decision",
      provider: "openai",
      biller: "openai",
      billingType: "metered_api",
      model: "gpt-4.1-mini",
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 20,
      costCents: 1,
      costStatus: "reported",
      occurredAt: new Date(),
    });

    await seedBehaviorEvents(companyId, "alice", 5);

    const textProvider = vi.fn().mockResolvedValue(makeTextOutcome());
    const service = decisionPrioritizationService(db, { textProvider });

    const result = await service.distillDueProfiles(5);
    expect(result.distilled).toBe(1);
    expect(textProvider).not.toHaveBeenCalled();

    const profiles = await db
      .select()
      .from(userDecisionProfiles)
      .where(eq(userDecisionProfiles.companyId, companyId));
    expect(profiles[0]!.profileSource).toBe("fallback");
  });

  it("releases held reservation on thrown provider failure and settles actual cost on failed provider receipt", async () => {
    const { companyId } = await setupCompanyFixture();
    await db.insert(budgetPolicies).values({
      companyId,
      scopeType: "company",
      scopeId: companyId,
      windowKind: "calendar_month_utc",
      amount: 1,
      reservationCents: "1",
      notifyEnabled: false,
    });

    // Case 1: provider throws -> reservation must be released (not stuck held) and no cost event recorded.
    await seedBehaviorEvents(companyId, "alice", 5);
    const throwingProvider = vi.fn().mockRejectedValueOnce(new Error("network reset"));
    const svc1 = decisionPrioritizationService(db, { textProvider: throwingProvider });
    await svc1.distillDueProfiles(5);

    const afterThrow = await db
      .select()
      .from(budgetReservations)
      .where(eq(budgetReservations.companyId, companyId));
    expect(afterThrow).toHaveLength(1);
    expect(afterThrow[0]!.state).toBe("released");
    expect(afterThrow[0]!.settledAt).not.toBeNull();
    expect(
      await db.select().from(costEvents).where(eq(costEvents.companyId, companyId)),
    ).toHaveLength(0);

    // Case 2: because unused funds were released, bob's call is admitted;
    // provider returns a failure with partial actual cost -> settles actual cost & releases hold.
    await seedBehaviorEvents(companyId, "bob", 5);
    const partialFailProvider = vi.fn().mockResolvedValueOnce({
      errorCode: "provider_failed",
      noProviderWork: false,
      receipt: {
        ...fastResponseReceipt(),
        inputTokens: 80,
        outputTokens: 0,
        costCents: "0.0200000",
        costStatus: "reported",
        pricingProvenance: { source: "provider_reported", evidence: "partial" },
      },
    } satisfies FastResponseOutcome);
    const svc2 = decisionPrioritizationService(db, { textProvider: partialFailProvider });
    await svc2.distillDueProfiles(5);

    expect(partialFailProvider).toHaveBeenCalledTimes(1);
    const reservations = await db
      .select()
      .from(budgetReservations)
      .where(eq(budgetReservations.companyId, companyId));
    expect(reservations).toHaveLength(2);
    expect(reservations.every((r) => r.state !== "held")).toBe(true);
    expect(reservations.some((r) => r.state === "settled")).toBe(true);

    const settledCosts = await db
      .select()
      .from(costEvents)
      .where(eq(costEvents.companyId, companyId));
    expect(settledCosts).toHaveLength(1);
  });

  it("enforces hourly scoring cap from immutable decision_invocations even after user reset", async () => {
    const { companyId, binding } = await setupCompanyFixture();

    // Seed 100 recent attention.user_priority invocations (reaching MAX_COMPANY_SCORES_PER_HOUR).
    const now = new Date();
    await db.insert(decisionInvocations).values(
      Array.from({ length: 100 }, () => ({
        id: randomUUID(),
        companyId,
        feature: attentionUserPriorityFeature.id,
        actorType: "system",
        actorId: "paperclip-decision-prioritization",
        responsibleUserId: "alice",
        connectionId: binding.connectionId,
        grantId: binding.grantId,
        provider: "openai",
        model: "gpt-6-luna",
        questionTypes: ["score", "boolean"],
        status: "succeeded",
        startedAt: now,
        finishedAt: now,
      })),
    );

    const decide = vi.fn();
    const service = decisionPrioritizationService(db, {
      decisionModel: {
        decide,
        status: vi.fn(),
        configure: vi.fn(),
        history: vi.fn(),
        recoverInterrupted: vi.fn(),
        test: vi.fn(),
      } as unknown as ReturnType<typeof decisionModelService>,
    });

    // Resetting user profile deletes user_attention_scores rows but must NOT bypass the hourly cap.
    await service.resetUserProfile(companyId, "alice");

    await db.insert(userAttentionScores).values({
      companyId,
      userId: "alice",
      sourceKind: "approval",
      sourceId: randomUUID(),
      changeFingerprint: "fp-after-reset",
      status: "pending",
      cardSnapshot: { title: "Test card" },
    });

    const result = await service.processPendingScores(10);
    expect(result.processed).toBe(0);
    expect(decide).not.toHaveBeenCalled();

    const [row] = await db
      .select()
      .from(userAttentionScores)
      .where(eq(userAttentionScores.companyId, companyId));
    expect(row!.status).toBe("failed");
    expect(row!.errorCode).toBe("rate_limited");
  });

  it("keeps reservation held on unpriced receipt and records a recoverable decision_invocation", async () => {
    const { companyId } = await setupCompanyFixture();
    await db.insert(budgetPolicies).values({
      companyId,
      scopeType: "company",
      scopeId: companyId,
      windowKind: "calendar_month_utc",
      amount: 1000,
      reservationCents: "100",
      notifyEnabled: false,
    });
    await seedBehaviorEvents(companyId, "alice", 5);

    const textProvider = vi.fn(async (): Promise<FastResponseOutcome> => ({
      errorCode: "provider_timeout",
      noProviderWork: false,
      receipt: {
        ...fastResponseReceipt(),
        costStatus: "unpriced",
      },
    }));

    const service = decisionPrioritizationService(db, { textProvider });
    const result = await service.distillDueProfiles(5);
    expect(result.distilled).toBe(1);

    const reservations = await db
      .select()
      .from(budgetReservations)
      .where(eq(budgetReservations.companyId, companyId));
    expect(reservations).toHaveLength(1);
    expect(reservations[0]!.state).toBe("held");

    const invocations = await db
      .select()
      .from(decisionInvocations)
      .where(eq(decisionInvocations.companyId, companyId));
    expect(invocations).toHaveLength(1);
    expect(invocations[0]!.id).toBe(reservations[0]!.decisionInvocationId);
    expect(invocations[0]!.feature).toBe(attentionProfileDistillationFeature.id);
    expect(invocations[0]!.status).toBe("unknown");
  });

  it("prevents resetUserProfile from bypassing the 24h paid LLM distillation cooldown", async () => {
    const { companyId } = await setupCompanyFixture();
    await seedBehaviorEvents(companyId, "alice", 5);

    const textProvider = vi.fn(async (): Promise<FastResponseOutcome> => ({
      text: "Prioritizes urgent engineering blockers and production incidents.",
      receipt: {
        ...fastResponseReceipt(),
        inputTokens: 150,
        outputTokens: 25,
        costCents: "0.0200000",
        costStatus: "reported",
        pricingProvenance: { source: "provider_reported", evidence: "fixture" },
        providerRequestId: `req-${randomUUID()}`,
      },
    }));

    const service = decisionPrioritizationService(db, { textProvider });
    await service.distillDueProfiles(5);
    expect(textProvider).toHaveBeenCalledTimes(1);

    // User resets profile and triggers 5 new actions within the same 24h window.
    await service.resetUserProfile(companyId, "alice");
    await seedBehaviorEvents(companyId, "alice", 5);
    await service.distillDueProfiles(5);

    // Paid LLM must NOT be called again within 24h; deterministic fallback is used instead.
    expect(textProvider).toHaveBeenCalledTimes(1);
    const [profile] = await db
      .select()
      .from(userDecisionProfiles)
      .where(eq(userDecisionProfiles.companyId, companyId));
    expect(profile!.profileSource).toBe("fallback");
  });

  it("does not spend via Fast Responses when the company Decision Model is disabled", async () => {
    const { companyId, binding } = await setupCompanyFixture();
    await seedBehaviorEvents(companyId, "alice", 5);

    // Disable Decision Model while enabling Fast Responses.
    await db
      .update(companyDecisionModels)
      .set({ enabled: false })
      .where(eq(companyDecisionModels.companyId, companyId));
    await db.insert(companyFastResponses).values({
      companyId,
      enabled: true,
      connectionId: binding.connectionId,
      grantId: binding.grantId,
      model: "gpt-4o-mini",
    });

    const textProvider = vi.fn();
    const service = decisionPrioritizationService(db, { textProvider });
    const result = await service.distillDueProfiles(5);
    expect(result.distilled).toBe(0);
    expect(textProvider).not.toHaveBeenCalled();
  });

  it("counts failed scoring calls toward the hourly cap and publishes live refresh events on success", async () => {
    const { companyId, binding } = await setupCompanyFixture();
    const now = new Date();
    // Seed 99 recent invocations — only 1 slot left in the hourly cap of 100.
    await db.insert(decisionInvocations).values(
      Array.from({ length: 99 }, () => ({
        id: randomUUID(),
        companyId,
        feature: attentionUserPriorityFeature.id,
        actorType: "system",
        actorId: "paperclip-decisions",
        responsibleUserId: "alice",
        connectionId: binding.connectionId,
        grantId: binding.grantId,
        provider: "openai",
        model: "gpt-6-luna",
        questionTypes: ["score", "boolean"],
        status: "succeeded",
        startedAt: now,
        finishedAt: now,
      })),
    );

    await db.insert(userAttentionScores).values([
      {
        companyId,
        userId: "alice",
        sourceKind: "approval",
        sourceId: randomUUID(),
        changeFingerprint: "fp-fail-1",
        status: "pending",
        cardSnapshot: { title: "Card 1" },
      },
      {
        companyId,
        userId: "alice",
        sourceKind: "approval",
        sourceId: randomUUID(),
        changeFingerprint: "fp-fail-2",
        status: "pending",
        cardSnapshot: { title: "Card 2" },
      },
    ]);

    const decide = vi.fn().mockResolvedValue({
      status: "failed",
      invocationId: randomUUID(),
      errorCode: "provider_failed",
      usage: { inputTokens: 0, outputTokens: 0, costCents: "0", costStatus: "reported" },
    });
    const service = decisionPrioritizationService(db, {
      decisionModel: { decide } as unknown as ReturnType<typeof decisionModelService>,
    });

    await service.processPendingScores(10);
    // Only the first card is dispatched; the second must be rate_limited within the same batch.
    expect(decide).toHaveBeenCalledTimes(1);

    const rows = await db
      .select()
      .from(userAttentionScores)
      .where(eq(userAttentionScores.companyId, companyId));
    expect(rows.map((r) => r.errorCode).sort()).toEqual(["provider_failed", "rate_limited"]);

    // Now test live event publication on a fresh company with a succeeding score.
    const { companyId: liveCompanyId } = await setupCompanyFixture();
    await db.insert(userAttentionScores).values({
      companyId: liveCompanyId,
      userId: "alice",
      sourceKind: "approval",
      sourceId: randomUUID(),
      changeFingerprint: "fp-live-1",
      status: "pending",
      cardSnapshot: { title: "Live Card" },
    });
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = subscribeCompanyLiveEvents(liveCompanyId, (event) => {
      events.push({ type: event.type, payload: event.payload });
    });
    try {
      const liveService = decisionPrioritizationService(db, {
        decisionModel: {
          decide: vi.fn().mockResolvedValue({
            status: "succeeded",
            invocationId: randomUUID(),
            answers: {
              priority_for_user: { type: "score", score: 2.7 },
              quick_unblock: { type: "boolean", value: true, probability: 0.9 },
            },
            usage: { inputTokens: 100, outputTokens: 10, costCents: "0.01", costStatus: "reported" },
          }),
        } as unknown as ReturnType<typeof decisionModelService>,
      });
      const liveResult = await liveService.processPendingScores(10);
      expect(liveResult.processed).toBe(1);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "activity.logged",
          payload: expect.objectContaining({
            action: "attention.prioritization_scored",
            entityType: "company",
            entityId: liveCompanyId,
          }),
        }),
      );
    } finally {
      unsubscribe();
    }
  });

  it("persists manual guidance edits, records profile mining run history with diffs, and lists merged user-scoped runs", async () => {
    const { companyId } = await setupCompanyFixture();
    const guidanceSvc = decisionPrioritizationGuidanceService(db);
    const prioritizationSvc = decisionPrioritizationService(db, {
      textProvider: vi.fn().mockResolvedValue({
        text: "- Prioritize production deploys\n- Defer routine copy edits",
        receipt: fastResponseReceipt({ inputTokens: 120, outputTokens: 28 }),
      } as FastResponseOutcome),
    });

    // Manual guidance save creates v1 with profileSource = "manual"
    const initial = await guidanceSvc.getGuidance(companyId, "alice");
    expect(initial.profileText).toBe("");
    expect(initial.profileVersion).toBe(0);

    const saved = await guidanceSvc.updateGuidance(
      companyId,
      "alice",
      "- Always surface billing blockers first",
    );
    expect(saved.profileText).toBe("- Always surface billing blockers first");
    expect(saved.profileSource).toBe("manual");
    expect(saved.profileVersion).toBe(1);

    // Other users in the same company stay isolated
    const bobGuidance = await guidanceSvc.getGuidance(companyId, "bob");
    expect(bobGuidance.profileText).toBe("");
    expect(bobGuidance.profileVersion).toBe(0);

    // Seed a behavior event and trigger manual distillation
    await db.insert(userDecisionBehaviorEvents).values({
      companyId,
      userId: "alice",
      sourceKind: "approval",
      sourceId: randomUUID(),
      action: "resolve",
      cardType: "approval",
      title: "Approve production deploy",
      projectName: "Cloud Infra",
      requesterLabel: "InfraBot",
      skippedAboveCount: 3,
      latencySeconds: 15,
    });

    const miningRun = await prioritizationSvc.runUserProfileDistillationNow(companyId, "alice");
    expect(miningRun.kind).toBe("mining");
    expect(miningRun.profileVersion).toBe(2);
    expect(miningRun.previousProfileText).toBe("- Always surface billing blockers first");
    expect(miningRun.profileText).toContain("Prioritize production deploys");

    // Verify row persisted in user_decision_profile_runs
    const storedRuns = await db
      .select()
      .from(userDecisionProfileRuns)
      .where(eq(userDecisionProfileRuns.companyId, companyId));
    expect(storedRuns).toHaveLength(1);
    expect(storedRuns[0]?.previousProfileText).toBe("- Always surface billing blockers first");

    // Seed a scoring row (including one tied to a private issue alice cannot read)
    const privateIssueId = randomUUID();
    await db.insert(issues).values({
      id: privateIssueId,
      companyId,
      title: "Private executive task",
      identifier: `PRIV-${seq}`,
      status: "todo",
      visibility: "private",
      createdByUserId: "bob",
    });

    await db.insert(userAttentionScores).values([
      {
        companyId,
        userId: "alice",
        sourceKind: "approval",
        sourceId: randomUUID(),
        changeFingerprint: "fp-alice-1",
        status: "scored",
        priorityScore: 92,
        quickUnblockProb: 0.85,
        profileVersion: 2,
        cardSnapshot: { title: "Approve staging pool bump" },
        scoredAt: new Date(Date.now() - 5_000),
      },
      {
        companyId,
        userId: "alice",
        sourceKind: "approval",
        sourceId: randomUUID(),
        changeFingerprint: "fp-alice-private",
        status: "scored",
        priorityScore: 88,
        quickUnblockProb: 0.7,
        profileVersion: 2,
        issueId: privateIssueId,
        cardSnapshot: { title: "Private executive task" },
        scoredAt: new Date(Date.now() - 2_000),
      },
      {
        companyId,
        userId: "bob",
        sourceKind: "approval",
        sourceId: randomUUID(),
        changeFingerprint: "fp-bob-1",
        status: "scored",
        priorityScore: 50,
        quickUnblockProb: 0.5,
        profileVersion: 1,
        cardSnapshot: { title: "Bob private card" },
        scoredAt: new Date(),
      },
    ]);

    const aliceActor = {
      type: "board" as const,
      userId: "alice",
      source: "session" as const,
      isInstanceAdmin: false,
      companyIds: [companyId],
    };
    const bobActor = {
      type: "board" as const,
      userId: "bob",
      source: "session" as const,
      isInstanceAdmin: false,
      companyIds: [companyId],
    };

    const aliceRuns = await guidanceSvc.listRuns(companyId, "alice", aliceActor);
    expect(aliceRuns).toHaveLength(2);
    expect(aliceRuns.map((r) => r.kind)).toEqual(["mining", "scoring"]);
    expect(aliceRuns[1]?.title).toBe("Approve staging pool bump");
    expect(aliceRuns[1]?.priorityScore).toBe(92);

    const bobRuns = await guidanceSvc.listRuns(companyId, "bob", bobActor);
    expect(bobRuns).toHaveLength(1);
    expect(bobRuns[0]?.title).toBe("Bob private card");

    // Updating guidance re-queues existing scored cards for alice so new guidance applies
    await guidanceSvc.updateGuidance(companyId, "alice", "- Put security first");
    const aliceScoresAfterEdit = await db
      .select({ status: userAttentionScores.status, priorityScore: userAttentionScores.priorityScore })
      .from(userAttentionScores)
      .where(and(eq(userAttentionScores.companyId, companyId), eq(userAttentionScores.userId, "alice")));
    expect(aliceScoresAfterEdit.every((row) => row.status === "pending" && row.priorityScore === null)).toBe(true);
  });
});
