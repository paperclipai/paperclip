import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentWakeupRequests,
  agents,
  heartbeatRuns,
  providerAdmissionBindings,
  providerAdmissionLanes,
  providerAdmissionReservations,
} from "@paperclipai/db";
import { maxConcurrentRunsSql } from "./heartbeat/timer-policy.js";
import {
  DELIVERY_QUEUES,
  notifyDeliveryWork,
} from "./delivery-work-notifications.js";

const BASIS_POINTS_TOTAL = 10_000;

export type ProviderAdmissionDecision =
  | { outcome: "unscoped" | "disabled" | "owner_exempt" | "reserved" | "already_reserved" | "stale" }
  | { outcome: "deferred"; reason: string; retryAt: Date | null; laneKey: string };

export function providerAdmissionWindowError(input: {
  now: Date;
  windowId: string | null;
  providerUsedBasisPoints: number | null;
  observedAt: Date | null;
  resetAt: Date | null;
  snapshotMaxAgeSeconds: number;
}) {
  if (
    !input.windowId ||
    input.providerUsedBasisPoints === null ||
    !input.observedAt ||
    !input.resetAt
  ) return "provider_window_missing";
  if (
    input.providerUsedBasisPoints < 0 ||
    input.providerUsedBasisPoints > BASIS_POINTS_TOTAL
  ) return "provider_usage_invalid";
  if (input.observedAt.getTime() > input.now.getTime()) return "provider_snapshot_from_future";
  if (input.resetAt.getTime() <= input.observedAt.getTime()) return "provider_window_reversed";
  if (input.resetAt.getTime() <= input.now.getTime()) return "provider_window_expired";
  if (
    input.now.getTime() - input.observedAt.getTime() >
    input.snapshotMaxAgeSeconds * 1_000
  ) return "provider_snapshot_stale";
  return null;
}

export function providerAdmissionPaceIntervalMs(input: {
  now: Date;
  resetAt: Date;
  usableBasisPoints: number;
  reservationBasisPoints: number;
}) {
  if (input.usableBasisPoints <= 0) return null;
  const remainingMs = input.resetAt.getTime() - input.now.getTime();
  if (remainingMs <= 0) return null;
  return Math.max(
    1_000,
    Math.ceil((input.reservationBasisPoints * remainingMs) / input.usableBasisPoints),
  );
}

