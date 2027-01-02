import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import {
  agents, companySecrets, companySecretVersions, dotAgentBindings, dotMailboxItems, dotRunnerAssignments,
  dotRunnerOperations, grokBotDispatches, grokBotRoutines, heartbeatRuns, mcpOauthGrants, mcpOauthTokens,
  principalPermissionGrants, type Db,
} from "@paperclipai/db";
import { idleExternalAgentHistoryChecks } from "../../modules/external-agents/index.js";
import type { readIdleSleepSafety } from "../../services/idle-sleep-safety.js";
import { explainGenericPlanTree, flattenRawPlan } from "./query-plan.js";

async function seedSettledGrokChat(db: Db, companyId: string, agentId: string, bindingId: string, dt: Date) {
  const runId = randomUUID(), assignmentId = randomUUID();
  const history = { companyId, bindingId, bindingGeneration: 1, assignmentId };
  await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, driverKind: "grok_bot_mcp",
    status: "succeeded", finishedAt: dt, resultJson: { summary: "Synthetic chat reply" } });
  await db.insert(dotRunnerAssignments).values({
    id: assignmentId, companyId, bindingId, bindingGeneration: 1, runId, agentId, normalizedSessionId: "chat",
    turnId: "answer", controllerGeneration: 1, catalogDigest: "d".repeat(64), status: "settled",
    projection: {}, acceptBy: dt, expiresAt: dt, acceptedAt: dt, settledAt: dt,
  });
  const operations = ["accept", "tool", "finish"].map(action => ({ companyId, assignmentId,
    requestId: randomUUID(), digest: "e".repeat(64), sourceEventId: randomUUID(), command: { action },
    status: "completed" as const, outcome: { status: action === "accept" ? "accepted" : "completed" } }));
  await db.insert(dotRunnerOperations).values(operations);
  await db.insert(dotMailboxItems).values([
    { ...history, sourceEventId: assignmentId, kind: "assignment", references: {} },
    { ...history, sourceEventId: operations[1]!.sourceEventId, kind: "operation_result", references: {} },
  ]);
  return { runId, assignmentId, operations };
}

export async function checkGrokHistoryBudget(db: Db, companyId: string) {
  const [binding] = await db.update(dotAgentBindings).set({ providerKind: "grok_bot" })
    .where(eq(dotAgentBindings.companyId, companyId)).returning();
  const { agentId, id: bindingId } = binding!;
  const dt = new Date();
  const { assignmentId, operations } = await seedSettledGrokChat(db, companyId, agentId, bindingId, dt);
  const other = await seedSettledGrokChat(db, companyId, agentId, bindingId, dt);
  const results = Array.from({ length: 512 }, () => randomUUID());
  await db.insert(dotRunnerOperations).values(results.map(sourceEventId => ({
    ...operations[1]!, sourceEventId, requestId: randomUUID(),
  })));
  await db.insert(dotMailboxItems).values(results.map(sourceEventId => ({
    companyId, bindingId, bindingGeneration: 1, assignmentId, sourceEventId, kind: "operation_result" as const, references: {},
  })));
  const rows = results.length + operations.length + other.operations.length;
  const reasons = ["dot_runner_assignments", "dot_runner_operations", "dot_mailbox_items"];
  const checks = idleExternalAgentHistoryChecks.filter(check => reasons.includes(check.reason));
  expect(checks).toHaveLength(reasons.length);
  for (const { reason, query } of checks) {
    const plan = await explainGenericPlanTree(db, { query: `SELECT 1 WHERE EXISTS (${query})`, params: [] });
    expect(plan["Actual Rows"], reason).toBe(0);
    const visits = flattenRawPlan(plan).filter(node => node["Relation Name"] === "dot_runner_operations")
      .reduce((sum, node) => sum + Number(node["Actual Loops"])
        * (Number(node["Actual Rows"]) + Number(node["Rows Removed by Filter"] ?? 0)), 0);
    expect(visits, reason).toBeGreaterThan(0);
    expect(visits, reason).toBeLessThanOrEqual(6 * rows);
  }
  await db.update(dotRunnerOperations).set({ sourceEventId: null })
    .where(eq(dotRunnerOperations.requestId, other.operations[2]!.requestId));
  for (const { reason, query } of checks) {
    expect(await db.$client.unsafe(`${query} LIMIT 1`), reason).toHaveLength(1);
  }
}

