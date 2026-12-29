import { agents, agentWakeupRequests, dotAgentBindings as bindings, dotMailboxItems as mailbox, dotRunnerAssignments, heartbeatRuns, issues, mcpOauthGrants, type Db } from "@paperclipai/db";
import { and, asc, eq, gt, isNull, notExists, or, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { inTextArray, inUuidArray } from "../../database-id-filter.js";
import { logActivity } from "../../services/activity-log.js";
import { authorizeExternalBotBinding } from "../../services/external-bot-authority.js";
import { McpOAuthError, type McpPrincipal } from "../../services/public-mcp/oauth.js";
import { notifyQueuedRunDispatch } from "../../services/run-dispatch-notifications.js";
import { withExternalAdmissionGuard, type ExternalAdmissionTransaction } from "./admission.js";
import { duetDirectReadySql } from "./duet.js";
import { duetCanReadRun, duetRunFields, duetTaskCondition, firstReadableDuetPickup } from "./duet-authority.js";

type Binding = typeof bindings.$inferSelect;
const unavailable = () => new McpOAuthError("access_denied", "Check the current Claude Duet inbox for available work.", 409);
const pickupPrefix = "duet-pickup:";
const pickupKey = (runId: string) => pickupPrefix + runId;

/** An intake from a previous connection must never be collected by its replacement. */
function currentIntake(binding?: Binding) {
  const prefix = binding ? `dot-work:${binding.id}:${binding.generation}:`
    : sql`('dot-work:' || ${bindings.id}::text || ':' || ${bindings.generation}::text || ':')`;
  return sql`not exists (
    select 1 from ${agentWakeupRequests}
    where ${agentWakeupRequests.companyId} = ${heartbeatRuns.companyId}
      and ${agentWakeupRequests.agentId} = ${heartbeatRuns.agentId}
      and ${agentWakeupRequests.id} = ${heartbeatRuns.wakeupRequestId}
      and (${agentWakeupRequests.payload}->>'dotRequestId' is not null
        or ${agentWakeupRequests.idempotencyKey} like 'dot-work:%')
      and ${agentWakeupRequests.idempotencyKey} is distinct from
        (${prefix}::text || (${agentWakeupRequests.payload}->>'dotRequestId'))
  )`;
}

/** One row for a run awaiting or released by its current connector. No row
 * leaves normal recovery in charge, including after revocation or a restart
 * of a previously started run. The receipt never grants execution authority. */
export function duetPickupWindow(availableBindingIds: readonly string[], withAgentJoin = false) {
  return new QueryBuilder().select({ bindingId: bindings.id, pickedUpAt: mailbox.createdAt })
    .from(bindings)
    .innerJoin(mcpOauthGrants, and(eq(mcpOauthGrants.id, bindings.grantId),
      eq(mcpOauthGrants.companyId, bindings.companyId), eq(mcpOauthGrants.agentId, bindings.agentId),
      eq(mcpOauthGrants.userId, bindings.operatorId), isNull(mcpOauthGrants.revokedAt)))
    .leftJoin(mailbox, and(eq(mailbox.companyId, bindings.companyId), eq(mailbox.bindingId, bindings.id),
      eq(mailbox.bindingGeneration, bindings.generation), eq(mailbox.kind, "pickup"),
      eq(mailbox.sourceEventId, sql`${pickupPrefix}::text || ${heartbeatRuns.id}::text`)))
    .where(and(
      availableBindingIds.length ? inUuidArray(bindings.id, availableBindingIds) : sql`false`,
      withAgentJoin ? sql`${agents.adapterType} = 'paperclip_runner' and ${agents.adapterConfig}->>'provider' = 'claude_duet'` : undefined,
      eq(heartbeatRuns.status, "queued"), isNull(heartbeatRuns.startedAt),
      eq(bindings.companyId, heartbeatRuns.companyId), eq(bindings.agentId, heartbeatRuns.agentId),
      isNull(bindings.revokedAt), duetDirectReadySql(bindings.id, bindings.grantId), currentIntake(),
    )).limit(1).as("duet_pickup");
}

export function uncollectedDuetRunSql(availableBindingIds: readonly string[]) {
  const pickup = duetPickupWindow(availableBindingIds);
  return sql<boolean>`exists (select 1 from ${pickup} where ${pickup.pickedUpAt} is null)`;
}

/** No push transport. Only release the exact queued runs that this connection asked to collect. */
export async function collectedDuetRuns(db: Pick<Db, "select">, companyId: string, agentId: string, bindingId: string, runIds: string[]) {
  if (!runIds.length || !bindingId) return new Set<string>();
  const rows = await db.select({ event: mailbox.sourceEventId }).from(mailbox)
    .innerJoin(bindings, and(eq(bindings.id, mailbox.bindingId), eq(bindings.companyId, mailbox.companyId),
      eq(bindings.generation, mailbox.bindingGeneration)))
    .where(and(eq(mailbox.companyId, companyId), eq(bindings.agentId, agentId), eq(mailbox.bindingId, bindingId),
      eq(mailbox.kind, "pickup"), inTextArray(mailbox.sourceEventId, runIds.map(pickupKey)),
      duetDirectReadySql(bindings.id, bindings.grantId)));
  return new Set(rows.map(row => row.event.slice(pickupPrefix.length)));
}

export async function pendingDuetPickup(db: Db | ExternalAdmissionTransaction, binding: Binding) {
  const alreadyCollected = db.select({ id: mailbox.id }).from(mailbox).where(and(
    eq(mailbox.companyId, binding.companyId), eq(mailbox.bindingId, binding.id),
    eq(mailbox.bindingGeneration, binding.generation), eq(mailbox.kind, "pickup"),
    eq(mailbox.sourceEventId, sql`${pickupPrefix}::text || ${heartbeatRuns.id}::text`),
  ));
  const taskCondition = await duetTaskCondition(db, binding);
  const pageSize = 50;
  // Keep PostgreSQL's microseconds so a rejected row cannot reappear at the page boundary.
  const readPage = (after?: { cursorAt: string; id: string }) => db.select({
    ...duetRunFields, cursorAt: sql<string>`to_char(${heartbeatRuns.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  }).from(heartbeatRuns)
    .innerJoin(issues, eq(issues.id, sql`coalesce(${heartbeatRuns.nativeIssueId}, ${heartbeatRuns.issueId})`))
    .where(and(eq(heartbeatRuns.companyId, binding.companyId), eq(heartbeatRuns.agentId, binding.agentId),
      eq(heartbeatRuns.status, "queued"), isNull(heartbeatRuns.startedAt), currentIntake(binding), notExists(alreadyCollected),
      taskCondition, after ? sql`(${heartbeatRuns.createdAt}, ${heartbeatRuns.id}) > (${after.cursorAt}::timestamptz, ${after.id}::uuid)` : undefined))
    .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id)).limit(pageSize);
  let page = await readPage();
  while (page.length) {
    const pickup = await firstReadableDuetPickup(db, binding, page);
    if (pickup || page.length < pageSize) return pickup;
    page = await readPage(page[page.length - 1]!);
  }
  return null;
}

/** The queued run itself is the replay key. A mailbox reference carries no execution authority. */
export async function pickUpDuetRun(db: Db, principal: McpPrincipal, runId: string) {
  const binding = await authorizeExternalBotBinding(db, principal, { provider: "claude_duet" });
  const { companyId, agentId, id, generation } = binding;
  return db.transaction(async tx => {
    const [run] = await tx.select({ ...duetRunFields, status: heartbeatRuns.status, startedAt: heartbeatRuns.startedAt })
      .from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.agentId, agentId), currentIntake(binding))).for("update");
    if (!run) throw unavailable();
    return withExternalAdmissionGuard(tx, companyId, agentId, async () => {
      const [current] = await tx.select({ id: bindings.id }).from(bindings).where(and(
        eq(bindings.id, id), eq(bindings.companyId, companyId), eq(bindings.agentId, agentId),
        duetDirectReadySql(bindings.id, principal.grant.id, generation))).for("update");
      if (!current) throw unavailable();
      await authorizeExternalBotBinding(tx as unknown as Db, principal, { provider: "claude_duet" });
      if (!await duetCanReadRun(tx, binding, run)) throw unavailable();
      if (run.status === "queued" && !run.startedAt) {
        // The run and binding locks serialize retries. Register new work before
        // the durable receipt, without waking dispatch on each duplicate call.
        if ((await collectedDuetRuns(tx, companyId, agentId, id, [runId])).has(runId)) {
          return { runId, status: run.status, assignment: null, newlyCollected: false };
        }
        await notifyQueuedRunDispatch(tx, { companyId, agentId });
        const [created] = await tx.insert(mailbox).values({ bindingId: id, companyId, bindingGeneration: generation,
          kind: "pickup", sourceEventId: pickupKey(runId), references: { runId } })
          .onConflictDoNothing().returning({ id: mailbox.id });
        if (created) {
          await logActivity(tx as unknown as Db, { companyId, actorType: "agent", actorId: agentId,
            action: "duet.work_collected", entityType: "agent", entityId: agentId, details: { bindingId: id, runId } });
        }
        return { runId, status: run.status, assignment: null, newlyCollected: !!created };
      }
      if (!(await collectedDuetRuns(tx, companyId, agentId, id, [runId])).has(runId)) throw unavailable();
      const [assignment] = run.status === "running" ? await tx.select({ id: dotRunnerAssignments.id, status: dotRunnerAssignments.status })
        .from(dotRunnerAssignments).where(and(eq(dotRunnerAssignments.companyId, companyId),
          eq(dotRunnerAssignments.agentId, agentId), eq(dotRunnerAssignments.runId, runId),
          eq(dotRunnerAssignments.bindingId, id), eq(dotRunnerAssignments.bindingGeneration, generation),
          or(eq(dotRunnerAssignments.status, "accepted"),
            and(eq(dotRunnerAssignments.status, "offered"), gt(dotRunnerAssignments.acceptBy, sql`statement_timestamp()`))),
          gt(dotRunnerAssignments.expiresAt, sql`statement_timestamp()`)))
        .limit(1) : [];
      return { runId, status: run.status, assignment: assignment ?? null, newlyCollected: false };
    });
  });
}