export function providerAdmissionService(db: Db) {
  function matchesSelector(
    lane: typeof providerAdmissionLanes.$inferSelect,
    agent: Pick<typeof agents.$inferSelect, "adapterType">,
  ) {
    const selector = lane.selectorJson;
    return selector?.adapterType === agent.adapterType;
  }

  async function reconcileReleasedReservations(
    tx: Db,
    lane: typeof providerAdmissionLanes.$inferSelect,
  ) {
    const now = new Date();
    await tx
      .update(providerAdmissionReservations)
      .set({
        status: "completed",
        completedAt: sql`coalesce((
          select ${heartbeatRuns.finishedAt} from ${heartbeatRuns}
          where ${heartbeatRuns.id} = ${providerAdmissionReservations.runId}
        ), current_timestamp)`,
        updatedAt: now,
      })
      .where(
        and(
          eq(providerAdmissionReservations.laneId, lane.id),
          eq(providerAdmissionReservations.status, "reserved"),
          sql`exists (
            select 1 from ${heartbeatRuns}
            where ${heartbeatRuns.id} = ${providerAdmissionReservations.runId}
              and ${heartbeatRuns.status} in ('succeeded', 'interrupted', 'failed', 'cancelled', 'timed_out')
          )`,
        ),
      );
    await tx
      .update(providerAdmissionReservations)
      .set({ status: "released", releasedAt: now, updatedAt: now })
      .where(
        and(
          eq(providerAdmissionReservations.laneId, lane.id),
          eq(providerAdmissionReservations.status, "completed"),
          lane.observedAt
            ? or(
                ne(providerAdmissionReservations.windowId, lane.windowId!),
                lte(providerAdmissionReservations.completedAt, lane.observedAt),
              )
            : ne(providerAdmissionReservations.windowId, lane.windowId!),
        ),
      );
  }

  async function clearLaneDeadline(
    tx: Db,
    lane: typeof providerAdmissionLanes.$inferSelect,
    now: Date,
  ) {
    if (
      !lane.nextAdmissibleAt ||
      lane.nextAdmissibleAt.getTime() > now.getTime()
    ) return;
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
    await tx
      .update(providerAdmissionLanes)
      .set({ nextAdmissibleAt: null, updatedAt: now })
      .where(eq(providerAdmissionLanes.id, lane.id));
  }

  async function admitRun(run: typeof heartbeatRuns.$inferSelect, now = new Date()): Promise<ProviderAdmissionDecision> {
    return db.transaction(async (transaction) => {
      const tx = transaction as unknown as Db;
      // The run is the serialization point shared with queue claims and
      // release. Keep every provider lock in run -> lane -> reservation order.
      const currentRun = await tx
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, run.id))
        .for("update")
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!currentRun || currentRun.status !== "queued") {
        return { outcome: "stale" as const };
      }
      const binding = await tx
        .select({ lane: providerAdmissionLanes })
        .from(providerAdmissionBindings)
        .innerJoin(
          providerAdmissionLanes,
          eq(providerAdmissionLanes.id, providerAdmissionBindings.laneId),
        )
        .where(eq(providerAdmissionBindings.agentId, run.agentId))
        .limit(1)
        .then((rows) => rows[0]?.lane ?? null);
      let selectedLane = binding;
      if (!selectedLane) {
        const agent = await tx
          .select({ adapterType: agents.adapterType })
          .from(agents)
          .where(eq(agents.id, run.agentId))
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (!agent) return { outcome: "unscoped" as const };
        const matches = (await tx.select().from(providerAdmissionLanes)).filter((lane) =>
          matchesSelector(lane, agent),
        );
        if (matches.length === 0) return { outcome: "unscoped" as const };
        if (matches.length > 1) {
          return {
            outcome: "deferred" as const,
            reason: "provider_selector_ambiguous",
            retryAt: null,
            laneKey: matches.map((lane) => lane.laneKey).sort().join(","),
          };
        }
        selectedLane = matches[0];
      }

      const lane = await tx
        .select()
        .from(providerAdmissionLanes)
        .where(eq(providerAdmissionLanes.id, selectedLane.id))
        .for("update")
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!lane) return { outcome: "unscoped" as const };
      if (binding) {
        const bindingStillCurrent = await tx
          .select({ agentId: providerAdmissionBindings.agentId })
          .from(providerAdmissionBindings)
          .where(
            and(
              eq(providerAdmissionBindings.agentId, run.agentId),
              eq(providerAdmissionBindings.laneId, lane.id),
            ),
          )
          .for("update")
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (!bindingStillCurrent) {
          return {
            outcome: "deferred" as const,
            reason: "provider_binding_changed",
            retryAt: now,
            laneKey: lane.laneKey,
          };
        }
      }
      if (!lane.enabled) return { outcome: "disabled" as const };

      const wake = run.wakeupRequestId
        ? await tx
            .select({
              source: agentWakeupRequests.source,
              triggerDetail: agentWakeupRequests.triggerDetail,
              actorType: agentWakeupRequests.requestedByActorType,
              payload: agentWakeupRequests.payload,
            })
            .from(agentWakeupRequests)
            .where(eq(agentWakeupRequests.id, run.wakeupRequestId))
            .limit(1)
            .then((rows) => rows[0] ?? null)
        : null;
      const manualOwnerWake =
        wake?.actorType === "user" &&
        wake.source === "on_demand" &&
        wake.triggerDetail === "manual" &&
        wake.payload?.manualUserWake === true;
      if (manualOwnerWake) return { outcome: "owner_exempt" as const };

      const windowError = providerAdmissionWindowError({
        now,
        windowId: lane.windowId,
        providerUsedBasisPoints: lane.providerUsedBasisPoints,
        observedAt: lane.observedAt,
        resetAt: lane.resetAt,
        snapshotMaxAgeSeconds: lane.snapshotMaxAgeSeconds,
      });
      if (windowError) {
        await clearLaneDeadline(tx, lane, now);
        return { outcome: "deferred" as const, reason: windowError, retryAt: null, laneKey: lane.laneKey };
      }

      const existing = await tx
        .select({
          laneId: providerAdmissionReservations.laneId,
          windowId: providerAdmissionReservations.windowId,
          status: providerAdmissionReservations.status,
        })
        .from(providerAdmissionReservations)
        .where(eq(providerAdmissionReservations.runId, run.id))
        .for("update")
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (
        existing?.status === "reserved" &&
        existing.laneId === lane.id &&
        existing.windowId === lane.windowId
      ) return { outcome: "already_reserved" as const };

      await reconcileReleasedReservations(tx, lane);
      const inFlightBasisPoints = await tx
        .select({
          total: sql<number>`coalesce(sum(${providerAdmissionReservations.amountBasisPoints}), 0)::int`,
        })
        .from(providerAdmissionReservations)
        .where(
          and(
            eq(providerAdmissionReservations.laneId, lane.id),
            eq(providerAdmissionReservations.windowId, lane.windowId!),
            inArray(providerAdmissionReservations.status, ["reserved", "completed"]),
          ),
        )
        .then((rows) => rows[0]?.total ?? 0);
      const usableBeforeReservation = Math.max(
        0,
        BASIS_POINTS_TOTAL -
          lane.reserveBasisPoints -
          lane.providerUsedBasisPoints! -
          inFlightBasisPoints,
      );
      if (usableBeforeReservation < lane.reservationBasisPoints) {
        await clearLaneDeadline(tx, lane, now);
        return { outcome: "deferred" as const, reason: "provider_reserve_reached", retryAt: null, laneKey: lane.laneKey };
      }
      if (lane.nextAdmissibleAt && lane.nextAdmissibleAt.getTime() > now.getTime()) {
        // The run that exposed this already-durable deadline may arrive after
        // the scheduler last observed an empty provider queue.
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
        return {
          outcome: "deferred" as const,
          reason: "provider_pacing",
          retryAt: lane.nextAdmissibleAt,
          laneKey: lane.laneKey,
        };
      }

      const paceIntervalMs = providerAdmissionPaceIntervalMs({
        now,
        resetAt: lane.resetAt!,
        usableBasisPoints: usableBeforeReservation,
        reservationBasisPoints: lane.reservationBasisPoints,
      });
      if (paceIntervalMs === null) {
        await clearLaneDeadline(tx, lane, now);
        return { outcome: "deferred" as const, reason: "provider_pacing_unavailable", retryAt: null, laneKey: lane.laneKey };
      }
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
      const pacingDeadlineAt = new Date(now.getTime() + paceIntervalMs);
      await tx
        .insert(providerAdmissionReservations)
        .values({
          laneId: lane.id,
          runId: run.id,
          windowId: lane.windowId!,
          amountBasisPoints: lane.reservationBasisPoints,
          status: "reserved",
          reservedAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: providerAdmissionReservations.runId,
          set: {
            laneId: lane.id,
            windowId: lane.windowId!,
            amountBasisPoints: lane.reservationBasisPoints,
            status: "reserved",
            reservedAt: now,
            completedAt: null,
            releasedAt: null,
            updatedAt: now,
          },
        });
      await tx
        .update(providerAdmissionLanes)
        .set({
          // Always pace from the actual admission time. Idle time and restarts
          // cannot bank credit or create a catch-up burst.
          nextAdmissibleAt: pacingDeadlineAt,
          updatedAt: now,
        })
        .where(eq(providerAdmissionLanes.id, lane.id));
      return { outcome: "reserved" as const };
    });
  }

  /**
   * Revalidate the provider state while the queued-to-running claim owns the
   * run lock. A successful claim must never outlive the reservation that made
   * it admissible.
   */
  async function confirmRunReservationForClaim(tx: Db, runId: string) {
    const currentRun = await tx
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .for("update")
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!currentRun || currentRun.status !== "queued") return false;

    // Read the lane identity without a row lock, then acquire locks in the
    // canonical lane -> reservation order and recheck the reservation.
    const identity = await tx
      .select({ laneId: providerAdmissionReservations.laneId })
      .from(providerAdmissionReservations)
      .where(eq(providerAdmissionReservations.runId, runId))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!identity) return false;
    const lane = await tx
      .select({
        id: providerAdmissionLanes.id,
        windowId: providerAdmissionLanes.windowId,
        nextAdmissibleAt: providerAdmissionLanes.nextAdmissibleAt,
      })
      .from(providerAdmissionLanes)
      .where(eq(providerAdmissionLanes.id, identity.laneId))
      .for("update")
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!lane) return false;
    const reservation = await tx
      .select({
        laneId: providerAdmissionReservations.laneId,
        windowId: providerAdmissionReservations.windowId,
        status: providerAdmissionReservations.status,
      })
      .from(providerAdmissionReservations)
      .where(eq(providerAdmissionReservations.runId, runId))
      .for("update")
      .limit(1)
      .then((rows) => rows[0] ?? null);
    return Boolean(
      reservation?.status === "reserved" &&
        reservation.laneId === lane.id &&
        reservation.windowId === lane.windowId &&
        lane.nextAdmissibleAt,
    );
  }

  async function releaseRun(runId: string, now = new Date()) {
    await db.transaction(async (transaction) => {
      const tx = transaction as unknown as Db;
      const currentRun = await tx
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .for("update")
        .limit(1)
        .then((rows) => rows[0] ?? null);
      // A committed start owns its reservation until completion. Failed
      // claims and pre-start cancellations may release theirs.
      if (!currentRun || currentRun.status === "running") return;
      const identity = await tx
        .select({ laneId: providerAdmissionReservations.laneId })
        .from(providerAdmissionReservations)
        .where(
          and(
            eq(providerAdmissionReservations.runId, runId),
            eq(providerAdmissionReservations.status, "reserved"),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!identity) return;
      const lane = await tx
        .select({ windowId: providerAdmissionLanes.windowId })
        .from(providerAdmissionLanes)
        .where(eq(providerAdmissionLanes.id, identity.laneId))
        .for("update")
        .limit(1)
        .then((rows) => rows[0] ?? null);
      const reservation = await tx
        .select()
        .from(providerAdmissionReservations)
        .where(
          and(
            eq(providerAdmissionReservations.runId, runId),
            eq(providerAdmissionReservations.laneId, identity.laneId),
            eq(providerAdmissionReservations.status, "reserved"),
          ),
        )
        .for("update")
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!reservation) return;
      await tx
        .update(providerAdmissionReservations)
        .set({ status: "released", releasedAt: now, updatedAt: now })
        .where(eq(providerAdmissionReservations.id, reservation.id));
      if (lane?.windowId === reservation.windowId) {
        const newerReservation = await tx
          .select({ id: providerAdmissionReservations.id })
          .from(providerAdmissionReservations)
          .where(
            and(
              eq(providerAdmissionReservations.laneId, reservation.laneId),
              eq(providerAdmissionReservations.windowId, reservation.windowId),
              ne(providerAdmissionReservations.runId, runId),
              inArray(providerAdmissionReservations.status, ["reserved", "completed"]),
              gte(providerAdmissionReservations.reservedAt, reservation.reservedAt),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null);
        // Admission advances pacing before the queue claim. If that claim is
        // rejected, release both pieces of provisional state so another run
        // can use the lane. Never erase a deadline advanced by a newer start.
        if (!newerReservation) {
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
          await tx
            .update(providerAdmissionLanes)
            .set({ nextAdmissibleAt: null, updatedAt: now })
            .where(eq(providerAdmissionLanes.id, reservation.laneId));
        }
      }
    });
  }

  async function completeRun(runId: string, now = new Date()) {
    await db
      .update(providerAdmissionReservations)
      .set({ status: "completed", completedAt: now, updatedAt: now })
      .where(
        and(
          eq(providerAdmissionReservations.runId, runId),
          eq(providerAdmissionReservations.status, "reserved"),
        ),
      );
  }

  async function listDueAgentIds(
    now = new Date(),
    options: { includeUnscheduled?: boolean } = {},
  ) {
    const includeUnscheduled = options.includeUnscheduled ?? true;
    const dueLanes = await db
      .select()
      .from(providerAdmissionLanes)
      .where(
        and(
          eq(providerAdmissionLanes.enabled, true),
          includeUnscheduled
            ? or(
                isNull(providerAdmissionLanes.nextAdmissibleAt),
                lte(providerAdmissionLanes.nextAdmissibleAt, now),
              )
            : and(
                isNotNull(providerAdmissionLanes.nextAdmissibleAt),
                lte(providerAdmissionLanes.nextAdmissibleAt, now),
              ),
        ),
      );
    if (dueLanes.length === 0) return [];
    const queuedAgents = await db
      .selectDistinct({
        agentId: agents.id,
        adapterType: agents.adapterType,
        adapterConfig: agents.adapterConfig,
        bindingLaneId: providerAdmissionBindings.laneId,
      })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
      .leftJoin(
        providerAdmissionBindings,
        eq(providerAdmissionBindings.agentId, agents.id),
      )
      .where(and(eq(heartbeatRuns.status, "queued"), ne(agents.status, "paused")));
    return queuedAgents
      .filter((agent) =>
        dueLanes.some(
          (lane) =>
            agent.bindingLaneId
              ? lane.id === agent.bindingLaneId
              : matchesSelector(lane, agent),
        ),
      )
      .map((agent) => ({ agentId: agent.agentId }));
  }

  async function nextQueuedAdmissionAt(): Promise<number | null> {
    const lanes = await db
      .select()
      .from(providerAdmissionLanes)
      .where(
        and(
          eq(providerAdmissionLanes.enabled, true),
          isNotNull(providerAdmissionLanes.nextAdmissibleAt),
        ),
      )
      .orderBy(asc(providerAdmissionLanes.nextAdmissibleAt));
    if (lanes.length === 0) return null;
    const queuedAgents = await db
      .selectDistinct({
        adapterType: agents.adapterType,
        bindingLaneId: providerAdmissionBindings.laneId,
        runningCount: sql<number>`(
          select count(*)::int from ${heartbeatRuns} running
          where running.agent_id = ${agents.id}
            and running.status = 'running'
        )`,
        maxConcurrentRuns: maxConcurrentRunsSql(),
      })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
      .leftJoin(
        providerAdmissionBindings,
        eq(providerAdmissionBindings.agentId, agents.id),
      )
      .where(and(eq(heartbeatRuns.status, "queued"), ne(agents.status, "paused")));
    for (const lane of lanes) {
      if (
        queuedAgents.some(
          (agent) =>
            Number(agent.runningCount) < Number(agent.maxConcurrentRuns) &&
            (agent.bindingLaneId
              ? lane.id === agent.bindingLaneId
              : matchesSelector(lane, agent)),
        )
      ) return lane.nextAdmissibleAt!.getTime();
    }
    return null;
  }

  return {
    admitRun,
    confirmRunReservationForClaim,
    releaseRun,
    completeRun,
    listDueAgentIds,
    nextQueuedAdmissionAt,
  };
}
