import { createHash, randomBytes, randomUUID } from "node:crypto";
import { agents, companies, completionContracts, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issueComments, issues, nativeRunFinalizations, nativeRunResults, type Db } from "@paperclipai/db";
import { eq, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { NativeRunCoordinatorStore } from "./native-runtime/native-run-coordinator-store.js";
import { getConversationOwnershipBlocker } from "./conversation-continuation.js";
import { isExternalChatPresentationContext } from "./heartbeat-run-summary.js";
import { finalizeNativeRun, recoverCommittedNativeChatResponse, repairCommittedNativeChatResponse } from "./native-runtime/native-run-finalizer.js";
import { nativeResponsePresentationWork } from "./native-runtime/native-response-presentation-work.js";
import { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";

import { resolveExternalTestDatabaseUrl } from "../__tests__/helpers/external-test-database.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_PRESENTATION_READ_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("presentation and ownership PostgreSQL read projections", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("presentation-ownership-read-");
    db = createDb(external ?? database!.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function fixture(patch: Partial<typeof heartbeatRuns.$inferInsert> = {}, identity?: { companyId: string; agentId: string }) {
    const companyId = identity?.companyId ?? randomUUID(), agentId = identity?.agentId ?? randomUUID(), issueId = randomUUID();
    if (!identity) {
      await db.insert(companies).values({ id: companyId, name: "Read fixture", issuePrefix: companyId.slice(0, 8) });
      await db.insert(agents).values({ id: agentId, companyId, name: "Read agent", adapterType: "codex_local" });
    }
    await db.insert(issues).values({ id: issueId, companyId, title: "Read task", status: "blocked", assigneeAgentId: agentId });
    const payload = randomBytes(128 * 1024).toString("base64");
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, nativeIssueId: issueId,
      status: "failed", runtimeMode: "legacy", finishedAt: new Date("2020-01-01T00:00:00Z"),
      contextSnapshot: { issueId, source: "chat:fixture", prompt: payload,
        paperclipWake: { externalInteractionContinuation: true, prompt: payload } },
      runnerProfileJson: { adapterDispatch: { adapterType: "codex_local", instructions: payload }, nativeExecutionInput: { prompt: payload } },
      resultJson: { unknownFutureRecoveryReceipt: { preserved: true } }, stdoutExcerpt: payload, stderrExcerpt: payload,
      ...patch,
    }).returning();
    return { companyId, agentId, issueId, run };
  }

  function captureReads(fullRows = false) {
    const rows: unknown[][] = [];
    function recordSelects<T extends Pick<Db, "select">>(executor: T): T {
      return new Proxy(executor, { get(target, key) {
        if (key !== "select") return Reflect.get(target, key);
        return (...fields: Parameters<Db["select"]>) => {
          const builder = target.select(...fields), from = builder.from.bind(builder);
          builder.from = ((...args: Parameters<typeof from>) => {
            const selection = fields[0];
            const nested = selection && "run" in selection && "activeLease" in selection;
            const repairSource = selection && "nativeSessionId" in selection && "completionContractId" in selection && "finishedAt" in selection;
            const sourceRead = args[0] === heartbeatRuns && (nested || repairSource);
            const query = fullRows && sourceRead
              ? (nested ? target.select({ run: heartbeatRuns, activeLease: selection.activeLease as SQL }) : target.select()).from(heartbeatRuns)
              : from(...args);
            if (sourceRead) {
              const execute = query.execute.bind(query);
              query.execute = async (...executeArgs: Parameters<typeof execute>) => {
                const result = await execute(...executeArgs); rows.push(result); return result;
              };
            }
            return query;
          }) as typeof builder.from;
          return builder;
        };
      }});
    }
    const root = recordSelects(db);
    const transaction: Db["transaction"] = (callback, config) => db.transaction(tx => callback(recordSelects(tx)), config);
    const recorded = new Proxy(root, { get(target, key) { return key === "transaction" ? transaction : Reflect.get(target, key); } });
    return { recorded, rows };
  }

  async function compareOwnership(f: Awaited<ReturnType<typeof fixture>>) {
    const projectedRows: unknown[][] = [];
    const client = db.$client as unknown as { unsafe: (...args: unknown[]) => { values: () => Promise<unknown[]> } };
    const origUnsafe = client.unsafe.bind(client);
    client.unsafe = (...args: Parameters<typeof origUnsafe>) => {
      const pending = origUnsafe(...args);
      if (typeof args[0] === "string" && args[0].includes('from "heartbeat_runs"')) {
        const origValues = pending.values.bind(pending);
        pending.values = async () => {
          const result = await origValues();
          projectedRows.push(result);
          return result;
        };
      }
      return pending;
    };
    let actual: Awaited<ReturnType<typeof getConversationOwnershipBlocker>>;
    try {
      actual = await getConversationOwnershipBlocker(db, f.companyId, f.issueId);
    } finally {
      client.unsafe = origUnsafe;
    }
    const baselineRows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
    expect(projectedRows.flat()).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(projectedRows))).toBeLessThan(4096);
    expect(Buffer.byteLength(JSON.stringify(baselineRows))).toBeGreaterThan(128 * 1024);
    return actual;
  }

  it("keeps current process authority without reading execution payloads", async () => {
    const f = await fixture({ processPid: process.pid });
    expect(await compareOwnership(f)).toMatchObject({ runId: f.run.id, cause: "execution_owner_active" });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id)))[0]).toEqual(f.run);
    expect(await getConversationOwnershipBlocker(db, randomUUID(), f.issueId)).toBeNull();
    await db.update(heartbeatRuns).set({ processPid: null }).where(eq(heartbeatRuns.id, f.run.id));
    expect(await getConversationOwnershipBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  it("retains an active lease until the current database row releases it", async () => {
    const f = await fixture();
    const [lease] = await db.insert(environmentLeases).values({ companyId: f.companyId, heartbeatRunId: f.run.id,
      issueId: f.issueId, provider: "daytona", providerLeaseId: "fixture-lease", status: "active" }).returning();
    expect(await compareOwnership(f)).toMatchObject({ runId: f.run.id, cause: "execution_owner_active" });
    expect((await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease.id)))[0]).toEqual(lease);
    await db.update(environmentLeases).set({ status: "released", releasedAt: new Date("2020-01-01T00:00:00Z") }).where(eq(environmentLeases.id, lease.id));
    expect(await getConversationOwnershipBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  it("keeps unconfirmed remote cleanup and all recovery evidence", async () => {
    const f = await fixture();
    const [lease] = await db.insert(environmentLeases).values({ companyId: f.companyId, heartbeatRunId: f.run.id,
      issueId: f.issueId, provider: "daytona", providerLeaseId: "retained-fixture", status: "released",
      releasedAt: new Date("2020-01-01T00:00:00Z"), cleanupStatus: "success" }).returning();
    const result = { ...f.run.resultJson, workspaceRestoreFailure: "restore_unsafe_archive",
      workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [lease.id] } };
    await db.update(heartbeatRuns).set({ resultJson: result }).where(eq(heartbeatRuns.id, f.run.id));
    expect(await compareOwnership(f)).toMatchObject({ runId: f.run.id, cause: "execution_owner_active" });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id)))[0].resultJson).toEqual(result);
  });

  async function compareRepair(f: Awaited<ReturnType<typeof fixture>>) {
    const baseline = captureReads(true), projected = captureReads();
    const input = { companyId: f.companyId, issueId: f.issueId, runId: f.run.id };
    expect(await recoverCommittedNativeChatResponse(projected.recorded, { ...input, onlyWhenDue: true }))
      .toBe(await recoverCommittedNativeChatResponse(baseline.recorded, { ...input, onlyWhenDue: true }));
    expect(projected.rows.flat()).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(projected.rows))).toBeLessThan(4096);
    expect(Buffer.byteLength(JSON.stringify(baseline.rows))).toBeGreaterThan(128 * 1024);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id)))[0]).toEqual(f.run);
    return projected.rows.flat()[0] as { contextSnapshot: Record<string, unknown> | null; resultJson: unknown };
  }

  it("preserves selected answers without downloading prompts, profiles, or excerpts", async () => {
    const f = await repairFixture({ resultJson: {
      presentationDecision: { commentId: randomUUID() }, unknownFutureReceipt: { preserved: true } } });
    const row = await compareRepair(f);
    expect(row.resultJson).toEqual(f.run.resultJson);
    expect(await repairCommittedNativeChatResponse(db, { companyId: randomUUID(), issueId: f.issueId, runId: f.run.id })).toBe(false);
    const [other] = await db.insert(issues).values({ companyId: f.companyId, title: "Other task" }).returning();
    expect(await repairCommittedNativeChatResponse(db, { companyId: f.companyId, issueId: other.id, runId: f.run.id })).toBe(false);
  });

  async function unpublishedAcceptedReply(id?: string, identity?: { companyId: string; agentId: string }) {
    const payload = randomBytes(128 * 1024).toString("base64");
    const f = await fixture({ id, runtimeMode: "native", status: "running", finishedAt: null,
      contextSnapshot: { source: "internal", prompt: payload, paperclipWake: { prompt: payload } } }, identity);
    const [contract] = await db.insert(completionContracts).values({ companyId: f.companyId, issueId: f.issueId,
      revision: 1, schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "standard",
      completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "test", objective: "Finish the fixture task", criteria: [] },
      canonicalSha256: "read-fixture-contract", createdByActorType: "system", createdByActorId: "test" }).returning();
    const sessionId = randomUUID(), runnerId = randomUUID();
    await db.update(heartbeatRuns).set({ nativeSessionId: sessionId, runnerInstanceId: runnerId,
      completionContractId: contract.id, completionContractSha256: contract.canonicalSha256 }).where(eq(heartbeatRuns.id, f.run.id));
    await db.update(issues).set({ status: "in_progress", executionRunId: f.run.id }).where(eq(issues.id, f.issueId));
    const port = new NativeRunCoordinatorStore(db, { companyId: f.companyId, issueId: f.issueId,
      runId: f.run.id, agentId: f.agentId, normalizedSessionId: sessionId, completionContractId: contract.id,
      completionContractSha256: contract.canonicalSha256, runnerSourceInstanceId: runnerId,
      completionContractRevision: "test", completionContractCriterionIds: [] });
    const reply = "The accepted provider reply is preserved exactly.";
    await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, runId: f.run.id, agentId: f.agentId,
      seq: 1_000_000, eventType: "item.completed", payload: { prpEvent: { turnId: "reply-turn", sourceEventId: "fixture-final-answer",
        payload: { kind: "agentMessage", channel: "final", text: reply } } } });
    await port.completeRun({ result: { schema: "paperclip.run_result.v1", reportedWorkDisposition: "done",
      summary: "The accepted summary differs from its final answer.", completionClaim: { contractRevision: "test",
        objectiveSatisfied: true, criteria: [], remainingWork: [] }, evidence: [], verification: [], attentionRequests: [], artifacts: [] },
      terminal: { schema: "paperclip.prp.terminal.v1", runTerminalState: "succeeded", turnTerminalState: "completed", reportedWorkDisposition: "done" },
      turnId: "reply-turn" });
    await finalizeNativeRun({ db, runId: f.run.id, workspaceFinalizeStatus: "succeeded", projectRunStatus: false });
    expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id)))[0]).toMatchObject({ phase: "committed" });
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date("2020-01-01T00:00:00Z") }).where(eq(heartbeatRuns.id, f.run.id));
    expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, f.run.id))).toEqual([]);
    const [before] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
    expect(before.resultJson?.presentationDecision).toBeUndefined();
    return { ...f, before, reply };
  }

  it("uses a complete accepted outcome for the terminal pair and requires agreement on disposition", async () => {
    const f = await unpublishedAcceptedReply();
    const scope = { companyId: f.companyId, issueId: f.issueId, runId: f.run.id };
    const work = nativeResponsePresentationWork(db);
    const [saved] = await db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, f.run.id));
    const terminal = { ...saved.resultJson.terminal as object, runTerminalState: "failed", turnTerminalState: "failed" };
    const outcome = { schema: "paperclip.native-accepted-outcome.v1", cause: "transient_provider_refusal_after_finish",
      runTerminalState: "succeeded", turnTerminalState: "completed" };
    const update = (acceptedOutcome: unknown, disposition: string) => db.update(nativeRunResults)
      .set({ resultJson: { ...saved.resultJson, terminal: { ...terminal, reportedWorkDisposition: disposition }, acceptedOutcome } })
      .where(eq(nativeRunResults.id, saved.id));
    try {
      for (const invalid of [null, { ...outcome, cause: "other" }, { ...outcome, turnTerminalState: "failed" }]) {
        await update(invalid, "done");
        expect(await work.load(scope)).toEqual([]);
      }
      await update(outcome, "yielded");
      expect(await work.load(scope)).toEqual([]);
      await update(outcome, "done");
      expect(await work.load(scope)).toMatchObject([{ id: f.run.id }]);
    } finally {
      await db.update(nativeRunResults).set({ resultJson: saved.resultJson }).where(eq(nativeRunResults.id, saved.id));
      await recoverCommittedNativeChatResponse(db, scope);
    }
  });

  it("saves an independent task reply while an earlier task waits for its database lock", async () => {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
    const first = await unpublishedAcceptedReply(`00000000-0000-4000-8000-${suffix}`);
    const second = await unpublishedAcceptedReply(`00000000-0000-4001-8000-${suffix}`, first);
    let release!: () => void;
    let locked!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const acquired = new Promise<void>(resolve => { locked = resolve; });
    const blocker = db.transaction(async tx => {
      await tx.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, first.run.id)).for("update");
      locked(); await hold;
    });
    await Promise.race([acquired, blocker]);
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError });
    const worker = nativeResponsePresentationWork(db).register(coordinator, () => true);
    try {
      await vi.waitFor(async () => {
        const rows = await db.select().from(issueComments).where(eq(issueComments.createdByRunId, second.run.id));
        expect(rows).toHaveLength(1);
        expect(rows[0].body).toBe(second.reply);
      }, { timeout: 5000 });
      expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, first.run.id))).toHaveLength(0);
    } finally {
      release(); await blocker; await worker.ready; worker.stop(); await coordinator.stop();
    }
    for (const f of [first, second]) {
      const rows = await db.select().from(issueComments).where(eq(issueComments.createdByRunId, f.run.id));
      expect(rows).toHaveLength(1);
      expect(rows[0].body).toBe(f.reply);
    }
    expect(onError).not.toHaveBeenCalled();
  });

  async function repairFixture(patch: Partial<typeof heartbeatRuns.$inferInsert>) {


    const f = await unpublishedAcceptedReply();
    const [run] = await db.update(heartbeatRuns).set(patch).where(eq(heartbeatRuns.id, f.run.id)).returning();


    await db.update(nativeRunFinalizations).set({ nextAttemptAt: new Date(Date.now() + 60_000) })
      .where(eq(nativeRunFinalizations.runId, run.id));
    return { ...f, run };
  }

  it("publishes the same accepted reply and decision from equivalent full-row and projected starting states", async () => {
    const outcomes: unknown[] = [];
    for (const fullRows of [true, false]) {
      const f = await unpublishedAcceptedReply(), captured = captureReads(fullRows);
      const input = { companyId: f.companyId, issueId: f.issueId, runId: f.run.id };
      expect(await repairCommittedNativeChatResponse(captured.recorded, input)).toBe(true);
      const comments = await db.select().from(issueComments).where(eq(issueComments.createdByRunId, f.run.id));
      expect(comments).toHaveLength(1); expect(comments[0].body).toBe(f.reply);
      const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
      const decision = after.resultJson!.presentationDecision as Record<string, unknown>;
      expect(decision.commentId).toBe(comments[0].id);
      const { commentId: _, ...stableDecision } = decision;
      outcomes.push({ body: comments[0].body, decision: stableDecision });
      expect(after.resultJson).toMatchObject(f.before.resultJson!);
      expect(after.contextSnapshot).toEqual(f.before.contextSnapshot);
      expect(after.runnerProfileJson).toEqual(f.before.runnerProfileJson);
      expect(after.stdoutExcerpt).toBe(f.before.stdoutExcerpt);
      expect(after.stderrExcerpt).toBe(f.before.stderrExcerpt);
      expect(await db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, f.run.id))).toHaveLength(1);
      expect(await repairCommittedNativeChatResponse(db, input)).toBe(false);
      expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, f.run.id))).toHaveLength(1);
      expect(captured.rows.flat()).toHaveLength(1);
      if (fullRows) expect(Buffer.byteLength(JSON.stringify(captured.rows))).toBeGreaterThan(128 * 1024);
      else expect(Buffer.byteLength(JSON.stringify(captured.rows))).toBeLessThan(4096);
    }
    expect(outcomes[1]).toEqual(outcomes[0]);
  });

  it.each(["direct", "worker", "discovery and worker"])("traces %s reply recovery independently and leaves reply content out of spans", async lane => {
    const f = await unpublishedAcceptedReply();
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    trace.setGlobalTracerProvider(provider);
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    try {
      if (lane !== "direct") {
        const worker = nativeResponsePresentationWork(db);
        if (lane === "discovery and worker") {
          expect(await worker.load({ companyId: f.companyId, issueId: f.issueId, runId: f.run.id }))
            .toEqual([expect.objectContaining({ id: f.run.id })]);
        }
        expect(await worker.check({ id: f.run.id, companyId: f.companyId,
          issueId: f.issueId, agentId: f.agentId, dueAt: 0 })).toBeNull();
      } else {
        expect(await repairCommittedNativeChatResponse(db, { companyId: f.companyId, issueId: f.issueId, runId: f.run.id })).toBe(true);
      }
      const spans = exporter.getFinishedSpans();
      const roots = spans.filter(span => span.name === "task.response_presentation");
      expect(roots).toHaveLength(lane === "discovery and worker" ? 2 : 1);
      for (const root of roots) {
        expect(root.parentSpanContext).toBeUndefined();
        expect(root.attributes).toEqual({ "paperclip.task.run.run_id": createHash("sha256").update(f.run.id).digest("hex").slice(0, 12) });
      }
      const root = roots.at(-1)!;
      for (const name of ["response.transaction", "response.transaction.entry"]) {
        const child = spans.find(span => span.name === name)!;
        expect(child).toBeDefined();
        expect(child.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
      }
      if (lane !== "direct") expect(spans.filter(span => span.name === "response.resolve"))
        .toHaveLength(lane === "discovery and worker" ? 2 : 1);
      expect(JSON.stringify(spans.map(span => span.attributes))).not.toContain(f.reply);
      const comments = await db.select().from(issueComments).where(eq(issueComments.createdByRunId, f.run.id));
      expect(comments).toHaveLength(1);
      expect(comments[0].body).toBe(f.reply);
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
      expect(await repairCommittedNativeChatResponse(db, { companyId: f.companyId, issueId: f.issueId, runId: f.run.id })).toBe(false);
      expect(exporter.getFinishedSpans()).toHaveLength(spans.length);
    } finally {
      vi.unstubAllEnvs();
      await provider.shutdown();
      trace.disable();
    }
  });

  it.each([null, [], "scalar", 42, { source: 42, skipIssueComment: "true", paperclipWake: [] },
    { source: "issue.comment.created", externalChatContinuation: true },
    { source: "chat:fixture", skipIssueComment: true, paperclipWake: { externalInteractionContinuation: "true" } },
    { source: "internal", paperclipWake: { externalInteractionContinuation: true } },
  ].map(context => ({ context })))("preserves typed publication flags for $context", async ({ context }) => {
    const f = await repairFixture({ contextSnapshot: context as Record<string, unknown> | null });
    const row = await compareRepair(f);
    expect(isExternalChatPresentationContext(row.contextSnapshot)).toBe(isExternalChatPresentationContext(context));
    const original = context && typeof context === "object" && !Array.isArray(context) ? context : {};
    expect(row.contextSnapshot?.skipIssueComment === true).toBe((original as Record<string, unknown>).skipIssueComment === true);
  });

  it.each([null, ["stdout", { receipt: true }], "scalar", 42].map(result => ({ result })))("preserves non-object result evidence $result", async ({ result }) => {
    const f = await repairFixture({ resultJson: result as Record<string, unknown> | null });
    expect((await compareRepair(f)).resultJson).toEqual(result);
  });
});
