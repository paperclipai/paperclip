import { createHash, randomBytes } from "node:crypto";
import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { createDb, dotMailboxItems, heartbeatRuns, issues, mcpEventDeliveries, nativeRunFinalizations } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDotRunnerMcpTools } from "../services/dot-runner-broker.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import type { EventFetch } from "../services/public-mcp/event-webhooks.js";
import { createPublicMcpEvents } from "../services/public-mcp/events.js";
import { markRemoteConnectionFailure } from "../services/remote-connection-failure.js";
import { runParent } from "../task-run-trace.js";
import { fixture, offeredWork, setDotRunnerDb } from "./helpers/dot-runner-harness.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12);
let local: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
let provider: TracerProvider | undefined;

beforeAll(async () => {
  local = await startEmbeddedPostgresTestDatabase("dot-callback-tracing-");
  db = createDb(local.connectionString);
  setDotRunnerDb(db);
  await instanceSettingsService(db).updateExperimental({ enablePublicMcp: true, enableOpenAiDot: true });
}, 120_000);

beforeEach(() => vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64")));

afterEach(async () => {
  trace.disable();
  await provider?.shutdown();
  provider = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await db?.$client.end({ timeout: 1 });
  await local?.cleanup();
});

function tracing(enabled = true) {
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", enabled ? "http://collector.test" : "");
  const exporter = new InMemorySpanExporter();
  provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  expect(trace.setGlobalTracerProvider(provider)).toBe(true);
  return exporter;
}

async function readyOffer(f: Awaited<ReturnType<typeof fixture>>) {
  const { run, assignment } = await offeredWork(f);
  const [issue] = await db.insert(issues).values({
    companyId: f.company.id, title: "Private task text", status: "in_progress",
    assigneeAgentId: f.agent.id, responsibleUserId: f.userId, executionRunId: run.id,
  }).returning();
  await db.update(heartbeatRuns).set({
    status: "running", runtimeMode: "native", nativeIssueId: issue!.id, nativeSessionId: assignment.normalizedSessionId,
  }).where(eq(heartbeatRuns.id, run.id));
  await db.insert(nativeRunFinalizations).values({
    runId: run.id, companyId: f.company.id, issueId: issue!.id, phase: "running",
    controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: assignment.acceptBy,
  });
  return { run, assignment };
}

function worker(f: Awaited<ReturnType<typeof fixture>>, fetch: EventFetch, now = Date.now) {
  const events = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
    enableDotRunner: true, fetch, now,
  });
  onTestFinished(() => events.stop());
  return { events, tick: () => events.tick({ after: null, ids: [`binding:${f.snapshot.bindingId}`] }) };
}

it("correlates a first callback, durable retry, reminder and the inbox that returns the authorized offer", async () => {
  const f = await fixture({}, db);
  const { run, assignment } = await readyOffer(f);
  const exporter = tracing();
  let now = Date.now();
  const fetch = vi.fn<EventFetch>()
    .mockResolvedValueOnce(new Response("Private upstream details", { status: 503 }))
    .mockImplementation(async () => new Response(null, { status: 204 }));
  const first = worker(f, fetch, () => now);
  await first.tick();
  const [delivery] = await db.select({ id: mcpEventDeliveries.id, nextAttemptAt: mcpEventDeliveries.nextAttemptAt })
    .from(mcpEventDeliveries).innerJoin(dotMailboxItems, eq(mcpEventDeliveries.mailboxItemId, dotMailboxItems.id))
    .where(and(eq(dotMailboxItems.assignmentId, assignment.id), eq(dotMailboxItems.kind, "assignment")));
  const tools = createDotRunnerMcpTools(db);
  const inbox = await tools.callTool(f.principal, "paperclip_dot_inbox", { after: 0 });
  expect(inbox).toMatchObject({ result: { pendingOffer: { assignmentId: assignment.id } } });
  await first.events.stop();
  now = delivery!.nextAttemptAt.getTime();
  const resumed = worker(f, fetch, () => now);
  await resumed.events.tick(null);
  now += 44_999;
  await resumed.tick();
  expect(fetch).toHaveBeenCalledTimes(2);
  now += 1;
  await resumed.tick();
  await resumed.tick();
  expect(fetch).toHaveBeenCalledTimes(3);

  const spans = exporter.getFinishedSpans();
  const expected = { "paperclip.task.run.run_id": hash(run.id), "paperclip.mcp.agent_hash": hash(f.agent.id) };
  const callbacks = spans.filter(span => span.name === "mcp.dot.callback");
  expect(callbacks).toHaveLength(3);
  expect(callbacks.map(span => span.attributes)).toEqual([
    { ...expected, "paperclip.mcp.delivery_hash": hash(delivery!.id), "paperclip.mcp.delivery_kind": "assignment",
      "paperclip.mcp.delivery_attempt": 1, "paperclip.mcp.outcome": "http_error", "http.response.status_code": 503 },
    { ...expected, "paperclip.mcp.delivery_hash": hash(delivery!.id), "paperclip.mcp.delivery_kind": "assignment",
      "paperclip.mcp.delivery_attempt": 2, "paperclip.mcp.outcome": "acknowledged", "http.response.status_code": 204 },
    { ...expected, "paperclip.mcp.delivery_hash": expect.stringMatching(/^[a-f0-9]{12}$/),
      "paperclip.mcp.delivery_kind": "pickup_reminder", "paperclip.mcp.delivery_attempt": 1,
      "paperclip.mcp.outcome": "acknowledged", "http.response.status_code": 204 },
  ]);
  expect(callbacks[2]!.attributes["paperclip.mcp.delivery_hash"]).not.toBe(hash(delivery!.id));
  expect(callbacks[0]!.status).toEqual({ code: 2 });
  for (const span of callbacks) {
    expect(span.parentSpanContext).toEqual(trace.getSpanContext(runParent(run.id)));
    expect(span.events).toEqual([]);
    expect(span.duration[0] * 1e9 + span.duration[1]).toBeGreaterThan(0);
  }
  expect(spans.find(span => span.attributes["paperclip.mcp.tool"] === "paperclip_dot_inbox")?.attributes).toMatchObject(expected);
});

