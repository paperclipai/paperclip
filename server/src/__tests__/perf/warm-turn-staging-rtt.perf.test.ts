import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import https, { createServer as createHttpsServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { trace, type Span, type SpanContext, type Tracer, type TracerProvider } from "@opentelemetry/api";
import { and, desc, eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  accountingDb,
  agents,
  authUsers,
  checkpointDb,
  companies,
  companyMemberships,
  connectionGrants,
  controllerLeaseDb,
  createDb,
  environments,
  fileStorageDb,
  healthDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  livenessDb,
  nativeRunFinalizations,
  plugins,
  projects,
  projectWorkspaces,
  runEventsDb,
  toolApplications,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfiles,
  type Db,
} from "@paperclipai/db";
import { environmentTaskOperationSchema, type PluginEnvironmentTaskOperation } from "@paperclipai/plugin-sdk";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  createRunnerProviderLaunch,
  defaultCapabilityRunnerdBinary,
  parseNativeRuntimeContext,
  QUALIFIED_ACPX_PROFILES,
  readRunnerdArtifactBinding,
  runnerLaunchRequirementsDigest,
  type DurableRecoveryIdentity,
  type RunnerProcessHandle,
  type RunnerProcessLaunchSpec,
} from "@paperclipai/paperclip-runner";
import { spawnRunner } from "../../vendor/paperclip-runner/testing.js";
import { errorHandler } from "../../middleware/index.js";
import { databaseOperationMiddleware } from "../../middleware/database-operation.js";
import { registerLocalRuntimeApiServer } from "../../runtime-api.js";
import { runnerPrpWebSocketInternals, setupRunnerPrpWebSocketServer } from "../../realtime/runner-prp-ws.js";
import { issueRoutes } from "../../routes/issues.js";
import { mcpGatewayProtocolRoutes } from "../../routes/tool-gateway.js";
import { aiConnectionService } from "../../services/ai-connections.js";
import { companySkillService } from "../../services/company-skills.js";
import { heartbeatService } from "../../services/heartbeat.js";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { subscribeCompanyLiveEvents } from "../../services/live-events.js";
import { registerAssignedMcpGateway } from "../../services/native-runtime/assigned-mcp-tools.js";
import { closeIdleWarmNativeSessionsForRestart } from "../../services/native-runtime/native-session-executor.js";
import type { PluginWorkerManager } from "../../services/plugin-worker-manager.js";
import { createToolGatewayService } from "../../services/tool-gateway.js";
import { createLocalDiskStorageProvider } from "../../storage/local-disk-provider.js";
import { createStorageService } from "../../storage/service.js";
import { meterDatabaseStatements } from "../helpers/database-statement-meter.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../helpers/embedded-postgres.js";

const { createPrivateHostControlFixture } = await import(
  new URL("../../../../packages/paperclip-runner/test/support/private-host-control.ts", import.meta.url).href
) as {
  createPrivateHostControlFixture(): {
    launch(spec: RunnerProcessLaunchSpec): RunnerProcessHandle;
    request(frame: Record<string, unknown>): Promise<{ id: string; status: string }>;
    close(): Promise<void>;
  };
};

const fakeAcpxSidecar = resolve(
  import.meta.dirname,
  "../../../../packages/paperclip-runner/runner/target/debug/fake-acpx-sidecar",
);
const fakeCodexAppServer = resolve(
  import.meta.dirname,
  "../../../../packages/paperclip-runner/runner/target/debug/fake-codex-app-server",
);
const runnerBinary = defaultCapabilityRunnerdBinary();
const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

export const WARM_TURN_PHASES = [
  "intake+queue",
  "prepare_before_environment",
  "env+post_env+controller",
  "runner.transport.attach",
  "provider_open_to_submit",
] as const;
export type WarmTurnPhaseName = (typeof WARM_TURN_PHASES)[number];

export interface RecordedPluginRpc {
  method: string;
  operationKind: string | null;
  startedAtMs: number;
  endedAtMs: number;
  startedNewWave: boolean;
}

export interface WarmTurnPhaseMetrics {
  phase: WarmTurnPhaseName;
  elapsedMs: number;
  dbQueries: number;
  dbSerialWaves: number;
  pluginRpcs: number;
  pluginRpcSerialWaves: number;
  rpcMethods: string[];
}

export interface WarmTurnSampleMetrics {
  turnNumber: number;
  runId: string;
  totalPreModelMs: number;
  totalDbQueries: number;
  totalDbSerialWaves: number;
  totalPluginRpcs: number;
  providerProcessSpawns: number;
  phases: Record<WarmTurnPhaseName, WarmTurnPhaseMetrics>;
}

interface StatementMeterTotals {
  statements: number;
  waits: number;
}

interface PhaseBoundarySnapshot {
  atMs: number;
  db: StatementMeterTotals;
  rpcIndex: number;
}

function installSpanBoundaryTracerProvider(callbacks: {
  onSpanStart: (name: string) => void;
  onSpanEnd: (name: string) => void;
}): () => void {
  const dummyContext: SpanContext = {
    traceId: "00000000000000000000000000000001",
    spanId: "0000000000000001",
    traceFlags: 0,
  };
  const createSpan = (name: string): Span => {
    let ended = false;
    const span: Span = {
      spanContext: () => dummyContext,
      setAttribute: () => span,
      setAttributes: () => span,
      addEvent: () => span,
      addLink: () => span,
      addLinks: () => span,
      setStatus: () => span,
      updateName: () => span,
      end: () => {
        if (ended) return;
        ended = true;
        callbacks.onSpanEnd(name);
      },
      isRecording: () => !ended,
      recordException: () => {},
    };
    return span;
  };
  const tracer: Tracer = {
    startSpan(name: string): Span {
      callbacks.onSpanStart(name);
      return createSpan(name);
    },
    startActiveSpan(name: string, ...rest: unknown[]): unknown {
      const fn = rest[rest.length - 1] as (span: Span) => unknown;
      const span = this.startSpan(name);
      return fn(span);
    },
  } as Tracer;
  const provider: TracerProvider = {
    getTracer: () => tracer,
  };
  trace.disable();
  trace.setGlobalTracerProvider(provider);
  return () => {
    trace.disable();
  };
}

const asyncScopeStore = new AsyncLocalStorage<string>();

type PendingQueryLike = PromiseLike<unknown> & {
  resolve?: (value: unknown) => void;
  reject?: (error: unknown) => void;
};

/**
 * Pure configurable network-RTT delay injector across primary and private
 * Postgres pools. Maintains zero statement or wait counters; all statement and
 * wait counting is performed exclusively by `meterDatabaseStatements`.
 */
