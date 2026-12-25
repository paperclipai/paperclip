import { randomUUID } from "node:crypto";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { eq } from "drizzle-orm";
import { agentWakeupRequests, agents, authUsers, companyMemberships, createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";
import { readRunInputClass } from "../services/heartbeat/run-history.js";
import { heartbeatService } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { closeIdleWarmNativeSessionsForRestart } from "../services/native-runtime/native-session-executor.js";
import { completingBackend } from "./helpers/completing-native-backend.js";
import { nativeRestartFixture, waitForCondition } from "./helpers/native-restart-fixture.js";
import { getRecoveryPostgresSupport } from "./helpers/recovery-postgres-fixture.js";

const support = await getRecoveryPostgresSupport({});

describe.skipIf(!support.supported)("heartbeat preparation gap spans", () => {
  const fixture = nativeRestartFixture({});

  it("emits spans for the work between the named preparation phases", async () => {
    const { companyId, agentId, temporary } = fixture.current;
    const db = createDb(temporary.connectionString, { maxConnections: 4 });
    const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    const manager = new AsyncLocalStorageContextManager().enable();
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    expect(context.setGlobalContextManager(manager)).toBe(true);
    expect(trace.setGlobalTracerProvider(provider)).toBe(true);
    const heartbeat = heartbeatService(db, { nativeSessionBackendFactory: completingBackend(db) });
    try {
      const userId = randomUUID();
      await db.insert(authUsers).values({ id: userId, name: "Task owner", email: `${userId}@example.invalid`,
        createdAt: new Date(), updatedAt: new Date() });
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole: "owner" });
      await db.update(agents).set({ status: "idle", adapterConfig: { provider: "codex", lifecycleMode: "warm", idleTimeoutMs: 60_000 } })
        .where(eq(agents.id, agentId));
      await instanceSettingsService(db).updateExperimental({ enableAgentChat: true, enableNativeRunner: true });
      const [issue] = await db.insert(issues).values({ companyId, title: "Trace the preparation gaps", status: "in_progress",
        assigneeAgentId: agentId, responsibleUserId: userId, conversationAgentId: agentId, conversationUserId: userId,
        conversationState: "active" }).returning();
      const [message] = await db.insert(issueComments).values({ companyId, issueId: issue!.id,
        authorType: "user", authorUserId: userId, body: "Start." }).returning();
      const run = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", reason: "issue_commented",
        requestedByActorType: "user", requestedByActorId: userId, manualUserWake: true,
        payload: { issueId: issue!.id, commentId: message!.id },
        contextSnapshot: { issueId: issue!.id, taskKey: issue!.id, wakeCommentId: message!.id } });
      expect(run).not.toBeNull();
      await waitForCondition("the run to settle", () => heartbeat.getTaskDrainStatus().quiescent);
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id)))[0])
        .toMatchObject({ status: "succeeded" });

      await provider.forceFlush();
      const attempts = exporter.getFinishedSpans().filter(span => span.name === "task.execution_attempt");
      expect(attempts).toHaveLength(1);
      expect(attempts[0]!.attributes["paperclip.task.run.input_class"]).toBe("first");
      const attemptTrace = attempts[0]!.spanContext().traceId;
      const spans = exporter.getFinishedSpans().filter(span => span.spanContext().traceId === attemptTrace);
      const names = new Set(spans.map(span => span.name));
      const preparation = [
        "heartbeat.prepare.chat_retry_admission",
        "heartbeat.prepare.workspace_selection",
        "heartbeat.prepare.dependency_readiness",
        "heartbeat.prepare.instance_settings",
        "heartbeat.prepare.workspace_context",
        "heartbeat.prepare.plan_wake_routing",
        "heartbeat.prepare.routine_environment",
        "heartbeat.prepare.responsible_user",
        "heartbeat.prepare.execution_start",
      ];
      const controller = [
        "native.controller.attachment_staging",
        "native.controller.warm_restore",
        "native.controller.span_persistence",
        "native.controller.state_migration",
      ];
      for (const name of [...preparation, ...controller]) expect(names, name).toContain(name);
      for (const span of spans.filter(span => preparation.includes(span.name))) {
        expect(span.parentSpanContext?.spanId, span.name).toBe(attempts[0]!.spanContext().spanId);
      }

      const scope = { companyId, agentId, issueId: issue!.id, responsibleUserId: userId };
      const [wake] = await db.insert(agentWakeupRequests).values({
        companyId, agentId, source: "on_demand", requestedByActorType: "user",
      }).returning();
      const [later] = await db.insert(heartbeatRuns).values({
        ...scope, status: "succeeded", wakeupRequestId: wake!.id,
      }).returning();
      const [retry] = await db.insert(heartbeatRuns).values({
        ...scope, status: "succeeded", retryOfRunId: run!.id,
      }).returning();
      expect(await readRunInputClass(db, later!)).toBe("follow_up");
      expect(await readRunInputClass(db, retry!)).toBe("first");
      expect(await readRunInputClass(db, { ...retry!, issueId: randomUUID() })).toBe("unknown");
      expect(await readRunInputClass(db, { ...retry!, companyId: randomUUID() })).toBe("unknown");
      await db.insert(agentWakeupRequests).values({
        companyId, agentId, source: "on_demand", status: "coalesced", runId: run!.id,
      });
      expect(await readRunInputClass(db, retry!)).toBe("unknown");
      expect(await readRunInputClass(db, later!)).toBe("follow_up");
    } finally {
      await heartbeat.drainActiveRunExecutions();
      await closeIdleWarmNativeSessionsForRestart();
      await db.$client.end();
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint);
      trace.disable();
      context.disable();
      await provider.shutdown();
    }
  }, 60_000);
});
