import { removeRuntimeAssetTree } from "../services/native-runtime/runtime-asset-retention.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { companies, companySkills, companySkillVersions, companySkillRepositorySnapshots, createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { createRunPreparationTiming, withRunExecutionTiming } from "../services/execution-preparation-timing.js";
import { skillSnapshotHash } from "../services/skill-snapshot.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// This test owns its in-memory tracer; do not start the application exporter.
vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
const { companySkillService } = await import("../services/company-skills.js");
const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("runtime skill observability", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  const exporter = new InMemorySpanExporter();
  const lifecycle: string[] = [];
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter }), {
    onStart: span => { lifecycle.push(`start:${span.name}`); },
    onEnd: span => { lifecycle.push(`end:${span.name}`); },
    forceFlush: async () => {}, shutdown: async () => {},
  }] });
  const manager = new AsyncLocalStorageContextManager();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("skill-observability-");
    db = createDb(database.connectionString);
    home = await fs.mkdtemp(path.join(os.tmpdir(), "skill-observability-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    expect(context.setGlobalContextManager(manager.enable())).toBe(true);
    expect(trace.setGlobalTracerProvider(provider)).toBe(true);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await provider.shutdown();
    trace.disable(); context.disable(); manager.disable();
    vi.unstubAllEnvs();
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    if (home) await removeRuntimeAssetTree(home);
  });

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }

  async function fixture() {
    const companyId = randomUUID();
    const skillId = randomUUID();
    const key = `company/${companyId}/traced`;
    const files = [{ path: "skills/traced/SKILL.md", kind: "skill" as const,
      content: "---\nname: traced\ndescription: Trace fixture\n---\nReport the model ID.\n" }];
    await db.insert(companies).values({ id: companyId, name: "Trace fixture", issuePrefix: `TR${companyId.slice(0, 6)}` });
    await db.insert(companySkills).values({ id: skillId, companyId, key, slug: "traced", name: "Traced",
      sourceType: "github", sourceLocator: "https://example.invalid/immutable-fixture", markdown: files[0]!.content });
    const [snapshot] = await db.insert(companySkillRepositorySnapshots).values({ companyId,
      contentHash: skillSnapshotHash(files), fileInventory: files }).returning();
    const [version] = await db.insert(companySkillVersions).values({ companyId, companySkillId: skillId,
      revisionNumber: 1, repositorySnapshotId: snapshot!.id, repositorySkillPath: files[0]!.path }).returning();
    await db.update(companySkills).set({ currentVersionId: version!.id }).where(eq(companySkills.id, skillId));
    const service = companySkillService(db);
    const options = { onlyKeys: new Set([key]), versionSelections: new Map([[key, version!.id]]) };
    return { companyId, service, options };
  }

  it.each([false, true])("parents real preparation work and finishes installation before the consumer settles (missing key=%s)", async missing => {
    const f = await fixture();
    if (missing) f.options.onlyKeys.add("fixture/missing-selection");
    exporter.reset();
    lifecycle.length = 0;
    const entered = deferred(), release = deferred();
    const runId = randomUUID();
    const preparation = withRunExecutionTiming(runId, () => createRunPreparationTiming(runId)("configuration_skills",
      () => f.service.withRuntimeSkillEntries(f.companyId, f.options, async entries => {
        entered.resolve(); await release.promise; return entries;
      })));
    try {
      await Promise.race([entered.promise, preparation]);
      expect(exporter.getFinishedSpans().some(span => span.name === "skills.cache.acquire")).toBe(false);
      expect(exporter.getFinishedSpans().some(span => span.name === "skills.version.materialize")).toBe(true);
      expect(exporter.getFinishedSpans().some(span => span.name === "skills.consume")).toBe(false);
    } finally { release.resolve(); await preparation; }
    expect(await preparation).toMatchObject([{ sourceStatus: "available" }]);
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    const span = (name: string) => { const found = spans.find(candidate => candidate.name === name); assert.ok(found, name); return found; };
    for (const [child, parent] of [
      ["heartbeat.prepare.configuration_skills", "task.execution_attempt"],
      ["skills.rows", "heartbeat.prepare.configuration_skills"],
      ["skills.version.materialize", "heartbeat.prepare.configuration_skills"],
      ["skills.repository.read", "skills.version.materialize"],
      ["skills.consume", "heartbeat.prepare.configuration_skills"],
    ]) expect(span(child!).parentSpanContext?.spanId, child).toBe(span(parent!).spanContext().spanId);
    expect(spans.some(value => value.name.startsWith("skills.inventory"))).toBe(false);
    expect(spans.some(value => value.name === "skills.version.read")).toBe(false);
    expect(lifecycle.indexOf("end:skills.rows")).toBeLessThan(lifecycle.indexOf("start:skills.version.materialize"));
    expect(lifecycle.indexOf("end:skills.version.materialize")).toBeLessThan(lifecycle.indexOf("start:skills.consume"));
    expect(new Set(spans.map(value => value.spanContext().traceId)).size).toBe(1);
    expect(spans.every(value => Object.keys(value.attributes).every(key => [
      ...(value.name === "task.execution_attempt" ? ["paperclip.task.run.input_class", "paperclip.task.run.attempt_class", "paperclip.task.run.worktree_state"] : []),
      "paperclip.task.run.run_id", "paperclip.execution.fileCount", "paperclip.execution.bytes",
    ].includes(key)))).toBe(true);
  }, 30_000);

  it("ends a failed consumer span and propagates its error", async () => {
    const f = await fixture();
    exporter.reset();
    const runId = randomUUID();
    const error = new Error("adapter failed");
    await expect(withRunExecutionTiming(runId, () => createRunPreparationTiming(runId)("configuration_skills",
      () => f.service.withRuntimeSkillEntries(f.companyId, f.options, () => { throw error; })))).rejects.toBe(error);
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    const consume = spans.find(span => span.name === "skills.consume");
    expect(consume?.status.code).toBe(SpanStatusCode.ERROR);
    expect(consume?.parentSpanContext?.spanId).toBe(spans.find(span => span.name === "heartbeat.prepare.configuration_skills")?.spanContext().spanId);
    expect(await f.service.listRuntimeSkillEntries(f.companyId, f.options)).toMatchObject([{ sourceStatus: "available" }]);
  }, 30_000);
});
