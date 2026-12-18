import { randomUUID } from "node:crypto";
import { eq, ne } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  type Db,
  heartbeatRuns,
  providerAdmissionBindings,
  providerAdmissionLanes,
  providerAdmissionReservations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import {
  providerAdmissionPaceIntervalMs,
  providerAdmissionService,
  providerAdmissionWindowError,
} from "./provider-admission.js";

describe("provider admission replay", () => {
  /** covers: AC-1 (spec: SOL-23440 design-note §5) */
  it("AC-1: fails closed for missing, reversed, expired, future, and stale windows", () => {
    const now = new Date("2026-12-18T12:00:00.000Z");
    const valid = {
      now,
      windowId: "weekly:2026-12-24T21:07:37Z",
      providerUsedBasisPoints: 7_700,
      observedAt: new Date("2026-12-18T11:59:00.000Z"),
      resetAt: new Date("2026-12-24T21:07:37.000Z"),
      snapshotMaxAgeSeconds: 300,
    };
    expect(providerAdmissionWindowError({ ...valid, windowId: null })).toBe("provider_window_missing");
    expect(providerAdmissionWindowError({ ...valid, resetAt: valid.observedAt })).toBe("provider_window_reversed");
    expect(providerAdmissionWindowError({ ...valid, resetAt: now })).toBe("provider_window_expired");
    expect(
      providerAdmissionWindowError({
        ...valid,
        observedAt: new Date("2026-12-18T12:00:01.000Z"),
      }),
    ).toBe("provider_snapshot_from_future");
    expect(
      providerAdmissionWindowError({
        ...valid,
        observedAt: new Date("2026-12-18T11:54:59.999Z"),
      }),
    ).toBe("provider_snapshot_stale");
    expect(providerAdmissionWindowError(valid)).toBeNull();
  });

  /** covers: AC-2 (spec: SOL-23440 design-note §2/§5) */
  it("AC-2: derives bounded pacing from usable points and actual reset time", () => {
    const now = new Date("2026-12-18T12:00:00.000Z");
    const resetAt = new Date("2026-12-19T12:00:00.000Z");
    expect(
      providerAdmissionPaceIntervalMs({
        now,
        resetAt,
        usableBasisPoints: 1_300,
        reservationBasisPoints: 100,
      }),
    ).toBe(Math.ceil((100 * 86_400_000) / 1_300));
    expect(
      providerAdmissionPaceIntervalMs({
        now,
        resetAt,
        usableBasisPoints: 0,
        reservationBasisPoints: 100,
      }),
    ).toBeNull();
    expect(
      providerAdmissionPaceIntervalMs({
        now,
        resetAt: now,
        usableBasisPoints: 1_300,
        reservationBasisPoints: 100,
      }),
    ).toBeNull();
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)(
  "durable provider admission (embedded postgres)",
  () => {
    let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
    let db: ReturnType<typeof createDb>;

    beforeAll(async () => {
      database = await startEmbeddedPostgresTestDatabase("provider-admission-");
      db = createDb(database.connectionString);
    }, 30_000);

    afterAll(async () => {
      await database?.cleanup();
    });

    async function seedLane(input?: {
      providerUsedBasisPoints?: number;
      reserveBasisPoints?: number;
      reservationBasisPoints?: number;
      windowId?: string;
      selector?: boolean;
      adapterType?: string;
    }) {
      const companyId = randomUUID();
      const agentId = randomUUID();
      const adapterType = input?.adapterType ?? "codex_local";
      const now = new Date();
      await db.insert(companies).values({
        id: companyId,
        name: "Provider admission test",
        issuePrefix: `P${companyId.slice(0, 7)}`,
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Agent",
        role: "general",
        adapterType,
        status: "idle",
        adapterConfig: {
          env: {
            CODEX_HOME: { type: "plain", value: "/home/egor/.codex" },
          },
        },
      });
      const [lane] = await db
        .insert(providerAdmissionLanes)
        .values({
          laneKey: `codex-a-${agentId}`,
          selectorJson: input?.selector
            ? {
                adapterType,
              }
            : null,
          reserveBasisPoints: input?.reserveBasisPoints ?? 1_000,
          reservationBasisPoints: input?.reservationBasisPoints ?? 100,
          snapshotMaxAgeSeconds: 300,
          windowId: input?.windowId ?? "weekly:one",
          providerUsedBasisPoints: input?.providerUsedBasisPoints ?? 8_900,
          observedAt: now,
          resetAt: new Date(now.getTime() + 86_400_000),
        })
        .returning();
      if (!input?.selector) {
        await db.insert(providerAdmissionBindings).values({
          agentId,
          laneId: lane.id,
        });
      }
      return { companyId, agentId, lane, now };
    }

    async function createRun(companyId: string, agentId: string) {
      return db
        .insert(heartbeatRuns)
        .values({ companyId, agentId })
        .returning()
        .then((rows) => rows[0]);
    }

    /** covers: AC-3 (spec: SOL-23440 design-note §2/§5) */
    it("AC-3: atomically admits one concurrent reservation and replays it after restart", async () => {
      const { companyId, agentId, lane, now } = await seedLane();
      const [first, second] = await Promise.all([
        createRun(companyId, agentId),
        createRun(companyId, agentId),
      ]);
      const service = providerAdmissionService(db);
      const decisions = await Promise.all([
        service.admitRun(first, now),
        service.admitRun(second, now),
      ]);
      expect(decisions.map((decision) => decision.outcome).sort()).toEqual([
        "deferred",
        "reserved",
      ]);
      const reservedRun = decisions[0].outcome === "reserved" ? first : second;
      expect(
        await providerAdmissionService(db).admitRun(reservedRun, now),
      ).toEqual({ outcome: "already_reserved" });

      await db
        .update(providerAdmissionLanes)
        .set({ observedAt: new Date(now.getTime() - 301_000) })
        .where(eq(providerAdmissionLanes.id, lane.id));
      expect(await providerAdmissionService(db).admitRun(reservedRun, now)).toMatchObject({
        outcome: "deferred",
        reason: "provider_snapshot_stale",
      });
      await db
        .update(providerAdmissionLanes)
        .set({
          windowId: "weekly:two",
          observedAt: now,
          resetAt: new Date(now.getTime() + 2 * 86_400_000),
          nextAdmissibleAt: null,
        })
        .where(eq(providerAdmissionLanes.id, lane.id));
      expect(await providerAdmissionService(db).admitRun(reservedRun, now)).toEqual({
        outcome: "reserved",
      });
      expect(
        await db
          .select({ windowId: providerAdmissionReservations.windowId })
          .from(providerAdmissionReservations)
          .where(eq(providerAdmissionReservations.runId, reservedRun.id)),
      ).toEqual([{ windowId: "weekly:two" }]);
      expect(
        await db
          .select()
          .from(providerAdmissionReservations)
          .where(eq(providerAdmissionReservations.status, "reserved")),
      ).toHaveLength(1);
      expect(await service.listDueAgentIds(now)).toEqual([]);
      expect(
        await service.listDueAgentIds(
          new Date(now.getTime() + 2 * 86_400_000),
        ),
      ).toEqual([{ agentId }]);

      await db
        .update(heartbeatRuns)
        .set({ status: "queued" })
        .where(eq(heartbeatRuns.id, reservedRun.id));
      const nextAdmissionAt = await providerAdmissionService(db).nextQueuedAdmissionAt();
      expect(nextAdmissionAt).toBeTypeOf("number");
    });

    /** covers: AC-4 (spec: SOL-23440 design-note §2/§5) */
    it("AC-4: reconciles interrupted work and does not double count across a reset", async () => {
      const { companyId, agentId, lane, now } = await seedLane({
        providerUsedBasisPoints: 8_800,
      });
      const first = await createRun(companyId, agentId);
      expect((await providerAdmissionService(db).admitRun(first, now)).outcome).toBe(
        "reserved",
      );
      await db
        .update(heartbeatRuns)
        .set({ status: "interrupted", finishedAt: now })
        .where(eq(heartbeatRuns.id, first.id));
      await db
        .update(providerAdmissionLanes)
        .set({ nextAdmissibleAt: null })
        .where(eq(providerAdmissionLanes.id, lane.id));
      const second = await createRun(companyId, agentId);
      expect((await providerAdmissionService(db).admitRun(second, now)).outcome).toBe(
        "reserved",
      );

      await db
        .update(providerAdmissionLanes)
        .set({
          windowId: "weekly:two",
          providerUsedBasisPoints: 8_900,
          observedAt: now,
          resetAt: new Date(now.getTime() + 2 * 86_400_000),
          nextAdmissibleAt: null,
        })
        .where(eq(providerAdmissionLanes.id, lane.id));
      const third = await createRun(companyId, agentId);
      expect((await providerAdmissionService(db).admitRun(third, now)).outcome).toBe(
        "reserved",
      );
    });

    /** covers: AC-3 (spec: SOL-23440 design-note §2/§5) */
    it("AC-3: rolls back pacing after a failed claim and idles while run slots are full", async () => {
      const { companyId, agentId, lane, now } = await seedLane({
        providerUsedBasisPoints: 8_800,
      });
      await db
        .update(providerAdmissionLanes)
        .set({ enabled: false })
        .where(ne(providerAdmissionLanes.id, lane.id));
      const service = providerAdmissionService(db);
      const provisional = await createRun(companyId, agentId);
      expect(await service.admitRun(provisional, now)).toEqual({ outcome: "reserved" });
      expect(
        await db
          .select({ nextAdmissibleAt: providerAdmissionLanes.nextAdmissibleAt })
          .from(providerAdmissionLanes)
          .where(eq(providerAdmissionLanes.id, lane.id)),
      ).toEqual([{ nextAdmissibleAt: expect.any(Date) }]);

      await db
        .update(providerAdmissionLanes)
        .set({ nextAdmissibleAt: new Date(now.getTime() - 1_000) })
        .where(eq(providerAdmissionLanes.id, lane.id));
      const newer = await createRun(companyId, agentId);
      expect(await service.admitRun(newer, now)).toEqual({ outcome: "reserved" });
      const [{ nextAdmissibleAt: newerDeadline }] = await db
        .select({ nextAdmissibleAt: providerAdmissionLanes.nextAdmissibleAt })
        .from(providerAdmissionLanes)
        .where(eq(providerAdmissionLanes.id, lane.id));

      await service.releaseRun(provisional.id, now);
      expect(
        await db
          .select({
            status: providerAdmissionReservations.status,
          })
          .from(providerAdmissionReservations)
          .where(eq(providerAdmissionReservations.runId, provisional.id)),
      ).toEqual([{ status: "released" }]);
      expect(
        await db
          .select({ nextAdmissibleAt: providerAdmissionLanes.nextAdmissibleAt })
          .from(providerAdmissionLanes)
          .where(eq(providerAdmissionLanes.id, lane.id)),
      ).toEqual([{ nextAdmissibleAt: newerDeadline }]);
      await service.releaseRun(newer.id, now);
      expect(
        await db
          .select({ nextAdmissibleAt: providerAdmissionLanes.nextAdmissibleAt })
          .from(providerAdmissionLanes)
          .where(eq(providerAdmissionLanes.id, lane.id)),
      ).toEqual([{ nextAdmissibleAt: null }]);

      const running = await createRun(companyId, agentId);
      await db
        .update(heartbeatRuns)
        .set({ status: "running" })
        .where(eq(heartbeatRuns.id, running.id));
      await db
        .update(agents)
        .set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } })
        .where(eq(agents.id, agentId));
      const queued = await createRun(companyId, agentId);
      await db
        .update(providerAdmissionLanes)
        .set({ nextAdmissibleAt: new Date(now.getTime() - 1_000) })
        .where(eq(providerAdmissionLanes.id, lane.id));
      expect(await service.nextQueuedAdmissionAt()).toBeNull();

      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: now })
        .where(eq(heartbeatRuns.id, running.id));
      expect(await service.nextQueuedAdmissionAt()).toBeLessThanOrEqual(now.getTime());
      expect(queued.status).toBe("queued");
    });

    /** covers: AC-3 (spec: SOL-23440 design-note §2/§5) */
    it("AC-3: serializes two claimants with failed-claim release", async () => {
      const { companyId, agentId, lane, now } = await seedLane({
        providerUsedBasisPoints: 8_800,
      });
      const service = providerAdmissionService(db);
      const run = await createRun(companyId, agentId);
      expect(await service.admitRun(run, now)).toEqual({ outcome: "reserved" });
      expect(await service.admitRun(run, now)).toEqual({ outcome: "already_reserved" });

      // The first claimant fails after the second has observed the existing
      // reservation. The second must revalidate instead of starting bare.
      await service.releaseRun(run.id, now);
      const claimedAfterRelease = await db.transaction(async (tx) => {
        const claimDb = tx as unknown as Db;
        if (!await service.confirmRunReservationForClaim(claimDb, run.id)) return null;
        return claimDb.update(heartbeatRuns).set({ status: "running" })
          .where(eq(heartbeatRuns.id, run.id)).returning()
          .then((rows) => rows[0] ?? null);
      });
      expect(claimedAfterRelease).toBeNull();

      // Re-admission gives the queued run a fresh reservation. Hold the claim's
      // run lock while a failed claimant tries to release it: release must wait,
      // observe running, and preserve both reservation and pacing.
      expect(await service.admitRun(run, now)).toEqual({ outcome: "reserved" });
      let continueClaim!: () => void;
      let claimLocked!: () => void;
      const claimGate = new Promise<void>((resolve) => { continueClaim = resolve; });
      const claimLockedPromise = new Promise<void>((resolve) => { claimLocked = resolve; });
      const claimPromise = db.transaction(async (tx) => {
        const claimDb = tx as unknown as Db;
        expect(await service.confirmRunReservationForClaim(claimDb, run.id)).toBe(true);
        claimLocked();
        await claimGate;
        return claimDb.update(heartbeatRuns).set({ status: "running" })
          .where(eq(heartbeatRuns.id, run.id)).returning()
          .then((rows) => rows[0] ?? null);
      });
      await claimLockedPromise;
      const concurrentRelease = service.releaseRun(run.id, now);
      continueClaim();
      expect(await claimPromise).toMatchObject({ status: "running" });
      await concurrentRelease;

      expect(
        await db.select({ status: providerAdmissionReservations.status })
          .from(providerAdmissionReservations)
          .where(eq(providerAdmissionReservations.runId, run.id)),
      ).toEqual([{ status: "reserved" }]);
      expect(
        await db.select({ nextAdmissibleAt: providerAdmissionLanes.nextAdmissibleAt })
          .from(providerAdmissionLanes)
          .where(eq(providerAdmissionLanes.id, lane.id)),
      ).toEqual([{ nextAdmissibleAt: expect.any(Date) }]);
    });

    /** covers: AC-3 (spec: SOL-23440 design-note §2/§5) */
    it("AC-3: admission and release use one deadlock-free lock order", async () => {
      const { companyId, agentId, lane, now } = await seedLane({
        providerUsedBasisPoints: 8_800,
      });
      const service = providerAdmissionService(db);
      const run = await createRun(companyId, agentId);
      expect(await service.admitRun(run, now)).toEqual({ outcome: "reserved" });

      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("provider lock-order replay timed out")), 5_000);
      });
      await expect(Promise.race([
        Promise.all([service.admitRun(run, now), service.releaseRun(run.id, now)]),
        timeout,
      ])).resolves.toBeDefined();
      if (timer) clearTimeout(timer);

      const [reservation] = await db
        .select({ status: providerAdmissionReservations.status })
        .from(providerAdmissionReservations)
        .where(eq(providerAdmissionReservations.runId, run.id));
      const [laneState] = await db
        .select({ nextAdmissibleAt: providerAdmissionLanes.nextAdmissibleAt })
        .from(providerAdmissionLanes)
        .where(eq(providerAdmissionLanes.id, lane.id));
      expect(
        reservation.status === "reserved"
          ? laneState.nextAdmissibleAt instanceof Date
          : laneState.nextAdmissibleAt === null,
      ).toBe(true);
    });

    /** covers: AC-3 (spec: SOL-23440 design-note §2/§5) */
    it("AC-3: ignores paused-agent deadlines until resume", async () => {
      const { companyId, agentId, lane, now } = await seedLane({
        providerUsedBasisPoints: 8_800,
      });
      const service = providerAdmissionService(db);
      await createRun(companyId, agentId);
      await db.update(providerAdmissionLanes)
        .set({ enabled: false })
        .where(ne(providerAdmissionLanes.id, lane.id));
      await db.update(providerAdmissionLanes)
        .set({ nextAdmissibleAt: new Date(now.getTime() - 1_000) })
        .where(eq(providerAdmissionLanes.id, lane.id));
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));

      expect(await service.listDueAgentIds(now, { includeUnscheduled: false })).toEqual([]);
      expect(await service.nextQueuedAdmissionAt()).toBeNull();

      await db.update(agents).set({ status: "idle" }).where(eq(agents.id, agentId));
      expect(await service.listDueAgentIds(now, { includeUnscheduled: false }))
        .toEqual([{ agentId }]);
      expect(await service.nextQueuedAdmissionAt()).toBeLessThanOrEqual(now.getTime());
    });

    /** covers: AC-5 (spec: SOL-23440 design-note §1/§5) */
    it("AC-5: exempts only a verified manual user wake from a missing snapshot", async () => {
      const { companyId, agentId, lane, now } = await seedLane();
      await db
        .update(providerAdmissionLanes)
        .set({
          windowId: null,
          providerUsedBasisPoints: null,
          observedAt: null,
          resetAt: null,
          nextAdmissibleAt: new Date(now.getTime() - 1_000),
        })
        .where(eq(providerAdmissionLanes.id, lane.id));
      const [wake] = await db
        .insert(agentWakeupRequests)
        .values({
          companyId,
          agentId,
          source: "on_demand",
          triggerDetail: "manual",
          requestedByActorType: "user",
          payload: { manualUserWake: true },
        })
        .returning();
      const [manualRun] = await db
        .insert(heartbeatRuns)
        .values({ companyId, agentId, wakeupRequestId: wake.id })
        .returning();
      expect(await providerAdmissionService(db).admitRun(manualRun, now)).toEqual({
        outcome: "owner_exempt",
      });
      const automationRun = await createRun(companyId, agentId);
      expect(await providerAdmissionService(db).admitRun(automationRun, now)).toMatchObject({
        outcome: "deferred",
        reason: "provider_window_missing",
      });
      expect(
        await db
          .select({ nextAdmissibleAt: providerAdmissionLanes.nextAdmissibleAt })
          .from(providerAdmissionLanes)
          .where(eq(providerAdmissionLanes.id, lane.id)),
      ).toEqual([{ nextAdmissibleAt: null }]);

      const futurePacingAt = new Date(now.getTime() + 3_600_000);
      await db
        .update(providerAdmissionLanes)
        .set({ nextAdmissibleAt: futurePacingAt })
        .where(eq(providerAdmissionLanes.id, lane.id));
      const secondAutomationRun = await createRun(companyId, agentId);
      expect(
        await providerAdmissionService(db).admitRun(secondAutomationRun, now),
      ).toMatchObject({ outcome: "deferred", reason: "provider_window_missing" });
      expect(
        await db
          .select({ nextAdmissibleAt: providerAdmissionLanes.nextAdmissibleAt })
          .from(providerAdmissionLanes)
          .where(eq(providerAdmissionLanes.id, lane.id)),
      ).toEqual([{ nextAdmissibleAt: futurePacingAt }]);
    });

    /** covers: AC-7 (spec: SOL-23440 design-note §1/§5) */
    it("AC-7: matches the live adapter identity and releases an agent that leaves the lane", async () => {
      const { companyId, agentId, now } = await seedLane({ selector: true });
      const codexRun = await createRun(companyId, agentId);
      expect((await providerAdmissionService(db).admitRun(codexRun, now)).outcome).toBe(
        "reserved",
      );
      await db
        .update(agents)
        .set({ adapterType: "claude_local" })
        .where(eq(agents.id, agentId));
      const claudeRun = await createRun(companyId, agentId);
      expect(await providerAdmissionService(db).admitRun(claudeRun, now)).toEqual({
        outcome: "unscoped",
      });
    });

    /** covers: AC-3 (spec: SOL-23440 design-note §2/§5) */
    it("AC-3: suppresses ambiguous selector timers until lane settings resolve them", async () => {
      await db.update(providerAdmissionLanes).set({ enabled: false });
      const adapterType = `selector-ambiguity-${randomUUID()}`;
      const { companyId, agentId, lane: firstLane, now } = await seedLane({
        selector: true,
        adapterType,
      });
      const elapsedDeadline = new Date(now.getTime() - 1_000);
      await db
        .update(providerAdmissionLanes)
        .set({ nextAdmissibleAt: elapsedDeadline })
        .where(eq(providerAdmissionLanes.id, firstLane.id));
      const [secondLane] = await db
        .insert(providerAdmissionLanes)
        .values({
          laneKey: `overlapping-${agentId}`,
          selectorJson: { adapterType },
          enabled: false,
          windowId: "weekly:overlapping",
          providerUsedBasisPoints: 8_800,
          observedAt: now,
          resetAt: new Date(now.getTime() + 86_400_000),
          nextAdmissibleAt: elapsedDeadline,
        })
        .returning();
      await createRun(companyId, agentId);

      const service = providerAdmissionService(db);
      expect(
        await service.listDueAgentIds(now, { includeUnscheduled: false }),
      ).toEqual([]);
      expect(await service.nextQueuedAdmissionAt()).toBeNull();

      await db
        .update(providerAdmissionLanes)
        .set({ selectorJson: { adapterType: "different-provider" } })
        .where(eq(providerAdmissionLanes.id, secondLane.id));
      expect(
        await service.listDueAgentIds(now, { includeUnscheduled: false }),
      ).toEqual([{ agentId }]);
      expect(await service.nextQueuedAdmissionAt()).toBe(elapsedDeadline.getTime());

      const boundDeadline = new Date(now.getTime() + 3_600_000);
      await db
        .update(providerAdmissionLanes)
        .set({
          selectorJson: { adapterType },
          enabled: true,
          nextAdmissibleAt: boundDeadline,
        })
        .where(eq(providerAdmissionLanes.id, secondLane.id));
      await db.insert(providerAdmissionBindings).values({
        agentId,
        laneId: secondLane.id,
      });
      expect(
        await service.listDueAgentIds(now, { includeUnscheduled: false }),
      ).toEqual([]);
      expect(await service.nextQueuedAdmissionAt()).toBe(boundDeadline.getTime());
    });

    /** covers: AC-7 (spec: SOL-23440 design-note §1/§5) */
    it("AC-7: gives an explicit binding priority over a matching selector deadline", async () => {
      const { companyId, agentId, lane: selectorLane, now } = await seedLane({
        selector: true,
      });
      await db.update(providerAdmissionLanes).set({ enabled: false });
      await db
        .update(providerAdmissionLanes)
        .set({ enabled: true, nextAdmissibleAt: new Date(now.getTime() - 1_000) })
        .where(eq(providerAdmissionLanes.id, selectorLane.id));
      const boundDeadline = new Date(now.getTime() + 3_600_000);
      const [boundLane] = await db
        .insert(providerAdmissionLanes)
        .values({
          laneKey: `bound-${agentId}`,
          enabled: true,
          windowId: "weekly:bound",
          providerUsedBasisPoints: 8_800,
          observedAt: now,
          resetAt: new Date(now.getTime() + 86_400_000),
          nextAdmissibleAt: boundDeadline,
        })
        .returning();
      await db.insert(providerAdmissionBindings).values({
        agentId,
        laneId: boundLane.id,
      });
      await createRun(companyId, agentId);

      const service = providerAdmissionService(db);
      expect(
        await service.listDueAgentIds(now, { includeUnscheduled: false }),
      ).toEqual([]);
      expect(await service.nextQueuedAdmissionAt()).toBe(boundDeadline.getTime());
    });
  },
);
