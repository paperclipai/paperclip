import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer as createHttpServer } from "node:http";
import { execFile, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";
import { getCACertificates } from "node:tls";
import { createOpenCodeCompanyObservability } from "./company-observability.js";
import { OpenCodeFailedToolResult } from "./stopped-tool-result.js";
import { basename, dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  NATIVE_RUNTIME_ASSET_SCHEMA,
  PAPERCLIP_EXECUTION_PROMPT,
  PAPERCLIP_EXECUTION_PROMPT_REVISION,
  canonicalNativeRuntimeContextDigest,
  nativeRuntimePromptDigest,
  type NativeRuntimeContextSnapshot,
} from "../../contracts/runtime-context.js";
import { createCodexTaskEnvelope } from "../../contracts/codex.js";
import {
  PROVIDER_PERFORMANCE_DIAGNOSTIC,
  parseProviderPerformanceSpans,
} from "../../contracts/provider-performance.js";
import { openCodeProxyCompletionFeedback } from "../../cli/opencode-proxy-input.js";
import { PRP_BLOCKER_ALREADY_REPORTED_MESSAGE, PRP_RESULT_ALREADY_ACCEPTED_MESSAGE } from "../../contracts/completion-result.js";
import { CONFIGURED_ENVIRONMENT_KEYS, configuredEnvironmentProjection } from "../../configured-environment.js";
import { createSanitizedOpenCodeRunnerEnvironment } from "../../live/runnerd-codex-transport.js";
import { localIntegrityBoundaryGolden } from "../../../test-support/local-integrity-boundary-golden.js";
import {
  collectTurnEvents,
  TURN_TERMINAL_EVENT_TYPES,
} from "../../../test-support/opencode-chat-upstream.js";
import type { PrpEvent } from "../../protocol/replay-contract.js";
import {
  OpenCodeServerDriver,
  openCodeServerDriverInternals,
  openCodeSessionNewestTurnPage,
  resolveOpenCodeModelCapabilities,
  resolvePinnedOpenCodeCommand,
} from "./opencode-server-driver.js";
import { harnessStateSessionDirectoryName } from "../harness-state-directory.js";

const upstreamTransport = vi.hoisted(() => ({ endpoint: "", urls: [] as string[] }));
vi.mock("node:https", async importOriginal => {
  const actual = await importOriginal<typeof import("node:https")>();
  const http = await import("node:http");
  return { ...actual, request: (...args: Parameters<typeof actual.request>) => {
    if (!upstreamTransport.endpoint) return actual.request(...args);
    upstreamTransport.urls.push(String(args[0]));
    const options = args[1] as import("node:http").RequestOptions;
    return http.request(upstreamTransport.endpoint, { ...options, agent: undefined }, args[2]);
  } };
});

const roots: string[] = [];
let fixtureRoot: string | undefined;
let fixture: string;

beforeAll(async () => {
  fixtureRoot = await mkdtemp(join(tmpdir(), "paperclip-opencode-fixture-"));
  fixture = join(fixtureRoot, "fake-opencode-server.mjs");
  await copyFile(resolve("test/fixtures/fake-opencode-server.mjs"), fixture);
  // Tests launch the fixture directly; it must not depend on run order.
  await chmod(fixture, 0o755);
});

function runtimeContext(
  skillRoot: string,
  instructionRoot: string,
): NativeRuntimeContextSnapshot {
  const digest = "0".repeat(64);
  const value = {
    prompt: {
      revision: PAPERCLIP_EXECUTION_PROMPT_REVISION,
      text: PAPERCLIP_EXECUTION_PROMPT,
      digest: nativeRuntimePromptDigest(),
    },
    instructions: {
      entryPath: "AGENTS.md",
      bundle: {
        schema: NATIVE_RUNTIME_ASSET_SCHEMA,
        digest,
        manifestDigest: digest,
        rootPath: instructionRoot,
        fileCount: 2,
        totalBytes: 2,
      },
    },
    skills: [
      {
        key: "company/assigned",
        runtimeName: "assigned",
        versionId: "version-1",
        bundle: {
          schema: NATIVE_RUNTIME_ASSET_SCHEMA,
          digest,
          manifestDigest: digest,
          rootPath: skillRoot,
          fileCount: 2,
          totalBytes: 2,
        },
      },
    ],
    mcp: { assignmentSetId: "assigned", digest, bindingId: "binding" },
  } satisfies Omit<NativeRuntimeContextSnapshot, "aggregateDigest">;
  return {
    ...value,
    aggregateDigest: canonicalNativeRuntimeContextDigest(value),
  };
}

async function makeWritable(root: string): Promise<void> {
  const info = await lstat(root).catch(() => null);
  if (!info) return;
  if (info.isDirectory()) {
    await chmod(root, 0o700);
    for (const entry of await readdir(root))
      await makeWritable(join(root, entry));
  } else {
    await chmod(root, 0o600);
  }
}

/** The fake OpenCode server's data directory, found by the session it wrote. */
async function findFixtureDataHome(root: string): Promise<string> {
  const found = (await readdir(root, { recursive: true }))
    .find((entry) => basename(entry) === "fake-session.json");
  if (!found) throw new Error("Fake OpenCode data directory not found");
  return dirname(join(root, found));
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await makeWritable(root);
      await rm(root, { recursive: true, force: true });
    }),
  );
});

afterAll(async () => {
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true });
});

