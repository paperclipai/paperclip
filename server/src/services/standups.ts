import { and, desc, eq, gte, lte, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, routines, routineTriggers, standupUpdates } from "@paperclipai/db";
import {
  STANDUP_ROUTINE_ORIGIN_KIND,
  STANDUP_SKIPPED_AGENT_STATUSES,
  buildStandupRoutineDescription,
  type ListStandupsQuery,
  type PostStandup,
  type ScheduleStandups,
  type StandupHealth,
  type StandupScheduleResult,
  type StandupScheduleStatus,
  type StandupUpdate,
} from "@paperclipai/shared";
import { notFound, unprocessable } from "../errors.js";
import { routineService } from "./routines.js";

type StandupRow = typeof standupUpdates.$inferSelect;
type RoutineSvc = ReturnType<typeof routineService>;
type RoutineActor = Parameters<RoutineSvc["create"]>[2];

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WINDOW_DAYS = 14;

function toStandup(row: StandupRow): StandupUpdate {
  return {
    id: row.id,
    companyId: row.companyId,
    agentId: row.agentId,
    standupDate: row.standupDate,
    done: row.done,
    next: row.next,
    blockers: row.blockers,
    health: row.health as StandupHealth,
    runId: row.runId,
    issueId: row.issueId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function utcDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

/** Blockers named with no health given reads as blocked: a blocker is the thing readers look for. */
function resolveHealth(input: PostStandup): StandupHealth {
  if (input.health) return input.health;
  return input.blockers && input.blockers.trim() ? "blocked" : "on_track";
}

export function standupService(db: Db) {
  async function loadAgent(companyId: string, agentId: string) {
    const agent = await db
      .select({ id: agents.id, status: agents.status })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)))
      .then((rows) => rows[0] ?? null);
    if (!agent) throw notFound("Agent not found in this company");
    return agent;
  }

  async function scheduleStatus(companyId: string): Promise<StandupScheduleStatus> {
    const rows = await db
      .select({
        originId: routines.originId,
        cronExpression: routineTriggers.cronExpression,
        timezone: routineTriggers.timezone,
      })
      .from(routines)
      .leftJoin(routineTriggers, and(eq(routineTriggers.routineId, routines.id), eq(routineTriggers.kind, "schedule")))
      .where(and(
        eq(routines.companyId, companyId),
        eq(routines.originKind, STANDUP_ROUTINE_ORIGIN_KIND),
        ne(routines.status, "archived"),
      ));
    const first = rows.find((row) => row.cronExpression) ?? null;
    return {
      scheduledAgentIds: [...new Set(rows.map((row) => row.originId).filter((id): id is string => !!id))],
      cronExpression: first?.cronExpression ?? null,
      timezone: first?.timezone ?? null,
    };
  }

  return {
    list: async (companyId: string, query: ListStandupsQuery): Promise<StandupUpdate[]> => {
      const to = query.to ?? utcDate(new Date(Date.now() + DAY_MS));
      const from = query.from ?? utcDate(new Date(Date.parse(`${to}T00:00:00Z`) - DEFAULT_WINDOW_DAYS * DAY_MS));
      const conditions = [
        eq(standupUpdates.companyId, companyId),
        gte(standupUpdates.standupDate, from),
        lte(standupUpdates.standupDate, to),
      ];
      if (query.agentId) conditions.push(eq(standupUpdates.agentId, query.agentId));
      const rows = await db
        .select()
        .from(standupUpdates)
        .where(and(...conditions))
        .orderBy(desc(standupUpdates.standupDate), desc(standupUpdates.updatedAt))
        .limit(1000);
      return rows.map(toStandup);
    },

    /** Saves an agent's update for the day, replacing one it already posted that day. */
    upsert: async (
      companyId: string,
      agentId: string,
      input: PostStandup,
      context: { runId: string | null },
    ): Promise<{ standup: StandupUpdate; replaced: boolean }> => {
      const agent = await loadAgent(companyId, agentId);
      if (agent.status === "terminated") throw unprocessable("This agent is terminated");
      const standupDate = input.date ?? utcDate(new Date());
      const values = {
        done: input.done,
        next: input.next?.trim() ? input.next : null,
        blockers: input.blockers?.trim() ? input.blockers : null,
        health: resolveHealth(input),
        runId: context.runId,
        issueId: input.issueId ?? null,
      };
      const existing = await db
        .select({ id: standupUpdates.id })
        .from(standupUpdates)
        .where(and(eq(standupUpdates.agentId, agentId), eq(standupUpdates.standupDate, standupDate)))
        .then((rows) => rows[0] ?? null);
      const [row] = await db
        .insert(standupUpdates)
        .values({ companyId, agentId, standupDate, ...values })
        .onConflictDoUpdate({
          target: [standupUpdates.agentId, standupUpdates.standupDate],
          set: { ...values, updatedAt: new Date() },
        })
        .returning();
      return { standup: toStandup(row!), replaced: !!existing };
    },

    scheduleStatus,

    /**
     * Gives every agent that can work a daily routine asking for its standup. Agents that
     * already have one are left alone, so this is safe to run again after hiring.
     */
    ensureSchedule: async (
      companyId: string,
      input: ScheduleStandups,
      actor: RoutineActor,
    ): Promise<StandupScheduleResult> => {
      const routineSvc = routineService(db);
      const companyAgents = await db
        .select({ id: agents.id, name: agents.name, status: agents.status })
        .from(agents)
        .where(eq(agents.companyId, companyId))
        .orderBy(agents.name);
      const skippedStatuses: readonly string[] = STANDUP_SKIPPED_AGENT_STATUSES;
      const eligible = companyAgents.filter((agent) => !skippedStatuses.includes(agent.status));
      const already = await routineSvc.liveOriginIds(
        companyId,
        STANDUP_ROUTINE_ORIGIN_KIND,
        eligible.map((agent) => agent.id),
      );
      const created: string[] = [];
      const skipped = companyAgents
        .filter((agent) => skippedStatuses.includes(agent.status))
        .map((agent) => ({ agentId: agent.id, reason: agent.status }));
      for (const agent of eligible) {
        if (already.has(agent.id)) continue;
        try {
          const routine = await routineSvc.create(
            companyId,
            {
              title: "Daily standup ({{date}})",
              description: buildStandupRoutineDescription(agent.name),
              assigneeAgentId: agent.id,
              priority: "low",
              status: "active",
              concurrencyPolicy: "coalesce_if_active",
              catchUpPolicy: "skip_missed",
            } as Parameters<RoutineSvc["create"]>[1],
            actor,
            { origin: { kind: STANDUP_ROUTINE_ORIGIN_KIND, id: agent.id } },
          );
          await routineSvc.createTrigger(
            routine.id,
            {
              kind: "schedule",
              label: "Every morning",
              enabled: true,
              cronExpression: input.cronExpression,
              timezone: input.timezone,
            } as Parameters<RoutineSvc["createTrigger"]>[1],
            actor,
          );
          created.push(agent.id);
        } catch (error) {
          skipped.push({ agentId: agent.id, reason: error instanceof Error ? error.message : String(error) });
        }
      }
      return { ...(await scheduleStatus(companyId)), created, skipped };
    },
  };
}
