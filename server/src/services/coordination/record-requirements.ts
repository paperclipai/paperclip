import { and, asc, eq, isNull } from "drizzle-orm";
import {
  recordRequirements,
  records,
  requirements,
  type Db,
  type RecordRequirementRow,
  type RequirementRow,
} from "@paperclipai/db";
import type {
  RecordRequirementDto,
  SetRecordRequirementsInput,
} from "@paperclipai/shared";
import { forbidden, notFound } from "../../errors.js";
import type { IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import {
  assertDatabasePermission,
  type DbOrTx,
  type RecordServiceActor,
} from "../records/common.js";
import { resolveDatabaseOrThrow } from "../records/databases.js";
import {
  reconcileDependentsForEntityInTx,
  refreshRecordRequirementCacheInTx,
  syncRecordRequirementDependencyEdgesInTx,
  wakeTasksUnblockedByRequirements,
} from "./evaluation.js";
import { hydrateRecordRequirementDtosInTx } from "./requirements.js";

export async function listRecordRequirements(
  db: Db,
  companyId: string,
  recordId: string,
  actor?: RecordServiceActor,
): Promise<RecordRequirementDto[]> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const [rec] = await tx
      .select()
      .from(records)
      .where(and(eq(records.companyId, companyId), eq(records.id, recordId)))
      .limit(1);
    if (!rec) throw notFound("Record not found");

    const database = await resolveDatabaseOrThrow(tx, companyId, rec.databaseId, {
      includeArchived: true,
    });
    await assertDatabasePermission(tx, database, actor, "read");

    const rows = await tx
      .select({
        rr: recordRequirements,
        req: requirements,
      })
      .from(recordRequirements)
      .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
      .where(
        and(
          eq(recordRequirements.companyId, companyId),
          eq(recordRequirements.recordId, recordId),
          isNull(requirements.archivedAt),
        ),
      )
      .orderBy(asc(recordRequirements.position), asc(recordRequirements.createdAt));

    return hydrateRecordRequirementDtosInTx({
      tx,
      companyId,
      pairs: rows,
      liveRefresh: true,
    });
  });
}