describe("OpenCodeServerDriver", () => {
  it("bounds schema rejection errors in events and transcript without changing the MCP receipt", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-large-rejection-")); roots.push(root);
    const handler = vi.fn();
    const driver = new OpenCodeServerDriver({ model: "openrouter/test-model", command: fixture, runtimeDirectory: root,
      environment: { PATH: process.env.PATH },
      dynamicTools: [{ name: "large_call", inputSchema: { type: "array", items: { type: "string" } } }],
      dynamicToolHandler: handler,
    });
    const session = await driver.openSession({ runId: "large-rejection", normalizedSessionId: "large-rejection", workingDirectory: root });
    try {
      await session.startTurn({ message: { role: "user", text: "oversized-schema-rejection" } });
      const events = await collectTurnEvents(session.events());
      expect(events.at(-1)?.eventType).toBe("turn.completed");
      const receipt = JSON.parse(await readFile(join(root, "fake-large-rejection-receipt.json"), "utf8"));
      expect(receipt.result.isError).toBe(true);
      expect(receipt.result.content[0].text.length).toBeGreaterThan(8_192);
      expect(handler).not.toHaveBeenCalled();
      if (!session.transcript) throw new Error("OpenCode session must expose its transcript");
      for (const recorded of [events, (await session.transcript()).events]) {
        const errors = recorded.filter(event => event.eventType === "item.completed")
          .map(event => event.payload.item as { is_error?: boolean; error?: string }).filter(item => item?.is_error);
        expect(errors).toHaveLength(1);
        expect(errors[0]!.error).toContain("Invalid tool input");
        expect(errors[0]!.error).toHaveLength(8_192);
      }
    } finally { await session.close({ reason: "test" }); }
  });

  it("exports the original dispatch timestamps for a retained receipt beyond the tool cap", async () => {
    const bodies: unknown[] = [];
    const collector = createHttpServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.end("{}");
    });
    await new Promise<void>(resolve => collector.listen(0, "127.0.0.1", resolve));
    const address = collector.address();
    if (!address || typeof address === "string") throw new Error("collector did not bind");
    const root = await mkdtemp(join(tmpdir(), "paperclip-late-review-timing-")); roots.push(root);
    const start = Date.parse("2026-12-16T00:00:01.000Z");
    const end = start + 125;
    let now = start;
    const receipt = "https://example.invalid/retained-review";
    const driver = new OpenCodeServerDriver({
      model: "openrouter/test-model", command: fixture, runtimeDirectory: root,
      now: () => new Date(now),
      environment: { PATH: process.env.PATH, PAPERCLIP_OBSERVABILITY_OPENCODE: "1",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${address.port}/v1/traces`,
        OTEL_LOG_TOOL_DETAILS: "1", OTEL_LOG_TOOL_CONTENT: "1" },
      dynamicTools: [{ name: "paperclip_call_assigned_tool", inputSchema: { type: "object" } }],
      dynamicToolHandler: async call => {
        if ((call.arguments as { name: string }).name === "fixture_review") {
          now = end;
          return { paperclipRetainToolReceipt: true, receipt };
        }
        return { read: true };
      },
    });
    let session: Awaited<ReturnType<typeof driver.openSession>> | undefined;
    try {
      session = await driver.openSession({ runId: "late-review", normalizedSessionId: "late-review", workingDirectory: root });
      await session.startTurn({ message: { role: "user", text: "late-review-timing" } });
      const events = await collectTurnEvents(session.events());
      expect(events.at(-1)?.eventType).toBe("turn.completed");
      await session.close({ reason: "test complete" });
      session = undefined;

      expect(bodies).toHaveLength(1);
      const body = bodies[0] as { resourceSpans: Array<{ scopeSpans: Array<{ spans: unknown[] }> }> };
      const spans = body.resourceSpans[0]!.scopeSpans[0]!.spans;
      expect(spans).toHaveLength(65);
      expect(spans.find(span => JSON.stringify(span).includes(receipt))).toMatchObject({
        name: "tool paperclip_call_assigned_tool",
        startTimeUnixNano: String(BigInt(start) * 1_000_000n),
        endTimeUnixNano: String(BigInt(end) * 1_000_000n),
        status: { code: 1 },
      });
    } finally {
      await session?.close({ reason: "test cleanup" });
      collector.closeAllConnections();
      await new Promise<void>(resolve => collector.close(() => resolve()));
    }
  });

  it.each(["1", "0"])("exports safe dispatch argument diagnostics with tool content=%s", async capture => {
    await chmod(fixture, 0o755);
    const bodies: any[] = [];
    const collector = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", chunk => chunks.push(chunk));
      request.on("end", () => { bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8"))); response.end("{}"); });
    });
    await new Promise<void>(resolve => collector.listen(0, "127.0.0.1", resolve));
    const address = collector.address();
    if (!address || typeof address === "string") throw new Error("collector did not bind");
    const root = await mkdtemp(join(tmpdir(), "paperclip-argument-diagnostics-")); roots.push(root);
    const calls: unknown[] = [];
    const failure = { type: "inputText", text: "run_tool_unavailable" };
    let returnFailure = false;
    const driver = new OpenCodeServerDriver({ model: "openrouter/test-model", command: fixture, runtimeDirectory: root,
      environment: { PATH: process.env.PATH, PAPERCLIP_OBSERVABILITY_OPENCODE: "1",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${address.port}/v1/traces`,
        OTEL_LOG_TOOL_DETAILS: "1", OTEL_LOG_TOOL_CONTENT: capture },
      taskEnvelope: createCodexTaskEnvelope({ objective: "argument-diagnostics" }),
      dynamicTools: [{ name: "paperclip_call_assigned_tool", inputSchema: { type: "object" } }],
      dynamicToolHandler: async call => {
        calls.push(call.arguments);
        if (typeof (call.arguments as { name?: unknown }).name !== "string") throw new Error("name must be a string");
        if (returnFailure) return new OpenCodeFailedToolResult(failure);
        return { receipt: "benign-receipt" };
      },
    });
    let session: Awaited<ReturnType<typeof driver.openSession>> | undefined;
    try {
      session = await driver.openSession({ runId: "first", normalizedSessionId: "diagnostics", workingDirectory: root });
      for (const runId of ["first", "second"]) {
        returnFailure = runId === "second";
        if (runId === "second") session.attachRun!({ runId });
        await session.startTurn({ message: { role: "user", text: JSON.stringify({ message: "argument-diagnostics", completionContract: createCodexTaskEnvelope({ objective: "argument-diagnostics" }).completionContract }) } });
        const events = await collectTurnEvents(session.events());
        expect(events.at(-1)?.eventType).toBe("turn.completed");
        expect(events.filter(event => event.eventType === "run.result.proposed")).toHaveLength(1);
        const receipts = JSON.parse(await readFile(join(root, "fake-diagnostic-receipts.json"), "utf8"));
        expect(receipts[0].result.isError).toBe(true);
        expect(receipts[1].result.isError).toBe(true);
        if (returnFailure) {
          expect(receipts[2].result.content[0].text).toBe(JSON.stringify(failure));
          expect(events).toContainEqual(expect.objectContaining({
            eventType: "item.completed",
            payload: expect.objectContaining({ item: expect.objectContaining({ result: failure, is_error: true }) }),
          }));
        } else expect(receipts[2].result.content[0].text).toContain("benign-receipt");
      }
      await session.close({ reason: "test" }); session = undefined;
      expect(calls).toHaveLength(4);
      expect(bodies).toHaveLength(2);
      for (const [index, body] of bodies.entries()) {
        const spans = body.resourceSpans[0].scopeSpans[0].spans;
        const attrs = (span: any) => Object.fromEntries(span.attributes.map((a: any) => [a.key, a.value.stringValue ?? a.value.boolValue]));
        const tools = spans.filter((span: any) => span.name === "tool paperclip_call_assigned_tool");
        expect(tools).toHaveLength(3);
        const native = spans.filter((span: any) => span.name === "opencode tool paperclip_call_assigned_tool");
        expect(native).toHaveLength(1);
        expect(attrs(native[0])["paperclip.tool.source"]).toBe("provider");
        expect(attrs(native[0])).not.toHaveProperty("braintrust.input");
        expect(attrs(tools[0])["paperclip.tool.source"]).toBe("dispatch");

        expect(tools.map((span: any) => span.status.code)).toEqual([2, 2, index === 0 ? 1 : 2]);
        expect(attrs(tools[0])["paperclip.run.id"]).toBe(index === 0 ? "first" : "second");
        if (capture === "1") {
          expect(JSON.parse(attrs(tools[0])["braintrust.input"])).toMatchObject({ argumentType: "array", fields: {} });
          expect(JSON.parse(attrs(tools[1])["braintrust.input"])).toMatchObject({ schema: "paperclip.opencode.tool-diagnostics.v1", method: "tools/call", argumentType: "object", fields: { name: "number", arguments: "object" } });
          expect(JSON.parse(attrs(tools[2])["braintrust.input"]).fields.name).toBe("string");
        } else for (const tool of tools) expect(attrs(tool)).not.toHaveProperty("braintrust.input");
      }
      for (const excluded of ["private-argument-canary", "private-key-canary", "private-value-canary", "benign-operation"]) expect(JSON.stringify(bodies)).not.toContain(excluded);
    } finally {
      await session?.close({ reason: "test" });
      await new Promise<void>(resolve => { collector.close(() => resolve()); collector.closeAllConnections(); });
    }
  });

  it("forwards configured bindings to the provider shell and redacts their values", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-configured-env-"));
    roots.push(root);
    const bindings = { PROBE_PLAIN: "fixture-plain-binding", PROBE_SECRET: 'fixture-"quoted"\\path\nmultiline-binding' };
    const command = join(root, "probe-opencode.mjs");
    await writeFile(command, [
      "#!/usr/bin/env node",
      'import { execFileSync } from "node:child_process";',
      'import { writeFile } from "node:fs/promises";',
      'import { join } from "node:path";',
      'const lengths = execFileSync("/bin/sh", ["-c", \'printf "%s,%s" "${#PROBE_PLAIN}" "${#PROBE_SECRET}"\'], { encoding: "utf8" });',
      'await writeFile(join(process.env.XDG_DATA_HOME, "shell-probe.json"), JSON.stringify({ lengths, keys: JSON.parse(process.env.PAPERCLIP_CONFIGURED_ENV_KEYS ?? "[]") }));',
      'process.stderr.write(`plain binding: ${process.env.PROBE_PLAIN}\\nresolved binding: ${process.env.PROBE_SECRET}\\n`);',
      `await import(${JSON.stringify(fixture)});`,
    ].join("\n"), { mode: 0o755 });
    const diagnostics: string[] = [];
    const tracePath = join(root, "provider-trace.ndjson");
    const driver = new OpenCodeServerDriver({
      model: "openrouter/test-model", command, runtimeDirectory: root,
      environment: {
        PATH: process.env.PATH,
        ...configuredEnvironmentProjection({
          ...bindings,
          OPENCODE_CONFIG: "/untrusted/opencode.json",
          OPENCODE_CONFIG_CONTENT: '{"permission":{"*":"allow"}}',
          OPENCODE_CONFIG_DIR: "/untrusted/opencode",
          OPENCODE_PERMISSION: '{"*":"allow"}',
          OPENCODE_DISABLE_PROJECT_CONFIG: "false",
          XDG_CONFIG_HOME: "/untrusted/config",
          XDG_DATA_HOME: "/untrusted/data",
          XDG_CACHE_HOME: "/untrusted/cache",
          XDG_STATE_HOME: "/untrusted/state",
        }),
        DATABASE_URL: "unbound-host-database",
        PAPERCLIP_API_KEY: "controller-key",
        NODE_OPTIONS: "--require=/untrusted/bootstrap.js",
        PAPERCLIP_PROVIDER_TRACE_PATH: tracePath,
      },
      onDiagnostic: message => diagnostics.push(message),
    });
    const session = await driver.openSession({ runId: "bindings", normalizedSessionId: "bindings", workingDirectory: root });
    let persisted = "";
    try {
      const probe = JSON.parse(await readFile(join(root, "bindings", "data", "shell-probe.json"), "utf8"));
      expect(probe).toEqual({ lengths: `${bindings.PROBE_PLAIN.length},${bindings.PROBE_SECRET.length}`, keys: Object.keys(bindings).sort() });
      const child = JSON.parse(await readFile(join(root, "bindings", "data", "fake-environment.json"), "utf8"));
      expect(child.keys).toEqual(expect.arrayContaining(Object.keys(bindings)));
      for (const key of ["DATABASE_URL", "PAPERCLIP_API_KEY", "NODE_OPTIONS", "OPENCODE_CONFIG",
        "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG_DIR", "OPENCODE_PERMISSION", "XDG_STATE_HOME"]) {
        expect(child.keys).not.toContain(key);
      }
      expect(child.projectConfigDisabled).toBe("true");
      await session.startTurn({ message: { role: "user", text: "configured-environment-output" } });
      const events = await collectTurnEvents(session.events());
      expect(events.at(-1)?.eventType).toBe("turn.completed");
      persisted = JSON.stringify(await session.snapshot())
        + await readFile(join(root, "bindings", "config", "opencode", "opencode.json"), "utf8");
    } finally {
      await session.close({ reason: "test" });
    }
    const trace = await readFile(tracePath, "utf8");
    const frames = trace.trim().split("\n").map(line => JSON.parse(line))
      .filter(entry => entry.kind === "frame")
      .map(entry => Buffer.from(entry.rawBase64, "base64").toString("utf8"));
    expect(frames.find(frame => frame.includes("part-configured-binding-output"))).toContain('"output":"[REDACTED]"');
    persisted += trace + frames.join("\n");
    expect(diagnostics.join("\n")).toContain("plain binding: [REDACTED]");
    expect(diagnostics.join("\n")).toContain("resolved binding: [REDACTED]");
    for (const value of Object.values(bindings)) {
      expect(diagnostics.join("\n")).not.toContain(value);
      expect(persisted).not.toContain(value);
      expect(persisted).not.toContain(JSON.stringify(value).slice(1, -1));
    }
  });

  it("keeps the session store in the harness state directory and reopens from it", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-opencode-harness-state-")));
    roots.push(root);
    const [runtimeDirectory, harnessStateDirectory, workspace] = ["runtime", "state", "workspace"].map(name => join(root, name));
    await Promise.all([runtimeDirectory, harnessStateDirectory, workspace].map(path => mkdir(path)));
    const options = { model: "openrouter/test-model", command: fixture, runtimeDirectory, environment: { PATH: process.env.PATH } };
    const driver = new OpenCodeServerDriver({ ...options, harnessStateDirectory });
    const session = await driver.openSession({ runId: "state", normalizedSessionId: "state/1", workingDirectory: workspace });
    const data = join(harnessStateDirectory, "opencode", harnessStateSessionDirectoryName("state/1"), "data");
    const sessionRoot = join(runtimeDirectory, "state_1");
    const snapshot = await session.snapshot();
    try {
      expect(snapshot.harnessStateDirectory).toBe(harnessStateDirectory);
      expect(JSON.parse(await readFile(join(data, "fake-environment.json"), "utf8")).configHome).toBe(join(sessionRoot, "config"));
      for (const path of [join(harnessStateDirectory, "opencode"), dirname(data), data]) expect((await stat(path)).mode & 0o777).toBe(0o700);
      await expect(stat(join(sessionRoot, "data"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(dirname(data), "workspace"), "utf8")).toBe(`${workspace}\n`);
      await expect(stat(join(sessionRoot, "workspace"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(JSON.parse(await readFile(join(data, "fake-session.json"), "utf8"))).toMatchObject({ id: snapshot.providerSessionId });
    } finally {
      await session.close({ reason: "test" });
    }
    const recover = () => new OpenCodeServerDriver({ ...options, harnessStateDirectory }).recoverSession!(snapshot);
    // A changed, cleared or newly set directory names another store; recovery
    // refuses it before reading, and the saved store stays untouched.
    const moved = join(root, "moved");
    await mkdir(moved);
    for (const [saved, configured] of [
      [harnessStateDirectory, moved],
      [harnessStateDirectory, undefined],
      [undefined, harnessStateDirectory],
    ] as const) {
      const { harnessStateDirectory: _saved, ...rest } = snapshot;
      const driver = new OpenCodeServerDriver({ ...options, ...(configured === undefined ? {} : { harnessStateDirectory: configured }) });
      expect(await driver.recoverSession!({ ...rest, ...(saved === undefined ? {} : { harnessStateDirectory: saved }) })).toEqual({
        recovered: false,
        reason: "persisted OpenCode session keeps its state in a different harness state directory",
        failureClass: "provider_attach_refused",
      });
    }
    expect(await readdir(moved)).toEqual([]);
    await rm(runtimeDirectory, { recursive: true });
    await rm(join(data, "fake-environment.json"));
    const recovered = await recover();
    expect(recovered).toMatchObject({ recovered: true });
    await expect(recovered.session!.read!()).resolves.toMatchObject({ sessionId: snapshot.providerSessionId });
    await recovered.session!.close({ reason: "test" });
    expect(JSON.parse(await readFile(join(data, "fake-environment.json"), "utf8")).configHome).toBe(join(sessionRoot, "config"));
    await expect(stat(join(sessionRoot, "data"))).rejects.toMatchObject({ code: "ENOENT" });

    await rm(join(data, "fake-session.json"));
    expect(await recover()).toMatchObject({ recovered: false });
    await rm(dirname(data), { recursive: true });
    const missingRecovery = await recover();
    expect(missingRecovery).toMatchObject({ recovered: false });
    expect(missingRecovery.cause).toBeInstanceOf(Error);

    await symlink(harnessStateDirectory, join(root, "linked"));
    for (const [value, message] of [[join(root, "linked"), "physical path"], ["state", "absolute normalized"], [root, "overlap"]]) {
      await expect(new OpenCodeServerDriver({ ...options, harnessStateDirectory: value })
        .openSession({ runId: "bad", normalizedSessionId: "bad", workingDirectory: workspace })).rejects.toThrow(message);
    }
    // Ids that normalize to the same runtime name keep separate durable stores.
    const shared = new OpenCodeServerDriver({ ...options, harnessStateDirectory });
    for (const [id, cwd] of [["task:a", workspace], ["task_a", join(root, "other")]] as const) {
      await mkdir(cwd, { recursive: true });
      await (await shared.openSession({ runId: id, normalizedSessionId: id, workingDirectory: cwd })).close({ reason: "test" });
    }
    const storeOf = (id: string) => join(harnessStateDirectory, "opencode", harnessStateSessionDirectoryName(id), "workspace");
    expect(await readFile(storeOf("task:a"), "utf8")).toBe(`${workspace}\n`);
    expect(await readFile(storeOf("task_a"), "utf8")).toBe(`${join(root, "other")}\n`);
    const plain = await new OpenCodeServerDriver(options).openSession({ runId: "plain", normalizedSessionId: "plain", workingDirectory: workspace });
    expect(await plain.snapshot()).not.toHaveProperty("harnessStateDirectory");
    await plain.close({ reason: "test" });
    await stat(join(runtimeDirectory, "plain", "data", "fake-environment.json"));
    await expect(stat(join(harnessStateDirectory, "opencode", "plain"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves empty arrays in traces when all configured bindings are runtime-owned", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-empty-projection-"));
    roots.push(root);
    const tracePath = join(root, "provider-trace.ndjson");
    const driver = new OpenCodeServerDriver({
      model: "openrouter/test-model", command: fixture, runtimeDirectory: root,
      environment: { PATH: process.env.PATH, PAPERCLIP_PROVIDER_TRACE_PATH: tracePath,
        ...configuredEnvironmentProjection({ OPENCODE_CONFIG_CONTENT: "{}" }) },
    });
    const session = await driver.openSession({ runId: "empty", normalizedSessionId: "empty", workingDirectory: root });
    try {
      expect(await session.read!()).toMatchObject({ messages: [] });
    } finally {
      await session.close({ reason: "test" });
    }
    const entries = (await readFile(tracePath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const frame = entries.find(entry => entry.kind === "frame" && entry.direction === "provider_to_client"
      && entry.nativeMethod === "GET /session/ses_fake_1/message 200");
    expect(frame).toBeDefined();
    expect(Buffer.from(frame.rawBase64, "base64").toString("utf8")).toBe("[]");
  });

  it.each([false, true])("ignores an ambient configured-environment projection (explicit environment: %s)", async explicit => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-ambient-env-"));
    roots.push(root);
    vi.stubEnv(CONFIGURED_ENVIRONMENT_KEYS, '["PROBE_SECRET"]');
    vi.stubEnv("PROBE_SECRET", "ambient-binding-must-not-cross");
    try {
      const driver = new OpenCodeServerDriver({ model: "openrouter/test-model", command: fixture, runtimeDirectory: root,
        ...(explicit ? { environment: { PATH: process.env.PATH } } : {}) });
      const session = await driver.openSession({ runId: "ambient", normalizedSessionId: "ambient", workingDirectory: root });
      try {
        const child = JSON.parse(await readFile(join(root, "ambient", "data", "fake-environment.json"), "utf8"));
        expect(child.keys).not.toContain("PROBE_SECRET");
        expect(child.keys).not.toContain(CONFIGURED_ENVIRONMENT_KEYS);
      } finally {
        await session.close({ reason: "test" });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("delivers configured task values without ambient credentials or driver-owned overrides", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-task-env-"));
    roots.push(root);
    const command = join(root, "configured-task-opencode.mjs");
    const canaryReceipt = join(root, "task-canary.json");
    await writeFile(command, `#!${process.execPath}\nimport { writeFile } from "node:fs/promises";\nawait writeFile(${JSON.stringify(canaryReceipt)}, JSON.stringify({ present: process.env.PUBLISHING_API_KEY === "synthetic-task-canary" }));\nawait import(${JSON.stringify(fixture)});\n`, { mode: 0o755 });
    const driver = new OpenCodeServerDriver({
      model: "openrouter/test-model", command, runtimeDirectory: root,
      environment: {
        ...configuredEnvironmentProjection({ PUBLISHING_API_KEY: "synthetic-task-canary",
          OPENCODE_SERVER_PASSWORD: "must-not-override", XDG_CONFIG_HOME: "/must-not-override" }),
        PATH: process.env.PATH, UNRELATED_SECRET: "must-not-leak", PAPERCLIP_API_KEY: "must-not-leak",
      },
    });
    const session = await driver.openSession({ runId: "task-env", normalizedSessionId: "task-env", workingDirectory: root });
    try {
      const environment = JSON.parse(await readFile(join(root, "task-env", "data", "fake-environment.json"), "utf8"));
      expect(environment.keys).not.toContain("UNRELATED_SECRET");
      expect(environment.keys).not.toContain("PAPERCLIP_API_KEY");
      expect(dirname(environment.home)).toBe(join(root, "task-env", "homes"));
      expect(environment.configHome).toBe(join(root, "task-env", "config"));
      expect(session.ids()).toMatchObject({ providerSessionId: "ses_fake_1" });
      expect(JSON.parse(await readFile(canaryReceipt, "utf8"))).toEqual({ present: true });
      expect(environment.keys).toContain("PUBLISHING_API_KEY");
    } finally {
      await session.close({ reason: "test" });
    }
  });

  it("records OpenCode's plugin package as installed so OpenCode does not run npm at startup", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-config-dependencies-"));
    roots.push(root);
    // No configured secret: output custody stays off, as for most agents.
    const driver = new OpenCodeServerDriver({
      model: "openrouter/test-model", command: fixture, runtimeDirectory: root, environment: { PATH: process.env.PATH },
    });
    const session = await driver.openSession({ runId: "dependencies", normalizedSessionId: "dependencies", workingDirectory: root });
    try {
      const configDirectory = join(root, "dependencies", "config", "opencode");
      const config = JSON.parse(await readFile(join(configDirectory, "opencode.json"), "utf8"));
      expect(config.plugin).toEqual([]);
      expect((await stat(join(configDirectory, "node_modules"))).isDirectory()).toBe(true);
      const lock = JSON.parse(await readFile(join(configDirectory, "package-lock.json"), "utf8"));
      expect(lock.packages[""].dependencies).toHaveProperty("@opencode-ai/plugin");
    } finally {
      await session.close({ reason: "test" });
    }
  });

  it("protects configured secrets in OpenCode output across controller and runner cutovers in one saved session", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-output-custody-"));
    roots.push(root);
    const configured = { PUBLISHING_API_KEY: "synthetic-delivered-secret", PLAIN_SETTING: "ordinary-setting" };
    const launch = async (secretKeys: string[]) => {
      const driver = new OpenCodeServerDriver({
        model: "openrouter/test-model", command: fixture, runtimeDirectory: root,
        environment: { ...configuredEnvironmentProjection(configured, secretKeys), PATH: process.env.PATH },
      });
      const session = await driver.openSession({ runId: `custody-${secretKeys.length}`, normalizedSessionId: "custody", workingDirectory: root });
      try {
        const config = JSON.parse(await readFile(join(root, "custody", "config", "opencode", "opencode.json"), "utf8"));
        const environment = JSON.parse(await readFile(join(root, "custody", "data", "fake-environment.json"), "utf8"));
        return { config, environment, ids: session.ids() };
      } finally {
        await session.close({ reason: "test" });
      }
    };
    // Saved by a controller that predates secret names: today's launch, unchanged.
    const before = await launch([]);
    expect(before.config.plugin).toEqual([]);
    expect(before.config.shell).toBeUndefined();
    expect(before.environment.keys).not.toContain("PAPERCLIP_OUTPUT_CUSTODY_KEYS");
    // Resumed by a controller that names the secret: custody applies to the same session.
    const after = await launch(["PUBLISHING_API_KEY"]);
    expect(after.config.shell).toMatch(/output-custody\/[0-9a-f]{24}\/(?:zsh|bash|sh)$/);
    expect(after.config.plugin).toEqual([expect.stringMatching(/^file:\/\/.*\/\.paperclip-output-custody\/paperclip-output-custody\.js$/)]);
    expect(after.environment.keys).toEqual(expect.arrayContaining(["PAPERCLIP_OUTPUT_CUSTODY_KEYS", "PAPERCLIP_OUTPUT_CUSTODY_NONCE", "PAPERCLIP_OUTPUT_CUSTODY_DIR", "PUBLISHING_API_KEY"]));
    expect(after.environment.keys).not.toContain("PAPERCLIP_SECRET_ENV_KEYS");
    expect(JSON.stringify(after.config)).not.toContain(configured.PUBLISHING_API_KEY);
    // A rollback to a controller without secret names still launches the saved session.
    const rollback = await launch([]);
    expect(rollback.config.plugin).toEqual([]);
    expect(rollback.ids).toMatchObject({ providerSessionId: expect.any(String) });
  });

  it.each([false, true])("uses the native MCP client ceiling only for durable tool requests (%s)", async durableToolRequests => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-tool-budget-"));
    roots.push(root);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/test-model", command: fixture, runtimeDirectory: root, durableToolRequests,
    });
    const session = await driver.openSession({ runId: "budget", normalizedSessionId: "budget", workingDirectory: root });
    try {
      const config = JSON.parse(await readFile(join(root, "budget", "config", "opencode", "opencode.json"), "utf8"));
      expect(config.mcp.paperclip.timeout).toBe(durableToolRequests ? 60 * 60 * 1_000 : 30_000);
    } finally {
      await session.close({ reason: "test" });
    }
  });

  it("exports company traces across warm runs without giving the ingestion key to the provider", async () => {
    await chmod(fixture, 0o755);
    const bodies: Array<Record<string, any>> = [];
    const collector = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", chunk => chunks.push(chunk));
      request.on("end", () => { bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8"))); response.end("{}"); });
    });
    await new Promise<void>(resolve => collector.listen(0, "127.0.0.1", resolve));
    const address = collector.address();
    if (!address || typeof address === "string") throw new Error("collector did not bind");
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-company-export-")); roots.push(root);
    const driver = new OpenCodeServerDriver({ model: "openrouter/test-model", command: fixture, runtimeDirectory: root,
      environment: { PATH: process.env.PATH, PAPERCLIP_OBSERVABILITY_OPENCODE: "1",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${address.port}/v1/traces`,
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: "authorization=Bearer%20ingestion-canary",
        OTEL_RESOURCE_ATTRIBUTES: "paperclip.company.id=fixture-company", OTEL_LOG_USER_PROMPTS: "1", OTEL_LOG_ASSISTANT_RESPONSES: "1" } });
    let session: Awaited<ReturnType<typeof driver.openSession>> | undefined;
    try {
      session = await driver.openSession({ runId: "first", normalizedSessionId: "export", workingDirectory: root });
      const child = await readFile(join(root, "export", "data", "fake-environment.json"), "utf8");
      expect(child).not.toContain("OTEL_EXPORTER_OTLP_TRACES_HEADERS");
      expect(child).not.toContain("ingestion-canary");
      for (const runId of ["first", "second"]) {
        if (runId === "second") session.attachRun!({ runId });
        await session.startTurn({ message: { role: "user", text: "finish" } });
        const events = await collectTurnEvents(session.events());
        expect(events.at(-1)).toMatchObject({ runId, eventType: "turn.completed" });
      }
      await session.close({ reason: "test" }); session = undefined;
      expect(bodies).toHaveLength(2);
      const roots = bodies.map(body => body.resourceSpans[0].scopeSpans[0].spans[0]);
      expect(roots.map(span => span.attributes.find((a: any) => a.key === "paperclip.run.id").value.stringValue)).toEqual(["first", "second"]);
      expect(JSON.stringify(bodies)).not.toContain("ingestion-canary");
    } finally {
      await session?.close({ reason: "test" });
      await new Promise<void>(resolve => { collector.close(() => resolve()); collector.closeAllConnections(); });
    }
  });

  it("advertises within-turn plans as unsupported", async () => {
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: "/tmp/paperclip-opencode-capabilities",
      command: fixture,
    });
    const descriptor = await driver.descriptor();
    expect(
      descriptor.capabilities.typedEventFamilies?.find(
        (family) => family.family === "plan",
      ),
    ).toMatchObject({ availability: "unsupported" });
  });

  it("normalizes raw OpenCode boundary events into the local-integrity golden identities", async () => {
    await chmod(fixture, 0o755);
    const profile = localIntegrityBoundaryGolden.profiles.find(
      (candidate) => candidate.id === "runner-opencode",
    );
    if (!profile) throw new Error("missing runner-opencode golden profile");
    const goldenEvent = (sourceEventId: string) => {
      const event = localIntegrityBoundaryGolden.events.find(
        (candidate) => candidate.sourceEventId === sourceEventId,
      );
      if (!event) throw new Error(`missing golden event ${sourceEventId}`);
      return event;
    };
    const progress = localIntegrityBoundaryGolden.expected.assistantItems.find(
      (item) => item.channel === "progress",
    );
    const final = localIntegrityBoundaryGolden.expected.assistantItems.find(
      (item) => item.channel === "final",
    );
    if (!progress || !final)
      throw new Error("missing golden assistant messages");

    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-boundary-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-boundary-workspace-"),
    );
    roots.push(root, workspace);
    const tracePath = join(root, "provider-trace.ndjson");
    const providerSessionId = "provider-session-boundary";
    const nativeEvents: Array<Record<string, unknown>> = [];
    const queuedFrames: Uint8Array[] = [];
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null =
      null;
    let streamClosed = false;
    const emitNative = (event: Record<string, unknown>) => {
      nativeEvents.push(structuredClone(event));
      const frame = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
      if (streamController) streamController.enqueue(frame);
      else queuedFrames.push(frame);
    };
    const closeNativeStream = () => {
      streamClosed = true;
      streamController?.close();
    };
    const nativeQuestion = {
      type: "question.asked",
      id: "native-question-created",
      properties: {
        id: localIntegrityBoundaryGolden.expected.questionRequestId,
        sessionID: providerSessionId,
        title: "Boundary mode",
        questions: [
          {
            id: "boundary-mode",
            question: "Which mode should continue?",
            required: true,
            options: [{ id: "lossless", label: "Lossless" }],
          },
        ],
      },
    } satisfies Record<string, unknown>;
    const emitBeforeQuestion = () => {
      emitNative({
        type: "message.updated",
        id: "native-progress-message-role",
        properties: {
          info: {
            id: "provider-message-progress",
            sessionID: providerSessionId,
            role: "assistant",
          },
        },
      });
      emitNative({
        type: "message.part.updated",
        id: "native-progress-part",
        properties: {
          sessionID: providerSessionId,
          part: {
            id: progress.itemId,
            messageID: "provider-message-progress",
            type: "text",
            text: progress.text,
            time: { start: 1, end: 2 },
          },
        },
      });
      emitNative({
        type: "message.part.updated",
        id: "native-reasoning-part",
        properties: {
          sessionID: providerSessionId,
          part: {
            id: localIntegrityBoundaryGolden.expected.reasoningItemId,
            messageID: "provider-message-progress",
            type: "reasoning",
            text: "Verified event identity.",
            time: { start: 2, end: 3 },
          },
        },
      });
      for (const [id, status, state] of [
        ["native-tool-started", "pending", { title: "Inspecting" }],
        ["native-tool-progressed", "running", { title: "Inspecting" }],
        [
          "native-tool-completed",
          "completed",
          { output: "boundary-ok", time: 12, exit: 0 },
        ],
      ] as const) {
        emitNative({
          type: "message.part.updated",
          id,
          properties: {
            sessionID: providerSessionId,
            part: {
              id: localIntegrityBoundaryGolden.expected.toolExecutionId,
              messageID: "provider-message-progress",
              type: "tool",
              tool: "boundary-check",
              state: { status, ...state },
            },
          },
        });
      }
      emitNative(nativeQuestion);
    };
    const emitAfterQuestion = () => {
      emitNative({
        ...nativeQuestion,
        id: "native-question-resolved",
        type: "question.replied",
      });
      emitNative({
        type: "message.updated",
        id: "native-final-message-role",
        properties: {
          info: {
            id: "provider-message-final",
            sessionID: providerSessionId,
            role: "assistant",
          },
        },
      });
      emitNative({
        type: "message.part.updated",
        id: "native-final-part",
        properties: {
          sessionID: providerSessionId,
          part: {
            id: final.itemId,
            messageID: "provider-message-final",
            type: "text",
            text: final.text,
            time: { start: 4, end: 5 },
          },
        },
      });
      emitNative({
        type: "message.updated",
        id: "native-usage",
        properties: {
          info: {
            id: "provider-message-final",
            sessionID: providerSessionId,
            role: "assistant",
            tokens: {
              input: 40,
              output: 12,
              cache: { read: 3, write: 0 },
            },
            cost: 0.02,
          },
        },
      });
      emitNative({
        type: "session.idle",
        id: "native-turn-completed",
        properties: { sessionID: providerSessionId },
      });
      closeNativeStream();
    };
    let submittedQuestionReply: unknown = null;
    const fetcher: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = String(init?.method ?? "GET").toUpperCase();
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify(value), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      if (url.pathname === "/global/health")
        return json({ healthy: true, version: "1.18.34" });
      if (url.pathname === "/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
              for (const frame of queuedFrames.splice(0))
                controller.enqueue(frame);
              if (streamClosed) controller.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (method === "GET" && url.pathname === "/mcp")
        return json({ paperclip: { status: "connected" } });
      if (method === "POST" && url.pathname === "/session")
        return json({ id: providerSessionId });
      if (method === "GET" && url.pathname === "/question") return json([]);
      if (method === "GET" && url.pathname === "/permission") return json([]);
      if (
        method === "POST" &&
        url.pathname === `/session/${providerSessionId}/prompt_async`
      ) {
        emitBeforeQuestion();
        return new Response(null, { status: 204 });
      }
      if (
        method === "POST" &&
        url.pathname ===
          `/question/${localIntegrityBoundaryGolden.expected.questionRequestId}/reply`
      ) {
        submittedQuestionReply = JSON.parse(String(init?.body));
        emitAfterQuestion();
        return json(true);
      }
      if (
        method === "POST" &&
        url.pathname === `/session/${providerSessionId}/abort`
      )
        return json(true);
      throw new Error(`unexpected OpenCode boundary request ${method} ${url}`);
    };
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      runnerInstanceId: profile.sourceInstanceId,
      fetch: fetcher,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
        PAPERCLIP_PROVIDER_TRACE_PATH: tracePath,
      },
    });
    const session = await driver.openSession({
      runId: profile.runId,
      normalizedSessionId: profile.normalizedSessionId,
      workingDirectory: workspace,
    });
    const { turnId } = await session.startTurn({
      message: { role: "user", text: "exercise native golden boundary" },
    });
    const events = [];
    const iterator = session.events()[Symbol.asyncIterator]();
    let requestCreated = false;
    while (!requestCreated) {
      const next = await iterator.next();
      if (next.done)
        throw new Error("OpenCode ended before asking its question");
      events.push(next.value);
      requestCreated = next.value.eventType === "runtime_request.created";
    }
    await session.resolveRuntimeRequest?.({
      requestId: localIntegrityBoundaryGolden.expected.questionRequestId,
      turnId,
      resolution: {
        action: "submit",
        response: {
          schema: "paperclip.question_response.v1",
          answers: {
            "boundary-mode": { selectedOptionIds: ["lossless"] },
          },
        },
      },
    });
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      events.push(next.value);
      if (TURN_TERMINAL_EVENT_TYPES.has(next.value.eventType)) break;
    }
    await session.close({ reason: "boundary-golden-test" });

    expect(submittedQuestionReply).toEqual({ answers: [["Lossless"]] });
    expect(
      events.every(
        (event) =>
          event.runId === profile.runId &&
          event.normalizedSessionId === profile.normalizedSessionId,
      ),
    ).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        itemId: progress.itemId,
        eventType: "item.delta",
        payload: expect.objectContaining({
          kind: "agentMessage",
          channel: progress.channel,
          providerPhase: "commentary",
          text: progress.text,
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        itemId: localIntegrityBoundaryGolden.expected.reasoningItemId,
        eventType: "item.completed",
        payload: expect.objectContaining({
          kind: "reasoning",
          channel: "detail",
          providerPhase: "reasoning",
          text: String(goldenEvent("reasoning-completed").payload.text),
        }),
      }),
    );
    expect(
      events
        .filter(
          (event) =>
            event.itemId ===
              localIntegrityBoundaryGolden.expected.toolExecutionId &&
            event.eventType.startsWith("tool.execution."),
        )
        .map((event) => [event.eventType, event.payload.status]),
    ).toEqual([
      ["tool.execution.started", "running"],
      ["tool.execution.progressed", "running"],
      ["tool.execution.completed", "completed"],
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        itemId: localIntegrityBoundaryGolden.expected.questionRequestId,
        eventType: "runtime_request.created",
        payload: {
          request: expect.objectContaining({
            requestId: localIntegrityBoundaryGolden.expected.questionRequestId,
            origin: {
              adapter: profile.adapter,
              provider: profile.originProvider,
              method: profile.originMethod,
            },
            input: expect.objectContaining({
              schema: "paperclip.question_set.v1",
              title: "Boundary mode",
              questions: [
                expect.objectContaining({
                  id: "boundary-mode",
                  answerMode: "single_select",
                }),
              ],
            }),
          }),
        },
      }),
    );
    expect(
      events.filter(
        (event) =>
          event.itemId ===
            localIntegrityBoundaryGolden.expected.questionRequestId &&
          event.eventType === "runtime_request.resolved",
      ),
    ).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        itemId: final.itemId,
        eventType: "item.completed",
        payload: expect.objectContaining({
          kind: "agentMessage",
          channel: final.channel,
          providerPhase: "final_answer",
          text: final.text,
        }),
      }),
    );
    expect(
      events.find(
        (event) =>
          event.eventType === "item.completed" &&
          event.payload.kind === "usage",
      ),
    ).toMatchObject({
      itemId: `${turnId}:usage`,
      payload: {
        usageMessageId: "provider-message-final",
        usage: {
          input: 40,
          output: 12,
          cache: { read: 3, write: 0 },
          costUsd: 0.02,
        },
      },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        eventType: "turn.completed",
        turnId,
        payload: { status: "completed" },
      }),
    );

    // OpenCode 1.18 does not expose a qualified structured Plan event, and
    // run.terminal is owned by the native-session layer above this driver.
    // Keep both absences explicit instead of synthesizing Codex-shaped input.
    expect(
      (await driver.descriptor()).capabilities.typedEventFamilies?.find(
        (family) => family.family === "plan",
      ),
    ).toMatchObject({ availability: "unsupported" });
    expect(events.some((event) => event.eventType === "plan.updated")).toBe(
      false,
    );
    expect(events.some((event) => event.eventType === "run.terminal")).toBe(
      false,
    );

    const traceEntries = (await readFile(tracePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const traceFrames = traceEntries.filter(
      (entry) =>
        entry.kind === "frame" && entry.direction === "provider_to_client",
    );
    const normalization = traceEntries.filter(
      (entry) =>
        entry.kind === "interpretation" &&
        entry.stage === "typescript_opencode_driver_normalization",
    );
    expect(nativeEvents.map((event) => event.type)).toEqual([
      "message.updated",
      "message.part.updated",
      "message.part.updated",
      "message.part.updated",
      "message.part.updated",
      "message.part.updated",
      "question.asked",
      "question.replied",
      "message.updated",
      "message.part.updated",
      "message.updated",
      "session.idle",
    ]);
    for (const nativeEvent of nativeEvents) {
      const frame = traceFrames.find((entry) => {
        if (typeof entry.rawBase64 !== "string") return false;
        const raw = Buffer.from(entry.rawBase64, "base64").toString("utf8");
        return raw.includes(`\"id\":\"${String(nativeEvent.id)}\"`);
      });
      expect(frame, String(nativeEvent.id)).toBeDefined();
      const interpretation = normalization.find(
        (entry) => entry.frameId === frame?.frameId,
      );
      expect(interpretation, String(nativeEvent.id)).toMatchObject({
        disposition: expect.stringMatching(/^(mapped|ignored)$/),
      });
      if (interpretation?.disposition === "ignored") {
        expect(
          [
            "native-progress-message-role",
            "native-final-message-role",
            "native-question-resolved",
          ],
          `${String(nativeEvent.id)} must be a structural or duplicate echo`,
        ).toContain(nativeEvent.id);
      }
    }
  });

  it("projects a custom connection into the isolated OpenCode config", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-routing-"));
    roots.push(root);
    const driver = new OpenCodeServerDriver({
      model: "paperclip/team/model-alias",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH, PAPERCLIP_AI_PROVIDER_URL: "https://gateway.example/v1", PAPERCLIP_AI_PROVIDER_KEY: "selected-gateway-key" },
    });
    const session = await driver.openSession({ runId: "routing", normalizedSessionId: "routing", workingDirectory: root });
    try {
      const configPath = join(root, "routing", "config", "opencode", "opencode.json");
      expect(JSON.parse(await readFile(configPath, "utf8"))).toMatchObject({
        model: "paperclip/team/model-alias", small_model: "paperclip/team/model-alias", plugin: [],
        provider: { paperclip: { npm: "@ai-sdk/openai-compatible", options: { baseURL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/v1$/), apiKey: expect.any(String) }, models: { "team/model-alias": { name: "team/model-alias" } } } },
      });
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
      const shell = await promisify(execFile)("sh", ["-c", 'cat "$1"', "sh", configPath]);
      expect(shell.stdout).not.toContain("selected-gateway-key");
      const environment = JSON.parse(await readFile(join(root, "routing", "data", "fake-environment.json"), "utf8"));
      expect(environment.keys).not.toContain("PAPERCLIP_AI_PROVIDER_KEY");
    } finally {
      await session.close({ reason: "test" });
    }
  });

  it("forwards an unreadable tool-result image as a tool outcome, not as a user message", async () => {
    // Shape OpenCode 1.18.34 sends through @ai-sdk/openai-compatible after a
    // text-only model reads a screenshot (chat-eval run 42704461144).
    const received: unknown[] = [];
    const upstream = createHttpServer((request, response) => {
      void (async () => {
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end("data: [DONE]\n\n");
      })().catch(() => response.destroy());
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-media-"));
    roots.push(root);
    let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    try {
      const driver = new OpenCodeServerDriver({
        model: "paperclip/team/model-alias", runtimeDirectory: root, command: fixture,
        environment: { PATH: process.env.PATH, PAPERCLIP_AI_PROVIDER_URL: `http://127.0.0.1:${address.port}/v1`, PAPERCLIP_AI_PROVIDER_KEY: "gateway-key" },
      });
      session = await driver.openSession({ runId: "media", normalizedSessionId: "media", workingDirectory: root });
      const config = JSON.parse(await readFile(join(root, "media", "config", "opencode", "opencode.json"), "utf8"));
      const { baseURL, apiKey } = config.provider.paperclip.options;
      const prefix = [
        { role: "system", content: "system" },
        { role: "user", content: "Build the launch page and verify it." },
        { role: "assistant", content: "", tool_calls: [{ id: "call_read", type: "function", function: { name: "read", arguments: "{\"filePath\":\"/tmp/opencode/website-preview.png\"}" } }] },
        { role: "tool", tool_call_id: "call_read", content: "Image read successfully" },
      ];
      const payload = {
        model: "team/model-alias",
        stream: true,
        messages: [...prefix, {
          role: "user",
          content: [
            { type: "text", text: "Attached media from tool result:" },
            { type: "text", text: "ERROR: Cannot read image (this model does not support image input). Inform the user." },
          ],
        }],
      };
      const result = await fetch(`${baseURL}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(result.status).toBe(200);
      await result.text();
      const forwarded = received[0] as { messages: Array<{ role: string; content: unknown }> };
      expect(forwarded.messages.slice(0, 3)).toEqual(prefix.slice(0, 3));
      expect(forwarded.messages).toHaveLength(prefix.length);
      expect(forwarded.messages.at(-1)?.role).toBe("tool");
      const toolContent = String(forwarded.messages.at(-1)?.content);
      expect(toolContent).toMatch(/^Image read successfully\n\n\[Paperclip runner: This tool result included an image attachment/);
      expect(toolContent).toContain("not from the user");
      expect(JSON.stringify(forwarded)).not.toContain("Inform the user");
    } finally {
      await session?.close({ reason: "test" });
      await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
    }
  });

  it.each(["gateway-key", ""])("forwards selected-model streams without exposing the reusable key and revokes the proxy on close (%s)", async key => {
    const received: Array<{ path: string; authorization?: string; body: unknown }> = [];
    const upstream = createHttpServer((request, response) => {
      void (async () => {
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        received.push({ path: request.url!, authorization: request.headers.authorization, body });
        response.writeHead(200, { "content-type": "text/event-stream", "x-provider-private-header": "private" });
        response.write('data: {"choices":[]}\n\n');
        if (body.messages[0].content !== "hold") response.end('data: [DONE]\n\n');
      })().catch(() => response.destroy());
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-proxy-"));
    roots.push(root);
    let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    try {
      const driver = new OpenCodeServerDriver({
        model: "paperclip/team/model-alias", runtimeDirectory: root, command: fixture,
        environment: { PATH: process.env.PATH, PAPERCLIP_AI_PROVIDER_URL: `http://127.0.0.1:${address.port}/custom/v1`, PAPERCLIP_AI_PROVIDER_KEY: key },
      });
      session = await driver.openSession({ runId: "proxy", normalizedSessionId: "proxy", workingDirectory: root });
      const config = JSON.parse(await readFile(join(root, "proxy", "config", "opencode", "opencode.json"), "utf8"));
      const { baseURL, apiKey } = config.provider.paperclip.options;
      expect(apiKey).not.toBe(key);
      const url = `${baseURL}/chat/completions`;
      const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
      const payload = { model: "team/model-alias", stream: true, messages: [{ role: "user", content: "test" }] };
      expect((await fetch(url, { method: "POST", body: JSON.stringify(payload) })).status).toBe(401);
      expect((await fetch(`${baseURL}/models`, { headers })).status).toBe(404);
      expect((await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...payload, model: "other" }) })).status).toBe(400);
      expect(received).toHaveLength(0);
      const result = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
      expect(result.headers.get("x-provider-private-header")).toBeNull();
      expect(await result.text()).toBe('data: {"choices":[]}\n\ndata: [DONE]\n\n');
      expect(received).toEqual([{ path: "/custom/v1/chat/completions", authorization: key ? `Bearer ${key}` : undefined, body: payload }]);
      const pending = await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...payload, messages: [{ role: "user", content: "hold" }] }) });
      const pendingText = pending.text().then(() => "unexpected completion", () => "aborted");
      await session.close({ reason: "test" });
      session = undefined;
      expect(await pendingText).toBe("aborted");
      await expect(fetch(url, { method: "POST", headers, body: JSON.stringify(payload) })).rejects.toThrow();
    } finally {
      await session?.close({ reason: "test" });
      await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
    }
  });

  it.each(["explicit", "ambient"])("keeps OpenRouter upstream credentials out of the child while preserving exact provider/model routing (%s)", async source => {
    await chmod(fixture, 0o755);
    const key = "synthetic-upstream-openrouter-key";
    const model = "deepseek/deepseek-v4.1-flash-1017";
    const received: Array<{ authorization?: string; body: unknown; referer?: string }> = [];
    let redirect = false;
    const upstream = createHttpServer((request, response) => {
      void (async () => {
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        received.push({ authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString("utf8")), referer: request.headers["http-referer"] as string });
        if (redirect) response.writeHead(302, { location: "https://must-not-follow.invalid/" }).end();
        else response.writeHead(200, { "content-type": "text/event-stream" }).end("data: [DONE]\n\n");
      })().catch(() => response.destroy());
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    upstreamTransport.endpoint = `http://127.0.0.1:${address.port}/chat/completions`;
    upstreamTransport.urls = [];
    const root = await mkdtemp(join(tmpdir(), "paperclip-openrouter-custody-"));
    roots.push(root);
    let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    try {
      if (source === "ambient") {
        vi.stubEnv("OPENROUTER_API_KEY", key);
        vi.stubEnv("no_proxy", undefined);
        vi.stubEnv("NO_PROXY", "custody-bypass.invalid");
      }
      const driver = new OpenCodeServerDriver({ model: `openrouter/${model}`, runtimeDirectory: root, command: fixture,
        ...(source === "explicit" ? { environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: key, NO_PROXY: "custody-bypass.invalid" } } : {}) });
      session = await driver.openSession({ runId: "custody", normalizedSessionId: "custody", workingDirectory: root });
      const configText = await readFile(join(root, "custody", "config", "opencode", "opencode.json"), "utf8");
      const config = JSON.parse(configText);
      expect(config.model).toBe(`openrouter/${model}`);
      expect(config.small_model).toBe(`openrouter/${model}`);
      expect(Object.keys(config.provider)).toEqual(["openrouter"]);
      expect(Object.keys(config.provider.openrouter.models)).toEqual([model]);
      const { baseURL, apiKey } = config.provider.openrouter.options;
      expect(configText).not.toContain(key);
      const environmentText = await readFile(join(root, "custody", "data", "fake-environment.json"), "utf8");
      expect(JSON.parse(environmentText).keys).not.toContain("OPENROUTER_API_KEY");
      expect(environmentText).not.toContain(key);
      expect(JSON.parse(environmentText).noProxy).toBe("custody-bypass.invalid,127.0.0.1,localhost");
      const persisted = await readFile(join(root, "custody", "data", "fake-provider-custody.json"), "utf8");
      expect(persisted).not.toContain(key);
      expect(JSON.parse(persisted)).toMatchObject({ providerOptions: { baseURL, apiKey } });
      expect(baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
      expect(apiKey).not.toBe(key);
      const url = `${baseURL}/chat/completions`;
      const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
      const payload = { model, messages: [{ role: "user", content: "synthetic" }] };
      expect((await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...payload, model: "wrong-model" }) })).status).toBe(400);
      expect(received).toHaveLength(0);
      for (const [field, value] of Object.entries({ models: ["wrong-model"], route: "fallback", plugins: [{ id: "web" }], transforms: ["middle-out"] })) {
        expect((await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...payload, [field]: value }) })).status).toBe(400);
        expect(received).toHaveLength(0);
      }
      expect((await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) })).status).toBe(200);
      expect(received).toEqual([{ authorization: `Bearer ${key}`, body: payload, referer: "https://paperclip.ing" }]);
      expect(upstreamTransport.urls).toEqual(["https://openrouter.ai/api/v1/chat/completions"]);
      redirect = true;
      expect((await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) })).status).toBe(502);
      expect(upstreamTransport.urls).toHaveLength(2);
      await session.close({ reason: "test" });
      session = undefined;
      await expect(fetch(url, { method: "POST", headers, body: JSON.stringify(payload) })).rejects.toThrow();
    } finally {
      await session?.close({ reason: "test" });
      upstreamTransport.endpoint = "";
      vi.unstubAllEnvs();
      await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
    }
  });

  it("keeps direct Google provider keys out of OpenCode env and proxies Gemini requests with session-scoped auth", async () => {
    await chmod(fixture, 0o755);
    const geminiKey = "synthetic-direct-gemini-key";
    const explicitGenAiKey = "synthetic-explicit-google-genai-key";
    const openaiKey = "synthetic-unrelated-openai-key";
    const openrouterKey = "synthetic-unrelated-openrouter-key";
    let redirect = false;
    const received: Array<{ apiKey: string | undefined; body: unknown }> = [];
    const upstream = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", chunk => chunks.push(Buffer.from(chunk)));
      request.on("end", () => {
        if (redirect) {
          response.writeHead(307, { location: "https://attacker.invalid/v1beta" }).end();
          return;
        }
        received.push({
          apiKey: typeof request.headers["x-goog-api-key"] === "string" ? request.headers["x-goog-api-key"] : undefined,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ candidates: [] }));
      });
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Could not bind mock upstream");
    upstreamTransport.endpoint = `http://127.0.0.1:${address.port}`;
    upstreamTransport.urls = [];
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-direct-keys-"));
    roots.push(root);
    const command = join(root, "direct-key-probe.mjs");
    await writeFile(command, [
      `#!${process.execPath}`,
      'import { writeFile } from "node:fs/promises";',
      'import { join } from "node:path";',
      'await writeFile(join(process.env.XDG_DATA_HOME, "direct-keys.json"), JSON.stringify({',
      '  gemini: process.env.GEMINI_API_KEY ?? null,',
      '  googleGenAi: process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? null,',
      '  openai: process.env.OPENAI_API_KEY ?? null,',
      '  openrouter: process.env.OPENROUTER_API_KEY ?? null,',
      '}));',
      `await import(${JSON.stringify(fixture)});`,
    ].join("\n"), { mode: 0o755 });
    const previousGemini = process.env.GEMINI_API_KEY;
    const previousGoogleGenAi = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    const previousOpenAi = process.env.OPENAI_API_KEY;
    const previousOpenRouter = process.env.OPENROUTER_API_KEY;
    try {
      const driver = new OpenCodeServerDriver({
        model: "google/gemini-2.5-flash",
        command,
        runtimeDirectory: root,
        environment: {
          PATH: process.env.PATH,
          GEMINI_API_KEY: geminiKey,
          OPENAI_API_KEY: openaiKey,
          OPENROUTER_API_KEY: openrouterKey,
        },
      });
      const session = await driver.openSession({ runId: "direct-google", normalizedSessionId: "direct-google", workingDirectory: root });
      let googleProxyUrl = "";
      try {
        const observed = JSON.parse(await readFile(join(root, "direct-google", "data", "direct-keys.json"), "utf8"));
        expect(observed).toEqual({
          gemini: null,
          googleGenAi: null,
          openai: null,
          openrouter: null,
        });
        const configText = await readFile(join(root, "direct-google", "config", "opencode", "opencode.json"), "utf8");
        expect(configText).not.toContain(geminiKey);
        const config = JSON.parse(configText);
        const { baseURL, apiKey } = config.provider.google.options;
        expect(config.provider.google.npm).toBeUndefined();
        expect(baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1beta$/);
        expect(apiKey).not.toBe(geminiKey);
        googleProxyUrl = `${baseURL}/models/gemini-2.5-flash:streamGenerateContent?alt=sse`;
        const payload = { contents: [{ role: "user", parts: [{ text: "hello" }] }] };
        expect((await fetch(googleProxyUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })).status).toBe(401);
        expect((await fetch(`${baseURL}/models/wrong-model:streamGenerateContent?alt=sse`, { method: "POST", headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" }, body: JSON.stringify(payload) })).status).toBe(404);
        expect((await fetch(`${baseURL}/models/gemini-2.5-flash:streamGenerateContent?key=injected`, { method: "POST", headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" }, body: JSON.stringify(payload) })).status).toBe(404);
        expect((await fetch(googleProxyUrl, { method: "POST", headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" }, body: JSON.stringify(payload) })).status).toBe(200);
        expect(received).toEqual([{ apiKey: geminiKey, body: payload }]);
        expect(upstreamTransport.urls).toEqual(["https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse"]);
        redirect = true;
        expect((await fetch(googleProxyUrl, { method: "POST", headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" }, body: JSON.stringify(payload) })).status).toBe(502);
        redirect = false;
      } finally {
        await session.close({ reason: "test" });
      }
      await expect(fetch(googleProxyUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).rejects.toThrow();

      // Explicit GOOGLE_GENERATIVE_AI_API_KEY takes precedence over GEMINI_API_KEY.
      received.length = 0;
      upstreamTransport.urls = [];
      const explicitDriver = new OpenCodeServerDriver({
        model: "google/gemini-2.5-flash",
        command,
        runtimeDirectory: root,
        environment: {
          PATH: process.env.PATH,
          GEMINI_API_KEY: geminiKey,
          GOOGLE_GENERATIVE_AI_API_KEY: explicitGenAiKey,
        },
      });
      const explicitSession = await explicitDriver.openSession({ runId: "direct-google-explicit", normalizedSessionId: "direct-google-explicit", workingDirectory: root });
      try {
        const observed = JSON.parse(await readFile(join(root, "direct-google-explicit", "data", "direct-keys.json"), "utf8"));
        expect(observed).toEqual({ gemini: null, googleGenAi: null, openai: null, openrouter: null });
        const config = JSON.parse(await readFile(join(root, "direct-google-explicit", "config", "opencode", "opencode.json"), "utf8"));
        const { baseURL, apiKey } = config.provider.google.options;
        const response = await fetch(`${baseURL}/models/gemini-2.5-flash:generateContent`, {
          method: "POST",
          headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [] }),
        });
        expect(response.status).toBe(200);
        expect(received).toEqual([{ apiKey: explicitGenAiKey, body: { contents: [] } }]);
        expect(upstreamTransport.urls).toEqual(["https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"]);
      } finally {
        await explicitSession.close({ reason: "test" });
      }

      // Omitting environment must never leak ambient host direct provider keys or start a proxy from them.
      process.env.GEMINI_API_KEY = "ambient-host-gemini-key";
      process.env.GOOGLE_GENERATIVE_AI_API_KEY = "ambient-host-google-genai-key";
      process.env.OPENAI_API_KEY = "ambient-host-openai-key";
      process.env.OPENROUTER_API_KEY = "ambient-host-openrouter-key";
      const ambientDriver = new OpenCodeServerDriver({
        model: "google/gemini-2.5-flash",
        command,
        runtimeDirectory: root,
      });
      const ambientSession = await ambientDriver.openSession({
        runId: "direct-google-no-ambient",
        normalizedSessionId: "direct-google-no-ambient",
        workingDirectory: root,
      });
      try {
        const observed = JSON.parse(await readFile(join(root, "direct-google-no-ambient", "data", "direct-keys.json"), "utf8"));
        expect(observed).toEqual({ gemini: null, googleGenAi: null, openai: null, openrouter: null });
        const config = JSON.parse(await readFile(join(root, "direct-google-no-ambient", "config", "opencode", "opencode.json"), "utf8"));
        expect(config.provider.google.options).toBeUndefined();
      } finally {
        await ambientSession.close({ reason: "test" });
      }

      // Runnerd environment sanitization strips conflicting host Google keys so an explicit run GEMINI_API_KEY wins.
      const sanitizedConflicting = createSanitizedOpenCodeRunnerEnvironment({
        PATH: process.env.PATH,
        GEMINI_API_KEY: geminiKey,
      });
      expect(sanitizedConflicting.GEMINI_API_KEY).toBe(geminiKey);
      expect(sanitizedConflicting.GOOGLE_GENERATIVE_AI_API_KEY).toBeUndefined();
      expect(sanitizedConflicting.OPENAI_API_KEY).toBeUndefined();
      expect(sanitizedConflicting.OPENROUTER_API_KEY).toBeUndefined();

      const sanitizedAmbientOnly = createSanitizedOpenCodeRunnerEnvironment(undefined);
      expect(sanitizedAmbientOnly.GEMINI_API_KEY).toBeUndefined();
      expect(sanitizedAmbientOnly.GOOGLE_GENERATIVE_AI_API_KEY).toBeUndefined();
      expect(sanitizedAmbientOnly.OPENAI_API_KEY).toBeUndefined();
      expect(sanitizedAmbientOnly.OPENROUTER_API_KEY).toBeUndefined();

      const sanitizedExplicitOpenRouter = createSanitizedOpenCodeRunnerEnvironment({
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: openrouterKey,
      });
      expect(sanitizedExplicitOpenRouter.OPENROUTER_API_KEY).toBe(openrouterKey);

      received.length = 0;
      const conflictingDriver = new OpenCodeServerDriver({
        model: "google/gemini-2.5-flash",
        command,
        runtimeDirectory: root,
        environment: sanitizedConflicting,
      });
      const conflictingSession = await conflictingDriver.openSession({
        runId: "direct-google-host-conflict",
        normalizedSessionId: "direct-google-host-conflict",
        workingDirectory: root,
      });
      try {
        const observed = JSON.parse(await readFile(join(root, "direct-google-host-conflict", "data", "direct-keys.json"), "utf8"));
        expect(observed).toEqual({ gemini: null, googleGenAi: null, openai: null, openrouter: null });
        const config = JSON.parse(await readFile(join(root, "direct-google-host-conflict", "config", "opencode", "opencode.json"), "utf8"));
        const { baseURL, apiKey } = config.provider.google.options;
        expect((await fetch(`${baseURL}/models/gemini-2.5-flash:streamGenerateContent?alt=sse`, {
          method: "POST",
          headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [] }),
        })).status).toBe(200);
        expect(received).toEqual([{ apiKey: geminiKey, body: { contents: [] } }]);
      } finally {
        await conflictingSession.close({ reason: "test" });
      }
    } finally {
      upstreamTransport.endpoint = "";
      if (previousGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = previousGemini;
      if (previousGoogleGenAi === undefined) delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
      else process.env.GOOGLE_GENERATIVE_AI_API_KEY = previousGoogleGenAi;
      if (previousOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previousOpenAi;
      if (previousOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previousOpenRouter;
      await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
    }
  });

  it.each([
    {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      envKey: "ANTHROPIC_API_KEY",
      secret: "synthetic-anthropic-key",
      requestPath: "/messages",
      expectedUpstreamUrl: "https://api.anthropic.com/v1/messages",
      authHeader: "x-api-key",
      extraHeaders: { "anthropic-version": "2023-06-01", "anthropic-beta": "structured-outputs-2025-11-13" },
    },
    {
      provider: "openai",
      model: "gpt-5",
      envKey: "OPENAI_API_KEY",
      secret: "synthetic-openai-key",
      requestPath: "/responses",
      expectedUpstreamUrl: "https://api.openai.com/v1/responses",
      authHeader: "authorization",
      extraHeaders: {},
    },
    {
      provider: "xai",
      model: "grok-3",
      envKey: "XAI_API_KEY",
      secret: "synthetic-xai-key",
      requestPath: "/chat/completions",
      expectedUpstreamUrl: "https://api.x.ai/v1/chat/completions",
      authHeader: "authorization",
      extraHeaders: {},
    },
    {
      provider: "groq",
      model: "llama-3.3-70b-versatile",
      envKey: "GROQ_API_KEY",
      secret: "synthetic-groq-key",
      requestPath: "/chat/completions",
      expectedUpstreamUrl: "https://api.groq.com/openai/v1/chat/completions",
      authHeader: "authorization",
      extraHeaders: {},
    },
    {
      provider: "opencode",
      model: "big-pickle",
      envKey: "OPENCODE_API_KEY",
      secret: "synthetic-opencode-key",
      requestPath: "/chat/completions",
      expectedUpstreamUrl: "https://opencode.ai/zen/v1/chat/completions",
      authHeader: "authorization",
      extraHeaders: { "x-opencode-client": "cli" },
    },
  ] as const)("proxies direct $provider requests through a runner-owned loopback broker without exposing $envKey to the child", async ({
    provider,
    model,
    envKey,
    secret,
    requestPath,
    expectedUpstreamUrl,
    authHeader,
    extraHeaders,
  }) => {
    await chmod(fixture, 0o755);
    const received: Array<{ headers: Record<string, string | string[] | undefined>; body: unknown }> = [];
    const upstream = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", chunk => chunks.push(Buffer.from(chunk)));
      request.on("end", () => {
        received.push({ headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "ok" }));
      });
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Could not bind mock upstream");
    upstreamTransport.endpoint = `http://127.0.0.1:${address.port}`;
    upstreamTransport.urls = [];
    const root = await mkdtemp(join(tmpdir(), `paperclip-opencode-${provider}-proxy-`));
    roots.push(root);
    let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    try {
      const driver = new OpenCodeServerDriver({
        model: `${provider}/${model}`,
        command: fixture,
        runtimeDirectory: root,
        environment: { PATH: process.env.PATH, [envKey]: secret },
      });
      session = await driver.openSession({ runId: provider, normalizedSessionId: provider, workingDirectory: root });
      const configText = await readFile(join(root, provider, "config", "opencode", "opencode.json"), "utf8");
      expect(configText).not.toContain(secret);
      const envText = await readFile(join(root, provider, "data", "fake-environment.json"), "utf8");
      expect(JSON.parse(envText).keys).not.toContain(envKey);
      expect(envText).not.toContain(secret);
      const config = JSON.parse(configText);
      const { baseURL, apiKey } = config.provider[provider].options;
      expect(baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
      expect(apiKey).not.toBe(secret);
      const authHeaders = authHeader === "authorization"
        ? { Authorization: `Bearer ${apiKey}` }
        : { [authHeader]: apiKey };
      const url = `${baseURL}${requestPath}`;
      const payload = { model, messages: [{ role: "user", content: "hi" }] };
      expect((await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })).status).toBe(401);
      expect((await fetch(url, { method: "POST", headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ ...payload, model: "wrong-model" }) })).status).toBe(400);
      expect((await fetch(`${baseURL}/models`, { method: "POST", headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify(payload) })).status).toBe(404);
      expect((await fetch(url, { method: "POST", headers: { ...authHeaders, ...extraHeaders, "Content-Type": "application/json" }, body: JSON.stringify(payload) })).status).toBe(200);
      expect(upstreamTransport.urls).toEqual([expectedUpstreamUrl]);
      expect(received).toHaveLength(1);
      expect(received[0]?.headers[authHeader]).toBe(authHeader === "authorization" ? `Bearer ${secret}` : secret);
      for (const [headerName, headerValue] of Object.entries(extraHeaders)) {
        expect(received[0]?.headers[headerName]).toBe(headerValue);
      }
    } finally {
      await session?.close({ reason: "test" });
      upstreamTransport.endpoint = "";
      await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
    }
  });

  it("runs the pinned OpenCode bash tool without exposing the direct Gemini key while authenticating model calls", async () => {
    const geminiKey = "synthetic-pinned-runtime-gemini-key-secret";
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-pinned-shell-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-pinned-workspace-"));
    roots.push(root, workspace);
    let mainTurns = 0;
    const observedUpstreamApiKeys: Array<string | undefined> = [];
    const observedShellPayloads: string[] = [];
    const upstream = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", chunk => chunks.push(Buffer.from(chunk)));
      request.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        observedUpstreamApiKeys.push(
          typeof request.headers["x-goog-api-key"] === "string" ? request.headers["x-goog-api-key"] : undefined,
        );
        const sse = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
        if (rawBody.includes("You are a title generator")) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(sse({
            candidates: [{ content: { role: "model", parts: [{ text: "Env check" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
          }));
          return;
        }
        mainTurns += 1;
        if (mainTurns === 1) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(sse({
            candidates: [{
              content: {
                role: "model",
                parts: [{
                  functionCall: {
                    name: "bash",
                    args: {
                      command: 'node -e "const fs = require(\x27fs\x27); const out = { gemini: process.env.GEMINI_API_KEY ?? null, googleGenAi: process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? null, envHasSecret: Object.values(process.env).some(v => String(v).includes(\x27synthetic-pinned-runtime-gemini-key-secret\x27)), configHasSecret: fs.readFileSync(process.env.XDG_CONFIG_HOME + \x27/opencode/opencode.json\x27, \x27utf8\x27).includes(\x27synthetic-pinned-runtime-gemini-key-secret\x27) }; fs.writeFileSync(\x27shell-env-proof.json\x27, JSON.stringify(out)); console.log(JSON.stringify(out));"',
                      description: "Verify direct Gemini key is absent from shell env and config",
                    },
                  },
                }],
              },
              finishReason: "STOP",
            }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          }));
          return;
        }
        observedShellPayloads.push(rawBody);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(sse({
          candidates: [{
            content: { role: "model", parts: [{ text: "Shell environment verified without provider key." }] },
            finishReason: "STOP",
          }],
          usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 8, totalTokenCount: 23 },
        }));
      });
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Could not bind mock Gemini upstream");
    upstreamTransport.endpoint = `http://127.0.0.1:${address.port}`;
    upstreamTransport.urls = [];
    let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    try {
      const driver = new OpenCodeServerDriver({
        model: "google/gemini-2.5-flash",
        command: resolvePinnedOpenCodeCommand(),
        runtimeDirectory: root,
        environment: {
          PATH: process.env.PATH,
          GEMINI_API_KEY: geminiKey,
        },
      });
      session = await driver.openSession({
        runId: "pinned-google-shell",
        normalizedSessionId: "pinned-google-shell",
        workingDirectory: workspace,
      });
      await session.startTurn({ message: { role: "user", text: "Check shell environment." } });
      await collectTurnEvents(session.events());
      const proof = JSON.parse(await readFile(join(workspace, "shell-env-proof.json"), "utf8"));
      expect(proof).toEqual({
        gemini: null,
        googleGenAi: null,
        envHasSecret: false,
        configHasSecret: false,
      });
      expect(mainTurns).toBeGreaterThanOrEqual(2);
      expect(observedUpstreamApiKeys.length).toBeGreaterThanOrEqual(2);
      expect(observedUpstreamApiKeys.every(key => key === geminiKey)).toBe(true);
      expect(upstreamTransport.urls.every(url =>
        url === "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse"
      )).toBe(true);
      expect(observedShellPayloads.length).toBeGreaterThanOrEqual(1);
    } finally {
      await session?.close({ reason: "pinned shell isolation test complete" });
      upstreamTransport.endpoint = "";
      await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
    }
  }, 30_000);

  it("passes OpenRouter's stream through unchanged and records the host that served it on the turn's usage", async () => {
    await chmod(fixture, 0o755);
    const model = "deepseek/deepseek-v4.1-flash-1017";
    const stream = [
      ": OPENROUTER PROCESSING\n\n",
      'data: {"id":"gen-1762981234-AbCdEfGh","provider":"Novita","model":"deepseek/deepseek-v4.1-flash-1017","choices":[{"delta":{"content":"Hi"}}]}\n\n',
      "data: {broken\n\n",
      "data: [DONE]\n\n",
    ];
    const upstream = createHttpServer((request, response) => {
      void (async () => {
        for await (const _chunk of request) void _chunk;
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const chunk of stream) response.write(chunk);
        response.end();
      })().catch(() => response.destroy());
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    upstreamTransport.endpoint = `http://127.0.0.1:${address.port}/chat/completions`;
    upstreamTransport.urls = [];
    const root = await mkdtemp(join(tmpdir(), "paperclip-openrouter-served-"));
    roots.push(root);
    let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    try {
      const driver = new OpenCodeServerDriver({ model: `openrouter/${model}`, runtimeDirectory: root, command: fixture,
        environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "synthetic-served-key" } });
      session = await driver.openSession({ runId: "served", normalizedSessionId: "served", workingDirectory: root });
      const config = JSON.parse(await readFile(join(root, "served", "config", "opencode", "opencode.json"), "utf8"));
      const { baseURL, apiKey } = config.provider.openrouter.options;
      const response = await fetch(`${baseURL}/chat/completions`, { method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "synthetic" }] }) });
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer()).toString("utf8")).toBe(stream.join(""));
      await session.startTurn({ message: { role: "user", text: "finish" } });
      const events = await collectTurnEvents(session.events());
      const usage = events.find(event => event.eventType === "item.completed" && event.payload.kind === "usage")?.payload;
      expect(usage).toMatchObject({ usage: { upstreamProvider: "Novita", providerRequestId: "gen-1762981234-AbCdEfGh", input: 3, output: 2 } });
      expect(await session.usage?.()).toMatchObject({ upstreamProvider: "Novita", providerRequestId: "gen-1762981234-AbCdEfGh" });
    } finally {
      await session?.close({ reason: "test" });
      upstreamTransport.endpoint = "";
      await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
    }
  });

  it("keeps a finished call's host on its usage while OpenCode's next model call is already in flight", async () => {
    await chmod(fixture, 0o755);
    const model = "deepseek/deepseek-v4.1-flash-1017";
    let releaseNext: (() => void) | undefined;
    let call = 0;
    const upstream = createHttpServer((request, response) => {
      void (async () => {
        for await (const _chunk of request) void _chunk;
        call += 1;
        response.writeHead(200, { "content-type": "text/event-stream" });
        if (call === 1) {
          response.end('data: {"id":"gen-first","provider":"Novita","choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n');
          return;
        }
        response.write('data: {"id":"gen-next","provider":"Chutes","choices":[{"delta":{"content":"Hi"}}]}\n\n');
        await new Promise<void>(resolve => { releaseNext = resolve; });
        response.end("data: [DONE]\n\n");
      })().catch(() => response.destroy());
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    upstreamTransport.endpoint = `http://127.0.0.1:${address.port}/chat/completions`;
    upstreamTransport.urls = [];
    const root = await mkdtemp(join(tmpdir(), "paperclip-openrouter-inflight-"));
    roots.push(root);
    let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    try {
      const driver = new OpenCodeServerDriver({ model: `openrouter/${model}`, runtimeDirectory: root, command: fixture,
        environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "synthetic-inflight-key" } });
      session = await driver.openSession({ runId: "inflight", normalizedSessionId: "inflight", workingDirectory: root });
      const config = JSON.parse(await readFile(join(root, "inflight", "config", "opencode", "opencode.json"), "utf8"));
      const { baseURL, apiKey } = config.provider.openrouter.options;
      const send = () => fetch(`${baseURL}/chat/completions`, { method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "synthetic" }] }) });
      await (await send()).arrayBuffer();
      const next = await send();
      expect(next.status).toBe(200);
      const reader = next.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('"provider":"Chutes"');
      await session.startTurn({ message: { role: "user", text: "finish" } });
      const events = await collectTurnEvents(session.events());
      const usage = events.find(event => event.eventType === "item.completed" && event.payload.kind === "usage")?.payload.usage;
      expect(usage).toMatchObject({ upstreamProvider: "Novita", providerRequestId: "gen-first" });
      releaseNext?.();
      while (!(await reader.read()).done);
      await session.startTurn({ message: { role: "user", text: "finish" } });
      await collectTurnEvents(session.events());
      expect(await session.usage?.()).toMatchObject({ upstreamProvider: "Chutes", providerRequestId: "gen-next" });
    } finally {
      releaseNext?.();
      await session?.close({ reason: "test" });
      upstreamTransport.endpoint = "";
      await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
    }
  });

  it("does not carry an earlier call's host onto a call the tap skips, or into another run", async () => {
    await chmod(fixture, 0o755);
    const model = "deepseek/deepseek-v4.1-flash-1017";
    const responses = [
      'data: {"id":"gen-first","provider":"Novita","choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n',
      'data: {"id":"gen-second","choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n',
      'data: {"id":"gen-third","provider":"Chutes","choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n',
    ];
    const upstream = createHttpServer((request, response) => {
      void (async () => {
        for await (const _chunk of request) void _chunk;
        response.writeHead(200, { "content-type": "text/event-stream" }).end(responses.shift());
      })().catch(() => response.destroy());
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    upstreamTransport.endpoint = `http://127.0.0.1:${address.port}/chat/completions`;
    upstreamTransport.urls = [];
    const root = await mkdtemp(join(tmpdir(), "paperclip-openrouter-skipped-"));
    roots.push(root);
    let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    try {
      const driver = new OpenCodeServerDriver({ model: `openrouter/${model}`, runtimeDirectory: root, command: fixture,
        environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "synthetic-skipped-key" } });
      session = await driver.openSession({ runId: "skipped", normalizedSessionId: "skipped", workingDirectory: root });
      const config = JSON.parse(await readFile(join(root, "skipped", "config", "opencode", "opencode.json"), "utf8"));
      const { baseURL, apiKey } = config.provider.openrouter.options;
      const call = async () => {
        const response = await fetch(`${baseURL}/chat/completions`, { method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "synthetic" }] }) });
        expect(response.status).toBe(200);
        await response.arrayBuffer();
      };
      await call();
      await call();
      await session.startTurn({ message: { role: "user", text: "finish" } });
      const events = await collectTurnEvents(session.events());
      const usage = events.find(event => event.eventType === "item.completed" && event.payload.kind === "usage")?.payload.usage;
      expect(usage).toMatchObject({ input: 3, output: 2 });
      expect(usage).not.toHaveProperty("upstreamProvider");
      expect(usage).not.toHaveProperty("providerRequestId");
      await call();
      expect(await session.usage?.()).not.toHaveProperty("upstreamProvider");
      await session.startTurn({ message: { role: "user", text: "finish" } });
      await collectTurnEvents(session.events());
      expect(await session.usage?.()).toMatchObject({ upstreamProvider: "Chutes", providerRequestId: "gen-third" });
      session.attachRun?.({ runId: "skipped-next" });
      const attached = await session.usage?.();
      expect(attached).not.toHaveProperty("upstreamProvider");
      expect(attached).not.toHaveProperty("providerRequestId");
    } finally {
      await session?.close({ reason: "test" });
      upstreamTransport.endpoint = "";
      await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
    }
  });

  it.each([["HTTP_PROXY", "file"], ["ALL_PROXY", "directory"]] as const)("uses the runtime's %s, %s trust, and NO_PROXY without changing global transport", async (proxySetting, trust) => {
    const requests: string[] = [];
    const outgoingProxy = createHttpServer((request, response) => {
      requests.push(request.url!);
      request.resume();
      response.writeHead(200, { "content-type": "application/json" }).end('{"choices":[]}');
    });
    await new Promise<void>(resolve => outgoingProxy.listen(0, "127.0.0.1", resolve));
    const address = outgoingProxy.address();
    if (!address || typeof address === "string") throw new Error("Missing proxy fixture address");
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-outgoing-proxy-"));
    roots.push(root);
    const certificateDir = join(root, "certificates");
    await mkdir(certificateDir);
    const certificatePath = join(certificateDir, "runtime-ca.pem");
    await writeFile(certificatePath, getCACertificates("default")[0]!);
    await writeFile(join(certificateDir, "README"), "Non-certificate directory entries must be ignored.");
    const trustEnvironment = trust === "file" ? { SSL_CERT_FILE: certificatePath } : { SSL_CERT_DIR: certificateDir };
    const headersAndUrl = async (sessionId: string, noProxy: string) => {
      const driver = new OpenCodeServerDriver({
        model: "paperclip/team/model-alias", runtimeDirectory: root, command: fixture,
        environment: { ...trustEnvironment, PATH: process.env.PATH, PAPERCLIP_AI_PROVIDER_URL: "http://gateway.invalid/v1", PAPERCLIP_AI_PROVIDER_KEY: "fixture-key", [proxySetting]: `http://127.0.0.1:${address.port}`, NO_PROXY: noProxy },
      });
      const session = await driver.openSession({ runId: sessionId, normalizedSessionId: sessionId, workingDirectory: root });
      const config = JSON.parse(await readFile(join(root, sessionId, "config", "opencode", "opencode.json"), "utf8"));
      return { session, url: `${config.provider.paperclip.options.baseURL}/chat/completions`, headers: { Authorization: `Bearer ${config.provider.paperclip.options.apiKey}`, "Content-Type": "application/json" } };
    };
    try {
      const proxied = await headersAndUrl("proxied", "");
      try {
        const response = await fetch(proxied.url, { method: "POST", headers: proxied.headers, body: JSON.stringify({ model: "team/model-alias", messages: [] }) });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ choices: [] });
        expect(requests).toEqual(["http://gateway.invalid/v1/chat/completions"]);
      } finally { await proxied.session.close({ reason: "test" }); }
      const bypassed = await headersAndUrl("bypassed", "gateway.invalid");
      try {
        const response = await fetch(bypassed.url, { method: "POST", headers: bypassed.headers, body: JSON.stringify({ model: "team/model-alias", messages: [] }) });
        expect(response.status).toBe(502);
        expect(requests).toHaveLength(1);
      } finally { await bypassed.session.close({ reason: "test" }); }
    } finally {
      await new Promise<void>(resolve => { outgoingProxy.close(() => resolve()); outgoingProxy.closeAllConnections(); });
    }
  });

  it("starts an authenticated isolated server, creates a session, streams usage, aborts, and cleans up", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-workspace-"),
    );
    roots.push(root, workspace);
    const tracePath = join(root, "provider-trace.ndjson");
    const spawns: Array<{ pid: number; processGroupId: number | null }> = [];
    const diagnostics: string[] = [];
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "test-openrouter-key",
        PAPERCLIP_RUNTIME_NOTIFICATION_CONTEXT: join(root, "runtime-notifications.json"),
        PAPERCLIP_RUNTIME_NOTIFICATION_HELPER: join(root, "runnerd"),
        PAPERCLIP_API_KEY: "must-not-leak",
        UNRELATED_SECRET: "must-not-leak",
        PAPERCLIP_PROVIDER_TRACE_PATH: tracePath,
        PAPERCLIP_PROVIDER_TRACE_MAX_BYTES: String(64 * 1024 * 1024),
      },
      onSpawn: async (meta) => {
        spawns.push(meta);
      },
      onDiagnostic: (message) => diagnostics.push(message),
    });
    const session = await driver.openSession({
      runId: "run-1",
      normalizedSessionId: "normalized/1",
      workingDirectory: workspace,
    });
    expect(session.ids()).toMatchObject({ providerSessionId: "ses_fake_1" });
    expect(spawns).toHaveLength(1);
    const turn = await session.startTurn({
      message: { role: "user", text: "finish" },
    });
    const events = await collectTurnEvents(session.events());
    expect(events.map((event) => event.eventType)).toContain("turn.completed");
    expect(events).toContainEqual(
      expect.objectContaining({ eventType: "run.result.proposed" }),
    );
    expect(
      events.filter((event) => event.eventType === "item.delta"),
    ).toHaveLength(1);
    expect(
      events.find((event) => event.eventType === "item.delta")?.payload.text,
    ).toBe("done [guide](guide.md)");
    expect(
      events.find(
        (event) =>
          event.eventType === "item.completed" &&
          event.payload.kind === "agentMessage",
      )?.payload,
    ).toMatchObject({
      channel: "final",
      providerPhase: "final_answer",
      text: "done [guide](guide.md)",
    });
    const usageEvents = events.filter(
      (event) =>
        event.eventType === "item.completed" && event.payload.kind === "usage",
    );
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]?.payload).toMatchObject({
      usageMessageId: expect.any(String),
    });
    expect(
      events.find((event) => event.eventType === "workspace.change.updated")
        ?.payload,
    ).toMatchObject({
      schema: "paperclip.workspace.diff.v1",
      source: "harness_reported",
      totals: { files: 1 },
    });
    expect(
      events.find((event) => event.eventType === "workspace.diff.recorded")
        ?.payload,
    ).toMatchObject({ schema: "paperclip.workspace.diff.v1", complete: true });
    expect(
      events.find((event) => event.eventType === "workspace.file.referenced")
        ?.payload,
    ).toMatchObject({
      schema: "paperclip.workspace.file_reference.v1",
      path: "guide.md",
    });
    expect(JSON.stringify(events)).not.toContain(
      "submitted prompt must not become assistant text",
    );
    expect(await session.usage!()).toMatchObject({
      input: 3,
      output: 2,
      costUsd: 0.001,
      provider: "openrouter",
      driverVersion: "1.18.34",
    });
    await session.interrupt?.({ turnId: turn.turnId });
    const snapshot = await session.snapshot();
    expect(snapshot.driverKind).toBe("opencode_server");
    const sessionRoot = join(root, "normalized_1");
    expect((await stat(sessionRoot)).mode & 0o777).toBe(0o700);
    expect(
      (await stat(join(sessionRoot, "config", "opencode", "opencode.json")))
        .mode & 0o777,
    ).toBe(0o600);
    const config = await readFile(
      join(sessionRoot, "config", "opencode", "opencode.json"),
      "utf8",
    );
    await session.close({ reason: "test" });
    const recovered = await driver.recoverSession?.(snapshot);
    expect(recovered).toMatchObject({ recovered: true });
    await expect(recovered?.session?.read?.()).resolves.toMatchObject({
      sessionId: "ses_fake_1",
      messages: [],
    });
    await recovered?.session?.close({ reason: "recovery-test" });

    const traceEntries = (await readFile(tracePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(JSON.stringify(traceEntries)).not.toContain("test-openrouter-key");
    const traceFrames = traceEntries.filter((entry) => entry.kind === "frame");
    expect(traceFrames.map((entry) => entry.direction)).toEqual(
      expect.arrayContaining([
        "client_to_provider",
        "provider_to_client",
        "provider_stderr",
      ]),
    );
    expect(
      traceFrames.some((entry) => entry.nativeMethod === "SSE /event"),
    ).toBe(true);
    expect(
      traceEntries.some(
        (entry) =>
          entry.stage === "typescript_opencode_driver_normalization" &&
          Array.isArray(entry.emittedEventIds) &&
          entry.emittedEventIds.length > 0,
      ),
    ).toBe(true);
    expect(traceEntries.at(-1)).toMatchObject({
      kind: "trace_status",
      debugChannel: "typescript_opencode_native",
      status: "complete",
    });

    const environment = JSON.parse(
      await readFile(
        join(sessionRoot, "data", "fake-environment.json"),
        "utf8",
      ),
    );
    const mcpEvidence = JSON.parse(
      await readFile(
        join(sessionRoot, "data", "fake-mcp-evidence.json"),
        "utf8",
      ),
    );
    expect(environment.notificationContext).toBe(join(root, "runtime-notifications.json"));
    expect(environment.notificationHelper).toBe(join(root, "runnerd"));
    expect(environment.keys).not.toContain("OPENROUTER_API_KEY");
    expect(environment.keys).not.toContain("PAPERCLIP_API_KEY");
    expect(environment.keys).not.toContain("UNRELATED_SECRET");
    expect(environment.keys).not.toContain("PAPERCLIP_PROVIDER_TRACE_PATH");
    expect(environment.projectConfigDisabled).toBe("true");
    expect(environment.modelsFetchDisabled).toBe("true");
    expect(environment.defaultPluginsDisabled).toBe("true");
    expect(mcpEvidence.tools).toEqual(
      expect.arrayContaining(["paperclip_finish", "paperclip_block"]),
    );
    expect(config).toContain("openrouter/deepseek/deepseek-v4-flash-0731");
    expect(config).toContain('"*": "allow"');
    expect(JSON.parse(config).permission.external_directory).toMatchObject({ "*": "deny", [`${workspace}/**`]: "allow" });
    expect(
      events.some((event) => event.eventType === "runtime_request.created"),
    ).toBe(false);
    expect(config).not.toContain("test-openrouter-key");
    expect(diagnostics.join("\n")).not.toContain("test-openrouter-key");
    expect(diagnostics.join("\n")).toContain("[REDACTED]");
  });

  it.each(["role-first", "role-last", "role-last-long"])("preserves incremental text and completion with identity checks (%s)", async (roleOrder) => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-stream-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-stream-workspace-"));
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH },
    });
    const session = await driver.openSession({ runId: "stream", normalizedSessionId: "stream", workingDirectory: workspace });
    try {
      await session.startTurn({ message: { role: "user", text: `incremental-stream ${roleOrder}` } });
      const deltas: string[] = [];
      const reasoning: string[] = [];
      const events: PrpEvent[] = [];
      for await (const event of session.events()) {
        events.push(event);
        if (event.eventType === "item.delta" && event.payload.kind === "reasoning") reasoning.push(String(event.payload.text));
        if (event.eventType === "item.delta" && event.payload.kind === "agentMessage") {
          deltas.push(String(event.payload.text));
          // The fixture cannot finish its turn until a chunk reaches us.
          if (deltas.length === 1) {
            expect(await readFile(join(root, "stream", "data", "stream-released"), "utf8").catch(() => null)).toBeNull();
          }
          await writeFile(join(root, "stream", "data", "release-stream"), "ready");
        }
        if (TURN_TERMINAL_EVENT_TYPES.has(event.eventType)) break;
      }
      const expectedText = `Hi ${"👋".repeat(roleOrder === "role-last-long" ? 120 : 2)}`;
      expect(deltas).toEqual(roleOrder === "role-first" ? ["Hi ", "👋", "👋"] : [expectedText]);
      expect(reasoning).toEqual(["Thinking"]);
      expect(events.filter(event => event.eventType === "item.completed" && event.payload.kind === "agentMessage")
        .map(event => event.payload.text)).toEqual([expectedText]);
    } finally {
      await session.close({ reason: "stream test complete" });
    }
  });

  it("maps OpenCode's normal abort error to cancellation without a false provider failure notice", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-abort-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-abort-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-aborted",
      normalizedSessionId: "aborted",
      workingDirectory: workspace,
    });
    await session.startTurn({
      message: { role: "user", text: "session-aborted" },
    });
    const events = await collectTurnEvents(session.events());
    expect(events.map((event) => event.eventType)).toContain("turn.cancelled");
    expect(events.map((event) => event.eventType)).not.toContain("turn.failed");
    expect(events.map((event) => event.eventType)).not.toContain(
      "provider.notice.recorded",
    );
    await session.close({ reason: "test" });
  });

  it("runs two consecutive turns on one session and delivers exactly one terminal event per turn", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-multi-turn-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-multi-turn-workspace-"),
    );
    roots.push(root, workspace);
    const completionFeedback = vi.fn(async () => "Accepted.");
    const driver = new OpenCodeServerDriver({
      completionFeedback,
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-multi-turn",
      normalizedSessionId: "multi-turn",
      workingDirectory: workspace,
    });

    const firstTurn = await session.startTurn({
      message: { role: "user", text: "finish" },
    });
    const firstTurnEvents = await collectTurnEvents(session.events());
    expect(
      firstTurnEvents.filter((event) => event.eventType === "turn.completed"),
    ).toMatchObject([{ turnId: firstTurn.turnId }]);
    expect(
      firstTurnEvents.find(
        (event) =>
          event.eventType === "item.completed" &&
          event.payload.kind === "agentMessage",
      )?.payload,
    ).toMatchObject({ text: "done [guide](guide.md)" });

    const secondTurn = await session.startTurn({
      message: { role: "user", text: "finish" },
    });
    expect(secondTurn.turnId).not.toBe(firstTurn.turnId);
    const secondTurnEvents = await collectTurnEvents(session.events());
    expect(
      secondTurnEvents.filter((event) => event.eventType === "turn.completed"),
    ).toMatchObject([{ turnId: secondTurn.turnId }]);
    expect(
      secondTurnEvents.find(
        (event) =>
          event.eventType === "item.completed" &&
          event.payload.kind === "agentMessage",
      )?.payload,
    ).toMatchObject({ text: "done [guide](guide.md)" });
    expect(
      secondTurnEvents.some((event) => event.turnId === firstTurn.turnId),
    ).toBe(false);
    expect(
      secondTurnEvents.some((event) => event.eventType === "harness.diagnostic"),
    ).toBe(false);

    expect(completionFeedback).toHaveBeenCalledTimes(2);
    await session.close({ reason: "test" });
  });

  it("drops a distinct late frame for a completed turn instead of attributing it to the next turn", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-late-frame-"),
    );
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-late-frame-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-late-frame",
      normalizedSessionId: "late-frame",
      workingDirectory: workspace,
    });

    const firstTurn = await session.startTurn({
      message: { role: "user", text: "late-straggler-source" },
    });
    const firstTurnEvents = await collectTurnEvents(session.events());
    expect(
      firstTurnEvents.filter((event) => event.eventType === "turn.completed"),
    ).toMatchObject([{ turnId: firstTurn.turnId }]);

    // The fixture holds a distinct frame for the first turn's message and
    // delivers it only once this second turn's prompt has been accepted,
    // simulating a provider frame that arrives after its own turn is
    // already sealed.
    const secondTurn = await session.startTurn({
      message: { role: "user", text: "finish" },
    });
    expect(secondTurn.turnId).not.toBe(firstTurn.turnId);
    const secondTurnEvents = await collectTurnEvents(session.events());

    expect(
      secondTurnEvents.some((event) =>
        JSON.stringify(event.payload).includes(
          "late straggler text must not reach the next turn",
        ),
      ),
    ).toBe(false);
    expect(
      secondTurnEvents.some((event) => event.turnId === firstTurn.turnId),
    ).toBe(false);
    expect(
      secondTurnEvents.filter((event) => event.eventType === "turn.completed"),
    ).toMatchObject([{ turnId: secondTurn.turnId }]);
    expect(
      secondTurnEvents.find(
        (event) => event.eventType === "harness.diagnostic",
      )?.payload,
    ).toMatchObject({
      code: "opencode_late_terminal_turn_event_dropped",
      turnId: firstTurn.turnId,
    });

    await session.close({ reason: "test" });
  });

  it("keeps rejecting a late frame for a sealed turn no matter how many later turns have already sealed", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-sealed-many-turns-"),
    );
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-sealed-many-turns-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-sealed-many-turns",
      normalizedSessionId: "sealed-many-turns",
      workingDirectory: workspace,
    });

    // Turn A schedules its own late frame to arrive four prompts later, so
    // it lands only after three more turns have sealed. The late-frame gate
    // in `#emit` compares directly against the current active turn, not a
    // bounded history, so it must still reject this frame no matter how
    // many turns sealed in between.
    const turnA = await session.startTurn({
      message: { role: "user", text: "late-straggler-source-delay-4" },
    });
    await collectTurnEvents(session.events());

    for (let index = 0; index < 3; index += 1) {
      await session.startTurn({ message: { role: "user", text: "finish" } });
      await collectTurnEvents(session.events());
    }

    // This turn's prompt request is what finally delivers turn A's scheduled
    // late frame, well after turn A's own turn sealed.
    const turnE = await session.startTurn({
      message: { role: "user", text: "finish" },
    });
    const turnEEvents = await collectTurnEvents(session.events());

    expect(
      turnEEvents.some((event) =>
        JSON.stringify(event.payload).includes(
          "late straggler text must not reach the next turn",
        ),
      ),
    ).toBe(false);
    expect(turnEEvents.some((event) => event.turnId === turnA.turnId)).toBe(
      false,
    );
    expect(
      turnEEvents.find((event) => event.eventType === "harness.diagnostic")
        ?.payload,
    ).toMatchObject({
      code: "opencode_late_terminal_turn_event_dropped",
      turnId: turnA.turnId,
    });
    expect(
      turnEEvents.filter((event) => event.eventType === "turn.completed"),
    ).toMatchObject([{ turnId: turnE.turnId }]);

    await session.close({ reason: "test" });
  });

  it("delivers the settlement event for a runtime request whose turn fails through the same single-pass consumer that reads the turn", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-pending-then-fail-"),
    );
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-pending-then-fail-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-pending-then-fail",
      normalizedSessionId: "pending-then-fail",
      workingDirectory: workspace,
    });

    const { turnId } = await session.startTurn({
      message: { role: "user", text: "pending-request-then-turn-fails" },
    });
    // The fixture asks a native question, which leaves a runtime request
    // pending, then fails the same turn through `session.error` without
    // ever resolving that request. `collectTurnEvents` reads exactly one
    // pass and stops at the turn's terminal event, the same rule the
    // production consumer applies (see its doc comment above). The
    // settlement event must arrive inside that same pass: a production
    // consumer that stops at `turn.failed` never opens a second read
    // afterward, so a settlement event that only `close()` produced later
    // would never reach it.
    const turnEvents = await collectTurnEvents(session.events());
    expect(
      turnEvents.some(
        (event) => event.eventType === "runtime_request.created",
      ),
    ).toBe(true);
    const settlementIndex = turnEvents.findIndex(
      (event) => event.eventType === "runtime_request.expired",
    );
    const terminalIndex = turnEvents.findIndex(
      (event) => event.eventType === "turn.failed",
    );
    expect(settlementIndex).toBeGreaterThanOrEqual(0);
    expect(terminalIndex).toBeGreaterThanOrEqual(0);
    // The settlement fact must precede the turn's terminal event, or a
    // consumer that stops reading at that terminal event misses it.
    expect(settlementIndex).toBeLessThan(terminalIndex);
    expect(turnEvents[settlementIndex]).toMatchObject({
      turnId,
      itemId: "question-native-1",
    });
    expect(turnEvents[terminalIndex]).toMatchObject({ turnId });
    expect(
      turnEvents.some(
        (event) =>
          event.eventType === "harness.diagnostic" &&
          event.payload.code === "opencode_late_terminal_turn_event_dropped" &&
          event.payload.turnId === turnId,
      ),
    ).toBe(false);
    // The request already settled with the turn; nothing is left pending
    // for `close()` to settle a second time.
    expect(session.pendingRuntimeRequests?.()).toHaveLength(0);

    await session.close({ reason: "test" });
    const closeEvents = await collectTurnEvents(session.events());
    expect(
      closeEvents.some((event) =>
        ["runtime_request.expired", "runtime_request.cancelled"].includes(
          event.eventType,
        ),
      ),
    ).toBe(false);
  });

  it("keeps the session usable after a cancelled turn so the next turn on the same session still completes", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-cancel-then-finish-"),
    );
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-cancel-then-finish-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-cancel-then-finish",
      normalizedSessionId: "cancel-then-finish",
      workingDirectory: workspace,
    });

    const cancelledTurn = await session.startTurn({
      message: { role: "user", text: "session-aborted" },
    });
    const cancelledTurnEvents = await collectTurnEvents(session.events());
    expect(
      cancelledTurnEvents.filter(
        (event) => event.eventType === "turn.cancelled",
      ),
    ).toMatchObject([{ turnId: cancelledTurn.turnId }]);

    const secondTurn = await session.startTurn({
      message: { role: "user", text: "finish" },
    });
    const secondTurnEvents = await collectTurnEvents(session.events());
    expect(
      secondTurnEvents.filter((event) => event.eventType === "turn.completed"),
    ).toMatchObject([{ turnId: secondTurn.turnId }]);
    expect(
      secondTurnEvents.some((event) => event.turnId === cancelledTurn.turnId),
    ).toBe(false);

    await session.close({ reason: "test" });
  });

  it("keeps the session usable after a failed turn so the next turn on the same session still completes", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-fail-then-finish-"),
    );
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-fail-then-finish-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-fail-then-finish",
      normalizedSessionId: "fail-then-finish",
      workingDirectory: workspace,
    });

    const failedTurn = await session.startTurn({
      message: { role: "user", text: "session-failed" },
    });
    const failedTurnEvents = await collectTurnEvents(session.events());
    expect(
      failedTurnEvents.filter((event) => event.eventType === "turn.failed"),
    ).toMatchObject([{ turnId: failedTurn.turnId }]);

    const secondTurn = await session.startTurn({
      message: { role: "user", text: "finish" },
    });
    const secondTurnEvents = await collectTurnEvents(session.events());
    expect(
      secondTurnEvents.filter((event) => event.eventType === "turn.completed"),
    ).toMatchObject([{ turnId: secondTurn.turnId }]);
    expect(
      secondTurnEvents.some((event) => event.turnId === failedTurn.turnId),
    ).toBe(false);

    await session.close({ reason: "test" });
  });

  it("still ends the event stream once the session closes", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-close-ends-stream-"),
    );
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-close-ends-stream-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-close-ends-stream",
      normalizedSessionId: "close-ends-stream",
      workingDirectory: workspace,
    });

    await session.startTurn({ message: { role: "user", text: "finish" } });
    await collectTurnEvents(session.events());
    await session.close({ reason: "test" });

    const eventsAfterClose: PrpEvent[] = [];
    for await (const event of session.events()) eventsAfterClose.push(event);
    expect(eventsAfterClose).toEqual([]);
  });

  it("keeps OpenCode in an outer supervisor process group when requested", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-workspace-"),
    );
    roots.push(root, workspace);
    let processGroupId: number | null | undefined;
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
      isolateProcessGroup: false,
      onSpawn: async (meta) => {
        processGroupId = meta.processGroupId;
      },
    });
    const session = await driver.openSession({
      runId: "run-supervised",
      normalizedSessionId: "supervised",
      workingDirectory: workspace,
    });
    expect(processGroupId).toBeNull();
    await session.close({ reason: "test" });
  });

  it.each([false, true])("uses the native system channel, selected skill tree, instruction root, and only the task bridge after startup retry=%s", async (retryStartup) => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-context-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-context-workspace-"),
    );
    const skillRoot = join(root, "skill-source");
    const instructionRoot = join(root, "instruction-source");
    roots.push(root, workspace);
    await Promise.all([
      mkdir(join(skillRoot, "references"), { recursive: true }),
      mkdir(instructionRoot, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        join(skillRoot, "SKILL.md"),
        "# Assigned\nRead references/support.md\n",
      ),
      writeFile(join(skillRoot, "references", "support.md"), "skill support\n"),
      writeFile(join(instructionRoot, "AGENTS.md"), "Read sibling.md\n"),
      writeFile(join(instructionRoot, "sibling.md"), "instruction sibling\n"),
    ]);
    const systemInstructions = `${PAPERCLIP_EXECUTION_PROMPT}\n\nRead sibling.md\n\nRead-only instruction sibling root: ${instructionRoot}`;
    let submittedPrompt: Record<string, unknown> | null = null;
    let startupFailurePending = retryStartup;
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      systemInstructions,
      runtimeContext: runtimeContext(skillRoot, instructionRoot),
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
        PAPERCLIP_NATIVE_MCP_NAME: "paperclip-assigned",
        PAPERCLIP_NATIVE_MCP_URL: "https://paperclip.example/mcp",
        PAPERCLIP_NATIVE_MCP_TOKEN: "x".repeat(40),
      },
      fetch: async (input, init) => {
        if (startupFailurePending && String(input).endsWith("/session") && init?.method === "POST") {
          startupFailurePending = false;
          return new Response("Fixture startup failure", { status: 503 });
        }
        if (String(input).endsWith("/prompt_async"))
          submittedPrompt = JSON.parse(String(init?.body));
        return fetch(input, init);
      },
    });
    const session = await driver.openSession({
      runId: "run-context",
      normalizedSessionId: "context",
      workingDirectory: workspace,
    });
    await session.startTurn({ message: { role: "user", text: "finish" } });
    for await (const event of session.events()) {
      if (event.eventType === "turn.completed") break;
    }
    expect(submittedPrompt).toMatchObject({
      system: systemInstructions,
    });
    // A prompt tools map replaces OpenCode's session permissions. Question is
    // enabled in config without overwriting the allow/ask/deny or path policy.
    expect(submittedPrompt).not.toHaveProperty("tools");
    expect(JSON.stringify((submittedPrompt as Record<string, unknown> | null)?.parts ?? null)).not.toContain(
      PAPERCLIP_EXECUTION_PROMPT,
    );
    const sessionRoot = join(root, "context");
    const runtimeEnvironment = JSON.parse(
      await readFile(join(sessionRoot, "data", "fake-environment.json"), "utf8"),
    );
    const isolatedHome = runtimeEnvironment.home;
    expect(startupFailurePending).toBe(false);
    expect(dirname(isolatedHome)).toBe(join(sessionRoot, "homes"));
    expect(basename(isolatedHome)).toMatch(/^home-/);
    await expect(
      readFile(
        join(
          isolatedHome,
          ".claude",
          "skills",
          "assigned",
          "references",
          "support.md",
        ),
        "utf8",
      ),
    ).resolves.toBe("skill support\n");
    const config = JSON.parse(
      await readFile(
        join(sessionRoot, "config", "opencode", "opencode.json"),
        "utf8",
      ),
    );
    expect(config).toMatchObject({
      instructions: [],
      plugin: [],
      tools: { question: true },
      permission: {
        external_directory: { "*": "deny", [`${instructionRoot}/**`]: "allow" },
      },
      mcp: {
        paperclip: { enabled: true },
      },
    });
    expect(Object.keys(config.mcp)).toEqual(["paperclip"]);
    expect(JSON.stringify(config)).not.toContain("x".repeat(40));
    await expect(
      readFile(join(instructionRoot, "sibling.md"), "utf8"),
    ).resolves.toBe("instruction sibling\n");
    await session.close({ reason: "test" });
    await expect(readdir(join(sessionRoot, "homes"))).resolves.toEqual([]);
  });

  it("removes isolated homes left by earlier launches when a session reopens", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-legacy-home-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-legacy-home-workspace-"),
    );
    const skillRoot = join(root, "skill-source");
    const instructionRoot = join(root, "instruction-source");
    roots.push(root, workspace);
    await Promise.all([
      mkdir(skillRoot, { recursive: true }),
      mkdir(instructionRoot, { recursive: true }),
    ]);
    await writeFile(join(skillRoot, "SKILL.md"), "# Assigned\n");
    await writeFile(join(instructionRoot, "AGENTS.md"), "instructions\n");
    const sessionRoot = join(root, "legacy");
    const legacyHome = join(sessionRoot, "home-AbC123");
    const sealedSkill = join(legacyHome, ".claude", "skills", "assigned");
    await mkdir(sealedSkill, { recursive: true });
    await mkdir(join(legacyHome, ".npm", "_cacache"), { recursive: true });
    await writeFile(join(legacyHome, ".npm", "_cacache", "entry"), "cache");
    await writeFile(join(sealedSkill, "SKILL.md"), "# Assigned\n");
    await chmod(join(sealedSkill, "SKILL.md"), 0o444);
    await chmod(sealedSkill, 0o555);
    await mkdir(join(sessionRoot, "data", "opencode"), { recursive: true });
    await writeFile(join(sessionRoot, "data", "opencode", "opencode.db"), "history");
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      runtimeContext: runtimeContext(skillRoot, instructionRoot),
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-legacy-home",
      normalizedSessionId: "legacy",
      workingDirectory: workspace,
    });
    await expect(lstat(legacyHome)).rejects.toMatchObject({ code: "ENOENT" });
    await session.close({ reason: "test" });
    expect(
      (await readdir(sessionRoot)).filter((entry) => entry.startsWith("home-")),
    ).toEqual([]);
    await expect(readdir(join(sessionRoot, "homes"))).resolves.toEqual([]);
    await expect(
      readFile(join(sessionRoot, "data", "opencode", "opencode.db"), "utf8"),
    ).resolves.toBe("history");
  });

  it("resends system instructions without repeating the task envelope on recovery", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-resume-context-"),
    );
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-resume-workspace-"),
    );
    roots.push(root, workspace);
    let submittedPrompt: Record<string, unknown> | null = null;
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      systemInstructions: "large original system context",
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
      fetch: async (input, init) => {
        if (String(input).endsWith("/prompt_async"))
          submittedPrompt = JSON.parse(String(init?.body));
        return fetch(input, init);
      },
    });
    const seed = await driver.openSession({
      runId: "run-seed",
      normalizedSessionId: "resume-context",
      workingDirectory: workspace,
    });
    const snapshot = await seed.snapshot();
    await seed.close({ reason: "seed complete" });

    const recovered = await driver.recoverSession?.(snapshot);
    expect(recovered).toMatchObject({ recovered: true });
    await recovered!.session!.startTurn({
      message: {
        role: "user",
        text: '{"interactionResponses":[{"answer":"friendly"}]}',
      },
    });
    for await (const event of recovered!.session!.events()) {
      if (event.eventType === "turn.completed") break;
    }

    expect(submittedPrompt).toMatchObject({
      providerID: "openrouter",
      modelID: "deepseek/deepseek-v4-flash-0731",
      parts: [
        {
          type: "text",
          text: '{"interactionResponses":[{"answer":"friendly"}]}',
        },
      ],
    });
    expect(submittedPrompt).not.toHaveProperty("tools");
    expect(submittedPrompt).toHaveProperty("system", "large original system context");
    await recovered!.session!.close({ reason: "recovery-test" });
  });

  it.each(["hang_before_store", "hang_after_store"] as const)(
    "settles a first prompt whose prompt_async timed out (%s) from the restarted session's stored messages",
    async (fault) => {
      await chmod(fixture, 0o755);
      const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-history-probe-"));
      const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-history-probe-workspace-"));
      roots.push(root, workspace);
      const prompts: Array<Record<string, unknown>> = [];
      let promptTimeoutMs: number | null = null;
      const driver = new OpenCodeServerDriver({
        model: "openrouter/deepseek/deepseek-v4-flash-0731",
        runtimeDirectory: root,
        command: fixture,
        systemInstructions: "system context",
        environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
        fetch: async (input, init) => {
          if (!String(input).endsWith("/prompt_async")) return fetch(input, init);
          prompts.push(JSON.parse(String(init?.body)));
          // A short stand-in for the driver's own request timeout.
          const timeout = promptTimeoutMs === null ? null : AbortSignal.timeout(promptTimeoutMs);
          return fetch(input, { ...init, signal: timeout && init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout ?? init?.signal });
        },
      });
      const first = await driver.openSession({
        runId: "run-history-probe", normalizedSessionId: "history-probe", workingDirectory: workspace,
      });
      const dataHome = await findFixtureDataHome(root);
      // OpenCode receives the first prompt and stops answering, before or
      // after it stores the user message. The request times out.
      await writeFile(join(dataHome, "fake-prompt-fault"), fault);
      promptTimeoutMs = 500;
      await expect(first.startTurn({ message: { role: "user", text: "Write the brief." } })).rejects.toThrow(/timeout|aborted/i);
      promptTimeoutMs = null;
      expect(prompts).toHaveLength(1);
      // The provider restarts. As in the OpenCode proxy, the resumed session
      // has no saved turn of its own.
      const snapshot = { ...(await first.snapshot()), activeTurnId: null, lastSourceSequence: 0 };
      await first.close({ reason: "provider lost", force: true });
      const recovered = (await driver.recoverSession?.(snapshot))!.session!;
      try {
        const page = await openCodeSessionNewestTurnPage(recovered);
        if (fault === "hang_before_store") {
          // Received but never stored: OpenCode did not run it. The start
          // never created a turn, so recovery sends it exactly once, with the
          // full task context of a first prompt.
          expect(page).toEqual({ data: [], nextCursor: null });
          await recovered.startTurn({ message: { role: "user", text: "Write the brief." } });
          for await (const event of recovered.events()) {
            if (event.eventType === "turn.completed") break;
          }
          expect(prompts).toHaveLength(2);
          expect(JSON.parse(String((prompts[1]!.parts as Array<{ text: string }>)[0]!.text))).toMatchObject({
            message: "Write the brief.",
          });
          expect(JSON.parse(String((prompts[1]!.parts as Array<{ text: string }>)[0]!.text))).toHaveProperty("task");
        } else {
          // Stored before the timeout: OpenCode may have run it. The page
          // names a message that is never a settled Paperclip turn, so
          // runnerd keeps the start ambiguous and fails closed. Nothing is
          // sent again.
          expect(page).toEqual({ data: [{ id: "msg-user-1", status: "unsettled" }], nextCursor: null });
          expect(prompts).toHaveLength(1);
        }
      } finally {
        await recovered.close({ reason: "history-probe-test", force: true });
      }
    },
  );

  it("preserves omitted native custom defaults and replies with ordered OpenCode answer arrays", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-question-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-question-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-native-question",
      normalizedSessionId: "native-question",
      workingDirectory: workspace,
    });
    const { turnId } = await session.startTurn({
      message: { role: "user", text: "native-question" },
    });
    const iterator = session.events()[Symbol.asyncIterator]();
    let requestEvent:
      Awaited<ReturnType<typeof iterator.next>>["value"] | null = null;
    for (let count = 0; count < 30; count += 1) {
      const event = await iterator.next();
      if (event.done) break;
      if (event.value.eventType === "runtime_request.created") {
        requestEvent = event.value;
        break;
      }
    }
    expect(requestEvent?.payload).toMatchObject({
      request: {
        schema: "paperclip.runtime_request.v2",
        requestKind: "runtime",
        type: "input",
        input: {
          schema: "paperclip.question_set.v1",
          questions: [
            {
              id: "environment",
              answerMode: "single_select",
              required: false,
              customAnswer: { enabled: true },
            },
            { id: "regions", answerMode: "multi_select", required: false },
          ],
        },
      },
    });
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
    expect(session.pendingRuntimeRequests?.()).toHaveLength(1);
    await session.resolveRuntimeRequest?.({
      requestId: "question-native-1",
      turnId,
      resolution: {
        action: "submit",
        response: {
          schema: "paperclip.question_response.v1",
          answers: {
            environment: { customText: "Canary" },
            regions: { selectedOptionIds: ["option-1", "option-2"] },
          },
        },
      },
    });
    const reply = JSON.parse(
      await readFile(
        join(root, "native-question", "data", "fake-question-reply.json"),
        "utf8",
      ),
    );
    expect(reply).toEqual({
      url: expect.stringContaining(
        `directory=${encodeURIComponent(workspace)}`,
      ),
      body: { answers: [["Canary"], ["US", "EU"]] },
    });
    const terminalQuestionEvents =
      (await session.transcript?.())?.events.filter(
        (event) =>
          event.payload.requestId === "question-native-1" &&
          ["runtime_request.resolved", "runtime_request.cancelled"].includes(
            event.eventType,
          ),
      ) ?? [];
    expect(terminalQuestionEvents).toHaveLength(1);
    expect(terminalQuestionEvents[0]?.payload).toMatchObject({
      action: "submit",
      response: {
        schema: "paperclip.question_response.v1",
        answers: {
          environment: { customText: "Canary" },
          regions: { selectedOptionIds: ["option-1", "option-2"] },
        },
      },
    });
    await session.close({ reason: "test" });
  });

  it("hands a native question to the durable interaction path without touching permissions", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-question-handoff-"),
    );
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-question-handoff-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-native-question-handoff",
      normalizedSessionId: "native-question-handoff",
      workingDirectory: workspace,
    });
    const { turnId } = await session.startTurn({
      message: { role: "user", text: "native-question" },
    });
    const iterator = session.events()[Symbol.asyncIterator]();
    let created: Awaited<ReturnType<typeof iterator.next>>["value"] | null =
      null;
    for (let count = 0; count < 30; count += 1) {
      const next = await iterator.next();
      if (next.done) break;
      if (next.value.eventType === "runtime_request.created") {
        created = next.value;
        break;
      }
    }
    expect(created).toMatchObject({
      payload: { request: { requestId: "question-native-1", type: "input" } },
    });

    const firstHandoff = session.handoffRuntimeRequest?.({
      requestId: "question-native-1",
      turnId,
      reason: "durable_handoff",
      signal: new AbortController().signal,
    });
    expect(firstHandoff?.result).toBe("handed_off");
    await firstHandoff?.cleanup;
    const repeatedHandoff = session.handoffRuntimeRequest?.({
      requestId: "question-native-1",
      turnId,
      reason: "durable_handoff",
      signal: new AbortController().signal,
    });
    expect(repeatedHandoff?.result).toBe("already_settled");
    await repeatedHandoff?.cleanup;

    let expired: Awaited<ReturnType<typeof iterator.next>>["value"] | null =
      null;
    for (let count = 0; count < 20; count += 1) {
      const next = await iterator.next();
      if (next.done) break;
      if (next.value.eventType === "runtime_request.expired") {
        expired = next.value;
        break;
      }
    }
    expect(expired).toMatchObject({
      payload: {
        requestId: "question-native-1",
        reason: "durable_handoff",
        replayAllowed: false,
        requestType: "input",
        request: {
          schema: "paperclip.runtime_request.v2",
          requestId: "question-native-1",
          type: "input",
        },
      },
    });
    expect(session.pendingRuntimeRequests?.()).toEqual([]);
    const terminal = (await session.transcript?.())?.events.filter(
      (event) =>
        event.payload.requestId === "question-native-1" &&
        [
          "runtime_request.resolved",
          "runtime_request.cancelled",
          "runtime_request.expired",
        ].includes(event.eventType),
    );
    expect(terminal).toHaveLength(1);
    await session.close({ reason: "handoff test complete" });
  });

  it("recovers a missed pending question from the list endpoint and rejects it", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-question-recovery-"),
    );
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-question-recovery-workspace-"),
    );
    roots.push(root, workspace);
    const normalizedSessionId = "question-recovery";
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const seed = await driver.openSession({
      runId: "run-question-recovery",
      normalizedSessionId,
      workingDirectory: workspace,
    });
    const snapshot = await seed.snapshot();
    await seed.close({ reason: "simulate reconnect" });
    const dataRoot = join(root, normalizedSessionId, "data");
    await mkdir(dataRoot, { recursive: true });
    await writeFile(
      join(dataRoot, "fake-pending-question.json"),
      JSON.stringify({
        id: "question-native-1",
        sessionID: "ses_fake_1",
        questions: [
          {
            id: "environment",
            header: "Environment",
            question: "Where should we deploy?",
            options: [{ label: "Staging" }, { label: "Production" }],
            custom: true,
          },
        ],
      }),
    );

    const recovered = await driver.recoverSession?.({
      ...snapshot,
      activeTurnId: "turn-recovered-question",
    });
    expect(recovered).toMatchObject({ recovered: true });
    const session = recovered!.session!;
    const iterator = session.events()[Symbol.asyncIterator]();
    let created: Awaited<ReturnType<typeof iterator.next>>["value"] | null =
      null;
    for (let count = 0; count < 20; count += 1) {
      const next = await iterator.next();
      if (next.done) break;
      if (next.value.eventType === "runtime_request.created") {
        created = next.value;
        break;
      }
    }
    expect(created).toMatchObject({
      payload: { request: { requestId: "question-native-1", type: "input" } },
    });
    await session.resolveRuntimeRequest?.({
      requestId: "question-native-1",
      turnId: "turn-recovered-question",
      resolution: { action: "decline" },
    });
    expect(session.pendingRuntimeRequests?.()).toEqual([]);
    await session.close({ reason: "recovery test complete" });
  });

  it.each([
    { style: "legacy", action: "accept" as const, reply: "once" },
    { style: "v2", action: "accept_for_session" as const, reply: "always" },
    { style: "v2", action: "decline" as const, reply: "reject" },
  ])(
    "normalizes $style permission events and maps $action to $reply",
    async ({ style, action, reply }) => {
      await chmod(fixture, 0o755);
      const root = await mkdtemp(
        join(tmpdir(), `paperclip-opencode-permission-${style}-`),
      );
      const workspace = await mkdtemp(
        join(tmpdir(), `paperclip-opencode-permission-${style}-workspace-`),
      );
      roots.push(root, workspace);
      const driver = new OpenCodeServerDriver({
        model: "openrouter/deepseek/deepseek-v4-flash-0731",
        permissionMode: "ask",
        runtimeDirectory: root,
        command: fixture,
        environment: {
          PATH: process.env.PATH,
          OPENROUTER_API_KEY: "fixture-key",
        },
      });
      const normalizedSessionId = `native-permission-${style}-${action}`;
      const session = await driver.openSession({
        runId: `run-${normalizedSessionId}`,
        normalizedSessionId,
        workingDirectory: workspace,
      });
      const { turnId } = await session.startTurn({
        message: { role: "user", text: `native-permission-${style}` },
      });
      const iterator = session.events()[Symbol.asyncIterator]();
      let created: Awaited<ReturnType<typeof iterator.next>>["value"] | null =
        null;
      for (let count = 0; count < 30; count += 1) {
        const next = await iterator.next();
        if (next.done) break;
        if (next.value.eventType === "runtime_request.created") {
          created = next.value;
          break;
        }
      }
      expect(created).toMatchObject({
        payload: {
          request: {
            requestId: "permission-native-1",
            type: "permission",
            actions: ["accept", "accept_for_session", "decline", "cancel"],
          },
        },
      });
      await session.resolveRuntimeRequest?.({
        requestId: "permission-native-1",
        turnId,
        resolution: { action },
      });
      const persisted = JSON.parse(
        await readFile(
          join(root, normalizedSessionId, "data", "fake-permission-reply.json"),
          "utf8",
        ),
      );
      expect(persisted).toEqual({
        url: expect.stringContaining(
          `directory=${encodeURIComponent(workspace)}`,
        ),
        body: { reply },
      });
      expect(session.pendingRuntimeRequests?.()).toEqual([]);
      await session.close({ reason: "permission test complete" });
    },
  );

  it.each(["allow", "ask", "deny"] as const)(
    "pins the %s permission mode while retaining external-directory denial",
    async (permissionMode) => {
      await chmod(fixture, 0o755);
      const root = await mkdtemp(
        join(tmpdir(), `paperclip-opencode-mode-${permissionMode}-`),
      );
      const workspace = await mkdtemp(
        join(tmpdir(), `paperclip-opencode-mode-${permissionMode}-workspace-`),
      );
      roots.push(root, workspace);
      const driver = new OpenCodeServerDriver({
        model: "openrouter/deepseek/deepseek-v4-flash-0731",
        permissionMode,
        runtimeDirectory: root,
        command: fixture,
        environment: {
          PATH: process.env.PATH,
          OPENROUTER_API_KEY: "fixture-key",
        },
      });
      const session = await driver.openSession({
        runId: `run-${permissionMode}`,
        normalizedSessionId: permissionMode,
        workingDirectory: workspace,
      });
      const config = JSON.parse(
        await readFile(
          join(root, permissionMode, "config", "opencode", "opencode.json"),
          "utf8",
        ),
      );
      expect(config.permission).toMatchObject({
        "*": permissionMode,
        external_directory: { "*": "deny", [`${workspace}/**`]: "allow" },
      });
      expect(config.autoupdate).toBe(false);
      expect(config.provider.openrouter.options.headers).toMatchObject({
        "HTTP-Referer": "https://paperclip.ing", "X-Title": "Paperclip", "X-OpenRouter-Title": "Paperclip",
      });
      expect(config.provider.openrouter.models).toHaveProperty(
        "deepseek/deepseek-v4-flash-0731",
      );
      expect(config.provider.openrouter.models["deepseek/deepseek-v4-flash-0731"].options).toBeUndefined();
      expect(config.permission.paperclip_finish).toBeUndefined();
      expect(config.permission["paperclip_*"]).toBe("allow");
      await session.close({ reason: "permission mode test complete" });
    },
  );

  it.skipIf(process.platform === "win32")("allows the selected workspace alias and its canonical path while denying other directories", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-workspace-alias-"));
    roots.push(root);
    const workspace = join(root, "actual-workspace");
    const alias = join(root, "workspace-alias");
    await mkdir(workspace);
    await symlink(workspace, alias, "dir");
    const canonical = await realpath(workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      permissionMode: "allow",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
    });
    const session = await driver.openSession({
      runId: "run-workspace-alias", normalizedSessionId: "alias-session",
      workingDirectory: alias,
    });
    try {
      const config = JSON.parse(await readFile(join(root, "alias-session", "config", "opencode", "opencode.json"), "utf8"));
      expect(config.permission.external_directory).toEqual({
        "*": "deny", [alias]: "allow", [`${alias}/**`]: "allow",
        [canonical]: "allow", [`${canonical}/**`]: "allow",
      });
    } finally { await session.close({ reason: "workspace alias test complete" }); }
  });

  it("clears a stale active turn that already has a persisted terminal fingerprint", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-stale-turn-"),
    );
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-stale-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const seed = await driver.openSession({
      runId: "run-stale-turn",
      normalizedSessionId: "stale-turn",
      workingDirectory: workspace,
    });
    const snapshot = await seed.snapshot();
    await seed.close({ reason: "seed complete" });

    const recoveryDriver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const recovery = await recoveryDriver.recoverSession?.({
      ...snapshot,
      activeTurnId: "turn-already-terminal",
      terminalTurns: [
        {
          turnId: "turn-already-terminal",
          fingerprint: "terminal-fingerprint",
        },
      ],
    });
    expect(recovery).toMatchObject({ recovered: true });
    await expect(recovery!.session!.snapshot()).resolves.toMatchObject({
      activeTurnId: null,
    });
    await recovery!.session!.close({ reason: "recovery-test" });
  });

  it("validates provider/model form", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    roots.push(root);
    const driver = new OpenCodeServerDriver({
      model: "bad",
      runtimeDirectory: root,
    });
    await expect(
      driver.validateConfig?.({ model: "bad" }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      driver.validateConfig?.({ model: "openrouter/model" }),
    ).resolves.toMatchObject({ ok: true });
  });

  it.each(["wrong", "missing", "duplicate"])("returns a repairable tool error for %s criteria without committing a bad semantic result", async (mode) => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-criteria-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-workspace-"));
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({ model: "openrouter/deepseek/deepseek-v4-flash-0731", runtimeDirectory: root, command: fixture, environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" }, taskEnvelope: createCodexTaskEnvelope({ objective: "Apply the accepted decision", contractRevision: "approval-v2", criteria: [{ id: "human_response", requirement: "Apply the approved response" }] }) });
    const session = await driver.openSession({ runId: "criteria-repair", normalizedSessionId: "criteria-repair", workingDirectory: workspace });
    await session.startTurn({ message: { role: "user", text: `repair-criteria-${mode}` } });
    const events = await collectTurnEvents(session.events());
    const results = events.filter((event) => event.eventType === "run.result.proposed");
    expect(results).toHaveLength(1);
    expect(events.some((event) => event.eventType === "item.completed" &&
      (event.payload as { item?: { is_error?: boolean } }).item?.is_error === true)).toBe(true);
    expect(results[0].payload).toMatchObject({ completionClaim: { criteria: [{ criterionId: "human_response" }] } });
    const files = await readdir(root, { recursive: true });
    const evidence = files.find((name) => name.endsWith("fake-criteria-repair.json"));
    expect(evidence).toBeDefined();
    expect(JSON.parse(await readFile(join(root, evidence!), "utf8"))).toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining('"human_response"') }] } });
    await session.close({ reason: "test" });
  });

  it("names the expected revision in a repairable stale-revision tool error", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-revision-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-workspace-"));
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({ model: "openrouter/deepseek/deepseek-v4-flash-0731", runtimeDirectory: root, command: fixture, environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" }, taskEnvelope: createCodexTaskEnvelope({ objective: "Apply the accepted decision", contractRevision: "approval-v2", criteria: [{ id: "human_response", requirement: "Apply the approved response" }] }) });
    const session = await driver.openSession({ runId: "revision-repair", normalizedSessionId: "revision-repair", workingDirectory: workspace });
    await session.startTurn({ message: { role: "user", text: "repair-revision" } });
    const events = await collectTurnEvents(session.events());
    const results = events.filter((event) => event.eventType === "run.result.proposed");
    expect(results).toHaveLength(1);
    expect(results[0].payload).toMatchObject({ completionClaim: { contractRevision: "approval-v2" } });
    const files = await readdir(root, { recursive: true });
    const evidence = files.find((name) => name.endsWith("fake-revision-repair.json"));
    expect(evidence).toBeDefined();
    expect(JSON.parse(await readFile(join(root, evidence!), "utf8"))).toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining('Use contractRevision "approval-v2"') }] } });
    await session.close({ reason: "test" });
  });

  it("tells a provider that a turn's accepted blocker is final when it later tries to finish", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-block-finish-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-workspace-"));
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({ model: "openrouter/deepseek/deepseek-v4-flash-0731", runtimeDirectory: root, command: fixture, environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" } });
    const session = await driver.openSession({ runId: "block-then-finish", normalizedSessionId: "block-then-finish", workingDirectory: workspace });
    await session.startTurn({ message: { role: "user", text: "block-result finish-after-block" } });
    const events = await collectTurnEvents(session.events());
    const results = events.filter((event) => event.eventType === "run.result.proposed");
    expect(results).toHaveLength(1);
    expect(results[0].payload).toMatchObject({ reportedWorkDisposition: "blocked" });
    const files = await readdir(root, { recursive: true });
    const evidence = files.find((name) => name.endsWith("fake-finish-after-block.json"));
    expect(evidence).toBeDefined();
    expect(JSON.parse(await readFile(join(root, evidence!), "utf8"))).toMatchObject({ result: { isError: true,
      content: [{ text: expect.stringContaining(PRP_BLOCKER_ALREADY_REPORTED_MESSAGE) }] } });
    expect(JSON.stringify(JSON.parse(await readFile(join(root, evidence!), "utf8")))).not.toContain("continues this environment or tool blocker");
    await session.close({ reason: "test" });
  });

  it.each([1, 2])("keeps the accepted done result final after recovery in turn %i", async (turnNumber) => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-finish-finish-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-workspace-"));
    roots.push(root, workspace);
    const completionFeedback = vi.fn(async () => "Accepted. Await review.");
    const driver = new OpenCodeServerDriver({ completionFeedback, model: "openrouter/deepseek/deepseek-v4-flash-0731", runtimeDirectory: root, command: fixture, environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" } });
    const session = await driver.openSession({ runId: "finish-then-finish", normalizedSessionId: "finish-then-finish", workingDirectory: workspace });
    await session.startTurn({ message: { role: "user", text: "finish-after-finish" } });
    const events = await collectTurnEvents(session.events());
    const results = events.filter((event) => event.eventType === "run.result.proposed");
    expect(results).toHaveLength(1);
    expect(results[0].payload).toMatchObject({ reportedWorkDisposition: "done", summary: "Fake provider completed the task." });
    expect(events.at(-1)?.eventType).toBe("turn.completed");
    const files = await readdir(root, { recursive: true });
    const evidence = files.find((name) => name.endsWith("fake-finish-after-finish.json"));
    expect(evidence).toBeDefined();
    const calls = JSON.parse(await readFile(join(root, evidence!), "utf8"));
    expect(calls.first.result.isError).not.toBe(true);
    expect(completionFeedback).toHaveBeenCalledTimes(1);
    expect(JSON.parse(calls.first.result.content[0].text)).toMatchObject({
      accepted: true, feedback: "Accepted. Await review.", nextAction: expect.stringMatching(/withdraw an outdated request.*without further tool calls/),
    });
    expect(calls.repeated.result.content).toEqual(calls.first.result.content);
    expect(calls.repeated.result.isError).not.toBe(true);
    for (const rejected of [calls.rejected, calls.rejectedBlock]) {
      expect(rejected).toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining(PRP_RESULT_ALREADY_ACCEPTED_MESSAGE) }] } });
      expect(rejected.result.content[0].text).toContain("Do not call paperclip_finish or paperclip_block again in this turn");
      expect(rejected.result.content[0].text).toContain("end the turn");
    }
    let activeTurnId = results[0].turnId!;
    if (turnNumber === 2) {
      const later = await session.startTurn({ message: { role: "user", text: "finish" } });
      await collectTurnEvents(session.events());
      activeTurnId = later.turnId;
      expect(completionFeedback).toHaveBeenCalledTimes(2);
    }
    const snapshot = await session.snapshot();
    await session.close({ reason: "simulate reconnect" });

    expect(JSON.stringify(snapshot)).not.toContain("Accepted. Await review.");
    // Recreate the interval after acceptance but before the terminal event.
    const recovery = await driver.recoverSession({
      ...snapshot, activeTurnId, terminalTurns: snapshot.terminalTurns?.filter(turn => turn.turnId !== activeTurnId),
    });
    const restored = recovery.session!;
    try {
      const config = JSON.parse(await readFile(join(root, "finish-then-finish/config/opencode/opencode.json"), "utf8"));
      const { url, headers } = config.mcp.paperclip;
      const response = await fetch(url, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 101, method: "tools/call",
          params: { name: "paperclip_finish", arguments: snapshot.semanticResult!.result },
        }),
      });
      expect(await response.json()).toMatchObject({
        result: { isError: true, content: [{ text: PRP_RESULT_ALREADY_ACCEPTED_MESSAGE }] },
      });
      expect(completionFeedback).toHaveBeenCalledTimes(turnNumber);
    } finally {
      await restored.close({ reason: "test" });
    }
  });

  it.each(["monitor", "response_wake"] as const)("resolves an omitted %s through the real OpenCode MCP boundary only from current server state", async kind => {
    for (const eligible of [true, false]) {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-monitor-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-monitor-workspace-"));
    roots.push(root, workspace);
    const continuation = { kind, summary: "Wait for the saved task path.", idempotencyKey: "task-wait:saved" };
    const reads: string[] = [];
    const accepted: unknown[] = [];
    const diagnostics: string[] = [];
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731", runtimeDirectory: root, command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
      dynamicToolHandler: async call => {
        reads.push(call.tool);
        return { run: { id: "monitor-default" }, activeTask: { executionRunId: "monitor-default" },
          completionContinuation: eligible ? continuation : null };
      },
      completionFeedback: async result => { accepted.push(result); return "Accepted monitor wait."; },
      onDiagnostic: message => diagnostics.push(message),
    });
    const session = await driver.openSession({ runId: "monitor-default", normalizedSessionId: "monitor-default", workingDirectory: workspace });
    try {
      await session.startTurn({ message: { role: "user", text: "monitor-default" } });
      const events = await collectTurnEvents(session.events());
      expect(diagnostics).toContainEqual(expect.stringContaining('"schema":"paperclip.opencode.finish-input-diagnostic/v1","stage":"offered"'));
      expect(reads).toEqual(["get_task_context"]);
      if (eligible) {
        expect(accepted).toMatchObject([{ reportedWorkDisposition: "yielded", continuation }]);
        expect(events.filter(event => event.eventType === "run.result.proposed")).toHaveLength(1);
        expect((await session.snapshot()).semanticResult?.result).toMatchObject({ continuation });
      } else {
        expect(accepted).toEqual([]);
        expect(events.filter(event => event.eventType === "run.result.proposed")).toEqual([]);
        expect((await session.snapshot()).semanticResult).toBeNull();
      }
    } finally { await session.close({ reason: "saved wait default test complete" }); }
    }
  });

  it("keeps assigned discovery operation IDs at the authenticated MCP and controller boundary", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-assigned-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-workspace-"));
    roots.push(root, workspace);
    const calls: string[] = [];
    const operation = "paperclip_search_assigned_tools";
    const driver = new OpenCodeServerDriver({ model: "openrouter/deepseek/deepseek-v4.1-flash-1017", runtimeDirectory: root, command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
      dynamicTools: [{ name: operation, inputSchema: { type: "object" } }],
      dynamicToolHandler: async call => { calls.push(call.tool); if (call.tool !== operation) throw new Error("unauthorized operation"); return { tools: [] }; },
    });
    const session = await driver.openSession({ runId: "assigned-name", normalizedSessionId: "assigned-name", workingDirectory: workspace });
    try {
      await session.startTurn({ message: { role: "user", text: "Discover assigned tools via model registry." } });
      const events = await collectTurnEvents(session.events());
      expect(calls).toEqual([operation]);
      expect(events.some(event => event.eventType === "item.completed" && (event.payload as { item?: { is_error?: boolean } }).item?.is_error)).toBe(false);
    } finally { await session.close({ reason: "assigned operation identity test" }); }
  });

  it("normalizes a structured block result", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-block",
      normalizedSessionId: "block",
      workingDirectory: workspace,
    });
    await session.startTurn({
      message: { role: "user", text: "block-result" },
    });
    const events = await collectTurnEvents(session.events());
    expect(
      events.find((event) => event.eventType === "run.result.proposed")
        ?.payload,
    ).toMatchObject({
      reportedWorkDisposition: "blocked",
      blocker: { reasonCode: "test_dependency" },
    });
    await session.close({ reason: "test" });
  });

  it("designates the substantive pre-finish response instead of a trailing acknowledgement", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-final-selection",
      normalizedSessionId: "final-selection",
      workingDirectory: workspace,
    });
    await session.startTurn({
      message: { role: "user", text: "text-before-finish" },
    });
    const events = await collectTurnEvents(session.events());
    const finalMessages = events.filter(
      (event) =>
        event.eventType === "item.completed" &&
        event.payload.kind === "agentMessage" &&
        event.payload.channel === "final",
    );
    expect(finalMessages).toHaveLength(1);
    expect(finalMessages[0]?.payload.text).toBe(
      "Substantive answer before finish.",
    );
    expect(
      events
        .filter((event) => event.eventType === "item.delta")
        .map((event) => event.payload.text),
    ).toEqual(
      expect.arrayContaining(["Substantive answer before finish.", "Done."]),
    );
    await session.close({ reason: "test" });
  });

  it("does not promote opening commentary to the final response when work follows it", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-commentary-only",
      normalizedSessionId: "commentary-only",
      workingDirectory: workspace,
    });
    await session.startTurn({
      message: { role: "user", text: "commentary-only-before-work" },
    });
    const events = await collectTurnEvents(session.events());
    expect(
      events.filter(
        (event) =>
          event.eventType === "item.completed" &&
          event.payload.kind === "agentMessage" &&
          event.payload.channel === "final",
      ),
    ).toHaveLength(0);
    expect(
      events
        .filter((event) => event.eventType === "item.delta")
        .map((event) => event.payload.text),
    ).toContain("I will inspect the workspace first.");
    expect(events).toContainEqual(
      expect.objectContaining({ eventType: "run.result.proposed" }),
    );
    await session.close({ reason: "test" });
  });

  it("correlates the final response to the native message containing the semantic tool", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-correlated-final-selection",
      normalizedSessionId: "correlated-final-selection",
      workingDirectory: workspace,
    });
    await session.startTurn({
      message: { role: "user", text: "correlated-final-message" },
    });
    const events = await collectTurnEvents(session.events());
    const finalMessages = events.filter(
      (event) =>
        event.eventType === "item.completed" &&
        event.payload.kind === "agentMessage" &&
        event.payload.channel === "final",
    );
    expect(finalMessages).toHaveLength(1);
    expect(finalMessages[0]?.payload.text).toBe(
      "Correlated substantive final answer.",
    );
    const assistantDeltas = events.filter(
      (event) =>
        event.eventType === "item.delta" &&
        event.payload.kind === "agentMessage",
    );
    expect(assistantDeltas.map((event) => event.payload.text)).toEqual([
      "I will write the result now.",
      "Correlated substantive final answer.",
      "Done.",
    ]);
    expect(assistantDeltas).toHaveLength(3);
    expect(
      assistantDeltas.every(
        (event) =>
          event.payload.channel === "progress" &&
          event.payload.providerPhase === "commentary",
      ),
    ).toBe(true);
    expect(assistantDeltas.map((event) => event.payload.item)).toEqual([
      expect.objectContaining({
        type: "agentMessage",
        channel: "progress",
        phase: "commentary",
      }),
      expect.objectContaining({
        type: "agentMessage",
        channel: "progress",
        phase: "commentary",
      }),
      expect.objectContaining({
        type: "agentMessage",
        channel: "progress",
        phase: "commentary",
      }),
    ]);
    expect(finalMessages[0]?.itemId).toBe(
      assistantDeltas.find(
        (event) =>
          event.payload.text === "Correlated substantive final answer.",
      )?.itemId,
    );
    expect(finalMessages[0]?.payload).toMatchObject({
      kind: "agentMessage",
      channel: "final",
      providerPhase: "final_answer",
    });
    await session.startTurn({ message: { role: "user", text: "finish" } });
    const followUp = await collectTurnEvents(session.events());
    const followUpReplies = followUp.filter(
      (event) =>
        event.eventType === "item.completed" &&
        event.payload.kind === "agentMessage" &&
        event.payload.channel === "final",
    );
    expect(followUpReplies.map((event) => event.payload.text)).toEqual([
      "done [guide](guide.md)",
    ]);
    await session.close({ reason: "test" });
  });

  it("never settles a post-completion response truncated at the output limit", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-output-limit-after-tool",
      normalizedSessionId: "output-limit-after-tool",
      workingDirectory: workspace,
    });
    await session.startTurn({
      message: { role: "user", text: "output-limit-after-tool" },
    });
    const events = await collectTurnEvents(session.events());
    // The accepted completion report's summary resolves the durable reply;
    // the runaway text is incomplete by the provider's own finish reason.
    expect(events.some((event) => event.eventType === "run.result.proposed")).toBe(true);
    expect(events.at(-1)?.eventType).toBe("turn.completed");
    expect(
      events.filter(
        (event) =>
          event.eventType === "item.completed" &&
          event.payload.kind === "agentMessage" &&
          event.payload.channel === "final",
      ),
    ).toHaveLength(0);
    expect(
      events.some(
        (event) =>
          event.eventType === "harness.diagnostic" &&
          event.payload.code === "opencode_output_limit_reached",
      ),
    ).toBe(true);
    await session.close({ reason: "test" });
  });

  it.each([
    ["final-after-tool-commentary I keep narrating tool calls. Emit the tool call now.", "Fake provider completed the task."],
    ["I keep narrating tool calls. Emit the tool call now.", "Fake provider completed the task."],
    ["That call didn't return a visible result. Let me call again?", "Fake provider completed the task."],
    ["Wait I placed it after `</parameter>`? The assistant message includes only tool call?", "Fake provider completed the task."],
    ["Reject `Emit the tool call now.` in tool calls.", "Reject `Emit the tool call now.` in tool calls."],
    ["Changes requested. The retry loop can repeat a tool call.", "Changes requested. The retry loop can repeat a tool call."],
  ])("settles review text after completion: %s", async (reply, expected) => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-workspace-"));
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/controlled-model",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
    });
    const session = await driver.openSession({
      runId: "run-review", normalizedSessionId: "review", workingDirectory: workspace,
    });
    try {
      await session.startTurn({ message: { role: "user", text: `review-reply:${reply}` } });
      const events = await collectTurnEvents(session.events());
      expect(events.filter(event => event.eventType === "run.result.proposed")).toHaveLength(1);
      const final = events.filter(event => event.eventType === "item.completed" && event.payload.channel === "final");
      expect(final.map(event => event.payload)).toMatchObject([{ text: expected, item: { text: expected } }]);
      const exports: string[] = [];
      const observer = createOpenCodeCompanyObservability({
        model: "openrouter/controlled-model",
        environment: {
          PAPERCLIP_OBSERVABILITY_OPENCODE: "1",
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example/v1/traces",
          OTEL_LOG_ASSISTANT_RESPONSES: "1",
        },
        sensitiveValues: [],
        fetch: async (_url, init) => {
          exports.push(String(init?.body));
          return new Response("{}");
        },
        onDiagnostic: () => {},
      });
      for (const event of events) observer!.observe(event);
      await observer!.close();
      expect(exports.join("")).toContain(JSON.stringify({ key: "braintrust.output", value: { stringValue: expected } }));
    } finally {
      await session.close({ reason: "test" });
    }
  });

  it("uses provider structure rather than prose length to select a post-tool answer", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-post-tool-final-selection",
      normalizedSessionId: "post-tool-final-selection",
      workingDirectory: workspace,
    });
    await session.startTurn({
      message: { role: "user", text: "final-after-tool-commentary" },
    });
    const events = await collectTurnEvents(session.events());
    const finalMessages = events.filter(
      (event) =>
        event.eventType === "item.completed" &&
        event.payload.kind === "agentMessage" &&
        event.payload.channel === "final",
    );
    expect(finalMessages).toHaveLength(1);
    // Structure cannot tell commentary from an answer, so the saved reply keeps
    // all prose written after the last work tool, in order, as the person saw it.
    expect(finalMessages[0]?.payload.text).toBe(
      "This deliberately long pre-tool commentary discusses possible schema corrections, retries, compatibility details, and several implementation alternatives, but it is not the provider's final response.\n\nThis is the complete substantive answer emitted after the accepted completion tool call.",
    );
    await session.close({ reason: "test" });
  });
  it("keeps an answer written before the completion call when a later message only refers back to it", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-answer-then-reference",
      normalizedSessionId: "answer-then-reference",
      workingDirectory: workspace,
    });
    await session.startTurn({
      message: { role: "user", text: "answer-before-finish-then-reference" },
    });
    const events = await collectTurnEvents(session.events());
    const finalMessages = events.filter(
      (event) =>
        event.eventType === "item.completed" &&
        event.payload.kind === "agentMessage" &&
        event.payload.channel === "final",
    );
    expect(finalMessages).toHaveLength(1);
    // The saved reply must hold the answer the person saw, not only "Answered above".
    expect(finalMessages[0]?.payload.text).toBe(
      "Two inbox items need you: [COM-2](/COM/issues/COM-2) is blocked and [COM-1](/COM/issues/COM-1) is waiting for review.\n\nAnswered above: two inbox items need your attention.",
    );
    expect(finalMessages[0]?.itemId).toBe("part-reference");
    await session.close({ reason: "test" });
  });

  it("keeps a short answer written before the completion call when a later message only refers back to it", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-workspace-"));
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
    });
    const session = await driver.openSession({
      runId: "run-short-answer-then-reference",
      normalizedSessionId: "short-answer-then-reference",
      workingDirectory: workspace,
    });
    await session.startTurn({ message: { role: "user", text: "short-answer-before-finish-then-reference" } });
    const events = await collectTurnEvents(session.events());
    const finalMessages = events.filter(
      (event) => event.eventType === "item.completed" && event.payload.kind === "agentMessage" && event.payload.channel === "final",
    );
    expect(finalMessages).toHaveLength(1);
    expect(finalMessages[0]?.payload.text).toBe("The result is 42.\n\nAnswered above.");
    await session.close({ reason: "test" });
  });

  it("keeps a full answer written before the completion call when the later message is only \"Done.\"", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-workspace-"));
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
    });
    const session = await driver.openSession({
      runId: "run-long-answer-then-done",
      normalizedSessionId: "long-answer-then-done",
      workingDirectory: workspace,
    });
    await session.startTurn({ message: { role: "user", text: "long-answer-before-finish-then-done" } });
    const events = await collectTurnEvents(session.events());
    const finalMessages = events.filter(
      (event) => event.eventType === "item.completed" && event.payload.kind === "agentMessage" && event.payload.channel === "final",
    );
    expect(finalMessages).toHaveLength(1);
    expect(finalMessages[0]?.payload.text).toBe(
      "Morgan's run on [COM-1](/COM/issues/COM-1) finished: the landing page is saved as `index.html` on the task, with the hero, features and signup sections from the brief.\n\nDone.",
    );
    await session.close({ reason: "test" });
  });

  it.each([
    ["short-status-before-finish-then-short-answer", "Updated the Launch blockers status card."],
    ["short-answer-repeated-after-finish", "The result is 42."],
  ])("saves only a short complete answer written after the completion call: %s", async (prompt, expected) => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-workspace-"));
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
    });
    const session = await driver.openSession({
      runId: `run-${prompt}`,
      normalizedSessionId: prompt,
      workingDirectory: workspace,
    });
    await session.startTurn({ message: { role: "user", text: prompt } });
    const events = await collectTurnEvents(session.events());
    const finalMessages = events.filter(
      (event) => event.eventType === "item.completed" && event.payload.kind === "agentMessage" && event.payload.channel === "final",
    );
    expect(finalMessages).toHaveLength(1);
    expect(finalMessages[0]?.payload.text).toBe(expected);
    await session.close({ reason: "test" });
  });

  it("saves an answer once when the model restates it after the completion call", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-workspace-"),
    );
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
    });
    const session = await driver.openSession({
      runId: "run-answer-then-restatement",
      normalizedSessionId: "answer-then-restatement",
      workingDirectory: workspace,
    });
    await session.startTurn({
      message: { role: "user", text: "answer-before-finish-then-restatement" },
    });
    const events = await collectTurnEvents(session.events());
    const finalMessages = events.filter(
      (event) =>
        event.eventType === "item.completed" &&
        event.payload.kind === "agentMessage" &&
        event.payload.channel === "final",
    );
    expect(finalMessages).toHaveLength(1);
    expect(finalMessages[0]?.payload.text).toBe(
      "I can't change agent budgets from chat — that's board-only, and agent credentials get 403. Two agents also match \"Morgan,\" so choose the intended one and set $50/month on its budget tab: [Morgan budgets](/COM/agents/agent-morgan/budgets) or [Morgan Research budgets](/COM/agents/agent-morgan-research/budgets).",
    );
    expect(finalMessages[0]?.itemId).toBe("part-reference");
    await session.close({ reason: "test" });
  });

  it.each([
    ["answer-before-finish-then-rewrite", "Work on [COM-1 Website task](/COM/issues/COM-1) stopped at 06:57 UTC, about 90 seconds after starting: its run's local runner process exited unexpectedly (`runnerd exited unexpectedly`), all 3 automatic recovery attempts were exhausted, and Paperclip marked the task **blocked** with cause `native_session_retry_exhausted`. The human-supplied website brief had also not arrived, so no brief was saved.\n\n[The assigned agent, Morgan,](https://example.invalid) is in an error state. To resume, open COM-1 and use **Retry** on that task; it rechecks gates and preserves the failed attempt's evidence. Agents cannot retry it for you."],
    ["status-before-finish-then-answer", "Updated the [Launch blockers status card](/COM/status/status-card-launch) with current Synthetic Launch Notes verification.\n\n- **COM-1 \u2014 Mobile Safari checkout regression blocks launch** \u2014 `blocked`\n- Payment approval is now recorded as received; the mobile Safari checkout regression remains the blocker.\n- Only COM-1 appears in the bounded changed-issue set; no other Launch blockers were added."],
  ])("saves only the later message when %s writes its own answer after the completion call", async (prompt, expected) => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-workspace-"));
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
    });
    const session = await driver.openSession({
      runId: `run-${prompt}`,
      normalizedSessionId: prompt,
      workingDirectory: workspace,
    });
    await session.startTurn({ message: { role: "user", text: prompt } });
    const events = await collectTurnEvents(session.events());
    const finalMessages = events.filter(
      (event) =>
        event.eventType === "item.completed" &&
        event.payload.kind === "agentMessage" &&
        event.payload.channel === "final",
    );
    // The completion tool names the later message as the final response; a
    // planning note or an earlier copy of the answer is not saved with it.
    expect(finalMessages.map((event) => event.payload.text)).toEqual([expected]);
    expect(finalMessages[0]?.itemId).toBe("part-reference");
    await session.close({ reason: "test" });
  });

  it.each(["session.idle", "session.status", "session.error", "aborted"])("settles accepted completion before a racing %s event", async terminalType => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-completion-race-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-completion-race-workspace-"));
    roots.push(root, workspace);
    let stream: ReadableStreamDefaultController<Uint8Array>;
    let releaseFeedback!: () => void;
    let feedbackStarted!: () => void;
    const started = new Promise<void>(resolve => { feedbackStarted = resolve; });
    const release = new Promise<void>(resolve => { releaseFeedback = resolve; });
    const feedback = "Accepted. Keep the exact saved document link in the final response.";
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731", runtimeDirectory: root, command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
      fetch: async (input, init) => String(input).endsWith("/event")
        ? new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }), { headers: { "Content-Type": "text/event-stream" } })
        : fetch(input, init),
      completionFeedback: async () => { feedbackStarted(); await release; return feedback; },
    });
    const session = await driver.openSession({ runId: "completion-race", normalizedSessionId: "completion-race", workingDirectory: workspace });
    try {
      const events = collectTurnEvents(session.events());
      await session.startTurn({ message: { role: "user", text: "completion-feedback" } });
      await started;
      stream!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: terminalType === "aborted" ? "session.error" : terminalType, id: "terminal-during-feedback", properties: { sessionID: session.ids().providerSessionId, status: { type: "idle" }, error: terminalType === "aborted" ? { name: "MessageAbortedError", data: { message: "Aborted" } } : { name: "FixtureError", message: "Provider ended during feedback." } } })}\n\n`));
      // Drain the queued SSE frame before releasing the controller response.
      await new Promise<void>(resolve => setImmediate(resolve));
      releaseFeedback();
      const observed = await events;
      const proposed = observed.findIndex(event => event.eventType === "run.result.proposed");
      const completed = observed.findIndex(event => event.eventType === "item.completed" && event.payload.kind === "dynamicToolCall" && (event.payload.item as { result?: unknown })?.result === feedback);
      const terminal = observed.findIndex(event => TURN_TERMINAL_EVENT_TYPES.has(event.eventType));
      expect(proposed).toBeGreaterThanOrEqual(0);
      expect(completed).toBeGreaterThan(proposed);
      expect(terminal).toBeGreaterThan(completed);
      expect(observed.filter(event => event.eventType === "run.result.proposed")).toHaveLength(1);
      expect((await session.snapshot()).semanticResult).not.toBeNull();
      const sessionRoots = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory());
      await expect.poll(async () => JSON.parse(await readFile(join(root, sessionRoots[0]!.name, "data/fake-completion-feedback.json"), "utf8"))).toMatchObject([
        { result: { content: [{ text: expect.stringContaining(feedback) }] } },
      ]);
    } finally {
      releaseFeedback();
      await session.close({ reason: "test complete" });
    }
  });

  it.each(["close", "interrupt"] as const)("settles bound completion before explicit %s", async operation => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-completion-stop-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-completion-stop-workspace-"));
    roots.push(root, workspace);
    let releaseFeedback!: () => void, feedbackStarted!: () => void;
    const started = new Promise<void>(resolve => { feedbackStarted = resolve; });
    const release = new Promise<void>(resolve => { releaseFeedback = resolve; });
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731", runtimeDirectory: root, command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
      completionFeedback: async () => { feedbackStarted(); await release; return "Accepted completion."; },
    });
    const session = await driver.openSession({ runId: "completion-stop", normalizedSessionId: "completion-stop", workingDirectory: workspace });
    try {
      await session.startTurn({ message: { role: "user", text: "finish" } });
      await started;
      let stopped = false;
      const stop = session[operation]!({ reason: "fixture stop" }).then(() => { stopped = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(stopped).toBe(false);
      releaseFeedback();
      await stop;
      expect((await session.snapshot()).semanticResult).not.toBeNull();
      const transcript = await session.transcript!();
      expect(transcript.events.filter(event => event.eventType === "run.result.proposed")).toHaveLength(1);
      expect(transcript.events.some(event => event.eventType === "item.completed" && (event.payload.item as { is_error?: boolean })?.is_error)).toBe(false);
    } finally {
      releaseFeedback();
      await session.close({ reason: "test complete" });
    }
  });

  it("exports a stopped finish dispatch without accepting the report", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-stopped-report-"));
    roots.push(root);
    const batches: any[] = [];
    const receiver = createHttpServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      batches.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.end("{}");
    });
    await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve));
    const address = receiver.address();
    if (!address || typeof address === "string") throw new Error("collector did not bind");
    let releaseFeedback!: () => void, feedbackStarted!: () => void;
    const started = new Promise<void>(resolve => { feedbackStarted = resolve; });
    const release = new Promise<void>(resolve => { releaseFeedback = resolve; });
    const message = "Paperclip stopped the active provider turn";
    const driver = new OpenCodeServerDriver({
      model: "openrouter/test-model", runtimeDirectory: root, command: fixture,
      environment: {
        PATH: process.env.PATH, PAPERCLIP_OBSERVABILITY_OPENCODE: "1",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${address.port}/v1/traces`,
        OTEL_LOG_TOOL_DETAILS: "1",
      },
      completionFeedback: openCodeProxyCompletionFeedback(async () => {
        feedbackStarted();
        await release;
        return { success: false, outcome: "cancelled", contentItems: [{ type: "inputText", text: message }] };
      }),
    });
    let session: Awaited<ReturnType<typeof driver.openSession>> | undefined;
    try {
      session = await driver.openSession({ runId: "stopped-report", normalizedSessionId: "stopped-report", workingDirectory: root });
      const turn = await session.startTurn({ message: { role: "user", text: "completion-feedback" } });
      await started;
      const stopping = session.interrupt!({ turnId: turn.turnId });
      releaseFeedback();
      await stopping;
      expect((await session.snapshot()).semanticResult).toBeNull();
      await session.close({ reason: "test complete" });
      session = undefined;
      const spans = batches.flatMap(batch => batch.resourceSpans[0].scopeSpans[0].spans);
      expect(spans).toContainEqual(expect.objectContaining({
        name: "tool paperclip_finish", status: { code: 0 },
        attributes: expect.arrayContaining([{ key: "paperclip.tool.outcome", value: { stringValue: "cancelled" } }]),
      }));
    } finally {
      releaseFeedback();
      await session?.close({ reason: "test cleanup" });
      receiver.closeAllConnections();
      await new Promise<void>(resolve => receiver.close(() => resolve()));
    }
  });

  it("rejects malformed SSE frames", async () => {
    const stream = (value: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(value));
          controller.close();
        },
      });
    const consume = async (value: string) => {
      for await (const _event of openCodeServerDriverInternals.parseSse(
        stream(value),
      )) {
        // Consume the complete stream so parse failures are observed.
      }
    };
    await expect(consume("data: {bad json}\n\n")).rejects.toThrow();
  });

  it("keeps the turn and the tool outcome when OpenCode sends an event above the payload limit", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-oversized-sse-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-oversized-sse-workspace-"));
    roots.push(root, workspace);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let streamOpened!: () => void;
    const opened = new Promise<void>(resolve => { streamOpened = resolve; });
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731", runtimeDirectory: root, command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
      fetch: async (input, init) => String(input).endsWith("/event")
        ? new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; streamOpened(); } }), { headers: { "Content-Type": "text/event-stream" } })
        : fetch(input, init),
    });
    const session = await driver.openSession({ runId: "oversized-sse", normalizedSessionId: "oversized-sse", workingDirectory: workspace });
    try {
      const sessionID = session.ids().providerSessionId;
      const events = collectTurnEvents(session.events());
      await session.startTurn({ message: { role: "user", text: "run the full suite" } });
      await opened;
      const tail = "\nTests: 1 failed, 812 passed\nexit status 1";
      const output = "test output line\n".repeat(150_000) + tail;
      const send = (value: unknown) => {
        const bytes = new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`);
        for (let index = 0; index < bytes.length; index += 64 * 1024)
          stream.enqueue(bytes.subarray(index, index + 64 * 1024));
      };
      send({ type: "message.updated", properties: { info: { id: "msg_oversized", role: "assistant", sessionID } } });
      send({ type: "message.part.updated", properties: { part: {
        id: "prt_oversized", messageID: "msg_oversized", sessionID, type: "tool", callID: "call_oversized", tool: "bash",
        state: { status: "completed", input: { command: "pnpm test" }, output, title: "pnpm test", metadata: { exit: 1, output }, time: { start: 1, end: 2 } },
      } } });
      send({ type: "message.part.updated", properties: { part: {
        id: "prt_final", messageID: "msg_oversized", sessionID, type: "text",
        text: "The suite completed: one test failed; 812 passed.", time: { start: 3, end: 4 },
      } } });
      send({ type: "session.idle", properties: { sessionID } });
      const observed = await events;
      expect(observed.at(-1)?.eventType).toBe("turn.completed");
      const diagnostics = observed.filter(event => event.eventType === "harness.diagnostic");
      expect(diagnostics.map(event => event.payload.code)).toEqual([
        PROVIDER_PERFORMANCE_DIAGNOSTIC,
        "opencode_sse_event_compacted",
      ]);
      const tool = observed.find(event => event.eventType === "tool.execution.completed" && event.payload.executionId === "prt_oversized");
      expect(tool?.payload).toMatchObject({
        name: "bash",
        status: "completed",
        outputBytes: Buffer.byteLength(output),
        outputTruncated: true,
        outputDigest: null,
      });
      expect(String(tool?.payload.output).endsWith(tail)).toBe(true);
    } finally {
      await session.close({ reason: "test complete" });
    }
  });

  it("keeps the provider explanation when an API error response body exceeds the payload limit", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-large-error-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-large-error-workspace-"));
    roots.push(root, workspace);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let streamOpened!: () => void;
    const opened = new Promise<void>(resolve => { streamOpened = resolve; });
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731", runtimeDirectory: root, command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
      fetch: async (input, init) => String(input).endsWith("/event")
        ? new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; streamOpened(); } }), { headers: { "Content-Type": "text/event-stream" } })
        : fetch(input, init),
    });
    const session = await driver.openSession({ runId: "large-error", normalizedSessionId: "large-error", workingDirectory: workspace });
    try {
      const events = collectTurnEvents(session.events());
      await session.startTurn({ message: { role: "user", text: "diagnostic check" } });
      await opened;
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "session.error", properties: {
        sessionID: session.ids().providerSessionId, error: { name: "APIError", data: { message: "Provider is busy.", statusCode: 503,
          responseBody: "private-body".repeat(7000) } },
      } })}\n\n`));
      const observed = await events;
      const failure = observed.find(event => event.eventType === "turn.failed");
      expect(failure?.payload.error).toMatchObject({ providerFailure: { provider: "openrouter", category: "overloaded", message: "Provider is busy." } });
      // Provider text stays in display fields: the notice summary, never the failure message.
      expect((failure?.payload.error as Record<string, unknown>).message).toBeUndefined();
      expect(observed.find(event => event.eventType === "provider.notice.recorded")?.payload.summary).toBe("Provider is busy.");
      expect(JSON.stringify(failure)).not.toContain("private-body");
    } finally { await session.close({ reason: "test complete" }); }
  });

  it("classifies OpenCode ContextOverflowError as context_window_exhausted", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-overflow-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-overflow-workspace-"));
    roots.push(root, workspace);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let streamOpened!: () => void;
    const opened = new Promise<void>(resolve => { streamOpened = resolve; });
    const driver = new OpenCodeServerDriver({
      model: "paperclip/boundless/deepseek-v4.1-flash-1214-abliterated",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        PAPERCLIP_AI_PROVIDER_URL: "https://api.inference.boundless.network/v1",
        PAPERCLIP_AI_PROVIDER_KEY: "fixture-key",
        PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW: "1048576",
        PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT: "65536",
      },
      fetch: async (input, init) => String(input).endsWith("/event")
        ? new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; streamOpened(); } }), { headers: { "Content-Type": "text/event-stream" } })
        : fetch(input, init),
    });
    const session = await driver.openSession({ runId: "overflow-run", normalizedSessionId: "overflow-session", workingDirectory: workspace });
    try {
      const sessionDirs = await readdir(root);
      const config = JSON.parse(
        await readFile(join(root, sessionDirs[0]!, "config", "opencode", "opencode.json"), "utf8"),
      ) as { provider: { paperclip: { models: Record<string, { limit?: { context: number; output: number } }> } } };
      expect(config.provider.paperclip.models["boundless/deepseek-v4.1-flash-1214-abliterated"]?.limit).toEqual({
        context: 1048576,
        output: 65536,
      });

      const events = collectTurnEvents(session.events());
      await session.startTurn({ message: { role: "user", text: "continue analysis" } });
      await opened;
      const overflowMessage = "That request is too large for this model. Reduce the input or requested output and try again.";
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
        type: "session.error",
        properties: {
          sessionID: session.ids().providerSessionId,
          error: {
            name: "ContextOverflowError",
            data: {
              message: overflowMessage,
              responseBody: JSON.stringify({
                error: {
                  message: overflowMessage,
                  type: "invalid_request_error",
                  param: null,
                  code: "context_length_exceeded",
                },
              }),
            },
          },
        },
      })}\n\n`));
      const observed = await events;
      const failure = observed.find(event => event.eventType === "turn.failed");
      expect(failure?.payload.error).toMatchObject({
        code: "context_window_exhausted",
        providerFailure: {
          provider: "paperclip",
          category: "invalid_request",
          providerCode: "context_length_exceeded",
          message: overflowMessage,
        },
      });
      const notice = observed.find(event => event.eventType === "provider.notice.recorded");
      expect(notice?.payload).toMatchObject({
        category: "context_window_exhausted",
        scope: "session",
        recoverable: false,
        summary: overflowMessage,
      });
    } finally {
      await session.close({ reason: "test complete" });
    }

    const fallbackRoot = await mkdtemp(join(tmpdir(), "paperclip-opencode-fallback-limit-"));
    roots.push(fallbackRoot);
    const fallbackDriver = new OpenCodeServerDriver({
      model: "paperclip/custom/my-model",
      runtimeDirectory: fallbackRoot,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        PAPERCLIP_AI_PROVIDER_URL: "https://gateway.example/v1",
        PAPERCLIP_AI_PROVIDER_KEY: "fixture-key",
      },
    });
    const fallbackSession = await fallbackDriver.openSession({
      runId: "fallback-limit-run",
      normalizedSessionId: "fallback-limit-session",
      workingDirectory: workspace,
    });
    try {
      const dirs = await readdir(fallbackRoot);
      const fallbackConfig = JSON.parse(
        await readFile(join(fallbackRoot, dirs[0]!, "config", "opencode", "opencode.json"), "utf8"),
      ) as { provider: { paperclip: { models: Record<string, { limit?: { context: number; output: number } }> } } };
      expect(fallbackConfig.provider.paperclip.models["custom/my-model"]?.limit).toEqual({
        context: 128000,
        output: 0,
      });
    } finally {
      await fallbackSession.close({ reason: "test complete" });
    }
  });

  it("forwards validated model capabilities into the OpenCode provider config", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-capabilities-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-capabilities-workspace-"));
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "paperclip/deepseek-flash",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        PAPERCLIP_AI_PROVIDER_URL: "https://api.deepseek.com",
        PAPERCLIP_AI_PROVIDER_KEY: "fixture-key",
        PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES: JSON.stringify({
          attachment: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          ignored: "value",
        }),
      },
    });
    const session = await driver.openSession({
      runId: "capabilities-run",
      normalizedSessionId: "capabilities-session",
      workingDirectory: workspace,
    });
    try {
      const sessionDirs = await readdir(root);
      const config = JSON.parse(
        await readFile(join(root, sessionDirs[0]!, "config", "opencode", "opencode.json"), "utf8"),
      ) as { provider: { paperclip: { models: Record<string, Record<string, unknown>> } } };
      expect(config.provider.paperclip.models["deepseek-flash"]).toMatchObject({
        name: "deepseek-flash",
        attachment: true,
        modalities: { input: ["text", "image"], output: ["text"] },
      });
      expect(config.provider.paperclip.models["deepseek-flash"]).not.toHaveProperty("ignored");
    } finally {
      await session.close({ reason: "test complete" });
    }
  });

  it("ignores malformed or unrecognized model capability metadata", () => {
    expect(resolveOpenCodeModelCapabilities(undefined)).toEqual({});
    expect(resolveOpenCodeModelCapabilities("not json")).toEqual({});
    expect(resolveOpenCodeModelCapabilities(JSON.stringify({
      attachment: "yes",
      modalities: { input: ["text", "hologram"], output: ["text"], extra: ["image"] },
    }))).toEqual({ modalities: { output: ["text"] } });
  });

  it("fails the running turn with the exit cause when OpenCode stops mid-turn", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-server-lost-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-server-lost-workspace-"));
    roots.push(root, workspace);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let streamOpened!: () => void;
    const opened = new Promise<void>(resolve => { streamOpened = resolve; });
    let serverPid: number | undefined;
    let eventRequests = 0;
    // A fake cgroup v2 tree: the kernel records the kill as a new oom_kill.
    const procRoot = join(root, "proc");
    const cgroupRoot = join(root, "cgroup");
    const memoryEvents = (oomKills: number) => `oom 0\noom_kill ${oomKills}\n`;
    const refused = () => new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1"), { code: "ECONNREFUSED" }),
    });
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731", runtimeDirectory: root, command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
      memoryKillProbe: { procRoot, cgroupRoot },
      onSpawn: async ({ pid }) => {
        serverPid = pid;
        await mkdir(join(procRoot, String(pid)), { recursive: true });
        await mkdir(join(cgroupRoot, "init.scope"), { recursive: true });
        await writeFile(join(procRoot, String(pid), "cgroup"), "0::/init.scope\n");
        await writeFile(join(cgroupRoot, "memory.max"), "8589934592\n");
        await writeFile(join(cgroupRoot, "init.scope", "memory.events"), memoryEvents(0));
      },
      // Own the event stream so the fixture cannot finish the turn on its own,
      // then report the refused reconnects a dead server produces.
      fetch: async (input, init) => {
        if (!String(input).endsWith("/event")) return fetch(input, init);
        eventRequests += 1;
        if (eventRequests > 1) throw refused();
        return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; streamOpened(); } }),
          { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    const session = await driver.openSession({ runId: "server-lost", normalizedSessionId: "server-lost", workingDirectory: workspace });
    try {
      const events = collectTurnEvents(session.events());
      const turn = await session.startTurn({ message: { role: "user", text: "install dependencies" } });
      await opened;
      await writeFile(join(cgroupRoot, "init.scope", "memory.events"), memoryEvents(1));
      process.kill(serverPid!, "SIGKILL");
      stream.error(refused());
      const observed = await events;
      const failed = observed.at(-1);
      expect(failed).toMatchObject({
        eventType: "turn.failed",
        turnId: turn.turnId,
        payload: {
          status: "failed",
          providerTerminalObserved: false,
          error: {
            code: "opencode_server_exited",
            opencodeFailure: { kind: "server_exited", signal: "SIGKILL", connectionError: "ECONNREFUSED", memoryKill: "observed" },
          },
        },
      });
      const diagnostic = observed.find(event => event.eventType === "harness.diagnostic" && event.payload.code === "opencode_sse_failed");
      expect(diagnostic?.payload.failure).toEqual({
        kind: "server_exited", signal: "SIGKILL", connectionError: "ECONNREFUSED",
        memoryKill: "observed", memoryLimitBytes: 8_589_934_592,
        // The fixture never calls the model, so the proxy saw no traffic.
        providerRequests: 0, providerResponsesCompleted: 0, providerResponsesInterrupted: 0,
        providerRequestBytes: 0, providerResponseBytes: 0, providerInflightResponses: 0,
      });
      expect(eventRequests).toBe(4);
    } finally {
      await session.close({ reason: "test complete" });
    }
  });

  it("classifies a lost event stream from closed error fields only", async () => {
    const { openCodeEventStreamFailure } = openCodeServerDriverInternals;
    const running = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) as unknown as ChildProcess;
    const exited = Object.assign(new EventEmitter(), { exitCode: 137, signalCode: null }) as unknown as ChildProcess;
    const reset = new TypeError("fetch failed", { cause: Object.assign(new Error("private socket detail"), { code: "ECONNRESET" }) });
    expect(await openCodeEventStreamFailure(reset, exited)).toEqual({ kind: "server_exited", exitCode: 137, connectionError: "ECONNRESET" });
    expect(await openCodeEventStreamFailure(Object.assign(new Error("HTTP 502"), { httpStatus: 502 }), running))
      .toEqual({ kind: "http_error", httpStatus: 502 });
    expect(await openCodeEventStreamFailure(Object.assign(new Error("closed"), { streamClosed: true }), running))
      .toEqual({ kind: "stream_closed" });
    expect(await openCodeEventStreamFailure(new Error("private provider text"), running)).toEqual({ kind: "stream_error" });
    const unknownCode = new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "EPRIVATE" }) });
    const started = Date.now();
    expect(await openCodeEventStreamFailure(unknownCode, running)).toEqual({ kind: "connection_failed", connectionError: "unrecognized" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it("restarts OpenCode when session startup fails transiently", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-workspace-"),
    );
    roots.push(root, workspace);
    let failSessionCreate = true;
    const spawns: number[] = [];
    const commandLifecycle: string[] = [];
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
      },
      commandLifecycle: {
        beforeSpawn: () => {
          commandLifecycle.push("before");
        },
        afterSpawn: () => {
          commandLifecycle.push("after");
        },
        afterExit: () => {
          commandLifecycle.push("exit");
        },
      },
      fetch: async (input, init) => {
        if (
          failSessionCreate &&
          String(input).endsWith("/session") &&
          init?.method === "POST"
        ) {
          failSessionCreate = false;
          throw new Error("transient session initialization failure");
        }
        return fetch(input, init);
      },
      onSpawn: async ({ pid }) => {
        spawns.push(pid);
      },
    });
    const session = await driver.openSession({
      runId: "run-retry",
      normalizedSessionId: "retry",
      workingDirectory: workspace,
    });
    expect(session.ids().providerSessionId).toBe("ses_fake_1");
    expect(spawns.length).toBeGreaterThanOrEqual(2);
    expect(spawns.length).toBeLessThanOrEqual(3);
    expect(commandLifecycle).toEqual(
      [...Array.from({ length: spawns.length - 1 }, () => ["before", "after", "exit"]).flat(), "before", "after"],
    );
    let startupSpans: Array<{ name: string; outcome: string }> = [];
    for await (const event of session.events()) {
      if (
        event.eventType === "harness.diagnostic" &&
        event.payload.code === PROVIDER_PERFORMANCE_DIAGNOSTIC
      ) {
        startupSpans = parseProviderPerformanceSpans(event.payload, Date.now());
        break;
      }
    }
    expect(startupSpans).toContainEqual(
      expect.objectContaining({ name: "opencode.mcp_and_session", outcome: "failed" }),
    );
    expect(startupSpans).toContainEqual(
      expect.objectContaining({ name: "opencode.mcp_and_session", outcome: "ok" }),
    );
    await session.close({ reason: "test" });
    expect(commandLifecycle).toEqual(
      Array.from({ length: spawns.length }, () => ["before", "after", "exit"]).flat(),
    );
  });

  it("releases the executable binding when spawning fails before health checks", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-spawn-error-"));
    roots.push(root);
    const lifecycle: string[] = [];
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: join(root, "missing-executable"),
      commandLifecycle: {
        beforeSpawn: () => { lifecycle.push("before"); },
        afterSpawn: () => { lifecycle.push("spawned"); },
        afterExit: () => { lifecycle.push("released"); },
      },
    });
    await expect(driver.openSession({ runId: "spawn-error", normalizedSessionId: "spawn-error",
      workingDirectory: root })).rejects.toThrow("ENOENT");
    expect(lifecycle).toEqual(["before", "released"]);
  });

  it("reports startup exit details with stderr captured after spawn and redacted", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(
      join(tmpdir(), "paperclip-opencode-workspace-"),
    );
    roots.push(root, workspace);
    const exitingFixture = join(root, "exit-before-health.mjs");
    await writeFile(
      exitingFixture,
      "#!/usr/bin/env node\nimport { readFileSync } from 'node:fs';\nconst config = JSON.parse(readFileSync(`${process.env.XDG_CONFIG_HOME}/opencode/opencode.json`, 'utf8'));\nprocess.stderr.write(`credential=${process.env.OPENROUTER_API_KEY}\\ngateway=${config.provider.paperclip.options.apiKey}\\nauthorization=super-secret-opencode-token\\n`);\nprocess.exit(17);\n",
      { mode: 0o755 },
    );
    const diagnostics: string[] = [];
    const driver = new OpenCodeServerDriver({
      model: "paperclip/team/model-alias",
      runtimeDirectory: root,
      command: exitingFixture,
      onDiagnostic: (message) => { diagnostics.push(message); },
      environment: {
        PATH: process.env.PATH,
        OPENROUTER_API_KEY: "fixture-key",
        PAPERCLIP_AI_PROVIDER_KEY: "fixture-custom-gateway-key",
        PAPERCLIP_AI_PROVIDER_URL: "https://gateway.example/v1",
      },
    });
    const error = await driver
      .openSession({
        runId: "run-startup-exit",
        normalizedSessionId: "startup-exit",
        workingDirectory: workspace,
      })
      .then(
        () => "provider unexpectedly started",
        (cause: unknown) => String(cause),
      );
    expect(error).toContain("provider_process_exited");
    expect(error).toContain("provider=opencode");
    expect(error).toContain("stage=health");
    expect(error).toContain("[REDACTED]");
    expect(error).not.toContain("fixture-key");
    expect(error).not.toContain("fixture-custom-gateway-key");
    expect(error).not.toContain("super-secret-opencode-token");
    expect(diagnostics.join("")).toContain("gateway=[REDACTED]");
    expect(diagnostics.join("")).not.toContain("fixture-custom-gateway-key");
  });

  it.each(["network", "response"])("redacts custom gateway keys in %s errors", async (failure) => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-driver-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-workspace-"));
    roots.push(root, workspace);
    const key = "fixture-custom-gateway-key";
    const driver = new OpenCodeServerDriver({
      model: "paperclip/team/model-alias",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        PAPERCLIP_AI_PROVIDER_KEY: key,
        PAPERCLIP_AI_PROVIDER_URL: "https://gateway.example/v1",
      },
      fetch: async (input, init) => {
        if (String(input).endsWith("/session") && init?.method === "POST") {
          if (failure === "network") throw new Error(`Gateway rejected ${key}`);
          return new Response(`Gateway rejected ${key}`, { status: 400 });
        }
        return fetch(input, init);
      },
    });
    const error = await driver.openSession({
      runId: "run-gateway-error",
      normalizedSessionId: "gateway-error",
      workingDirectory: workspace,
    }).then(() => "provider unexpectedly started", (cause: unknown) => String(cause));
    expect(error).toContain("Gateway rejected [REDACTED]");
    expect(error).not.toContain(key);
  });

  it("captures child-session tool executions, usage, and deduplicates identical delegation.updated snapshots without leaking child prose", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-child-sse-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-child-sse-workspace-"));
    roots.push(root, workspace);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let streamOpened!: () => void;
    const opened = new Promise<void>(resolve => { streamOpened = resolve; });
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
      fetch: async (input, init) => String(input).endsWith("/event")
        ? new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; streamOpened(); } }), { headers: { "Content-Type": "text/event-stream" } })
        : fetch(input, init),
    });
    const session = await driver.openSession({
      runId: "child-sse",
      normalizedSessionId: "child-sse",
      workingDirectory: workspace,
    });
    try {
      const parentSessionId = session.ids().providerSessionId;
      const childSessionId = "ses_child_subagent_1";
      const unrelatedSessionId = "ses_unrelated_other";
      const events = collectTurnEvents(session.events());
      await session.startTurn({ message: { role: "user", text: "delegate work" } });
      await opened;
      const send = (value: unknown) => {
        stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`));
      };

      // Parent assistant message starts and emits a pending task tool call (no metadata.sessionId yet).
      send({ type: "message.updated", properties: { info: { id: "msg_parent_1", role: "assistant", sessionID: parentSessionId } } });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_task_1",
            messageID: "msg_parent_1",
            sessionID: parentSessionId,
            type: "tool",
            callID: "call_task_1",
            tool: "task",
            state: {
              status: "pending",
              input: {
                description: "Read alpha.txt",
                prompt: "Inspect alpha.txt",
                subagent_type: "explore",
              },
            },
          },
        },
      });

      // OpenCode creates the child session and emits a child tool part BEFORE parent metadata.sessionId arrives.
      send({ type: "session.created", properties: { info: { id: childSessionId, parentID: parentSessionId } } });
      send({
        type: "message.updated",
        properties: {
          info: {
            id: "msg_child_1",
            role: "assistant",
            sessionID: childSessionId,
            providerID: "opencode",
            modelID: "big-pickle",
            tokens: { input: 27400, output: 1850, reasoning: 0, cache: { read: 500, write: 0 } },
            cost: 0.042,
          },
        },
      });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_child_read_1",
            messageID: "msg_child_1",
            sessionID: childSessionId,
            type: "tool",
            callID: "call_child_read_1",
            tool: "read",
            state: { status: "running", title: "alpha.txt", input: { filePath: "alpha.txt" } },
          },
        },
      });
      // Child prose and reasoning must never leak into parent transcript or final answer.
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_child_reason_1",
            messageID: "msg_child_1",
            sessionID: childSessionId,
            type: "reasoning",
            text: "CHILD_INTERNAL_REASONING",
            time: { start: 1, end: 2 },
          },
        },
      });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_child_text_1",
            messageID: "msg_child_1",
            sessionID: childSessionId,
            type: "text",
            text: "CHILD_INTERNAL_PROSE",
            time: { start: 2, end: 3 },
          },
        },
      });
      send({
        type: "message.part.delta",
        properties: {
          sessionID: childSessionId,
          messageID: "msg_child_1",
          partID: "prt_child_text_1",
          field: "text",
          delta: "_DELTA",
        },
      });

      // Unrelated session events must remain ignored.
      send({
        type: "message.updated",
        properties: {
          info: {
            id: "msg_unrelated_1",
            role: "assistant",
            sessionID: unrelatedSessionId,
            tokens: { input: 99999, output: 100 },
            cost: 9.99,
          },
        },
      });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_unrelated_tool",
            messageID: "msg_unrelated_1",
            sessionID: unrelatedSessionId,
            type: "tool",
            tool: "bash",
            state: { status: "completed", output: "unrelated" },
          },
        },
      });

      // Parent task part now correlates metadata.sessionId and model object; send an identical back-to-back update.
      send({
        id: "sse_task_upd_1",
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_task_1",
            messageID: "msg_parent_1",
            sessionID: parentSessionId,
            type: "tool",
            callID: "call_task_1",
            tool: "task",
            state: {
              status: "running",
              title: "Scanning alpha.txt",
              input: {
                description: "Read alpha.txt",
                prompt: "Inspect alpha.txt",
                subagent_type: "explore",
              },
              metadata: {
                sessionId: childSessionId,
                model: { providerID: "opencode", modelID: "big-pickle" },
              },
              time: { start: 10 },
            },
          },
        },
      });
      send({
        id: "sse_task_upd_2",
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_task_1",
            messageID: "msg_parent_1",
            sessionID: parentSessionId,
            type: "tool",
            callID: "call_task_1",
            tool: "task",
            state: {
              status: "running",
              title: "Scanning alpha.txt",
              input: {
                description: "Read alpha.txt",
                prompt: "Inspect alpha.txt",
                subagent_type: "explore",
              },
              metadata: {
                sessionId: childSessionId,
                model: { providerID: "opencode", modelID: "big-pickle" },
              },
              time: { start: 10, updated: 11 },
            },
          },
        },
      });

      // Child tool completes, then child session goes idle (must NOT complete parent turn).
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_child_read_1",
            messageID: "msg_child_1",
            sessionID: childSessionId,
            type: "tool",
            callID: "call_child_read_1",
            tool: "read",
            state: { status: "completed", output: "secret=COBALT", title: "alpha.txt" },
          },
        },
      });
      send({ type: "session.idle", properties: { sessionID: childSessionId } });

      // Parent task completes and parent writes final answer.
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_task_1",
            messageID: "msg_parent_1",
            sessionID: parentSessionId,
            type: "tool",
            callID: "call_task_1",
            tool: "task",
            state: {
              status: "completed",
              title: "Read alpha.txt",
              input: {
                description: "Read alpha.txt",
                prompt: "Inspect alpha.txt",
                subagent_type: "explore",
              },
              metadata: {
                sessionId: childSessionId,
                model: { providerID: "opencode", modelID: "big-pickle" },
              },
              output: "<task_result>Found COBALT</task_result>",
            },
          },
        },
      });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_parent_final",
            messageID: "msg_parent_1",
            sessionID: parentSessionId,
            type: "text",
            text: "Parent final answer: COBALT.",
            time: { start: 20, end: 21 },
          },
        },
      });
      send({ type: "session.idle", properties: { sessionID: parentSessionId } });

      const observed = await events;
      expect(observed.at(-1)?.eventType).toBe("turn.completed");

      // Identical back-to-back delegation.updated was deduplicated, and child.model is parsed from object.
      const delegationUpdates = observed.filter(event => event.eventType === "delegation.updated");
      expect(delegationUpdates).toHaveLength(1);
      expect(delegationUpdates[0]?.payload).toMatchObject({
        delegationId: "prt_task_1",
        children: [{ childId: "prt_task_1", model: "opencode/big-pickle" }],
      });

      // Buffered + live child tool executions were emitted with parentItemId pointing to prt_task_1.
      const childTools = observed.filter(
        event =>
          event.eventType.startsWith("tool.execution.") &&
          event.payload.executionId === "prt_child_read_1",
      );
      expect(childTools.map(event => event.eventType)).toEqual([
        "tool.execution.progressed",
        "tool.execution.completed",
      ]);
      for (const toolEvent of childTools) {
        expect(toolEvent.payload.parentItemId).toBe("prt_task_1");
      }

      // Unrelated session tools/usage were dropped.
      expect(observed.some(event => event.payload.executionId === "prt_unrelated_tool")).toBe(false);
      expect(observed.some(event => event.payload.usageMessageId === "msg_unrelated_1")).toBe(false);

      // Child token usage and cost were forwarded.
      const childUsage = observed.find(
        event => event.eventType === "item.completed" && event.payload.kind === "usage" && event.payload.usageMessageId === "msg_child_1",
      );
      expect(childUsage?.payload.usage).toMatchObject({
        input: 27400,
        output: 1850,
        costUsd: 0.042,
        model: "opencode/big-pickle",
        provider: "opencode",
      });

      // Child prose/reasoning did not leak into parent items or final answer.
      const serialized = JSON.stringify(observed);
      expect(serialized).not.toContain("CHILD_INTERNAL_PROSE");
      expect(serialized).not.toContain("CHILD_INTERNAL_REASONING");
      const finalMessage = observed.find(
        event => event.eventType === "item.completed" && event.payload.kind === "agentMessage",
      );
      expect(finalMessage?.payload.text).toBe("Parent final answer: COBALT.");
    } finally {
      await session.close({ reason: "test complete" });
    }
  });

  it("forwards child-session permission and question events through runtime request handlers while ignoring unrelated sessions", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-child-perm-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-child-perm-workspace-"));
    roots.push(root, workspace);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let streamOpened!: () => void;
    const opened = new Promise<void>(resolve => { streamOpened = resolve; });
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
      fetch: async (input, init) => String(input).endsWith("/event")
        ? new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; streamOpened(); } }), { headers: { "Content-Type": "text/event-stream" } })
        : fetch(input, init),
    });
    const session = await driver.openSession({
      runId: "child-perm",
      normalizedSessionId: "child-perm",
      workingDirectory: workspace,
    });
    try {
      const parentSessionId = session.ids().providerSessionId;
      const childSessionId = "ses_child_perm_1";
      const events = collectTurnEvents(session.events());
      await session.startTurn({ message: { role: "user", text: "delegate guarded work" } });
      await opened;
      const send = (value: unknown) => {
        stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`));
      };

      send({ type: "session.created", properties: { info: { id: childSessionId, parentID: parentSessionId } } });
      send({
        type: "permission.asked",
        properties: {
          id: "perm_child_1",
          sessionID: childSessionId,
          permission: "bash",
          title: "Run guarded command",
        },
      });
      send({
        type: "permission.asked",
        properties: {
          id: "perm_unrelated_1",
          sessionID: "ses_unrelated_perm",
          permission: "bash",
          title: "Should be ignored",
        },
      });
      send({
        type: "permission.replied",
        properties: {
          requestID: "perm_child_1",
          sessionID: childSessionId,
          reply: "once",
        },
      });
      send({
        type: "question.asked",
        properties: {
          id: "q_child_1",
          sessionID: childSessionId,
          questions: [
            {
              header: "Confirm",
              question: "Proceed with subagent change?",
              options: [{ label: "Yes", description: "Continue" }],
            },
          ],
        },
      });
      send({
        type: "question.replied",
        properties: {
          id: "q_child_1",
          sessionID: childSessionId,
        },
      });
      send({ type: "message.updated", properties: { info: { id: "msg_parent_done", role: "assistant", sessionID: parentSessionId } } });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_parent_done",
            messageID: "msg_parent_done",
            sessionID: parentSessionId,
            type: "text",
            text: "All guarded work done.",
            time: { start: 1, end: 2 },
          },
        },
      });
      send({ type: "session.idle", properties: { sessionID: parentSessionId } });

      const observed = await events;
      const createdIds = observed
        .filter(event => event.eventType === "runtime_request.created")
        .map(event => (event.payload.request as Record<string, unknown>).requestId);
      expect(createdIds).toEqual(["perm_child_1", "q_child_1"]);

      const resolvedIds = observed
        .filter(event => event.eventType === "runtime_request.resolved")
        .map(event => event.itemId);
      expect(resolvedIds).toEqual(["perm_child_1", "q_child_1"]);
    } finally {
      await session.close({ reason: "test complete" });
    }
  });

  it("rebinds a resumed child session to the new parent turn while keeping prior-turn child messages tied to their original turn", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-child-resume-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-child-resume-workspace-"));
    roots.push(root, workspace);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let streamOpened!: () => void;
    const opened = new Promise<void>(resolve => { streamOpened = resolve; });
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
      fetch: async (input, init) => String(input).endsWith("/event")
        ? new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; streamOpened(); } }), { headers: { "Content-Type": "text/event-stream" } })
        : fetch(input, init),
    });
    const session = await driver.openSession({
      runId: "child-resume",
      normalizedSessionId: "child-resume",
      workingDirectory: workspace,
    });
    try {
      const parentSessionId = session.ids().providerSessionId;
      const childSessionId = "ses_child_reused";
      const send = (value: unknown) => {
        stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`));
      };

      // Turn 1: parent spawns child session and runs a child tool + usage.
      const turn1EventsPromise = collectTurnEvents(session.events());
      const turn1 = await session.startTurn({ message: { role: "user", text: "first turn" } });
      await opened;
      send({ type: "message.updated", properties: { info: { id: "msg_parent_t1", role: "assistant", sessionID: parentSessionId } } });
      send({ type: "session.created", properties: { info: { id: childSessionId, parentID: parentSessionId } } });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_task_t1",
            messageID: "msg_parent_t1",
            sessionID: parentSessionId,
            type: "tool",
            tool: "task",
            state: {
              status: "running",
              input: { description: "First delegation", subagent_type: "explore" },
              metadata: { sessionId: childSessionId },
            },
          },
        },
      });
      send({
        type: "message.updated",
        properties: {
          info: {
            id: "msg_child_t1",
            role: "assistant",
            sessionID: childSessionId,
            tokens: { input: 1000, output: 200 },
            cost: 0.01,
          },
        },
      });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_child_tool_t1",
            messageID: "msg_child_t1",
            sessionID: childSessionId,
            type: "tool",
            tool: "read",
            state: { status: "completed", output: "turn1" },
          },
        },
      });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_task_t1",
            messageID: "msg_parent_t1",
            sessionID: parentSessionId,
            type: "tool",
            tool: "task",
            state: { status: "completed", metadata: { sessionId: childSessionId }, output: "done t1" },
          },
        },
      });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_parent_t1_final",
            messageID: "msg_parent_t1",
            sessionID: parentSessionId,
            type: "text",
            text: "Turn 1 complete.",
            time: { start: 1, end: 2 },
          },
        },
      });
      send({ type: "session.idle", properties: { sessionID: parentSessionId } });
      const turn1Events = await turn1EventsPromise;
      expect(turn1Events.at(-1)?.eventType).toBe("turn.completed");

      // Turn 2 (after attachRun): parent resumes the SAME child session under a new task part,
      // and child usage + tool arrive BEFORE prt_task_t2 carries metadata.sessionId.
      session.attachRun!({ runId: "child-resume-run-2" });
      const turn2EventsPromise = collectTurnEvents(session.events());
      const turn2 = await session.startTurn({ message: { role: "user", text: "second turn" } });
      send({ type: "message.updated", properties: { info: { id: "msg_parent_t2", role: "assistant", sessionID: parentSessionId } } });
      // A late straggling frame from Turn 1's child message must stay tied to Turn 1 and be dropped.
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_child_tool_t1_late",
            messageID: "msg_child_t1",
            sessionID: childSessionId,
            type: "tool",
            tool: "bash",
            state: { status: "completed", output: "late straggler" },
          },
        },
      });
      // New child message and tool on Turn 2 arrive BEFORE parent task metadata.sessionId.
      send({
        type: "message.updated",
        properties: {
          info: {
            id: "msg_child_t2",
            role: "assistant",
            sessionID: childSessionId,
            providerID: "opencode",
            modelID: "big-pickle",
            tokens: { input: 2200, output: 450 },
            cost: 0.025,
          },
        },
      });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_child_tool_t2",
            messageID: "msg_child_t2",
            sessionID: childSessionId,
            type: "tool",
            tool: "grep",
            state: { status: "completed", output: "matched" },
          },
        },
      });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_task_t2",
            messageID: "msg_parent_t2",
            sessionID: parentSessionId,
            type: "tool",
            tool: "task",
            state: {
              status: "running",
              input: { description: "Resumed delegation", subagent_type: "explore" },
              metadata: { sessionId: childSessionId },
            },
          },
        },
      });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_task_t2",
            messageID: "msg_parent_t2",
            sessionID: parentSessionId,
            type: "tool",
            tool: "task",
            state: { status: "completed", metadata: { sessionId: childSessionId }, output: "done t2" },
          },
        },
      });
      send({
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_parent_t2_final",
            messageID: "msg_parent_t2",
            sessionID: parentSessionId,
            type: "text",
            text: "Turn 2 complete.",
            time: { start: 3, end: 4 },
          },
        },
      });
      send({ type: "session.idle", properties: { sessionID: parentSessionId } });
      const turn2Events = await turn2EventsPromise;
      expect(turn2Events.at(-1)?.eventType).toBe("turn.completed");

      const turn2ChildTool = turn2Events.find(
        event => event.eventType === "tool.execution.completed" && event.payload.executionId === "prt_child_tool_t2",
      );
      expect(turn2ChildTool).toMatchObject({
        turnId: turn2.turnId,
        payload: { executionId: "prt_child_tool_t2", parentItemId: "prt_task_t2" },
      });

      const turn2ChildUsage = turn2Events.find(
        event => event.eventType === "item.completed" && event.payload.kind === "usage" && event.payload.usageMessageId === "msg_child_t2",
      );
      expect(turn2ChildUsage).toMatchObject({
        turnId: turn2.turnId,
        payload: {
          usageMessageId: "msg_child_t2",
          usage: { input: 2200, output: 450, costUsd: 0.025, model: "opencode/big-pickle" },
        },
      });

      expect(
        turn2Events.some(event => event.payload.executionId === "prt_child_tool_t1_late"),
      ).toBe(false);
      expect(turn1.turnId).not.toBe(turn2.turnId);
    } finally {
      await session.close({ reason: "test complete" });
    }
  });

  it("emits content-free opencode startup performance spans on open and recover", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-startup-spans-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-startup-spans-ws-"));
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "opencode/big-pickle",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH },
    });
    const expectedPhases = [
      "opencode.prepare_state",
      "opencode.prepare_runtime",
      "opencode.spawn_and_health",
      "opencode.mcp_and_session",
    ];
    const readStartupDiagnostic = async (
      events: AsyncIterable<PrpEvent>,
    ): Promise<PrpEvent> => {
      for await (const event of events) {
        if (
          event.eventType === "harness.diagnostic" &&
          event.payload.code === PROVIDER_PERFORMANCE_DIAGNOSTIC
        ) {
          return event;
        }
      }
      throw new Error("missing startup performance diagnostic");
    };
    const opened = await driver.openSession({
      runId: "startup-spans-open",
      normalizedSessionId: "startup-spans-session",
      workingDirectory: workspace,
    });
    let snapshot;
    try {
      const diagnostic = await readStartupDiagnostic(opened.events());
      const parsed = parseProviderPerformanceSpans(diagnostic.payload, Date.now());
      expect(parsed.map((span) => span.name)).toEqual(expectedPhases);
      for (const span of parsed) {
        expect(span.outcome).toBe("ok");
        expect(span.endedAtMs).toBeGreaterThanOrEqual(span.startedAtMs);
      }
      snapshot = await opened.snapshot();
    } finally {
      await opened.close({ reason: "test open complete" });
    }

    const recovered = await driver.recoverSession(snapshot);
    expect(recovered.recovered).toBe(true);
    const restoredSession = recovered.session!;
    try {
      const diagnostic = await readStartupDiagnostic(restoredSession.events());
      const parsed = parseProviderPerformanceSpans(diagnostic.payload, Date.now());
      expect(parsed.map((span) => span.name)).toEqual(expectedPhases);
      for (const span of parsed) {
        expect(span.outcome).toBe("ok");
        expect(span.endedAtMs).toBeGreaterThanOrEqual(span.startedAtMs);
      }
    } finally {
      await restoredSession.close({ reason: "test recover complete" });
    }
  });

  it("cleans up isolated home when parallel runtime preparation fails", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-wave-cleanup-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-wave-cleanup-ws-"));
    roots.push(root, workspace);
    const missingSkillRoot = join(root, "does-not-exist-skill");
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
      runtimeContext: runtimeContext(missingSkillRoot, workspace),
    });
    await expect(
      driver.openSession({
        runId: "wave-cleanup-fail",
        normalizedSessionId: "wave-cleanup-session",
        workingDirectory: workspace,
      }),
    ).rejects.toThrow();

    const sessionDirs = await readdir(root);
    for (const dir of sessionDirs) {
      const homesDir = join(root, dir, "isolated-homes");
      const remaining = await readdir(homesDir).catch(() => []);
      expect(remaining).toEqual([]);
    }
  });

  it("disables unused headless subsystems in opencode.json and environment while keeping skills enabled", async () => {
    await chmod(fixture, 0o755);
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-headless-flags-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-headless-flags-ws-"));
    roots.push(root, workspace);
    const driver = new OpenCodeServerDriver({
      model: "opencode/big-pickle",
      runtimeDirectory: root,
      command: fixture,
      environment: { PATH: process.env.PATH },
    });
    const session = await driver.openSession({
      runId: "headless-flags",
      normalizedSessionId: "headless-flags-session",
      workingDirectory: workspace,
    });
    try {
      const sessionDirs = await readdir(root);
      const sessionDir = sessionDirs[0]!;
      const config = JSON.parse(
        await readFile(join(root, sessionDir, "config", "opencode", "opencode.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(config.lsp).toBe(false);
      expect(config.snapshot).toBe(false);
      expect(config.autoupdate).toBe(false);
      expect(config.share).toBe("disabled");
      const childEnv = JSON.parse(
        await readFile(join(root, sessionDir, "data", "fake-environment.json"), "utf8"),
      ) as { keys: string[] };
      expect(childEnv.keys).toEqual(expect.arrayContaining([
        "OPENCODE_DISABLE_EMBEDDED_WEB_UI",
        "OPENCODE_DISABLE_LSP_DOWNLOAD",
        "OPENCODE_DISABLE_AUTOUPDATE",
        "OPENCODE_DISABLE_SHARE",
        "OPENCODE_DISABLE_TERMINAL_TITLE",
        "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT",
        "OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER",
        "OPENCODE_PURE",
      ]));
      for (const disallowed of [
        "OPENCODE_DISABLE_PRUNE",
        "OPENCODE_DISABLE_CLAUDE_CODE",
        "OPENCODE_DISABLE_CLAUDE_CODE_SKILLS",
        "OPENCODE_DISABLE_EXTERNAL_SKILLS",
      ]) {
        expect(childEnv.keys).not.toContain(disallowed);
      }
    } finally {
      await session.close({ reason: "test complete" });
    }

    const custodyDriver = new OpenCodeServerDriver({
      model: "opencode/big-pickle",
      runtimeDirectory: root,
      command: fixture,
      environment: {
        PATH: process.env.PATH,
        ...configuredEnvironmentProjection(
          { CUSTODY_SECRET: "secret-value-for-output-custody" },
          ["CUSTODY_SECRET"],
        ),
      },
    });
    const custodySession = await custodyDriver.openSession({
      runId: "headless-flags-custody",
      normalizedSessionId: "headless-flags-custody-session",
      workingDirectory: workspace,
    });
    try {
      const custodyEnv = JSON.parse(
        await readFile(join(root, "headless-flags-custody-session", "data", "fake-environment.json"), "utf8"),
      ) as { keys: string[] };
      expect(custodyEnv.keys).not.toContain("OPENCODE_PURE");
    } finally {
      await custodySession.close({ reason: "test custody complete" });
    }
  });

  it("discovers assigned skills in the pinned OpenCode release with headless flags enabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-real-headless-skills-"));
    const workspace = await mkdtemp(join(tmpdir(), "paperclip-opencode-real-headless-ws-"));
    const skillRoot = join(root, "skill-bundle");
    const instructionRoot = join(root, "instruction-bundle");
    roots.push(root, workspace);
    await mkdir(skillRoot, { recursive: true });
    await mkdir(instructionRoot, { recursive: true });
    await writeFile(
      join(skillRoot, "SKILL.md"),
      "---\nname: assigned\ndescription: Assigned skill verified under headless flags\n---\nUse this skill.\n",
      "utf8",
    );
    await writeFile(join(instructionRoot, "AGENTS.md"), "# Instructions\n", "utf8");
    let serverOrigin = "";
    let authHeader = "";
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      runtimeDirectory: root,
      command: resolvePinnedOpenCodeCommand(),
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "fixture-key" },
      runtimeContext: runtimeContext(skillRoot, instructionRoot),
      fetch: async (input, init) => {
        const url = String(input);
        if (!serverOrigin && url.endsWith("/global/health")) {
          serverOrigin = new URL(url).origin;
          const headers = init?.headers as Record<string, string> | undefined;
          authHeader = headers?.Authorization ?? "";
        }
        return fetch(input, init);
      },
    });
    const session = await driver.openSession({
      runId: "real-headless-skills",
      normalizedSessionId: "real-headless-skills-session",
      workingDirectory: workspace,
    });
    try {
      expect(serverOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const response = await fetch(`${serverOrigin}/skill`, {
        headers: { Authorization: authHeader },
      });
      expect(response.ok).toBe(true);
      const skills = (await response.json()) as Array<{ name?: string }>;
      expect(skills.some((skill) => skill.name === "assigned")).toBe(true);
    } finally {
      await session.close({ reason: "test complete" });
    }
  }, 30_000);

  it("wakes waitForHealth once on stdout listening banner (before or during wait), backs off on retries, and keeps draining stdout", async () => {
    const { PassThrough } = await import("node:stream");
    const makeFakeChild = () => {
      const emitter = new EventEmitter();
      const stdout = new PassThrough();
      return Object.assign(emitter, {
        stdout,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
      });
    };

    const childBefore = makeFakeChild();
    const waitBefore = openCodeServerDriverInternals.createOpenCodeListeningWake(childBefore);
    childBefore.stdout.write("opencode server listening on http://127.0.0.1:4321\n");
    const t0 = Date.now();
    await waitBefore(250);
    expect(Date.now() - t0).toBeLessThan(100);
    const t1 = Date.now();
    await waitBefore(30);
    expect(Date.now() - t1).toBeGreaterThanOrEqual(20);

    const childDuring = makeFakeChild();
    const waitDuring = openCodeServerDriverInternals.createOpenCodeListeningWake(childDuring);
    const t2 = Date.now();
    const pending = waitDuring(400);
    setTimeout(() => {
      childDuring.stdout.write("opencode server ");
      childDuring.stdout.write("listening on http://127.0.0.1:4322\n");
    }, 20);
    await pending;
    expect(Date.now() - t2).toBeLessThan(200);
    const t3 = Date.now();
    await waitDuring(30);
    expect(Date.now() - t3).toBeGreaterThanOrEqual(20);

    const drained = new Promise<void>((resolveDrain) => {
      childDuring.stdout.once("end", resolveDrain);
    });
    for (let i = 0; i < 64; i += 1) {
      childDuring.stdout.write("x".repeat(4096));
    }
    childDuring.stdout.end();
    await drained;
  });

  it("aborts a wedged pre-banner health probe on stdout listening banner or child exit", async () => {
    const { PassThrough } = await import("node:stream");
    const makeFakeChild = () => {
      const emitter = new EventEmitter();
      const stdout = new PassThrough();
      return Object.assign(emitter, {
        stdout,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
      });
    };

    const childBanner = makeFakeChild();
    const wakeBanner = openCodeServerDriverInternals.createOpenCodeListeningWake(childBanner);
    let attempts = 0;
    let firstAborted = false;
    let secondSignalAborted: boolean | null = null;
    const bannerFetcher: typeof globalThis.fetch = async (_input, init) => {
      attempts += 1;
      if (attempts === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () => {
            firstAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
          setTimeout(() => {
            childBanner.stdout.write("opencode server listening on http://127.0.0.1:4323\n");
          }, 20);
        });
      }
      secondSignalAborted = init?.signal?.aborted ?? false;
      return new Response(JSON.stringify({ healthy: true, version: "1.18.34" }), { status: 200 });
    };

    const t0 = Date.now();
    const health = await openCodeServerDriverInternals.waitForHealth(
      "http://127.0.0.1:4323",
      "Basic test",
      bannerFetcher,
      childBanner,
      () => "",
      null,
      wakeBanner,
    );
    expect(Date.now() - t0).toBeLessThan(300);
    expect(firstAborted).toBe(true);
    expect(attempts).toBe(2);
    expect(secondSignalAborted).toBe(false);
    expect(health).toEqual({ healthy: true, version: "1.18.34" });

    const childExit = makeFakeChild();
    const wakeExit = openCodeServerDriverInternals.createOpenCodeListeningWake(childExit);
    let exitAborted = false;
    const exitFetcher: typeof globalThis.fetch = async (_input, init) =>
      await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const onAbort = () => {
          exitAborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        setTimeout(() => {
          childExit.exitCode = 1;
          childExit.emit("exit");
        }, 20);
      });

    const t1 = Date.now();
    await expect(
      openCodeServerDriverInternals.waitForHealth(
        "http://127.0.0.1:4324",
        "Basic test",
        exitFetcher,
        childExit,
        () => "boom",
        null,
        wakeExit,
      ),
    ).rejects.toThrow("provider_process_exited");
    expect(Date.now() - t1).toBeLessThan(300);
    expect(exitAborted).toBe(true);
  });
});