export async function seedGrokSleepBinding(db: Db, companyId: string, grantId: string, now: number) {
  const dt = new Date(now - 1_000);
  const [binding] = await db.update(dotAgentBindings).set({ providerKind: "grok_bot", readyAt: dt })
    .where(eq(dotAgentBindings.companyId, companyId)).returning();
  const { agentId, id: bindingId } = binding!;
  const adapterConfig = { provider: "grok_bot", externalBindingId: bindingId };
  await db.update(agents).set({ lifecycleState: "ready", adapterConfig }).where(eq(agents.id, agentId));
  const scopes = ["paperclip:agent", "offline_access"];
  await db.update(mcpOauthGrants).set({ scopes }).where(eq(mcpOauthGrants.id, grantId));
  const access = `token-${grantId}`, refresh = `refresh-${grantId}`;
  await db.insert(mcpOauthTokens).values({ grantId, kind: "refresh", expiresAt: null,
    tokenHash: createHash("sha256").update(refresh).digest("hex"), revocationRevision: 0 });
  const secretId = randomUUID(), routineId = randomUUID();
  await db.insert(companySecrets).values({ id: secretId, companyId, key: "GROK_TEST", name: "Test reference" });
  await db.insert(companySecretVersions).values({ secretId, version: 1, material: {}, valueSha256: "a".repeat(64), fingerprintSha256: "b".repeat(64) });
  await db.insert(grokBotRoutines).values({ id: routineId, companyId, agentId, bindingId, bindingGeneration: 1,
    botName: "Test", secretId, secretVersion: 1, verifiedGrantId: grantId, verifiedAt: dt, lastContactAt: dt });
  const dispatch = { companyId, routineId, bindingId, bindingGeneration: 1, grantId, routineRevision: 1,
    payload: {}, expiresAt: new Date(now + 60_000), sentAt: dt, acknowledgedAt: dt, status: "acknowledged" as const };
  await db.insert(grokBotDispatches).values({ ...dispatch, sourceEventId: "verify", kind: "verify" });
  await db.insert(principalPermissionGrants).values({ companyId, principalType: "user",
    principalId: binding!.operatorId, permissionKey: "agents:create" });
  const chat = async () => {
    const history = await seedSettledGrokChat(db, companyId, agentId, bindingId, dt);
    await db.insert(grokBotDispatches).values({ ...dispatch, assignmentId: history.assignmentId,
      sourceEventId: history.assignmentId, kind: "mailbox_updated" });
    return { ...history, mailbox: eq(grokBotDispatches.assignmentId, history.assignmentId) };
  };
  return { agentId, operatorId: binding!.operatorId, secretId, access, refresh, scopes, chat };
}

export function grokSleepAssertions(inspect: (grok?: boolean, catalog?: boolean) => ReturnType<typeof readIdleSleepSafety>) {
  const held = async (reason?: string, grok = true, catalog = true) => {
    const result = await inspect(grok, catalog);
    if (reason) expect(result.diagnostics?.checks).toContainEqual({ reason, state: "present" });
    expect(result.backgroundWork).toBe("present");
    expect(result.mcpWakeAdmission).toBeUndefined();
    return result;
  };
  const quiet = async () => {
    const result = await inspect();
    expect(result.diagnostics?.checks.filter(check => check.state !== "none")).toEqual([]);
    expect(result.backgroundWork).toBe("none");
    expect(result.mcpWakeAdmission).toBeDefined();
    return result;
  };
  return { held, quiet };
}

/** An early wake without work holds sleep only until its run ends and its delivery settles or expires. */
export async function checkEarlyWakeSleep(db: Db, runId: string, dt: Date, { held, quiet }: ReturnType<typeof grokSleepAssertions>) {
  await quiet();
  const early = eq(grokBotDispatches.sourceEventId, `early-chat-run:${runId}`);
  await db.update(grokBotDispatches).set({ sourceEventId: `early-chat-run:${runId}`, assignmentId: null })
    .where(eq(grokBotDispatches.kind, "mailbox_updated"));
  await quiet();
  await db.update(heartbeatRuns).set({ status: "running", finishedAt: null }).where(eq(heartbeatRuns.id, runId));
  await held("grok_bot_dispatches");
  await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: dt }).where(eq(heartbeatRuns.id, runId));
  for (const status of ["sending", "accepted", "unknown"] as const) {
    await db.update(grokBotDispatches).set({ status, acknowledgedAt: null, expiresAt: new Date("2099-01-01") }).where(early);
    await held("grok_bot_dispatches");
    await db.update(grokBotDispatches).set({ expiresAt: new Date(0) }).where(early);
    await quiet();
  }
  await db.update(grokBotDispatches).set({ status: "prepared" }).where(early);
  await held("grok_bot_dispatches");
}
