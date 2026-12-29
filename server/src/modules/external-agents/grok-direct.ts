import { agents, companies, dotRunnerAssignments, dotRunnerOperations, grokBotRoutines, heartbeatRuns, issues } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { grokRoutineService } from "../../services/grok-bot/routine.js";
import { subscribeCompanyLiveEvents } from "../../services/live-events.js";
import { timeGrokPhase } from "../../services/public-mcp/agent-mcp-timing.js";
import type { DirectTaskPolicy } from "./direct-task-tools.js";

const terminalRunStatuses = ["succeeded", "failed", "interrupted", "cancelled", "timed_out"];
const readbackWaitMs = 3_500;

const waitForTaskFinalization: NonNullable<DirectTaskPolicy["waitForTaskFinalization"]> = async (db, binding, taskId) => {
  const { companyId, agentId, id: bindingId, generation } = binding;
  const observedTerminal = new Set<string>();
  let runId: string | undefined;
  let wake: (() => void) | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = subscribeCompanyLiveEvents(companyId, event => {
    const { agentId: eventAgent, runId: eventRun, status } = event.payload;
    if (event.type !== "heartbeat.run.status" || eventAgent !== agentId || typeof eventRun !== "string" ||
        typeof status !== "string" || !terminalRunStatuses.includes(status)) return;
    if (runId === eventRun) wake?.();
    if (!runId) observedTerminal.add(eventRun);
  });
  try {
    const [match] = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns)
      .innerJoin(issues, and(eq(issues.id, heartbeatRuns.nativeIssueId), eq(issues.companyId, heartbeatRuns.companyId)))
      .innerJoin(dotRunnerAssignments, and(eq(dotRunnerAssignments.runId, heartbeatRuns.id),
        eq(dotRunnerAssignments.companyId, companyId), eq(dotRunnerAssignments.agentId, agentId),
        eq(dotRunnerAssignments.bindingId, bindingId), eq(dotRunnerAssignments.bindingGeneration, generation),
        eq(dotRunnerAssignments.normalizedSessionId, sql`${heartbeatRuns.nativeSessionId}::text`)))
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId),
        eq(heartbeatRuns.driverKind, "grok_bot_mcp"), inArray(heartbeatRuns.status, ["running", "succeeded"]),
        isUuidLike(taskId) ? eq(issues.id, taskId) : eq(issues.identifier, taskId.toUpperCase()),
        eq(dotRunnerAssignments.status, "settled"), gt(dotRunnerAssignments.settledAt, sql`statement_timestamp() - interval '15 seconds'`),
        sql`exists (select 1 from ${dotRunnerOperations}
          where ${dotRunnerOperations.companyId} = ${companyId} and ${dotRunnerOperations.assignmentId} = ${dotRunnerAssignments.id}
            and ${dotRunnerOperations.status} = 'completed' and ${dotRunnerOperations.command}->>'action' = 'finish'
            and ${dotRunnerOperations.outcome}->>'status' = 'completed')`,
      )).orderBy(desc(dotRunnerAssignments.settledAt)).limit(1);
    if (!match) return false;
    runId = match.id;
    if (match.status === "running" && !observedTerminal.has(runId)) {
      await new Promise<void>(resolve => {
        wake = resolve;
        timeout = setTimeout(resolve, readbackWaitMs);
      });
    }
    return true;
  } finally {
    if (timeout) clearTimeout(timeout);
    unsubscribe();
  }
};

export const grokDirectTaskPolicy = {
  provider: "grok_bot",
  prefix: "paperclip_grok",
  label: "Grok Bot",
  createKey: "grok-mcp",
  ready: ({ companyId, agentId, id, generation }, grantId) => sql`exists (
    select 1 from ${grokBotRoutines}
    join ${companies} on ${companies.id} = ${grokBotRoutines.companyId}
    join ${agents} on ${agents.companyId} = ${companies.id} and ${agents.id} = ${grokBotRoutines.agentId}
    where ${grokBotRoutines.companyId} = ${companyId} and ${companies.status} = 'active'
      and ${grokBotRoutines.agentId} = ${agentId} and ${agents.lifecycleState} = 'ready'
      and ${grokBotRoutines.bindingId} = ${id}
      and ${grokBotRoutines.bindingGeneration} = ${generation}
      and ${grokBotRoutines.verifiedAt} is not null and ${grokBotRoutines.verifiedGrantId} = ${grantId}
  )`,
  recoveryNeeded: (db, { companyId, agentId }) => grokRoutineService(db).recoveryNeeded(companyId, agentId),
  waitForTaskFinalization,
  recordContact: async (db, { companyId, id, generation }) => {
    await db.update(grokBotRoutines).set({ lastContactAt: sql`statement_timestamp()` }).where(and(
      eq(grokBotRoutines.companyId, companyId), eq(grokBotRoutines.bindingId, id),
      eq(grokBotRoutines.bindingGeneration, generation),
      sql`(${grokBotRoutines.lastContactAt} IS NULL OR ${grokBotRoutines.lastContactAt} < statement_timestamp() - interval '1 second')`,
    ));
  },
  measure: timeGrokPhase,
} satisfies DirectTaskPolicy;
