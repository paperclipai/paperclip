import { Router, type Request } from "express";
import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import {
  agents,
  providerAdmissionBindings,
  providerAdmissionLanes,
} from "@paperclipai/db";
import { conflict, forbidden, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import {
  heartbeatService,
  logActivity,
  providerAdmissionService,
} from "../services/index.js";
import { getActorInfo } from "./authz.js";

export const providerAdmissionLaneKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9][a-z0-9_-]*$/);
export const putProviderAdmissionLaneSchema = z
  .object({
    enabled: z.boolean(),
    selector: z
      .object({
        adapterType: z.string().trim().min(1).max(80),
      })
      .strict()
      .nullable(),
    reserveBasisPoints: z.number().int().min(0).max(9_999),
    reservationBasisPoints: z.number().int().min(1).max(10_000),
    snapshotMaxAgeSeconds: z.number().int().min(30).max(86_400),
    agentIds: z.array(z.string().uuid()).max(1_000),
    window: z
      .object({
        id: z.string().trim().min(1).max(200),
        providerUsedBasisPoints: z.number().int().min(0).max(10_000),
        observedAt: z.coerce.date(),
        resetAt: z.coerce.date(),
      })
      .nullable(),
  })
  .strict()
  .refine(
    (input) => new Set(input.agentIds).size === input.agentIds.length,
    { message: "Provider-admission agent IDs must be unique", path: ["agentIds"] },
  );

export const providerAdmissionLaneResponseSchema = z
  .object({
    id: z.string().uuid(),
    laneKey: providerAdmissionLaneKeySchema,
    selector: z
      .object({ adapterType: z.string().trim().min(1).max(80) })
      .strict()
      .nullable(),
    enabled: z.boolean(),
    reserveBasisPoints: z.number().int(),
    reservationBasisPoints: z.number().int(),
    snapshotMaxAgeSeconds: z.number().int(),
    windowId: z.string().nullable(),
    providerUsedBasisPoints: z.number().int().nullable(),
    observedAt: z.string().datetime().nullable(),
    resetAt: z.string().datetime().nullable(),
    nextAdmissibleAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    agentIds: z.array(z.string().uuid()),
  })
  .strict();

export function providerAdmissionLaneResponse(
  lane: typeof providerAdmissionLanes.$inferSelect,
  agentIds: string[],
) {
  return {
    id: lane.id,
    laneKey: lane.laneKey,
    selector: lane.selectorJson
      ? { adapterType: lane.selectorJson.adapterType }
      : null,
    enabled: lane.enabled,
    reserveBasisPoints: lane.reserveBasisPoints,
    reservationBasisPoints: lane.reservationBasisPoints,
    snapshotMaxAgeSeconds: lane.snapshotMaxAgeSeconds,
    windowId: lane.windowId,
    providerUsedBasisPoints: lane.providerUsedBasisPoints,
    observedAt: lane.observedAt,
    resetAt: lane.resetAt,
    nextAdmissibleAt: lane.nextAdmissibleAt,
    createdAt: lane.createdAt,
    updatedAt: lane.updatedAt,
    agentIds,
  };
}

function assertCanManageProviderAdmission(req: Request) {
  if (
    req.actor.type === "board" &&
    (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin)
  ) return;
  throw forbidden("Instance admin access required");
}