function installStagingDbRttDelay(db: Db, getDbRttMs: () => number): void {
  const visited = new WeakSet<object>();
  const delayMs = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

  const instrumentClient = (value: unknown) => {
    if ((typeof value !== "object" || value === null) && typeof value !== "function") return;
    if (visited.has(value)) return;
    visited.add(value);
    const target = value as Record<string, unknown>;

    const origUnsafe = target.unsafe;
    if (typeof origUnsafe === "function") {
      target.unsafe = function (this: unknown, ...args: unknown[]) {
        const asyncScope = asyncScopeStore.getStore() ?? null;
        const rttMs = asyncScope === "bench_harness_probe" ? 0 : getDbRttMs();
        const pending = Reflect.apply(origUnsafe, this, args) as PendingQueryLike;

        if (rttMs > 0 && typeof pending?.resolve === "function" && typeof pending?.reject === "function") {
          const rawResolve = pending.resolve.bind(pending);
          const rawReject = pending.reject.bind(pending);
          pending.resolve = (result: unknown) => {
            setTimeout(() => rawResolve(result), rttMs);
          };
          pending.reject = (err: unknown) => {
            setTimeout(() => rawReject(err), rttMs);
          };
        }
        return pending;
      };
    }

    const origReserve = target.reserve;
    if (typeof origReserve === "function") {
      target.reserve = function (this: unknown, ...args: unknown[]) {
        return Promise.resolve(Reflect.apply(origReserve, this, args)).then((reserved) => {
          instrumentClient(reserved);
          return reserved;
        });
      };
    }

    for (const method of ["begin", "savepoint"] as const) {
      const origTxMethod = target[method];
      if (typeof origTxMethod !== "function") continue;
      target[method] = function (this: unknown, ...args: unknown[]) {
        const wrappedArgs = args.map((arg) =>
          typeof arg !== "function"
            ? arg
            : function (this: unknown, ...innerArgs: unknown[]) {
                instrumentClient(innerArgs[0]);
                return Reflect.apply(arg, this, innerArgs);
              },
        );
        const asyncScope = asyncScopeStore.getStore() ?? null;
        const rawPromise = Promise.resolve(Reflect.apply(origTxMethod, this, wrappedArgs));
        if (asyncScope === "bench_harness_probe") return rawPromise;
        const rttMs = getDbRttMs();
        if (rttMs <= 0) return rawPromise;
        return rawPromise.then(async (txResult) => {
          await delayMs(rttMs);
          return txResult;
        });
      };
    }
  };

  for (const pool of [
    db,
    runEventsDb(db),
    accountingDb(db),
    checkpointDb(db),
    livenessDb(db),
    controllerLeaseDb(db),
    fileStorageDb(db),
    healthDb(db),
  ]) {
    instrumentClient(pool.$client);
  }
}

/**
 * Installs the shared `meterDatabaseStatements` meter across `db` and every
 * private sub-pool so statement and wait counts follow the repository-wide
 * metering rules.
 */
