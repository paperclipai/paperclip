import { randomUUID } from "node:crypto";
import { sql, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  completionContracts,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  statusDecisionEffects,
  statusDecisions,
  workAssessments,
  type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import {
  nativeResponsePresentationCandidates,
  nativeResponsePresentationPendingQuery,
  readNativeResponsePresentationCandidates,
} from "./native-response-presentation-query.js";
import { nativeResponsePresentationWork } from "./native-response-presentation-work.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("native response presentation query optimization", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("resp-pres-query-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("uses the narrow partial indexes and preserves exact candidate semantics and ordering across scopes", async () => {
    const companyA = randomUUID();
    const companyB = randomUUID();
    const agentA = randomUUID();
    const agentB = randomUUID();
    const convUserId = `conv-user-${randomUUID()}`;

    await db.insert(authUsers).values({
      id: convUserId,
      name: "Conversation User",
      email: `${convUserId}@example.test`,
      createdAt: new Date("2020-01-01T00:00:00Z"),
      updatedAt: new Date("2020-01-01T00:00:00Z"),
    });
    await db.insert(companies).values([
      { id: companyA, name: "Company A", issuePrefix: `A${companyA.slice(0, 6)}` },
      { id: companyB, name: "Company B", issuePrefix: `B${companyB.slice(0, 6)}` },
    ]);
    await db.insert(agents).values([
      { id: agentA, companyId: companyA, name: "Agent A", adapterType: "paperclip_runner" },
      { id: agentB, companyId: companyB, name: "Agent B", adapterType: "paperclip_runner" },
    ]);

    const taskIssueA = randomUUID();
    const blockedIssueA = randomUUID();
    const convIssueA = randomUUID();
    const taskIssueB = randomUUID();
    await db.insert(issues).values([
      { id: taskIssueA, companyId: companyA, title: "Task A", status: "in_progress", assigneeAgentId: agentA },
      { id: blockedIssueA, companyId: companyA, title: "Blocked A", status: "blocked", assigneeAgentId: agentA },
      {
        id: convIssueA,
        companyId: companyA,
        title: "Conv A",
        status: "in_progress",
        assigneeAgentId: agentA,
        conversationAgentId: agentA,
        conversationUserId: convUserId,
        conversationState: "active",
        conversationSessionGeneration: 0,
      },
      { id: taskIssueB, companyId: companyB, title: "Task B", status: "in_progress", assigneeAgentId: agentB },
    ]);

    const makeContract = async (companyId: string, issueId: string, sha: string) => {
      const [row] = await db.insert(completionContracts).values({
        companyId,
        issueId,
        revision: 1,
        schemaVersion: "paperclip.completion-contract.v1",
        policyVersion: "test",
        risk: "standard",
        completionAuthority: "server_arbiter",
        incompleteCriteriaPolicy: "preserve_non_terminal",
        contractJson: { revision: "test", objective: "Work", criteria: [] },
        canonicalSha256: sha,
        createdByActorType: "system",
        createdByActorId: "test",
      }).returning();
      return row.id;
    };

    const contractTaskA = await makeContract(companyA, taskIssueA, "sha-task-a");
    const contractBlockedA = await makeContract(companyA, blockedIssueA, "sha-blocked-a");
    const contractConvA = await makeContract(companyA, convIssueA, "sha-conv-a");
    const contractTaskB = await makeContract(companyB, taskIssueB, "sha-task-b");

    let seq = 1;
    const seedRun = async (input: {
      id?: string;
      companyId: string;
      agentId: string;
      issueId: string;
      contractId: string;
      status: string;
      resultJson?: Record<string, unknown>;
      contextSnapshot?: Record<string, unknown>;
      responsibleUserId?: string;
      disposition?: string;
      continuation?: Record<string, unknown>;
      attentionRequests?: unknown[];
      summary?: string;
      decisionJson?: Record<string, unknown>;
      reasonCode?: string;
      withFinalMessageEvent?: boolean;
      withPendingEffect?: boolean;
      finPhase?: string;
      terminalState?: string;
    }) => {
      const n = seq++;
      const runId = input.id ?? randomUUID();
      const resultId = randomUUID();
      const assessmentId = randomUUID();
      const decisionId = randomUUID();
      const sessionId = randomUUID();
      const disposition = input.disposition ?? "done";
      const terminalState = input.terminalState ?? "succeeded";
      const turnState = terminalState === "succeeded" ? "completed" : "failed";

      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: input.companyId,
        agentId: input.agentId,
        nativeIssueId: input.issueId,
        nativeSessionId: sessionId,
        completionContractId: input.contractId,
        completionContractSha256: `sha-${n}`,
        status: input.status,
        runtimeMode: "native",
        responsibleUserId: input.responsibleUserId ?? null,
        finishedAt: input.status === "running" ? null : new Date(Date.UTC(2025, 0, 1, 0, 1, n)),
        createdAt: new Date(Date.UTC(2025, 0, 1, 0, 0, n)),
        resultJson: input.resultJson ?? {},
        contextSnapshot: input.contextSnapshot ?? { issueId: input.issueId },
      });

      if (input.withFinalMessageEvent) {
        await db.insert(heartbeatRunEvents).values({
          companyId: input.companyId,
          runId,
          agentId: input.agentId,
          seq: 1,
          eventType: "item.completed",
          payload: {
            prpEvent: {
              runId,
              normalizedSessionId: sessionId,
              turnId: "turn-1",
              payload: { kind: "agentMessage", channel: "final", text: "Final answer" },
            },
          },
        });
      }

      if (input.status !== "running" && input.status !== "cancelled") {
        await db.insert(nativeRunResults).values({
          id: resultId,
          companyId: input.companyId,
          issueId: input.issueId,
          runId,
          turnId: "turn-1",
          completionContractId: input.contractId,
          serverFingerprint: `fp-${n}`,
          schemaStatus: "accepted",
          canonicalSha256: `rsha-${n}`,
          resultJson: {
            result: {
              schema: "paperclip.run_result.v1",
              reportedWorkDisposition: disposition,
              summary: input.summary ?? "Summary text",
              attentionRequests: input.attentionRequests ?? [],
              ...(input.continuation ? { continuation: input.continuation } : {}),
            },
            terminal: {
              runTerminalState: terminalState,
              turnTerminalState: turnState,
              reportedWorkDisposition: disposition,
            },
          },
        });
        await db.insert(workAssessments).values({
          id: assessmentId,
          companyId: input.companyId,
          issueId: input.issueId,
          runId,
          resultId,
          contractId: input.contractId,
          triggerKind: "run_result",
          triggerActorCompanyId: input.companyId,
          priorIssueStatus: "in_progress",
          priorStatusVersion: 0,
          policyVersion: "v1",
          assessmentJson: {},
          inputDigest: `id-${n}`,
        });
        await db.insert(statusDecisions).values({
          id: decisionId,
          companyId: input.companyId,
          issueId: input.issueId,
          runId,
          assessmentId,
          decisionVersion: n,
          policyVersion: "v1",
          fromStatus: "in_progress",
          toStatus: "done",
          reasonCode: input.reasonCode ?? "completed",
          decisionJson: input.decisionJson ?? {},
          decisionDigest: `dd-${n}`,
          applicationState: "applied",
        });
        await db.insert(nativeRunFinalizations).values({
          runId,
          companyId: input.companyId,
          issueId: input.issueId,
          phase: input.finPhase ?? "committed",
          resultId,
          assessmentId,
          decisionId,
        });
        if (input.withPendingEffect) {
          await db.insert(statusDecisionEffects).values({
            companyId: input.companyId,
            issueId: input.issueId,
            decisionId,
            ordinal: 0,
            effectKind: "comment",
            targetType: "issue",
            idempotencyKey: `eff-${n}`,
            payload: {},
            deliveryState: "pending",
          });
        }
      }

      return runId;
    };

    const noiseCount = 1500;
    const hrNoise: Array<typeof heartbeatRuns.$inferInsert> = [];
    const resNoise: Array<typeof nativeRunResults.$inferInsert> = [];
    const assNoise: Array<typeof workAssessments.$inferInsert> = [];
    const decNoise: Array<typeof statusDecisions.$inferInsert> = [];
    const finNoise: Array<typeof nativeRunFinalizations.$inferInsert> = [];

    for (let i = 0; i < noiseCount; i++) {
      const n = seq++;
      const runId = randomUUID();
      const resultId = randomUUID();
      const assessmentId = randomUUID();
      const decisionId = randomUUID();
      const cid = i % 2 === 0 ? companyA : companyB;
      const aid = i % 2 === 0 ? agentA : agentB;
      const iid = i % 2 === 0 ? taskIssueA : taskIssueB;
      const contractId = i % 2 === 0 ? contractTaskA : contractTaskB;
      const mod = i % 5;
      const status = mod === 3 ? "failed" : mod === 4 ? "timed_out" : "succeeded";
      const resultJson =
        mod === 0
          ? { presentationDecision: { commentId: randomUUID(), commentAction: "create" } }
          : mod === 1
            ? { presentationDecision: { commentAction: "none" } }
            : mod === 2
              ? { responsePublication: { state: "failed" } }
              : { error: "provider_error" };
      const contextSnapshot = mod === 1 && i % 2 === 0 ? { issueId: iid, skipIssueComment: true } : { issueId: iid };

      hrNoise.push({
        id: runId,
        companyId: cid,
        agentId: aid,
        nativeIssueId: iid,
        nativeSessionId: randomUUID(),
        completionContractId: contractId,
        completionContractSha256: `sha-noise-${n}`,
        status,
        runtimeMode: "native",
        finishedAt: new Date(Date.UTC(2025, 0, 1, 0, 1, n)),
        createdAt: new Date(Date.UTC(2025, 0, 1, 0, 0, n)),
        resultJson,
        contextSnapshot,
      });
      resNoise.push({
        id: resultId,
        companyId: cid,
        issueId: iid,
        runId,
        turnId: "turn-1",
        completionContractId: contractId,
        serverFingerprint: `fp-noise-${n}`,
        schemaStatus: "accepted",
        canonicalSha256: `rsha-noise-${n}`,
        resultJson: {
          result: { schema: "paperclip.run_result.v1", reportedWorkDisposition: status === "succeeded" ? "done" : "failed", summary: "Noise" },
          terminal: {
            runTerminalState: status === "succeeded" ? "succeeded" : "failed",
            turnTerminalState: status === "succeeded" ? "completed" : "failed",
            reportedWorkDisposition: status === "succeeded" ? "done" : "failed",
          },
        },
      });
      assNoise.push({
        id: assessmentId,
        companyId: cid,
        issueId: iid,
        runId,
        resultId,
        contractId,
        triggerKind: "run_result",
        triggerActorCompanyId: cid,
        priorIssueStatus: "in_progress",
        priorStatusVersion: 0,
        policyVersion: "v1",
        assessmentJson: {},
        inputDigest: `id-noise-${n}`,
      });
      decNoise.push({
        id: decisionId,
        companyId: cid,
        issueId: iid,
        runId,
        assessmentId,
        decisionVersion: n,
        policyVersion: "v1",
        fromStatus: "in_progress",
        toStatus: "done",
        reasonCode: "completed",
        decisionJson: {},
        decisionDigest: `dd-noise-${n}`,
        applicationState: "applied",
      });
      finNoise.push({
        runId,
        companyId: cid,
        issueId: iid,
        phase: status === "succeeded" ? "committed" : "terminal_failure",
        resultId,
        assessmentId,
        decisionId,
      });
    }

    for (let i = 0; i < noiseCount; i += 500) {
      await db.insert(heartbeatRuns).values(hrNoise.slice(i, i + 500));
      await db.insert(nativeRunResults).values(resNoise.slice(i, i + 500));
      await db.insert(workAssessments).values(assNoise.slice(i, i + 500));
      await db.insert(statusDecisions).values(decNoise.slice(i, i + 500));
      await db.insert(nativeRunFinalizations).values(finNoise.slice(i, i + 500));
    }

    const id1 = "00000000-0000-4000-8000-000000000001";
    const id2 = "00000000-0000-4000-8000-000000000002";
    const id3 = "00000000-0000-4000-8000-000000000003";
    const id4 = "00000000-0000-4000-8000-000000000004";
    const id5 = "00000000-0000-4000-8000-000000000005";

    await seedRun({
      id: id1,
      companyId: companyA,
      agentId: agentA,
      issueId: taskIssueA,
      contractId: contractTaskA,
      status: "failed",
      disposition: "yielded",
      continuation: { kind: "response_wake", idempotencyKey: "rw-1", summary: "Wait for reply" },
      attentionRequests: [],
    });
    await seedRun({
      id: id2,
      companyId: companyA,
      agentId: agentA,
      issueId: taskIssueA,
      contractId: contractTaskA,
      status: "succeeded",
      disposition: "done",
    });
    await seedRun({
      id: id3,
      companyId: companyA,
      agentId: agentA,
      issueId: blockedIssueA,
      contractId: contractBlockedA,
      status: "succeeded",
      disposition: "blocked",
    });
    await seedRun({
      id: id4,
      companyId: companyA,
      agentId: agentA,
      issueId: convIssueA,
      contractId: contractConvA,
      status: "succeeded",
      disposition: "done",
      responsibleUserId: convUserId,
      contextSnapshot: { issueId: convIssueA, conversationSessionGeneration: 0 },
      withFinalMessageEvent: true,
    });
    await seedRun({
      id: id5,
      companyId: companyB,
      agentId: agentB,
      issueId: taskIssueB,
      contractId: contractTaskB,
      status: "timed_out",
      disposition: "yielded",
      continuation: { kind: "response_wake", idempotencyKey: "rw-5", summary: "Wait on B" },
      attentionRequests: [],
    });

    await seedRun({
      companyId: companyA,
      agentId: agentA,
      issueId: taskIssueA,
      contractId: contractTaskA,
      status: "succeeded",
      disposition: "done",
      decisionJson: { externalChatReviewPresentation: true },
    });
    await seedRun({
      companyId: companyA,
      agentId: agentA,
      issueId: taskIssueA,
      contractId: contractTaskA,
      status: "succeeded",
      disposition: "done",
      withPendingEffect: true,
    });

    await db.execute(sql`ANALYZE`);

    const unscoped = await readNativeResponsePresentationCandidates(db);
    expect(unscoped.map((r) => ({ id: r.id, taskReply: r.taskReply }))).toEqual([
      { id: id1, taskReply: false },
      { id: id2, taskReply: true },
      { id: id3, taskReply: true },
      { id: id4, taskReply: false },
      { id: id5, taskReply: false },
    ]);

    const afterId2 = await readNativeResponsePresentationCandidates(db, undefined, id2);
    expect(afterId2.map((r) => r.id)).toEqual([id3, id4, id5]);

    const companyAScoped = await readNativeResponsePresentationCandidates(db, { companyId: companyA });
    expect(companyAScoped.map((r) => r.id)).toEqual([id1, id2, id3, id4]);

    const issueAScoped = await readNativeResponsePresentationCandidates(db, { companyId: companyA, issueId: taskIssueA });
    expect(issueAScoped.map((r) => r.id)).toEqual([id1, id2]);

    const agentBScoped = await readNativeResponsePresentationCandidates(db, { companyId: companyB, agentId: agentB });
    expect(agentBScoped.map((r) => r.id)).toEqual([id5]);

    const exactFailedYield = await readNativeResponsePresentationCandidates(db, {
      companyId: companyA,
      issueId: taskIssueA,
      runId: id1,
    });
    expect(exactFailedYield.map((r) => ({ id: r.id, taskReply: r.taskReply }))).toEqual([{ id: id1, taskReply: false }]);

    const explainPlan = async (querySql: string, params: unknown[]) => {
      const rows = await db.$client.unsafe<Array<{ "QUERY PLAN": string }>>(
        `EXPLAIN (ANALYZE, BUFFERS) ${querySql}`,
        params as never[],
      );
      return rows.map((r) => r["QUERY PLAN"]).join("\n");
    };

    const unscopedSql = nativeResponsePresentationCandidates(db).toSQL();
    const unscopedPlan = await explainPlan(unscopedSql.sql, unscopedSql.params);
    expect(unscopedPlan).toContain("heartbeat_runs_native_succeeded_unpresented_idx");
    expect(unscopedPlan).toContain("native_run_results_response_wake_yielded_idx");
    expect(unscopedPlan).not.toMatch(/Seq Scan on heartbeat_runs\s+\(/);

    const companySql = nativeResponsePresentationCandidates(db, { companyId: companyA }).toSQL();
    const companyPlan = await explainPlan(companySql.sql, companySql.params);
    expect(companyPlan).toContain("heartbeat_runs_native_succeeded_unpresented_idx");
    expect(companyPlan).toContain("native_run_results_response_wake_yielded_idx");
    expect(companyPlan).not.toMatch(/Seq Scan on heartbeat_runs\s+\(/);

    const pendingSql = nativeResponsePresentationPendingQuery().toSQL();
    expect(pendingSql.sql).not.toContain("chat_actions");
    const pendingPlan = await explainPlan(`SELECT EXISTS (${pendingSql.sql}) AS blocked`, pendingSql.params);
    expect(pendingPlan).toContain("heartbeat_runs_native_succeeded_unpresented_idx");
    expect(pendingPlan).not.toMatch(/Seq Scan on heartbeat_runs\s+\(/);
  }, 60_000);

  it("paginates cleanly across more than 100 interleaved succeeded, failed, and timed_out candidates", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Page Co", issuePrefix: `P${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Page Agent", adapterType: "paperclip_runner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Page Issue", status: "in_progress", assigneeAgentId: agentId });
    const [contract] = await db.insert(completionContracts).values({
      companyId,
      issueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "test",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "test", objective: "Page", criteria: [] },
      canonicalSha256: `sha-page-${companyId}`,
      createdByActorType: "system",
      createdByActorId: "test",
    }).returning();

    const total = 115;
    const expectedIds = Array.from({ length: total }, () => randomUUID()).sort();
    const hrBatch: Array<typeof heartbeatRuns.$inferInsert> = [];
    const resBatch: Array<typeof nativeRunResults.$inferInsert> = [];
    const assBatch: Array<typeof workAssessments.$inferInsert> = [];
    const decBatch: Array<typeof statusDecisions.$inferInsert> = [];
    const finBatch: Array<typeof nativeRunFinalizations.$inferInsert> = [];

    for (let i = 0; i < total; i++) {
      const runId = expectedIds[i];
      const resultId = randomUUID();
      const assessmentId = randomUUID();
      const decisionId = randomUUID();
      const mod = i % 3;
      const status = mod === 0 ? "succeeded" : mod === 1 ? "failed" : "timed_out";
      const isYield = status !== "succeeded";
      hrBatch.push({
        id: runId,
        companyId,
        agentId,
        nativeIssueId: issueId,
        nativeSessionId: randomUUID(),
        completionContractId: contract.id,
        completionContractSha256: `sha-p-${i}`,
        status,
        runtimeMode: "native",
        finishedAt: new Date(Date.UTC(2025, 1, 1, 0, 1, i)),
        createdAt: new Date(Date.UTC(2025, 1, 1, 0, 0, i)),
        resultJson: {},
        contextSnapshot: { issueId },
      });
      resBatch.push({
        id: resultId,
        companyId,
        issueId,
        runId,
        turnId: "turn-1",
        completionContractId: contract.id,
        serverFingerprint: `fp-p-${i}`,
        schemaStatus: "accepted",
        canonicalSha256: `rsha-p-${i}`,
        resultJson: isYield
          ? {
              result: {
                schema: "paperclip.run_result.v1",
                reportedWorkDisposition: "yielded",
                summary: "Waiting",
                attentionRequests: [],
                continuation: { kind: "response_wake", idempotencyKey: `rw-p-${i}`, summary: "Wake" },
              },
              terminal: { runTerminalState: "succeeded", turnTerminalState: "completed", reportedWorkDisposition: "yielded" },
            }
          : {
              result: { schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "Done" },
              terminal: { runTerminalState: "succeeded", turnTerminalState: "completed", reportedWorkDisposition: "done" },
            },
      });
      assBatch.push({
        id: assessmentId,
        companyId,
        issueId,
        runId,
        resultId,
        contractId: contract.id,
        triggerKind: "run_result",
        triggerActorCompanyId: companyId,
        priorIssueStatus: "in_progress",
        priorStatusVersion: 0,
        policyVersion: "v1",
        assessmentJson: {},
        inputDigest: `id-p-${i}`,
      });
      decBatch.push({
        id: decisionId,
        companyId,
        issueId,
        runId,
        assessmentId,
        decisionVersion: i + 1,
        policyVersion: "v1",
        fromStatus: "in_progress",
        toStatus: "done",
        reasonCode: "completed",
        decisionJson: {},
        decisionDigest: `dd-p-${i}`,
        applicationState: "applied",
      });
      finBatch.push({
        runId,
        companyId,
        issueId,
        phase: "committed",
        resultId,
        assessmentId,
        decisionId,
      });
    }

    await db.insert(heartbeatRuns).values(hrBatch);
    await db.insert(nativeRunResults).values(resBatch);
    await db.insert(workAssessments).values(assBatch);
    await db.insert(statusDecisions).values(decBatch);
    await db.insert(nativeRunFinalizations).values(finBatch);

    const collected: string[] = [];
    const pageSizes: number[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await readNativeResponsePresentationCandidates(db, { companyId }, after);
      pageSizes.push(page.length);
      for (const row of page) collected.push(row.id);
      if (page.length < 100) break;
      after = page[page.length - 1].id;
    }

    expect(pageSizes).toEqual([100, 15]);
    expect(collected).toEqual(expectedIds);

    await readNativeResponsePresentationCandidates(db, { companyId, runId: expectedIds[0] });
    await readNativeResponsePresentationCandidates(db, { companyId, issueId, runId: expectedIds[0] }, undefined, { skipPrecheck: true });
    const futureDueAt = new Date(Date.now() + 60_000);
    await db.update(nativeRunFinalizations).set({ nextAttemptAt: futureDueAt }).where(eq(nativeRunFinalizations.runId, expectedIds[0]));
    const work = nativeResponsePresentationWork(db);
    const futureEntry = { id: expectedIds[0], companyId, issueId, agentId, dueAt: Date.now() };
    await work.check(futureEntry);
    const selectSpy = vi.spyOn(db, "select");
    try {
      const firstPage = await readNativeResponsePresentationCandidates(db, { companyId });
      const secondPage = await readNativeResponsePresentationCandidates(db, { companyId }, firstPage[firstPage.length - 1]!.id);
      const exactRun = await readNativeResponsePresentationCandidates(db, { companyId, runId: expectedIds[0] });
      const exactSkipPrecheck = await readNativeResponsePresentationCandidates(
        db,
        { companyId, issueId, runId: expectedIds[0] },
        undefined,
        { skipPrecheck: true },
      );
      const checked = await work.check(futureEntry);
      expect(firstPage.length + secondPage.length).toBe(expectedIds.length);
      expect(exactRun.map((row) => row.id)).toEqual([expectedIds[0]]);
      expect(exactSkipPrecheck.map((row) => row.id)).toEqual([expectedIds[0]]);
      expect(checked?.dueAt).toBe(futureDueAt.getTime());
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  }, 60_000);
});