export async function setRecordRequirements(
  db: Db,
  companyId: string,
  recordId: string,
  input: SetRecordRequirementsInput,
  actor?: RecordServiceActor,
  deps?: {
    heartbeat?: IssueAssignmentWakeupDeps;
    checkIssueReady?: (issueId: string) => Promise<boolean>;
  },
): Promise<RecordRequirementDto[]> {
  const newlySatisfiedIds: string[] = [];

  const dtos = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const [rec] = await tx
      .select()
      .from(records)
      .where(and(eq(records.companyId, companyId), eq(records.id, recordId)))
      .limit(1);
    if (!rec) throw notFound("Record not found");

    const database = await resolveDatabaseOrThrow(tx, companyId, rec.databaseId);
    await assertDatabasePermission(tx, database, actor, "update");

    const now = new Date();
    const keptRequirementIds = new Set<string>();

    for (let idx = 0; idx < input.items.length; idx += 1) {
      const item = input.items[idx]!;
      let reqRow: RequirementRow | undefined;

      if (item.requirementId) {
        const [byId] = await tx
          .select()
          .from(requirements)
          .where(
            and(eq(requirements.companyId, companyId), eq(requirements.id, item.requirementId)),
          )
          .limit(1);
        reqRow = byId;
      } else if (item.requirementKey) {
        const [byKey] = await tx
          .select()
          .from(requirements)
          .where(
            and(
              eq(requirements.companyId, companyId),
              eq(requirements.key, item.requirementKey),
              isNull(requirements.archivedAt),
            ),
          )
          .limit(1);
        reqRow = byKey;
      }

      if (!reqRow) {
        throw notFound(
          `Requirement '${item.requirementId ?? item.requirementKey ?? ""}' not found`,
        );
      }

      if (item.detach) {
        if (
          actor?.actorType === "agent" &&
          (reqRow.strength === "required" ||
            (reqRow.kind === "quality" && reqRow.reviewConfig?.reviewerKind === "human"))
        ) {
          throw forbidden(
            "Agents cannot detach required or human-reviewed requirements from a record",
            { code: "human_gate_invariant" },
          );
        }
        await tx
          .delete(recordRequirements)
          .where(
            and(
              eq(recordRequirements.companyId, companyId),
              eq(recordRequirements.recordId, recordId),
              eq(recordRequirements.requirementId, reqRow.id),
            ),
          );
        continue;
      }

      if (item.overrideOutcome === "waived") {
        if (actor?.actorType === "agent" && reqRow.strength === "required") {
          throw forbidden(
            "Only a board user can waive a 'required' requirement",
            { code: "human_gate_invariant" },
          );
        }
      }
      if (
        item.overrideOutcome === "not_applicable" &&
        actor?.actorType === "agent" &&
        reqRow.strength === "required"
      ) {
        throw forbidden(
          "Required requirements cannot be skipped as not_applicable by an agent; use strength 'expected' or request a human waiver",
          { code: "human_gate_invariant" },
        );
      }

      keptRequirementIds.add(reqRow.id);

      const [existingRr] = await tx
        .select()
        .from(recordRequirements)
        .where(
          and(
            eq(recordRequirements.companyId, companyId),
            eq(recordRequirements.recordId, recordId),
            eq(recordRequirements.requirementId, reqRow.id),
          ),
        )
        .limit(1);

      let targetRr: RecordRequirementRow;
      if (existingRr) {
        const [updatedRr] = await tx
          .update(recordRequirements)
          .set({
            ...(item.position !== undefined ? { position: item.position } : {}),
            ...(item.scopeFinalized !== undefined
              ? { scopeFinalized: item.scopeFinalized }
              : {}),
            ...(item.overrideOutcome !== undefined
              ? {
                  overrideOutcome: item.overrideOutcome,
                  resolutionReason: item.overrideOutcome ? (item.resolutionReason ?? null) : null,
                  resolvedByUserId: item.overrideOutcome ? (actor?.userId ?? null) : null,
                  resolvedByAgentId: item.overrideOutcome ? (actor?.agentId ?? null) : null,
                  resolvedAt: item.overrideOutcome ? now : null,
                }
              : {}),
            updatedAt: now,
          })
          .where(eq(recordRequirements.id, existingRr.id))
          .returning();
        targetRr = updatedRr!;
      } else {
        const [insertedRr] = await tx
          .insert(recordRequirements)
          .values({
            companyId,
            recordId,
            requirementId: reqRow.id,
            position: item.position ?? idx,
            scopeFinalized: item.scopeFinalized ?? true,
            overrideOutcome: item.overrideOutcome ?? null,
            resolutionReason: item.overrideOutcome ? (item.resolutionReason ?? null) : null,
            resolvedByUserId: item.overrideOutcome ? (actor?.userId ?? null) : null,
            resolvedByAgentId: item.overrideOutcome ? (actor?.agentId ?? null) : null,
            resolvedAt: item.overrideOutcome ? now : null,
            reviewPhase: reqRow.kind === "quality" ? "not_requested" : null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        targetRr = insertedRr!;
      }

      await syncRecordRequirementDependencyEdgesInTx({
        tx,
        companyId,
        recordRequirementId: targetRr.id,
        subjectRecordId: recordId,
        requirement: reqRow,
      });

      const refreshed = await refreshRecordRequirementCacheInTx({
        tx,
        companyId,
        recordRequirement: targetRr,
        requirement: reqRow,
        now,
      });

      if (refreshed.previousOutcome === "unmet" && refreshed.evaluated.outcome !== "unmet") {
        newlySatisfiedIds.push(targetRr.id);
        const depRes = await reconcileDependentsForEntityInTx({
          tx,
          companyId,
          recordRequirementId: targetRr.id,
          now,
        });
        newlySatisfiedIds.push(...depRes.newlySatisfiedRecordRequirementIds);
      }
    }

    if (input.mode === "replace" && keptRequirementIds.size > 0) {
      const existingAll = await tx
        .select({ rr: recordRequirements, req: requirements })
        .from(recordRequirements)
        .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
        .where(
          and(
            eq(recordRequirements.companyId, companyId),
            eq(recordRequirements.recordId, recordId),
          ),
        );
      for (const { rr, req } of existingAll) {
        if (keptRequirementIds.has(req.id)) continue;
        if (
          actor?.actorType === "agent" &&
          (req.strength === "required" ||
            (req.kind === "quality" && req.reviewConfig?.reviewerKind === "human"))
        ) {
          continue;
        }
        await tx.delete(recordRequirements).where(eq(recordRequirements.id, rr.id));
      }
    }

    const finalRows = await tx
      .select({ rr: recordRequirements, req: requirements })
      .from(recordRequirements)
      .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
      .where(
        and(
          eq(recordRequirements.companyId, companyId),
          eq(recordRequirements.recordId, recordId),
          isNull(requirements.archivedAt),
        ),
      )
      .orderBy(asc(recordRequirements.position), asc(recordRequirements.createdAt));

    return hydrateRecordRequirementDtosInTx({
      tx,
      companyId,
      pairs: finalRows,
      liveRefresh: false,
    });
  });

  if (newlySatisfiedIds.length > 0 && deps?.checkIssueReady) {
    await wakeTasksUnblockedByRequirements({
      db,
      companyId,
      satisfiedRecordRequirementIds: newlySatisfiedIds,
      heartbeat: deps.heartbeat,
      checkIssueReady: deps.checkIssueReady,
    });
  }

  return dtos;
}