export function providerAdmissionRoutes(db: Db) {
  const router = Router();
  const heartbeat = heartbeatService(db);
  const providerAdmission = providerAdmissionService(db);

  router.get("/instance/provider-admission/lanes", async (req, res) => {
    assertCanManageProviderAdmission(req);
    const rows = await db
      .select({ lane: providerAdmissionLanes, agentId: providerAdmissionBindings.agentId })
      .from(providerAdmissionLanes)
      .leftJoin(
        providerAdmissionBindings,
        eq(providerAdmissionBindings.laneId, providerAdmissionLanes.id),
      );
    const lanes = new Map<
      string,
      {
        lane: typeof providerAdmissionLanes.$inferSelect;
        agentIds: string[];
      }
    >();
    for (const row of rows) {
      const current = lanes.get(row.lane.id) ?? { lane: row.lane, agentIds: [] };
      if (row.agentId) current.agentIds.push(row.agentId);
      lanes.set(row.lane.id, current);
    }
    res.json(
      [...lanes.values()].map(({ lane, agentIds }) =>
        providerAdmissionLaneResponse(lane, agentIds),
      ),
    );
  });

  router.put(
    "/instance/provider-admission/lanes/:laneKey",
    validate(putProviderAdmissionLaneSchema),
    async (req, res) => {
      assertCanManageProviderAdmission(req);
      const laneKey = providerAdmissionLaneKeySchema.parse(req.params.laneKey);
      const now = new Date();
      const input = req.body as z.infer<typeof putProviderAdmissionLaneSchema>;
      if (input.window && input.window.resetAt.getTime() <= input.window.observedAt.getTime()) {
        throw conflict("Provider window reset must be after its observation");
      }
      if (input.reserveBasisPoints + input.reservationBasisPoints > 10_000) {
        throw conflict("Provider reserve and one reservation exceed the weekly allowance");
      }

      const requestedAgents = input.agentIds.length
        ? await db
            .select({ id: agents.id, companyId: agents.companyId })
            .from(agents)
            .where(inArray(agents.id, input.agentIds))
        : [];
      if (requestedAgents.length !== new Set(input.agentIds).size) {
        throw notFound("One or more provider-admission agents were not found");
      }

      const updateResult = await db.transaction(async (transaction) => {
        const tx = transaction as unknown as Db;
        // Materialize the unique lane before taking its row lock. Concurrent
        // first-time publishers then serialize here instead of both validating
        // against a missing row before one overwrites the other.
        await tx
          .insert(providerAdmissionLanes)
          .values({ laneKey })
          .onConflictDoNothing({ target: providerAdmissionLanes.laneKey });
        const existing = await tx
          .select()
          .from(providerAdmissionLanes)
          .where(eq(providerAdmissionLanes.laneKey, laneKey))
          .for("update")
          .limit(1)
          .then((rows) => rows[0]);
        if (!existing) throw conflict("Provider-admission lane could not be locked");
        if (
          existing?.observedAt &&
          input.window &&
          input.window.observedAt.getTime() < existing.observedAt.getTime()
        ) throw conflict("Provider snapshot is older than the installed snapshot");
        if (
          existing?.windowId &&
          existing.windowId === input.window?.id &&
          existing.providerUsedBasisPoints !== null &&
          input.window.providerUsedBasisPoints < existing.providerUsedBasisPoints
        ) throw conflict("Provider usage cannot move backwards inside one window");

        const previousAgents = await tx
          .select({ id: agents.id, companyId: agents.companyId })
          .from(providerAdmissionBindings)
          .innerJoin(agents, eq(agents.id, providerAdmissionBindings.agentId))
          .where(eq(providerAdmissionBindings.laneId, existing.id));

        const lane = await tx
          .update(providerAdmissionLanes)
          .set({
            selectorJson: input.selector,
            enabled: input.enabled,
            reserveBasisPoints: input.reserveBasisPoints,
            reservationBasisPoints: input.reservationBasisPoints,
            snapshotMaxAgeSeconds: input.snapshotMaxAgeSeconds,
            windowId: input.window?.id ?? null,
            providerUsedBasisPoints: input.window?.providerUsedBasisPoints ?? null,
            observedAt: input.window?.observedAt ?? null,
            resetAt: input.window?.resetAt ?? null,
            // A fresh provider snapshot may re-arm a previously reserve-blocked
            // queue, but it never grants accumulated pacing credit.
            nextAdmissibleAt:
              existing?.windowId && existing.windowId === input.window?.id
                ? existing.nextAdmissibleAt
                : null,
            updatedAt: now,
          })
          .where(eq(providerAdmissionLanes.id, existing.id))
          .returning()
          .then((rows) => rows[0]);
        if (!lane) throw conflict("Provider-admission lane update failed");

        await tx
          .delete(providerAdmissionBindings)
          .where(eq(providerAdmissionBindings.laneId, lane.id));
        if (input.agentIds.length) {
          await tx
            .insert(providerAdmissionBindings)
            .values(
              [...new Set(input.agentIds)].map((agentId) => ({
                agentId,
                laneId: lane.id,
                updatedAt: now,
              })),
            )
            .onConflictDoUpdate({
              target: providerAdmissionBindings.agentId,
              set: { laneId: lane.id, updatedAt: now },
            });
        }
        return {
          lane,
          previousAgents,
          previousSelectorAdapterType: existing.selectorJson?.adapterType ?? null,
        };
      });

      const selectorAdapterTypes = [
        input.selector?.adapterType,
        updateResult.previousSelectorAdapterType,
      ].filter((value): value is string => Boolean(value));
      const selectorAgents = selectorAdapterTypes.length
        ? await db
            .select({ id: agents.id, companyId: agents.companyId })
            .from(agents)
            .where(inArray(agents.adapterType, selectorAdapterTypes))
        : [];
      const affectedAgents = new Map(
        [
          ...updateResult.previousAgents,
          ...requestedAgents,
          ...selectorAgents,
        ].map((agent) => [agent.id, agent]),
      );
      const actor = getActorInfo(req);
      for (const companyId of new Set(
        [...affectedAgents.values()].map((agent) => agent.companyId),
      )) {
        await logActivity(db, {
          companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          action: "provider_admission.lane_updated",
          entityType: "provider_admission_lane",
          entityId: updateResult.lane.id,
          details: {
            laneKey,
            enabled: input.enabled,
            selector: input.selector,
            reserveBasisPoints: input.reserveBasisPoints,
            reservationBasisPoints: input.reservationBasisPoints,
            snapshotMaxAgeSeconds: input.snapshotMaxAgeSeconds,
            windowId: input.window?.id ?? null,
            providerUsedBasisPoints: input.window?.providerUsedBasisPoints ?? null,
            observedAt: input.window?.observedAt.toISOString() ?? null,
            resetAt: input.window?.resetAt.toISOString() ?? null,
            agentCount: input.agentIds.length,
          },
        });
      }
      const dueAgents = await providerAdmission.listDueAgentIds(now);
      await heartbeat.dispatchQueuedRunsForAgents([
        ...affectedAgents.keys(),
        ...dueAgents.map((agent) => agent.agentId),
      ]);
      res.json(providerAdmissionLaneResponse(updateResult.lane, input.agentIds));
    },
  );

  return router;
}