const privateFailure = "Private callback failure https://secret.example/value";
const deadline = () => new DOMException(privateFailure, "TimeoutError");

it.each([
  { name: "direct deadline", outcome: "timeout", failure: deadline },
  { name: "transport deadline", outcome: "timeout",
    failure: () => markRemoteConnectionFailure(new Error(privateFailure), "connection_timeout") },
  { name: "Node HTTP abort caused by a deadline", outcome: "timeout",
    failure: () => Object.assign(new Error(privateFailure, { cause: deadline() }), { name: "AbortError" }) },
  { name: "ordinary abort", outcome: "network_error",
    failure: () => new DOMException(privateFailure, "AbortError") },
  { name: "other transport failure", outcome: "network_error", failure: () => new Error(privateFailure) },
])("records a bounded outcome for $name without error details or an HTTP response", async ({ outcome, failure: makeFailure }) => {
  const f = await fixture({}, db);
  const { run } = await readyOffer(f);
  const exporter = tracing();
  const failure = makeFailure();
  const fetch = vi.fn<EventFetch>().mockRejectedValue(failure);
  const events = worker(f, fetch);
  await events.tick();
  expect(fetch).toHaveBeenCalledOnce();
  expect(exporter.getFinishedSpans()).toMatchObject([{
    name: "mcp.dot.callback", status: { code: 2 }, events: [],
    attributes: {
      "paperclip.task.run.run_id": hash(run.id), "paperclip.mcp.agent_hash": hash(f.agent.id),
      "paperclip.mcp.delivery_attempt": 1, "paperclip.mcp.outcome": outcome,
    },
  }]);
  const [span] = exporter.getFinishedSpans();
  expect(span!.attributes).not.toHaveProperty("http.response.status_code");
  expect(JSON.stringify([span!.attributes, span!.status, span!.events])).not.toContain(failure.message);
});

it("keeps a nonassignment callback and inbox without a pending offer out of run tracing", async () => {
  const f = await fixture({}, db);
  const exporter = tracing();
  const fetch = vi.fn<EventFetch>().mockImplementation(async () => new Response(null, { status: 204 }));
  const events = worker(f, fetch);
  await f.broker.challenge(f.company.id, f.agent.id);
  await events.tick();
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(String(fetch.mock.calls[0]![1].body)).data.kind).toBe("readiness_challenge");
  const tools = createDotRunnerMcpTools(db);
  await tools.callTool(f.principal, "paperclip_dot_inbox", { after: 0 });
  expect(exporter.getFinishedSpans().filter(span => span.name === "mcp.dot.callback")).toEqual([]);
  const inbox = exporter.getFinishedSpans().find(span => span.attributes["paperclip.mcp.tool"] === "paperclip_dot_inbox");
  expect(inbox).toBeDefined();
  expect(inbox!.attributes).not.toHaveProperty("paperclip.task.run.run_id");
});

it("sends an assignment when the endpoint is disabled without recording a callback span", async () => {
  const f = await fixture({}, db);
  await readyOffer(f);
  const exporter = tracing(false);
  const fetch = vi.fn<EventFetch>().mockResolvedValue(new Response(null, { status: 204 }));
  await worker(f, fetch).tick();
  expect(fetch).toHaveBeenCalledOnce();
  expect(exporter.getFinishedSpans()).toEqual([]);
});


it("keeps the original callback when span creation throws", async () => {
  const f = await fixture({}, db);
  await readyOffer(f);
  tracing();
  const original = trace.getTracer.bind(trace);
  vi.spyOn(trace, "getTracer").mockImplementation((name, ...options) => {
    if (name === "paperclip.agent-mcp") throw new Error("Synthetic tracer failure");
    return original(name, ...options);
  });
  const fetch = vi.fn<EventFetch>().mockResolvedValue(new Response(null, { status: 204 }));
  await worker(f, fetch).tick();
  expect(fetch).toHaveBeenCalledOnce();
});