function createSharedMultiPoolStatementMeter(db: Db, databaseUrl: string) {
  const pools = [
    db,
    runEventsDb(db),
    accountingDb(db),
    checkpointDb(db),
    livenessDb(db),
    controllerLeaseDb(db),
    fileStorageDb(db),
    healthDb(db),
  ];
  const meters = pools.map((pool) => meterDatabaseStatements(pool, databaseUrl));
  return {
    read(): StatementMeterTotals {
      let statements = 0;
      let waits = 0;
      for (const meter of meters) {
        const reading = meter.read();
        statements += reading.statements;
        waits += reading.waits;
      }
      return { statements, waits };
    },
    uninstall() {
      for (let i = meters.length - 1; i >= 0; i -= 1) {
        meters[i]!.uninstall();
      }
    },
  };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const binariesAvailable =
  process.platform !== "win32" &&
  existsSync(runnerBinary) &&
  existsSync(fakeAcpxSidecar) &&
  existsSync(fakeCodexAppServer);

const describeBench = embeddedSupport.supported && binariesAvailable ? describe : describe.skip;

describeBench("staging-RTT warm-turn E2E benchmark (POST comment -> heartbeat -> unikraft-tasks plugin -> paperclip-runner -> turn.submit)", () => {
  let pgDatabase: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let rootDir = "";
  let oldCAs: string[] = [];
  let oldHttpsAgent = https.globalAgent;

  beforeAll(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "paperclip-warm-bench-and-ux-"));
    vi.stubEnv("PAPERCLIP_HOME", join(rootDir, "home"));
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", `warm-bench-${randomUUID().slice(0, 8)}`);
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
    vi.stubEnv("PAPERCLIP_IN_WORKTREE", "false");
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:9");

    const tlsKeyPath = join(rootDir, "tls.key");
    const tlsCertPath = join(rootDir, "tls.crt");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        tlsKeyPath,
        "-out",
        tlsCertPath,
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
      ],
      { stdio: "ignore" },
    );
    const certPem = await readFile(tlsCertPath, "utf8");
    oldCAs = getCACertificates("default");
    oldHttpsAgent = https.globalAgent;
    const certs = [...oldCAs, certPem];
    setDefaultCACertificates(certs);
    https.globalAgent = new https.Agent({ ca: certs });

    pgDatabase = await startEmbeddedPostgresTestDatabase("paperclip-warm-turn-staging-rtt-");
    db = createDb(pgDatabase.connectionString);
  }, 90_000);

  afterAll(async () => {
    runnerPrpWebSocketInternals.resetForTests();
    https.globalAgent.destroy();
    https.globalAgent = oldHttpsAgent;
    setDefaultCACertificates(oldCAs);
    await closeIdleWarmNativeSessionsForRestart().catch(() => undefined);
    await db?.$client.end({ timeout: 2 }).catch(() => undefined);
    await pgDatabase?.cleanup();
    vi.unstubAllEnvs();
    if (rootDir) await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
  }, 60_000);

  it(
    "measures 5-phase DB queries, plugin/runner RPCs, and wall-clock ms across n=3 warm follow-up turns under staging RTT",
    async () => {
      const targetDbRttMs = Number(process.env.PAPERCLIP_WARM_TURN_DB_RTT_MS ?? 50);
      const targetPluginRpcRttMs = Number(process.env.PAPERCLIP_WARM_TURN_PLUGIN_RPC_RTT_MS ?? 80);
      const targetAcpxSpawnOverheadMs = Number(process.env.PAPERCLIP_WARM_TURN_ACPX_SPAWN_MS ?? 0);
      const harnessMode = (process.env.PAPERCLIP_WARM_BENCH_HARNESS ?? "antigravity") as "antigravity" | "codex";
      const budgetMsEnv = process.env.PAPERCLIP_WARM_TURN_BUDGET_MS
        ? Number(process.env.PAPERCLIP_WARM_TURN_BUDGET_MS)
        : null;

      let activeDbRttMs = 0;
      let activePluginRpcRttMs = 0;
      installStagingDbRttDelay(db, () => activeDbRttMs);
      const dbStatementMeter = createSharedMultiPoolStatementMeter(db, pgDatabase.connectionString);

      await instanceSettingsService(db).updateExperimental({
        enableNativeRunner: true,
        enableEnvironments: true,
        enableWorktreeRunExecution: true,
      });

      const companyId = randomUUID();
      const userId = `bench-user-${randomUUID().slice(0, 8)}`;
      const projectId = randomUUID();
      const projectWorkspaceId = randomUUID();
      const pluginId = randomUUID();
      const pluginKey = `paperclip-cloud.plugin-agent-computer.${pluginId.slice(0, 8)}`;
      const environmentId = randomUUID();
      const agentId = randomUUID();
      const issueId = randomUUID();
      const issuePrefix = `WB${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`;

      const workspaceDir = join(rootDir, "workspace");
      const taskRootDir = join(rootDir, "task-host");
      const runnerStateDir = join(taskRootDir, "runner-state");
      const codexHomeDir = join(taskRootDir, "codex-home");
      const callsJournalPath = join(taskRootDir, "provider-calls.jsonl");
      const quietFilePath = join(taskRootDir, "background-tasks-mode.txt");
      const sidecarWrapperPath = join(taskRootDir, "sidecar-wrapper.sh");
      const sidecarEntryPath = join(taskRootDir, "sidecar-entry.js");
      await mkdir(workspaceDir, { recursive: true });
      await mkdir(runnerStateDir, { recursive: true });
      await mkdir(codexHomeDir, { recursive: true });
      await writeFile(join(workspaceDir, "README.md"), "# Warm Turn Benchmark\n");
      await writeFile(callsJournalPath, "");
      await writeFile(quietFilePath, "quiet\n");
      await writeFile(sidecarEntryPath, "// synthetic qualified sidecar entry\n");

      const acpxProfile = QUALIFIED_ACPX_PROFILES.antigravity;
      const shellQuote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
      const sleepLine =
        targetAcpxSpawnOverheadMs > 0
          ? `${shellQuote(process.execPath)} -e "setTimeout(()=>{},${targetAcpxSpawnOverheadMs})"\n`
          : "";
      await writeFile(
        sidecarWrapperPath,
        `#!/bin/sh\n${sleepLine}exec ${shellQuote(fakeAcpxSidecar)} --mode source-reconcile --profile-digest ${shellQuote(acpxProfile.commandDigest)} --journal ${shellQuote(callsJournalPath)} --source-fault ${shellQuote(join(taskRootDir, "fault"))} --background-tasks ${shellQuote(quietFilePath)}\n`,
        { mode: 0o700 },
      );

      const now = new Date();
      await db.insert(authUsers).values({
        id: userId,
        name: "Warm Bench Operator",
        email: `${userId}@paperclip.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(companies).values({
        id: companyId,
        name: "Warm Staging RTT Benchmark Co",
        issuePrefix,
        defaultResponsibleUserId: userId,
      });
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: userId,
        status: "active",
        membershipRole: "owner",
      });

      const aiProvider = harnessMode === "codex" ? "openai" : "google";
      const aiAccount = await aiConnectionService(db).save(
        companyId,
        userId,
        {
          provider: aiProvider,
          method: "api_key",
          ownership: "personal",
          name: "Bench AI Account",
          apiKey: "fixture-warm-bench-api-key",
          agentIds: [],
          allAgents: true,
        },
        "fixture-warm-bench-api-key",
      );

      // Seed realistic company skills and MCP tool connections so prepare_before_environment
      // exercises real execution_configuration & WarmTurnPrepareCache codepaths.
      const localSkill = await companySkillService(db).createLocalSkill(companyId, {
        name: "Warm Bench Skill",
      });
      const mcpAppId = randomUUID();
      const mcpConnId = randomUUID();
      const toolProfileId = randomUUID();
      await db.insert(toolApplications).values({
        id: mcpAppId,
        companyId,
        applicationKey: `bench-mcp-${mcpAppId.slice(0, 8)}`,
        name: "Bench Docs MCP",
        type: "mcp_http",
        status: "active",
      });
      await db.insert(toolConnections).values({
        id: mcpConnId,
        companyId,
        applicationId: mcpAppId,
        uid: `bench/${mcpConnId.slice(0, 8)}`,
        name: "Bench Docs Connection",
        transport: "mcp_remote",
        authKind: "none",
        enabled: true,
        status: "active",
        healthStatus: "ok",
        agentInstructions: { text: "Prefer concise factual answers when using Bench Docs." } as never,
        config: { sourceTemplateKey: "notion" } as never,
        transportConfig: { url: "http://127.0.0.1:1/bench-mcp" } as never,
      });
      await db.insert(connectionGrants).values({
        companyId,
        connectionId: mcpConnId,
        kind: "organization",
        status: "active",
      });
      await db.insert(toolCatalogEntries).values({
        companyId,
        applicationId: mcpAppId,
        connectionId: mcpConnId,
        toolName: "bench_docs_search",
        name: "Search Bench Docs",
        description: "Search internal benchmark documentation",
        versionHash: "v1",
        status: "active",
        entryKind: "tool",
      });
      await db.insert(toolConnectionInstalls).values({
        companyId,
        connectionId: mcpConnId,
        targetType: "company",
        targetId: companyId,
        createdByUserId: userId,
      });
      await db.insert(toolProfiles).values({
        id: toolProfileId,
        companyId,
        name: "Bench Default Tools",
        profileKey: `bench-tools-${toolProfileId.slice(0, 8)}`,
        defaultAction: "allow",
        status: "active",
      });
      await db.insert(toolProfileBindings).values({
        companyId,
        profileId: toolProfileId,
        targetType: "company",
        targetId: companyId,
      });

      const manifest: PaperclipPluginManifestV1 = {
        id: pluginKey,
        apiVersion: 1,
        version: "0.4.0",
        displayName: "Agent computers",
        description: "Staging-like Unikraft task-host environment driver",
        author: "Paperclip",
        categories: ["automation"],
        capabilities: ["environment.drivers.register", "workspaces.manage", "events.subscribe"],
        resourceLifecycle: ["project", "agent_runtime"],
        workspaceProvider: {
          defaultForProjects: { mode: "shared_workspace", strategy: "project_primary" },
          modes: ["shared_workspace", "isolated_workspace", "operator_branch"],
          strategies: ["project_primary", "git_worktree"],
          workspaceEnvironmentVersion: 1,
          freshWorkspaceVersion: 1,
          finalizationVersion: 1,
          workspaceVerificationVersion: 1,
        },
        entrypoints: { worker: "worker.js" },
        environmentDrivers: [
          {
            driverKey: "tasks",
            kind: "environment_driver",
            displayName: "Agent computer tasks",
            supportsTasks: true,
            warmTaskVersion: 1,
            freshWorkspaceVersion: 1,
            creationOperationVersion: 1,
            runtimeSkillPackagesVersion: 1,
            warmAdapters: [
              "antigravity_runtime",
              "claude_local",
              "codex_local",
              "opencode_local",
              "grok_runtime",
              "copilot_runtime",
            ],
            configSchema: { type: "object" },
          },
        ],
      };

      await db.insert(plugins).values({
        id: pluginId,
        pluginKey,
        packageName: "@paperclip-cloud/plugin-agent-computer",
        version: "0.4.0",
        apiVersion: 1,
        categories: ["automation"],
        status: "ready",
        manifestJson: manifest,
      });

      await db.insert(projects).values({
        id: projectId,
        companyId,
        name: "Warm Chat Project",
        status: "in_progress",
        executionWorkspacePolicy: {
          enabled: true,
          storageProviderPluginId: pluginId,
        },
      });
      await db.insert(projectWorkspaces).values({
        id: projectWorkspaceId,
        companyId,
        projectId,
        name: "Primary",
        cwd: workspaceDir,
        isPrimary: true,
      });
      await db.insert(environments).values({
        id: environmentId,
        name: "Staging Agent Computer",
        driver: "plugin",
        status: "active",
        config: { pluginKey, driverKey: "tasks", driverConfig: {} },
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Mayer",
        role: "engineer",
        status: "idle",
        lifecycleState: "ready",
        adapterType: "paperclip_runner",
        adapterConfig:
          harnessMode === "codex"
            ? {
                provider: "codex",
                model: "gpt-5.4-mini",
                lifecycleMode: "warm",
                paperclipSkillSync: { desiredSkills: [localSkill.key] },
              }
            : {
                provider: "acpx",
                acpxAgent: "antigravity",
                model: "gemini-2.5-pro",
                lifecycleMode: "warm",
                paperclipSkillSync: { desiredSkills: [localSkill.key] },
              },
        defaultEnvironmentId: environmentId,
        runtimeConfig: {
          aiConnection: {
            provider: aiProvider,
            method: "api_key",
            mode: "delegated",
            connectionId: aiAccount.connectionId,
            grantId: aiAccount.grantId,
          },
          heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 1 },
        },
        permissions: {},
      });
      await db.insert(issues).values({
        id: issueId,
        companyId,
        projectId,
        projectWorkspaceId,
        issueNumber: 1,
        identifier: `${issuePrefix}-1`,
        title: "Chat with Mayer",
        status: "todo",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: userId,
        conversationState: "active",
        visibility: "private",
        createdByUserId: userId,
        responsibleUserId: userId,
      });

      // Set up real runnerd TLS ingress proxy (simulating remote task-host WebSocket RTT = activePluginRpcRttMs)
      const portProbe = createTcpServer();
      await new Promise<void>((done) => portProbe.listen(0, "127.0.0.1", done));
      const probeAddr = portProbe.address();
      if (!probeAddr || typeof probeAddr === "string") throw new Error("Failed to reserve runner port");
      const runnerPort = probeAddr.port;
      await new Promise<void>((done) => portProbe.close(() => done()));

      const tlsKey = await readFile(join(rootDir, "tls.key"));
      const tlsCert = await readFile(join(rootDir, "tls.crt"));
      const tlsServer = createHttpsServer({ key: tlsKey, cert: tlsCert });
      const wsServer = new WebSocketServer({ noServer: true });
      const proxySockets = new Set<WebSocket>();
      let listenPath = "";

      const createDelayedPipe = (sendFn: (data: RawData, binary: boolean) => void) => {
        let tail = Promise.resolve();
        return (data: RawData, binary: boolean) => {
          const oneWayMs = activePluginRpcRttMs > 0 ? Math.round(activePluginRpcRttMs / 2) : 0;
          if (oneWayMs <= 0) {
            sendFn(data, binary);
            return;
          }
          const arrivalAt = Date.now() + oneWayMs;
          tail = tail.then(async () => {
            const waitMs = arrivalAt - Date.now();
            if (waitMs > 0) await new Promise<void>((done) => setTimeout(done, waitMs));
            sendFn(data, binary);
          });
        };
      };

      tlsServer.on("upgrade", (req, socket, head) => {
        if (req.headers["x-fixture-token"] !== "staging-bench-ingress") {
          socket.destroy();
          return;
        }
        const handshakeDelayMs = activePluginRpcRttMs > 0 ? activePluginRpcRttMs : 0;
        const completeUpgrade = () => {
          wsServer.handleUpgrade(req, socket, head, (front) => {
            const back = new WebSocket(`ws://127.0.0.1:${runnerPort}${listenPath}`, {
              perMessageDeflate: false,
            });
            const pendingToRunner: Array<{ data: RawData; binary: boolean }> = [];
            proxySockets.add(front);
            proxySockets.add(back);

            const forwardToRunner = createDelayedPipe((d, b) => {
              if (back.readyState === WebSocket.OPEN) back.send(d, { binary: b });
              else pendingToRunner.push({ data: d, binary: b });
            });
            const forwardToCore = createDelayedPipe((d, b) => {
              if (front.readyState === WebSocket.OPEN) front.send(d, { binary: b });
            });

            front.on("message", (data, binary) => forwardToRunner(data, binary));
            back.on("open", () => {
              for (const msg of pendingToRunner.splice(0)) {
                back.send(msg.data, { binary: msg.binary });
              }
            });
            back.on("message", (data, binary) => forwardToCore(data, binary));
            front.on("close", () => {
              proxySockets.delete(front);
              back.terminate();
            });
            back.on("close", () => {
              proxySockets.delete(back);
              front.terminate();
            });
            front.on("error", () => back.terminate());
            back.on("error", () => front.terminate());
          });
        };
        if (handshakeDelayMs > 0) setTimeout(completeUpgrade, handshakeDelayMs);
        else completeUpgrade();
      });

      await new Promise<void>((done) => tlsServer.listen(0, "127.0.0.1", done));
      const tlsAddr = tlsServer.address();
      if (!tlsAddr || typeof tlsAddr === "string") throw new Error("TLS ingress listener unavailable");

      const hostControl = createPrivateHostControlFixture();
      const artifact = readRunnerdArtifactBinding(runnerBinary);
      const taskId = `uk-task-${randomUUID().slice(0, 8)}`;
      const preparations = new Map<
        string,
        {
          operation: Extract<PluginEnvironmentTaskOperation, { kind: "prepare" }>;
          launch: { configurationId: string };
        }
      >();
      const heldSkillArchives = new Set<string>();
      let runnerHandle: RunnerProcessHandle | undefined;
      let taskSubmissions = 0;

      // Plugin / remote task-host RPC recorder and latency injector
      let recordedRpcs: RecordedPluginRpc[] = [];
      let recordingRpcs = false;
      let rpcsInFlight = 0;
      let activeSpanCallbacks: {
        onSpanStart: (name: string) => void;
        onSpanEnd: (name: string) => void;
      } | null = null;
      const uninstallSpanObserver = installSpanBoundaryTracerProvider({
        onSpanStart: (name) => activeSpanCallbacks?.onSpanStart(name),
        onSpanEnd: (name) => activeSpanCallbacks?.onSpanEnd(name),
      });

      const sleepRpcRtt = async () => {
        if (activePluginRpcRttMs > 0) {
          await new Promise<void>((done) => setTimeout(done, activePluginRpcRttMs));
        }
      };

      const readRunnerStateJson = async () =>
        JSON.parse(await readFile(join(runnerStateDir, "runner-state.json"), "utf8"));
      const parkIdFor = (source: DurableRecoveryIdentity) =>
        `park_${sha256Hex(JSON.stringify(Object.fromEntries(Object.entries(source).sort(([a], [b]) => a.localeCompare(b)))))}`;

      const supportedWorkerMethods = [
        "workspaceOperation",
        "environmentTask",
        "environmentAcquireLease",
        "environmentResumeLease",
        "environmentReleaseLease",
        "environmentDestroyLease",
      ];
      const workerToken = Symbol("warm-bench-worker");

      const pluginWorkerManager = {
        isRunning: (id: string) => id === pluginId,
        getWorker: (id: string) =>
          id === pluginId ? { processToken: workerToken, supportedMethods: supportedWorkerMethods } : undefined,
        call: async (_id: string, method: string, rawParams?: unknown) => {
          const params = (rawParams ?? {}) as Record<string, unknown>;
          const opKind =
            (method === "environmentTask" || method === "workspaceOperation") &&
            params.operation &&
            typeof params.operation === "object"
              ? String((params.operation as { kind?: unknown }).kind ?? "")
              : null;
          const startedAtMs = Date.now();
          const capture = recordingRpcs;
          const startedNewWave = capture && rpcsInFlight === 0;
          if (capture) rpcsInFlight += 1;
          const entry: RecordedPluginRpc | null = capture
            ? { method, operationKind: opKind, startedAtMs, endedAtMs: startedAtMs, startedNewWave }
            : null;
          if (entry) recordedRpcs.push(entry);

          try {
            await sleepRpcRtt();

            if (method === "workspaceOperation") {
              const wsOp = (params.operation ?? {}) as {
                kind?: string;
                source?: { id: string; revision: string };
                branchName?: string | null;
                existing?: unknown;
              };
              if (wsOp.kind === "prepare") {
                return {
                  kind: "prepared",
                  binding: {
                    pluginId: String(params.pluginId),
                    projectId: String(params.projectId),
                    executionWorkspaceId: String(params.executionWorkspaceId),
                    projectWorkspaceId: wsOp.source!.id,
                    sourceRevision: wsOp.source!.revision,
                    workspaceRef: `uk-ws:${String(params.executionWorkspaceId)}`,
                  },
                  branchName: wsOp.branchName ?? null,
                  baseSha: null,
                  created: !wsOp.existing,
                  branchCreatedByRuntime: false,
                };
              }
              if (wsOp.kind === "finalize") {
                return { kind: "finalized", headSha: null, branchName: null };
              }
              if (wsOp.kind === "inspect") {
                return {
                  kind: "inspection",
                  headSha: null,
                  branchName: null,
                  hasDirtyTrackedFiles: false,
                  hasUntrackedFiles: false,
                  hasLocalOnlyData: false,
                  isMergedIntoBase: null,
                  remotelyRecoverable: true,
                };
              }
              return { kind: "removed" };
            }
            if (method === "environmentAcquireLease") {
              return { providerLeaseId: taskId, metadata: { remoteCwd: workspaceDir } };
            }
            if (method === "environmentResumeLease") {
              return { providerLeaseId: String(params.providerLeaseId ?? taskId), metadata: { remoteCwd: workspaceDir } };
            }
            if (method === "environmentReleaseLease" || method === "environmentDestroyLease") {
              return { providerLeaseId: String(params.providerLeaseId ?? taskId), state: "stopped" };
            }
            if (method !== "environmentTask") {
              throw new Error(`Unexpected plugin RPC method: ${method}`);
            }

            const operation = environmentTaskOperationSchema.parse(params.operation);
            if (operation.kind === "describe") {
              return {
                kind: "description",
                taskId,
                launchPreparationVersion: 1,
                projectAuthCheckVersion: 1,
                warmTaskVersion: 1,
                releaseResumeVersion: 1,
                runner: artifact,
              };
            }
            if (operation.kind === "prepare") {
              if (operation.assets?.version === 2) {
                const refs = operation.assets.skills.flatMap((s) => ("package" in s ? [s.package] : []));
                if (!operation.assets.archives) {
                  const missing = refs.filter((r) => !heldSkillArchives.has(r.archiveSha256)).map((r) => r.index);
                  if (missing.length > 0) return { kind: "missing_skill_packages", taskId, missing };
                } else {
                  for (const archive of operation.assets.archives) heldSkillArchives.add(archive.archiveSha256);
                }
              }
              const requirements = {
                ...operation.requirements,
                runtimeContext: operation.requirements.runtimeContext
                  ? parseNativeRuntimeContext(operation.requirements.runtimeContext)
                  : null,
                settings: {
                  ...operation.requirements.settings,
                  acpxAgent: harnessMode === "antigravity" ? ("antigravity" as const) : undefined,
                  managedProfile: undefined,
                  agentCoreProfile: undefined,
                },
              };
              const launch = {
                configurationId: `cfg-${operation.requirements.identity.runId}`,
                requirementsDigest: runnerLaunchRequirementsDigest(requirements),
                provider: createRunnerProviderLaunch(requirements, {
                  options: {
                    codexArgs: [
                      "--state-file",
                      join(taskRootDir, "codex-provider.json"),
                      "--call-log",
                      callsJournalPath,
                      "--record-process-start",
                    ],
                  },
                  root: taskRootDir,
                  cwd: workspaceDir,
                  codexHome: codexHomeDir,
                  codexCommand: fakeCodexAppServer,
                  providerNodeCommand: harnessMode === "antigravity" ? sidecarWrapperPath : process.execPath,
                  opencodeProxyPath: "",
                  acpxSidecarPath: harnessMode === "antigravity" ? sidecarEntryPath : "",
                }),
              };
              preparations.set(launch.configurationId, { operation, launch });
              return {
                kind: "prepared",
                taskId,
                launch,
                projectAuthCheckAtSubmit: true,
                ...(operation.priorIdentity ? { projectAuthChecked: true as const } : {}),
              };
            }
            if (operation.kind === "check_project_auth") {
              return {
                kind: "project_auth",
                taskId,
                configurationId: operation.configurationId,
                provider: operation.provider,
                allowed: true,
              };
            }
            if (operation.kind === "submit") {
              if (!operation.preparedLaunchId || !operation.launch) {
                throw new Error("Missing structured launch on submit");
              }
              const prepared = preparations.get(operation.preparedLaunchId)!;
              taskSubmissions += 1;
              listenPath = `/api/runner/v1/connect/${operation.runner.runId}`;
              const wrapperText = await readFile(sidecarWrapperPath, "utf8");
              const entryText = await readFile(sidecarEntryPath, "utf8");
              runnerHandle = spawnRunner({
                ...operation.launch,
                stateDirectory: runnerStateDir,
                identity: prepared.operation.requirements.identity,
                ticket: operation.bootstrapTicket,
                runnerBinaryPath: runnerBinary,
                maxOutboxBytes: operation.launch.maxOutboxBytes,
                p0ReserveBytes: operation.launch.p0ReserveBytes,
                connection: {
                  mode: "listen",
                  listenAddress: "127.0.0.1",
                  listenPort: runnerPort,
                  listenPath,
                },
                processLauncher: hostControl.launch,
                environment: { PATH: process.env.PATH },
                ...(harnessMode === "antigravity"
                  ? {
                      acpxLaunchProfile: {
                        authorityDigest: `sha256:${sha256Hex("warm-bench-authority")}`,
                        command: sidecarWrapperPath,
                        commandSha256: `sha256:${sha256Hex(wrapperText)}`,
                        sidecarScript: sidecarEntryPath,
                        sidecarScriptSha256: `sha256:${sha256Hex(entryText)}`,
                      },
                    }
                  : {}),
              });
              return { kind: "accepted", taskId };
            }
            if (operation.kind === "connection") {
              return {
                kind: "connection",
                taskId,
                endpoint: {
                  kind: "authenticated_websocket",
                  websocketUrl: `wss://127.0.0.1:${tlsAddr.port}/runner`,
                  secretHeaders: [{ name: "X-Fixture-Token", value: "staging-bench-ingress" }],
                  generation: "bench-v1",
                },
              };
            }
            if (operation.kind === "status") {
              return {
                kind: "status",
                taskId,
                phase: runnerHandle?.isExitConfirmed?.() ? "cancelled" : "running",
                executionStopped: runnerHandle?.isExitConfirmed?.() ?? false,
              };
            }
            if (operation.kind === "read_state") {
              return { kind: "state", taskId, state: await readRunnerStateJson() };
            }
            if (operation.kind === "release") {
              const liveState = await readRunnerStateJson();
              const reply = await hostControl.request({
                op: "park",
                id: parkIdFor(operation.identity),
                identity: operation.identity,
                lastControllerCommandSeq: liveState.lastControllerCommandSeq,
                ackedSourceSeq: liveState.ackedSourceSeq,
              });
              if (reply.status !== "parked") throw new Error("Failed to park warm runner");
              return { kind: "released", taskId };
            }
            if (operation.kind === "resume") {
              const reply = await hostControl.request({
                op: "claim",
                id: `claim_${sha256Hex(operation.bootstrapTicket)}`,
                parkId: parkIdFor(operation.identity),
                bootstrapTicket: operation.bootstrapTicket,
              });
              if (reply.status !== "claimed") throw new Error("Failed to claim parked runner");
              return { kind: "resume", taskId, outcome: "resumed" };
            }
            if (operation.kind === "credentials") {
              return { kind: "credentials", taskId, credential: null };
            }
            if (operation.kind === "stop") {
              await hostControl.close();
              return { kind: "accepted", taskId };
            }
            if (operation.kind === "complete") {
              return { kind: "accepted", taskId };
            }
            return { kind: "accepted", taskId };
          } finally {
            if (capture) rpcsInFlight = Math.max(0, rpcsInFlight - 1);
            if (entry) entry.endedAtMs = Date.now();
          }
        },
      } as unknown as PluginWorkerManager;

      // Mount real HTTP Express routes (`POST /api/issues/:id/comments` + MCP gateway + runtime API)
      const storage = createStorageService(createLocalDiskStorageProvider(join(rootDir, "storage")));
      const heartbeat = heartbeatService(db, { pluginWorkerManager });
      const toolGateway = createToolGatewayService(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
      });
      registerAssignedMcpGateway(db, toolGateway);

      const app = express();
      app.use(express.json());
      app.use(databaseOperationMiddleware);
      app.use((req, _res, next) => {
        req.actor = {
          type: "board",
          userId,
          companyIds: [companyId],
          source: "session",
          isInstanceAdmin: false,
        };
        next();
      });
      app.use(mcpGatewayProtocolRoutes(toolGateway));
      app.use(
        "/api",
        issueRoutes(db, storage, {
          pluginWorkerManager,
          approveToolActionRequest: (input) => toolGateway.approveActionRequest(input),
          declineToolActionRequest: (input) => toolGateway.declineActionRequest(input),
        }),
      );
      app.use(errorHandler);

      const httpServer = createHttpServer(app);
      registerLocalRuntimeApiServer(httpServer);
      setupRunnerPrpWebSocketServer(httpServer);
      await new Promise<void>((done) => httpServer.listen(0, "127.0.0.1", done));
      const httpAddr = httpServer.address();
      if (!httpAddr || typeof httpAddr === "string") throw new Error("HTTP server listener unavailable");
      vi.stubEnv("PAPERCLIP_API_URL", `http://127.0.0.1:${httpAddr.port}`);

      const countProviderProcessSpawns = async () => {
        const raw = await readFile(callsJournalPath, "utf8").catch(() => "");
        const completeLines = raw.split(/\r?\n/).slice(0, -1).filter(Boolean);
        return completeLines.filter((line) => {
          if (harnessMode === "codex") return line === "process-start";
          try {
            return Boolean((JSON.parse(line) as { processStart?: unknown }).processStart);
          } catch {
            return line.includes('"processStart":true');
          }
        }).length;
      };

      const runChatTurn = async (turnNumber: number, injectStagingRtt: boolean): Promise<WarmTurnSampleMetrics> => {
        const spawnsBefore = await countProviderProcessSpawns();
        const priorRuns = await db
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
        const priorRunIds = new Set(priorRuns.map((r) => r.id));

        activeDbRttMs = injectStagingRtt ? targetDbRttMs : 0;
        activePluginRpcRttMs = injectStagingRtt ? targetPluginRpcRttMs : 0;
        recordedRpcs = [];
        rpcsInFlight = 0;
        recordingRpcs = true;

        const snapNow = (): PhaseBoundarySnapshot => ({
          atMs: Date.now(),
          db: dbStatementMeter.read(),
          rpcIndex: recordedRpcs.length,
        });

        const boundaries: {
          b0: PhaseBoundarySnapshot;
          b1: PhaseBoundarySnapshot | null;
          b2: PhaseBoundarySnapshot | null;
          b3: PhaseBoundarySnapshot | null;
          b3Fallback: PhaseBoundarySnapshot | null;
          b4: PhaseBoundarySnapshot | null;
          b4Fallback: PhaseBoundarySnapshot | null;
          b5: PhaseBoundarySnapshot | null;
          b5Fallback: PhaseBoundarySnapshot | null;
        } = {
          b0: snapNow(),
          b1: null,
          b2: null,
          b3: null,
          b3Fallback: null,
          b4: null,
          b4Fallback: null,
          b5: null,
          b5Fallback: null,
        };

        let observedStartupRunId: string | null = null;
        let resolveStartupEnded!: () => void;
        const startupEndedPromise = new Promise<void>((done) => {
          resolveStartupEnded = done;
        });

        activeSpanCallbacks = {
          onSpanStart(name: string) {
            if (name === "heartbeat.prepare.workspace_environment_acquire" && !boundaries.b2) {
              boundaries.b2 = snapNow();
            } else if (name === "runner.transport.attach" && !boundaries.b3) {
              boundaries.b3 = snapNow();
            } else if (name === "runner.session.startup" && !boundaries.b3Fallback) {
              boundaries.b3Fallback = snapNow();
            }
          },
          onSpanEnd(name: string) {
            if (name === "runner.transport.attach" && !boundaries.b4) {
              boundaries.b4 = snapNow();
            } else if (name === "runner.session.startup" && !boundaries.b4Fallback) {
              boundaries.b4Fallback = snapNow();
            } else if (name === "runner.turn.submit" && !boundaries.b5) {
              boundaries.b5 = snapNow();
              resolveStartupEnded();
            }
          },
        };

        const unsubscribeStartup = subscribeCompanyLiveEvents(companyId, (event) => {
          if (event.type !== "heartbeat.run.startup_stage") return;
          const evRunId = typeof event.payload.runId === "string" ? event.payload.runId : null;
          if (!evRunId || priorRunIds.has(evRunId)) return;
          observedStartupRunId ??= evRunId;
          if (evRunId !== observedStartupRunId) return;
          const stage = event.payload.stage;
          if (stage === "getting_ready" && !boundaries.b1) {
            boundaries.b1 = snapNow();
          } else if (stage === null && !boundaries.b5Fallback) {
            boundaries.b5Fallback = snapNow();
            resolveStartupEnded();
          }
        });

        try {
          const postResponse = await asyncScopeStore.run("http_comment_post", () =>
            request(httpServer)
              .post(`/api/issues/${issueId}/comments`)
              .send({
                body: `Warm benchmark turn ${turnNumber}`,
                clientRequestId: randomUUID(),
              }),
          );
          if (postResponse.status !== 201) {
            throw new Error(`POST comment failed (${postResponse.status}): ${JSON.stringify(postResponse.body)}`);
          }
          expect(postResponse.status).toBe(201);

          // Wait for startup to end via span/live events first so zero harness probe queries execute during [b0, b5]
          let startupTimeout: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            startupEndedPromise,
            new Promise<void>((_reject, reject) => {
              startupTimeout = setTimeout(() => reject(new Error(`Turn ${turnNumber} startup timed out`)), 110_000);
            }),
          ]).finally(() => {
            if (startupTimeout) clearTimeout(startupTimeout);
          });
        } finally {
          unsubscribeStartup();
          activeSpanCallbacks = null;
        }

        // Wait for the newly created run to finish without perturbing activeDbRttMs
        let turnRunId: string | null = observedStartupRunId;
        await vi.waitFor(
          async () => {
            const latestRuns = await asyncScopeStore.run("bench_harness_probe", () =>
              db
                .select({
                  id: heartbeatRuns.id,
                  status: heartbeatRuns.status,
                  error: heartbeatRuns.error,
                  errorCode: heartbeatRuns.errorCode,
                })
                .from(heartbeatRuns)
                .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)))
                .orderBy(desc(heartbeatRuns.createdAt)),
            );
            const current = latestRuns.find((r) => !priorRunIds.has(r.id));
            if (!current) {
              throw new Error("Waiting for run creation");
            }
            turnRunId = current.id;
            if (current.status === "queued" || current.status === "running") {
              throw new Error(`Run ${current.id} still ${current.status}`);
            }
            if (current.status !== "succeeded") {
              throw new Error(
                `Turn ${turnNumber} run ${current.id} ended as ${current.status} (${current.errorCode ?? "no_code"}): ${current.error ?? ""}`,
              );
            }
          },
          { timeout: 120_000, interval: 80 },
        );

        activeDbRttMs = 0;
        activePluginRpcRttMs = 0;
        recordingRpcs = false;
        const rpcs = recordedRpcs;

        await heartbeat.drainActiveRunExecutions();
        // Ensure native finalization and issue executionRunId release settle before next turn
        await vi.waitFor(
          async () => {
            const [issueRow, finRows] = await asyncScopeStore.run("bench_harness_probe", () =>
              Promise.all([
                db
                  .select({ executionRunId: issues.executionRunId })
                  .from(issues)
                  .where(eq(issues.id, issueId)),
                db
                  .select({ phase: nativeRunFinalizations.phase })
                  .from(nativeRunFinalizations)
                  .where(eq(nativeRunFinalizations.runId, turnRunId!)),
              ]),
            );
            expect(issueRow[0]?.executionRunId).toBeNull();
            if (finRows[0]) expect(finRows[0].phase).toBe("committed");
          },
          { timeout: 20_000, interval: 40 },
        );
        const spawnsAfter = await countProviderProcessSpawns();

        // Extract durable run.performance.span timestamps for the 5 contiguous phases
        const spansByName = new Map<string, { startedAtMs: number; endedAtMs: number }>();
        await vi.waitFor(
          async () => {
            const spanEvents = await db
              .select({ payload: heartbeatRunEvents.payload })
              .from(heartbeatRunEvents)
              .where(
                and(
                  eq(heartbeatRunEvents.companyId, companyId),
                  eq(heartbeatRunEvents.runId, turnRunId!),
                  eq(heartbeatRunEvents.eventType, "run.performance.span"),
                ),
              );
            spansByName.clear();
            for (const row of spanEvents) {
              const p = (row.payload ?? {}) as Record<string, unknown>;
              const spanName = typeof p.span === "string" ? p.span : null;
              const wallStartedAtMs = typeof p.wallStartedAtMs === "number" ? p.wallStartedAtMs : null;
              const durationMs = typeof p.durationMs === "number" ? p.durationMs : null;
              if (spanName && wallStartedAtMs !== null && durationMs !== null) {
                spansByName.set(spanName, {
                  startedAtMs: wallStartedAtMs,
                  endedAtMs: wallStartedAtMs + durationMs,
                });
              }
            }
            expect(spansByName.has("heartbeat.prepare_before_environment")).toBe(true);
            expect(
              spansByName.has("runner.turn.submit") || spansByName.has("runner.session.startup"),
            ).toBe(true);
          },
          { timeout: 5_000, interval: 40 },
        );

        const clampBoundary = (
          candidate: PhaseBoundarySnapshot | null,
          floor: PhaseBoundarySnapshot,
          overrideAtMs?: number,
        ): PhaseBoundarySnapshot => ({
          atMs: Math.max(floor.atMs, overrideAtMs ?? candidate?.atMs ?? floor.atMs),
          db: {
            statements: Math.max(floor.db.statements, candidate?.db.statements ?? floor.db.statements),
            waits: Math.max(floor.db.waits, candidate?.db.waits ?? floor.db.waits),
          },
          rpcIndex: Math.min(rpcs.length, Math.max(floor.rpcIndex, candidate?.rpcIndex ?? floor.rpcIndex)),
        });

        const prepBefore = spansByName.get("heartbeat.prepare_before_environment");
        const transportAttach = spansByName.get("runner.transport.attach");
        const sessionStartup = spansByName.get("runner.session.startup");
        const turnSubmit = spansByName.get("runner.turn.submit") ?? sessionStartup;

        // Every phase uses the exact same synchronous span start/end boundaries for elapsed time, DB meter, and RPCs.
        const b0 = boundaries.b0;
        const b1 = clampBoundary(boundaries.b1, b0, prepBefore?.startedAtMs);
        const b2 = clampBoundary(boundaries.b2, b1, prepBefore?.endedAtMs);
        const b3 = clampBoundary(
          boundaries.b3 ?? boundaries.b3Fallback,
          b2,
          transportAttach?.startedAtMs ?? sessionStartup?.startedAtMs,
        );
        const b4 = clampBoundary(
          boundaries.b4 ?? boundaries.b4Fallback,
          b3,
          transportAttach?.endedAtMs ?? sessionStartup?.endedAtMs,
        );
        const b5 = clampBoundary(boundaries.b5 ?? boundaries.b5Fallback, b4, turnSubmit?.endedAtMs);

        const buildPhase = (
          phase: WarmTurnPhaseName,
          start: PhaseBoundarySnapshot,
          end: PhaseBoundarySnapshot,
        ): WarmTurnPhaseMetrics => {
          const phaseRpcs = rpcs.slice(start.rpcIndex, end.rpcIndex);
          return {
            phase,
            elapsedMs: Math.max(0, end.atMs - start.atMs),
            dbQueries: Math.max(0, end.db.statements - start.db.statements),
            dbSerialWaves: Math.max(0, end.db.waits - start.db.waits),
            pluginRpcs: phaseRpcs.length,
            pluginRpcSerialWaves: phaseRpcs.filter((r) => r.startedNewWave).length,
            rpcMethods: phaseRpcs.map((r) => (r.operationKind ? `${r.method}:${r.operationKind}` : r.method)),
          };
        };

        const phases: Record<WarmTurnPhaseName, WarmTurnPhaseMetrics> = {
          "intake+queue": buildPhase("intake+queue", b0, b1),
          prepare_before_environment: buildPhase("prepare_before_environment", b1, b2),
          "env+post_env+controller": buildPhase("env+post_env+controller", b2, b3),
          "runner.transport.attach": buildPhase("runner.transport.attach", b3, b4),
          provider_open_to_submit: buildPhase("provider_open_to_submit", b4, b5),
        };

        return {
          turnNumber,
          runId: turnRunId!,
          totalPreModelMs: Math.max(0, b5.atMs - b0.atMs),
          totalDbQueries: Object.values(phases).reduce((s, p) => s + p.dbQueries, 0),
          totalDbSerialWaves: Object.values(phases).reduce((s, p) => s + p.dbSerialWaves, 0),
          totalPluginRpcs: Object.values(phases).reduce((s, p) => s + p.pluginRpcs, 0),
          providerProcessSpawns: spawnsAfter - spawnsBefore,
          phases,
        };
      };

      try {
        // Turn 1: Cold prime turn (no injected RTT so setup stays fast, establishing live warm runner & session)
        const primeTurn = await runChatTurn(1, false);
        expect(taskSubmissions).toBe(1);
        expect(primeTurn.runId).toBeTruthy();

        // Turns 2, 3, 4: n=3 warm follow-up samples with realistic staging DB & Plugin/Runner RTT!
        const warmSamples: WarmTurnSampleMetrics[] = [];
        for (const turnNumber of [2, 3, 4]) {
          warmSamples.push(await runChatTurn(turnNumber, true));
        }

        // Verify warm runner reuse across all 3 follow-up turns (no cold task re-submissions!)
        expect(taskSubmissions).toBe(1);
        expect(warmSamples).toHaveLength(3);

        const summaryPhases = WARM_TURN_PHASES.map((phase) => ({
          phase,
          medianMs: Number(median(warmSamples.map((s) => s.phases[phase].elapsedMs)).toFixed(1)),
          medianDbQueries: median(warmSamples.map((s) => s.phases[phase].dbQueries)),
          medianDbSerialWaves: median(warmSamples.map((s) => s.phases[phase].dbSerialWaves)),
          medianPluginRpcs: median(warmSamples.map((s) => s.phases[phase].pluginRpcs)),
          sampleRpcMethods: warmSamples[0]!.phases[phase].rpcMethods,
        }));

        const medianTotalMs = Number(median(warmSamples.map((s) => s.totalPreModelMs)).toFixed(1));
        const medianDbQueries = median(warmSamples.map((s) => s.totalDbQueries));
        const medianDbSerialWaves = median(warmSamples.map((s) => s.totalDbSerialWaves));
        const medianPluginRpcs = median(warmSamples.map((s) => s.totalPluginRpcs));
        const medianSpawns = median(warmSamples.map((s) => s.providerProcessSpawns));

        console.info(
          "[warm-turn-staging-rtt-benchmark]",
          JSON.stringify(
            {
              config: {
                harnessMode,
                dbRttMs: targetDbRttMs,
                pluginRpcRttMs: targetPluginRpcRttMs,
                acpxSpawnOverheadMs: targetAcpxSpawnOverheadMs,
                warmSampleCount: warmSamples.length,
              },
              medians: {
                totalPreModelMs: medianTotalMs,
                totalDbQueries: medianDbQueries,
                totalDbSerialWaves: medianDbSerialWaves,
                totalPluginRpcs: medianPluginRpcs,
                providerProcessSpawns: medianSpawns,
              },
              phases: summaryPhases,
              samples: warmSamples,
            },
            null,
            2,
          ),
        );

        // Non-vacuousness assertions: meter & spans captured real queries, real spans, and warm attach
        expect(medianTotalMs).toBeGreaterThan(0);
        expect(medianDbQueries).toBeGreaterThan(0);
        expect(medianDbSerialWaves).toBeGreaterThan(0);
        for (const sample of warmSamples) {
          expect(sample.phases["runner.transport.attach"].elapsedMs).toBeGreaterThan(0);
        }

        if (budgetMsEnv !== null && Number.isFinite(budgetMsEnv)) {
          expect(medianTotalMs).toBeLessThan(budgetMsEnv);
        }
      } finally {
        activeDbRttMs = 0;
        activePluginRpcRttMs = 0;
        recordingRpcs = false;
        activeSpanCallbacks = null;
        uninstallSpanObserver();
        dbStatementMeter.uninstall();
        await heartbeat.drainActiveRunExecutions().catch(() => undefined);
        await closeIdleWarmNativeSessionsForRestart().catch(() => undefined);
        await hostControl.close().catch(() => undefined);
        for (const sock of proxySockets) sock.terminate();
        wsServer.close();
        await new Promise<void>((done) => tlsServer.close(() => done()));
        httpServer.closeAllConnections();
        await new Promise<void>((done) => httpServer.close(() => done()));
      }
    },
    300_000,
  );
});
