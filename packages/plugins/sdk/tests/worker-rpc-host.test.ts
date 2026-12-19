import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { definePlugin } from "../src/define-plugin.js";
import {
  createNotification,
  createRequest,
  createErrorResponse,
  createSuccessResponse,
  isJsonRpcRequest,
  isJsonRpcResponse,
  isJsonRpcNotification,
  parseMessage,
  HOST_TO_WORKER_OPTIONAL_METHODS,
  HOST_TO_WORKER_REQUIRED_METHODS,
  JSONRPC_ERROR_CODES,
  PLUGIN_RPC_ERROR_CODES,
  serializeMessage,
  type HostToWorkerMethodName,
  type JsonRpcNotification,
  type JsonRpcResponse,
  type PluginInvocationContext,
} from "../src/protocol.js";
import { isWorkerEntrypoint, startWorkerRpcHost } from "../src/worker-rpc-host.js";
import { PluginEnvironmentStopError, readEnvironmentStopFailure } from "../src/environment-stop-error.js";

describe("isWorkerEntrypoint", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const tempRoot of tempRoots.splice(0)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  function createTempRoot(): string {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-sdk-worker-"));
    tempRoots.push(tempRoot);
    return tempRoot;
  }

  it("matches an entrypoint reached through a symlinked directory", () => {
    const tempRoot = createTempRoot();
    const realDir = path.join(tempRoot, "real");
    const linkDir = path.join(tempRoot, "link");
    fs.mkdirSync(realDir);
    fs.symlinkSync(realDir, linkDir, "dir");

    const workerPath = path.join(realDir, "worker.js");
    fs.writeFileSync(workerPath, "");

    expect(
      isWorkerEntrypoint(
        path.join(linkDir, "worker.js"),
        pathToFileURL(workerPath).toString(),
      ),
    ).toBe(true);
  });

  it("does not match a different entrypoint", () => {
    const tempRoot = createTempRoot();
    const workerPath = path.join(tempRoot, "worker.js");
    const otherPath = path.join(tempRoot, "other.js");
    fs.writeFileSync(workerPath, "");
    fs.writeFileSync(otherPath, "");

    expect(
      isWorkerEntrypoint(
        otherPath,
        pathToFileURL(workerPath).toString(),
      ),
    ).toBe(false);
  });
});

describe("worker resource lifecycle delivery", () => {
  it("advertises and dispatches the native lifecycle callback", async () => {
    const stdin = new PassThrough(), stdout = new PassThrough();
    const lines = createInterface({ input: stdout });
    const plugin = definePlugin({
      async setup() {},
      async onResourceLifecycle(event) { return { eventId: event.id, status: "retry" }; },
    });
    const worker = startWorkerRpcHost({ plugin, stdin, stdout });
    async function call(method: string, params: unknown) {
      const response = new Promise<JsonRpcResponse>(resolve => {
        const handler = (line: string) => {
          const message = parseMessage(line);
          if (isJsonRpcResponse(message)) { lines.off("line", handler); resolve(message); }
        };
        lines.on("line", handler);
      });
      stdin.write(serializeMessage(createRequest(method, params, method)));
      return response;
    }
    try {
      const initialized = await call("initialize", {
        manifest: { id: "test.lifecycle", apiVersion: 1, version: "1.0.0", displayName: "Lifecycle", description: "Test", author: "Tests", categories: ["automation"], capabilities: ["events.subscribe"], resourceLifecycle: ["project"], entrypoints: { worker: "worker.js" } },
        config: {}, databaseNamespace: null,
      });
      expect(initialized).toMatchObject({ result: { supportedMethods: expect.arrayContaining(["resourceLifecycle"]) } });
      expect(await call("resourceLifecycle", { id: "17", companyId: "company", resourceType: "project", resourceId: "project", action: "delete", createdAt: "2020-01-01T00:00:00Z" }))
        .toMatchObject({ result: { eventId: "17", status: "retry" } });
    } finally { worker.stop(); lines.close(); stdin.destroy(); stdout.destroy(); }
  });
});

describe("worker performAction context", () => {
  it("does not derive context companyId from caller params without host actor context", async () => {
    const hostToWorker = new PassThrough();
    const workerToHost = new PassThrough();
    const hostReadline = createInterface({ input: workerToHost });
    const pending = new Map<string, (response: JsonRpcResponse) => void>();
    let nextRequestId = 1;
    const plugin = definePlugin({
      async setup(ctx) {
        ctx.actions.register("inspect", async (params, context) => ({
          paramsCompanyId: params.companyId,
          actor: context.actor,
          companyId: context.companyId,
        }));
      },
    });
    const worker = startWorkerRpcHost({
      plugin,
      stdin: hostToWorker,
      stdout: workerToHost,
    });

    function callWorker(method: string, params: unknown) {
      const id = `host-${nextRequestId++}`;
      const result = new Promise<unknown>((resolve, reject) => {
        pending.set(id, (response) => {
          if ("error" in response && response.error) {
            reject(new Error(response.error.message));
            return;
          }
          resolve((response as { result?: unknown }).result);
        });
      });
      hostToWorker.write(serializeMessage(createRequest(method, params, id)));
      return result;
    }

    hostReadline.on("line", (line) => {
      const message = parseMessage(line);
      if (!isJsonRpcResponse(message)) return;
      pending.get(String(message.id))?.(message);
      pending.delete(String(message.id));
    });

    try {
      await expect(callWorker("initialize", {
        manifest: {
          id: "paperclip.test-worker-context",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Worker Context Test",
          description: "Test plugin",
          author: "Paperclip",
          categories: ["automation"],
          capabilities: [],
          entrypoints: {},
        },
        config: {},
        databaseNamespace: null,
      })).resolves.toMatchObject({ ok: true });

      await expect(callWorker("performAction", {
        key: "inspect",
        params: { companyId: "spoofed-company" },
      })).resolves.toEqual({
        paramsCompanyId: "spoofed-company",
        actor: {
          type: "system",
          userId: null,
          agentId: null,
          runId: null,
          companyId: null,
        },
        companyId: null,
      });
    } finally {
      worker.stop();
      hostReadline.close();
      hostToWorker.destroy();
      workerToHost.destroy();
    }
  });
});

describe("worker invocation scope propagation", () => {
  it("keeps overlapping company scopes local to each getData invocation", async () => {
    const hostToWorker = new PassThrough();
    const workerToHost = new PassThrough();
    const hostReadline = createInterface({ input: workerToHost });
    const pending = new Map<string, (response: JsonRpcResponse) => void>();
    const nestedInvocationIds: string[] = [];
    const invocationCompanies = new Map([
      ["invocation-a", "company-a"],
      ["invocation-b", "company-b"],
    ]);
    let releaseCompanyA: (() => void) | null = null;
    let nextRequestId = 1;

    const plugin = definePlugin({
      async setup(ctx) {
        ctx.data.register("probe", async (params) => {
          if (params.label === "a") {
            await new Promise<void>((resolve) => {
              releaseCompanyA = resolve;
            });
          }
          const company = await ctx.companies.get(String(params.requestedCompanyId));
          return { label: params.label, company };
        });
      },
    });

    const worker = startWorkerRpcHost({
      plugin,
      stdin: hostToWorker,
      stdout: workerToHost,
    });

    function callWorker(method: string, params: unknown, invocation?: PluginInvocationContext) {
      const id = `host-${nextRequestId++}`;
      const request = {
        ...createRequest(method, params, id),
        ...(invocation ? { paperclipInvocation: invocation } : {}),
      };
      const result = new Promise<unknown>((resolve, reject) => {
        pending.set(id, (response) => {
          if ("error" in response && response.error) {
            reject(new Error(response.error.message));
            return;
          }
          resolve((response as { result?: unknown }).result);
        });
      });
      hostToWorker.write(serializeMessage(request));
      return result;
    }

    hostReadline.on("line", (line) => {
      const message = parseMessage(line);
      if (isJsonRpcResponse(message)) {
        pending.get(String(message.id))?.(message);
        pending.delete(String(message.id));
        return;
      }

      if (!isJsonRpcRequest(message)) return;
      if (message.method !== "companies.get") return;

      const invocationId = (message as { paperclipInvocationId?: string }).paperclipInvocationId ?? "";
      const requestedCompanyId = (message.params as { companyId?: string }).companyId;
      const allowedCompanyId = invocationCompanies.get(invocationId);
      nestedInvocationIds.push(invocationId);
      if (requestedCompanyId !== allowedCompanyId) {
        hostToWorker.write(serializeMessage(createErrorResponse(
          message.id,
          PLUGIN_RPC_ERROR_CODES.CAPABILITY_DENIED,
          `requested company "${requestedCompanyId}" but invocation "${invocationId}" is scoped to "${allowedCompanyId}"`,
        )));
        return;
      }

      hostToWorker.write(serializeMessage(createSuccessResponse(message.id, {
        id: requestedCompanyId,
      })));

      if (invocationId === "invocation-b") {
        releaseCompanyA?.();
      }
    });

    try {
      await callWorker("initialize", {
        manifest: {
          id: "paperclip.scope-test",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Scope test",
          description: "Scope test",
          author: "Paperclip",
          categories: ["automation"],
          capabilities: ["companies.read"],
          entrypoints: { worker: "dist/worker.js" },
        },
        config: {},
        instanceInfo: { instanceId: "test", hostVersion: "0.0.0" },
        apiVersion: 1,
      });

      const companyARequest = callWorker(
        "getData",
        {
          key: "probe",
          companyId: "company-a",
          params: { label: "a", requestedCompanyId: "company-b" },
        },
        { id: "invocation-a", scope: { companyId: "company-a" } },
      );
      const companyAExpectation = expect(companyARequest).rejects.toThrow(
        /requested company "company-b"/,
      );
      const companyBRequest = callWorker(
        "getData",
        {
          key: "probe",
          companyId: "company-b",
          params: { label: "b", requestedCompanyId: "company-b" },
        },
        { id: "invocation-b", scope: { companyId: "company-b" } },
      );

      await expect(companyBRequest).resolves.toEqual({
        label: "b",
        company: { id: "company-b" },
      });
      await companyAExpectation;

      expect(nestedInvocationIds).toEqual(["invocation-b", "invocation-a"]);
    } finally {
      worker.stop();
      hostReadline.close();
      hostToWorker.destroy();
      workerToHost.destroy();
    }
  });
});

describe("worker RPC contract", () => {
  // Spin up a worker-rpc-host wired to in-memory streams and expose a
  // request/response `callWorker` plus `initialize`/`stop` helpers.
  function makeWorker(plugin: ReturnType<typeof definePlugin>) {
    const hostToWorker = new PassThrough();
    const workerToHost = new PassThrough();
    const hostReadline = createInterface({ input: workerToHost });
    const pending = new Map<string, (response: JsonRpcResponse) => void>();
    const notifications: JsonRpcNotification[] = [];
    let nextRequestId = 1;

    const worker = startWorkerRpcHost({
      plugin,
      stdin: hostToWorker,
      stdout: workerToHost,
    });

    function callWorker(method: string, params: unknown) {
      const id = `host-${nextRequestId++}`;
      const result = new Promise<unknown>((resolve, reject) => {
        pending.set(id, (response) => {
          if ("error" in response && response.error) {
            reject(
              Object.assign(new Error(response.error.message), {
                code: response.error.code,
                data: response.error.data,
              }),
            );
            return;
          }
          resolve((response as { result?: unknown }).result);
        });
      });
      hostToWorker.write(serializeMessage(createRequest(method, params, id)));
      return result;
    }

    hostReadline.on("line", (line) => {
      const message = parseMessage(line);
      if (isJsonRpcNotification(message)) notifications.push(message);
      if (!isJsonRpcResponse(message)) return;
      pending.get(String(message.id))?.(message);
      pending.delete(String(message.id));
    });

    async function initialize() {
      return await callWorker("initialize", {
        manifest: {
          id: "paperclip.config-guard-test",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Config Guard Test",
          description: "Test plugin",
          author: "Paperclip",
          categories: ["automation"],
          capabilities: [],
          entrypoints: {},
        },
        config: {},
        databaseNamespace: null,
      });
    }

    function stop() {
      worker.stop();
      hostReadline.close();
      hostToWorker.destroy();
      workerToHost.destroy();
    }

    return { callWorker, initialize, stop, notifications };
  }

  it("distinguishes supported calls, absent hooks and unknown methods across the worker API", async () => {
    const worker = makeWorker(definePlugin({
      async setup(ctx) {
        ctx.jobs.register("sample", async () => {});
        ctx.data.register("sample", async (params) => params);
        ctx.actions.register("sample", async (_, context) => context.companyId);
        ctx.tools.register("sample", { displayName: "Sample", description: "Test", parametersSchema: {} },
          async (input, run) => {
            ctx.streams.open("updates", run.companyId);
            ctx.streams.emit("updates", input);
            ctx.streams.close("updates");
            return { content: "done" };
          });
      },
    }));
    const { callWorker } = worker;
    try {
      expect([...HOST_TO_WORKER_REQUIRED_METHODS].sort()).toEqual(["health", "initialize", "shutdown"]);
      expect(new Set(HOST_TO_WORKER_OPTIONAL_METHODS).size).toBe(HOST_TO_WORKER_OPTIONAL_METHODS.length);
      await expect(worker.initialize()).resolves.toMatchObject({ ok: true, supportedMethods: [] });
      await expect(callWorker("health", {})).resolves.toEqual({ status: "ok" });

      // The SDK itself handles these calls even without optional definition hooks.
      const hold = { ownerId: "host", expiresAt: Date.now() + 60_000 };
      const request = { key: "sample", params: { companyId: "untrusted" }, companyId: "company" };
      const runContext = { agentId: "agent", runId: "run", companyId: "company", projectId: "" };
      const event = { eventId: "event", eventType: "issue.created", companyId: "company", occurredAt: new Date().toISOString(), payload: {} };
      const job = { jobKey: "sample", runId: "run", trigger: "manual", scheduledAt: event.occurredAt };
      const actorContext = { type: "user", userId: "user", agentId: null, runId: null, companyId: "company" };
      const defaults = new Map<HostToWorkerMethodName, [unknown, unknown]>([
        ["prepareIdleSleep", [hold, { ...hold, backgroundWork: "present" }]],
        ["releaseIdleSleep", [{ ownerId: hold.ownerId }, null]],
        ["configChanged", [{ config: {} }, null]],
        ["onEvent", [{ event }, null]],
        ["runJob", [{ job }, null]],
        ["getData", [request, { companyId: "company" }]],
        ["performAction", [{ ...request, actorContext }, "company"]],
        ["executeTool", [{ toolName: "sample", parameters: { value: 1 }, runContext }, { content: "done" }]],
      ]);
      for (const method of HOST_TO_WORKER_OPTIONAL_METHODS) {
        const example = defaults.get(method);
        if (example) {
          await expect(callWorker(method, example[0]), method).resolves.toEqual(example[1]);
        } else {
          await expect(callWorker(method, {}), method).rejects.toMatchObject({ code: PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED });
        }
      }
      const stream = { channel: "updates", companyId: "company" };
      expect(worker.notifications.filter(({ method }) => method.startsWith("streams."))).toMatchObject([
        { method: "streams.open", params: stream },
        { method: "streams.emit", params: { ...stream, event: { value: 1 } } },
        { method: "streams.close", params: stream },
      ]);
      await expect(callWorker("unknown", {})).rejects.toMatchObject({ code: JSONRPC_ERROR_CODES.METHOD_NOT_FOUND });
      await expect(callWorker("shutdown", {})).resolves.toBeNull();
    } finally {
      worker.stop();
    }
  });

  it.each([false, true])("advertises a fixed login credential read only with an explicit hook: %s", async supported => {
    const params = { driverKey: "computer", companyId: "company", environmentId: "environment", providerLeaseId: "login", loginCommandKey: "codex" as const };
    const worker = makeWorker(definePlugin({
      async setup() {},
      ...(supported ? { async onLoginPtyReadCredential(input: typeof params) {
        expect(input).toEqual(params);
        return { kind: "auth-file" as const, content: '{"fixture":true}' };
      } } : {}),
    }));
    try {
      const initialized = await worker.initialize() as { supportedMethods: string[] };
      expect(initialized.supportedMethods.includes("loginPtyReadCredential")).toBe(supported);
      if (supported) expect(await worker.callWorker("loginPtyReadCredential", params)).toEqual({ kind: "auth-file", content: '{"fixture":true}' });
      else await expect(worker.callWorker("loginPtyReadCredential", params)).rejects.toMatchObject({ code: PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED });
    } finally { worker.stop(); }
  });

  it.each([false, true])("advertises and dispatches stop-only only with an explicit hook: %s", async supported => {
    let releases = 0, stops = 0;
    const worker = makeWorker(definePlugin({ async setup() {},
      async onEnvironmentReleaseLease() { releases++; return { providerLeaseId: "allocation", state: "destroyed" }; },
      ...(supported ? { async onEnvironmentStopLease() { stops++; return { providerLeaseId: "allocation", state: "stopped" as const }; } } : {}),
    }));
    try {
      const initialized = await worker.initialize() as { supportedMethods: string[] };
      expect(initialized.supportedMethods.includes("environmentStopLease")).toBe(supported);
      const stopped = worker.callWorker("environmentStopLease", { driverKey: "fixture", companyId: "company", environmentId: "environment", providerLeaseId: "allocation", config: {} });
      if (supported) await expect(stopped).resolves.toEqual({ providerLeaseId: "allocation", state: "stopped" });
      else await expect(stopped).rejects.toThrow();
      expect(stops).toBe(supported ? 1 : 0);
      expect(releases).toBe(0);
    } finally { worker.stop(); }
  });

  it.each([true, false])("forwards only a typed stop failure to the host: %s", async typed => {
    const worker = makeWorker(definePlugin({ async setup() {},
      async onEnvironmentStopLease() {
        throw typed ? new PluginEnvironmentStopError("resource_unrecoverable") : new Error("private provider detail");
      },
    }));
    try {
      await worker.initialize();
      const error = await worker.callWorker("environmentStopLease", { driverKey: "fixture", companyId: "company",
        environmentId: "environment", providerLeaseId: "allocation", config: {} }).catch((caught: unknown) => caught);
      expect(readEnvironmentStopFailure(error)).toEqual(typed ? { reason: "resource_unrecoverable", terminal: true } : null);
      expect(JSON.stringify((error as { data?: unknown }).data ?? null)).not.toContain("private");
    } finally { worker.stop(); }
  });

  it.each([false, true])("advertises read-only inspection only when implemented: %s", async supported => {
    let inspections = 0, mutations = 0;
    const worker = makeWorker(definePlugin({ async setup() {},
      async onEnvironmentReleaseLease() { mutations++; },
      async onEnvironmentDestroyLease() { mutations++; },
      ...(supported ? { async onEnvironmentInspectLease() { inspections++; return { providerLeaseId: "allocation", state: "destroyed" as const }; } } : {}),
    }));
    try {
      const initialized = await worker.initialize() as { supportedMethods: string[] };
      expect(initialized.supportedMethods.includes("environmentInspectLease")).toBe(supported);
      const result = worker.callWorker("environmentInspectLease", { driverKey: "fixture", companyId: "company", environmentId: "environment", providerLeaseId: "allocation", config: {} });
      if (supported) await expect(result).resolves.toEqual({ providerLeaseId: "allocation", state: "destroyed" });
      else await expect(result).rejects.toThrow();
      expect(inspections).toBe(supported ? 1 : 0);
      expect(mutations).toBe(0);
    } finally { worker.stop(); }
  });

  it("fails closed when a second, distinct company's config would overwrite a single-tenant worker", async () => {
    const applied: Array<{ companyId: string | null; token: unknown }> = [];
    const plugin = definePlugin({
      async setup() {},
      async onConfigChanged(newConfig, context) {
        applied.push({
          companyId: context?.companyId ?? null,
          token: newConfig.slackBotToken,
        });
      },
    });
    const { callWorker, initialize, stop } = makeWorker(plugin);

    try {
      await initialize();

      // Company A's config is delivered first (deterministic ORDER BY companyId
      // in the loader) and applied.
      await expect(
        callWorker("configChanged", {
          config: { companyId: "company-a", slackBotToken: "xoxb-A" },
          companyId: "company-a",
        }),
      ).resolves.toBeNull();

      // Company B's *distinct* config must be rejected rather than silently
      // collapsing the single worker onto B's bot token (the vulnerability).
      await expect(
        callWorker("configChanged", {
          config: { companyId: "company-b", slackBotToken: "xoxb-B" },
          companyId: "company-b",
        }),
      ).rejects.toMatchObject({
        code: PLUGIN_RPC_ERROR_CODES.CROSS_TENANT_CONFIG,
      });

      // The worker stayed bound to company A; company B never reached the
      // plugin. Against the pre-fix code this array would be
      // [company-a, company-b] (last-write-wins collapse).
      expect(applied).toEqual([{ companyId: "company-a", token: "xoxb-A" }]);
    } finally {
      stop();
    }
  });

  it("allows an idempotent replay of the same config under a different scope row", async () => {
    // Mirrors the live single-tenant gateway: several plugin_config rows keyed
    // by distinct row companyIds but all embedding the same config. Replaying
    // them must be a no-op, not a fail-closed rejection.
    const appliedScopes: Array<string | null> = [];
    const plugin = definePlugin({
      async setup() {},
      async onConfigChanged(_newConfig, context) {
        appliedScopes.push(context?.companyId ?? null);
      },
    });
    const { callWorker, initialize, stop } = makeWorker(plugin);

    try {
      await initialize();
      const embedded = { companyId: "company-a", slackBotToken: "xoxb-A" };

      await callWorker("configChanged", {
        config: { ...embedded },
        companyId: "row-scope-1",
      });
      await expect(
        callWorker("configChanged", {
          config: { ...embedded },
          companyId: "row-scope-2",
        }),
      ).resolves.toBeNull();

      expect(appliedScopes).toEqual(["row-scope-1", "row-scope-2"]);
    } finally {
      stop();
    }
  });

  it("threads per-company config to a plugin that opts into multiCompanyConfig", async () => {
    const applied: Array<{ companyId: string | null; token: unknown }> = [];
    const plugin = definePlugin({
      multiCompanyConfig: true,
      async setup() {},
      async onConfigChanged(newConfig, context) {
        applied.push({
          companyId: context?.companyId ?? null,
          token: newConfig.slackBotToken,
        });
      },
    });
    const { callWorker, initialize, stop } = makeWorker(plugin);

    try {
      await initialize();

      await callWorker("configChanged", {
        config: { companyId: "company-a", slackBotToken: "xoxb-A" },
        companyId: "company-a",
      });
      await expect(
        callWorker("configChanged", {
          config: { companyId: "company-b", slackBotToken: "xoxb-B" },
          companyId: "company-b",
        }),
      ).resolves.toBeNull();

      // Both companies' configs delivered, each tagged with its own scope.
      expect(applied).toEqual([
        { companyId: "company-a", token: "xoxb-A" },
        { companyId: "company-b", token: "xoxb-B" },
      ]);
    } finally {
      stop();
    }
  });
});

describe("worker provider tracer", () => {
  it("default plugin tracer is a no-op that starts and ends a span without throwing", async () => {
    const { NOOP_PLUGIN_TRACER } = await import("../src/types.js");
    const span = NOOP_PLUGIN_TRACER.startSpan("pack", { attributes: { a: 1 } });
    expect(() => {
      span.setAttribute("b", 2);
      span.setStatus({ code: 1 });
      span.end();
    }).not.toThrow();
  });

  // Drive a plugin data handler that opens a provider span, and capture the
  // worker→host traffic. The host injects a `traceparent` on the invocation, so
  // the worker must emit one `span.record` request that echoes the invocation id
  // and carries the span name and attributes.
  async function runSpanProbe(invocation: PluginInvocationContext, count=1, capabilities = ["environment.drivers.register"]) {
    const hostToWorker = new PassThrough();
    const workerToHost = new PassThrough();
    const hostReadline = createInterface({ input: workerToHost });
    const pending = new Map<string, (response: JsonRpcResponse) => void>();
    const spanRecords: Array<{ params: unknown; invocationId?: string }> = [];
    let nextRequestId = 1;

    const plugin = definePlugin({
      async setup(ctx) {
        ctx.data.register("probe", async () => {
          for(let index=0;index<count;index++) {
          const span = ctx.tracer.startSpan("pack", {
            attributes: { "paperclip.sandbox.startup.pack.wall_ms": 12 },
          });
          span.setAttribute("paperclip.sandbox.startup.provider", "daytona");
          span.end();
          }
          return { ok: true };
        });
      },
    });

    const worker = startWorkerRpcHost({ plugin, stdin: hostToWorker, stdout: workerToHost });

    function callWorker(method: string, params: unknown, inv?: PluginInvocationContext) {
      const id = `host-${nextRequestId++}`;
      const request = {
        ...createRequest(method, params, id),
        ...(inv ? { paperclipInvocation: inv } : {}),
      };
      const result = new Promise<unknown>((resolve, reject) => {
        pending.set(id, (response) => {
          if ("error" in response && response.error) {
            reject(new Error(response.error.message));
            return;
          }
          resolve((response as { result?: unknown }).result);
        });
      });
      hostToWorker.write(serializeMessage(request));
      return result;
    }

    hostReadline.on("line", (line) => {
      const message = parseMessage(line);
      if (isJsonRpcResponse(message)) {
        pending.get(String(message.id))?.(message);
        pending.delete(String(message.id));
        return;
      }
      if (!isJsonRpcRequest(message)) return;
      if (message.method === "span.record") {
        spanRecords.push({
          params: message.params,
          invocationId: (message as { paperclipInvocationId?: string }).paperclipInvocationId,
        });
        hostToWorker.write(serializeMessage(createSuccessResponse(message.id, null)));
      }
    });

    try {
      await callWorker("initialize", {
        manifest: {
          id: "paperclip.tracer-test",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Tracer test",
          description: "Tracer test",
          author: "Paperclip",
          categories: ["automation"],
          capabilities,
          entrypoints: { worker: "dist/worker.js" },
        },
        config: {},
        instanceInfo: { instanceId: "test", hostVersion: "0.0.0" },
        apiVersion: 1,
      });
      await callWorker("getData", { key: "probe", companyId: "company-a", params: {} }, invocation);
      // Let the fire-and-forget span.record flush.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return spanRecords;
    } finally {
      worker.stop();
      hostReadline.close();
      hostToWorker.destroy();
      workerToHost.destroy();
    }
  }

  it("emits one span.record with the name and attributes when a host trace context is active", async () => {
    const spanRecords = await runSpanProbe({
      id: "invocation-a",
      scope: { companyId: "company-a" },
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    });
    expect(spanRecords).toHaveLength(1);
    const record = spanRecords[0]!;
    expect(record.invocationId).toBe("invocation-a");
    expect(record.params).toMatchObject({name:"plugin.worker"});
    expect((record.params as {children:unknown[]}).children[0]).toMatchObject({
      name: "pack",
      attributes: {
        "paperclip.sandbox.startup.pack.wall_ms": 12,
        "paperclip.sandbox.startup.provider": "daytona",
      },
    });
  });

  it("sends a finite startTimeMs and endTimeMs with endTimeMs >= startTimeMs", async () => {
    const spanRecords = await runSpanProbe({
      id: "invocation-a",
      scope: { companyId: "company-a" },
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    });
    expect(spanRecords).toHaveLength(1);
    const params = spanRecords[0]!.params as {
      startTimeMs?: number;
      endTimeMs?: number;
    };
    expect(Number.isFinite(params.startTimeMs)).toBe(true);
    expect(Number.isFinite(params.endTimeMs)).toBe(true);
    expect(params.endTimeMs!).toBeGreaterThanOrEqual(params.startTimeMs!);
  });

  it("never falls back to per-span IPC after the legacy span budget is exhausted",async()=>{
    const records=await runSpanProbe({id:"bounded",scope:{companyId:"company-a"},traceparent:"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"},300);
    expect(records).toHaveLength(1);
    expect((records[0].params as {children:unknown[]}).children).toHaveLength(255);
  });

  it.each([{ capabilities: [] }, { capabilities: ["companies.read"] }])("does not collect automatic or legacy receipts without a permitted capability: $capabilities", async ({ capabilities }) => {
    const records = await runSpanProbe({ id: "not-permitted", scope: { companyId: "company-a" },
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" }, 1, capabilities);
    expect(records).toEqual([]);
  });

  it("collects receipts for workspace providers without environment-driver permission", async () => {
    const records = await runSpanProbe({ id: "workspace", scope: { companyId: "company-a" },
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" }, 1, ["workspaces.manage"]);
    expect(records).toHaveLength(1);
    expect(records[0].params).toMatchObject({ name: "plugin.worker", children: [{ name: "pack" }] });
  });

  it("emits no span.record when the invocation carries no traceparent (tracing off)", async () => {
    const spanRecords = await runSpanProbe({
      id: "invocation-a",
      scope: { companyId: "company-a" },
    });
    expect(spanRecords).toHaveLength(0);
  });
});

describe("worker execute.log emitter", () => {
  // Run one data handler that calls `ctx.execution.log`, and capture the
  // `execute.log` notifications the worker sends to the host.
  async function runExecuteLogProbe(
    invocation: PluginInvocationContext | undefined,
    entries: Array<{ stream: "stdout" | "stderr"; chunk: string }>,
  ) {
    const hostToWorker = new PassThrough();
    const workerToHost = new PassThrough();
    const hostReadline = createInterface({ input: workerToHost });
    const pending = new Map<string, (response: JsonRpcResponse) => void>();
    const logRecords: Array<{ params: unknown; invocationId?: string }> = [];
    let nextRequestId = 1;

    const plugin = definePlugin({
      async setup(ctx) {
        ctx.data.register("emit-logs", async () => {
          for (const entry of entries) {
            ctx.execution.log(entry.stream, entry.chunk);
          }
          return { ok: true };
        });
      },
    });

    const worker = startWorkerRpcHost({ plugin, stdin: hostToWorker, stdout: workerToHost });

    function callWorker(method: string, params: unknown, inv?: PluginInvocationContext) {
      const id = `host-${nextRequestId++}`;
      const request = {
        ...createRequest(method, params, id),
        ...(inv ? { paperclipInvocation: inv } : {}),
      };
      const result = new Promise<unknown>((resolve, reject) => {
        pending.set(id, (response) => {
          if ("error" in response && response.error) {
            reject(new Error(response.error.message));
            return;
          }
          resolve((response as { result?: unknown }).result);
        });
      });
      hostToWorker.write(serializeMessage(request));
      return result;
    }

    hostReadline.on("line", (line) => {
      const message = parseMessage(line);
      if (isJsonRpcResponse(message)) {
        pending.get(String(message.id))?.(message);
        pending.delete(String(message.id));
        return;
      }
      // `execute.log` is a fire-and-forget notification (no id), so it is not a
      // JSON-RPC request. Match on the method name directly.
      if ((message as { method?: string }).method === "execute.log") {
        logRecords.push({
          params: (message as { params?: unknown }).params,
          invocationId: (message as { paperclipInvocationId?: string }).paperclipInvocationId,
        });
      }
    });

    try {
      await callWorker("initialize", {
        manifest: {
          id: "paperclip.execute-log-test",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Execute log test",
          description: "Execute log test",
          author: "Paperclip",
          categories: ["automation"],
          capabilities: ["environment.drivers.register"],
          entrypoints: { worker: "dist/worker.js" },
        },
        config: {},
        instanceInfo: { instanceId: "test", hostVersion: "0.0.0" },
        apiVersion: 1,
      });
      await callWorker("getData", { key: "emit-logs", companyId: "company-a", params: {} }, invocation);
      // Let the fire-and-forget execute.log notifications flush.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return logRecords;
    } finally {
      worker.stop();
      hostReadline.close();
      hostToWorker.destroy();
      workerToHost.destroy();
    }
  }

  it("stamps the active invocation id on each execute.log notification", async () => {
    const records = await runExecuteLogProbe(
      { id: "invocation-a", scope: { companyId: "company-a" } },
      [
        { stream: "stdout", chunk: "one" },
        { stream: "stderr", chunk: "two" },
      ],
    );
    expect(records).toHaveLength(2);
    expect(records[0]).toEqual({
      params: { stream: "stdout", chunk: "one" },
      invocationId: "invocation-a",
    });
    expect(records[1]).toEqual({
      params: { stream: "stderr", chunk: "two" },
      invocationId: "invocation-a",
    });
  });

  it("drops an empty chunk before it reaches the host", async () => {
    const records = await runExecuteLogProbe(
      { id: "invocation-a", scope: { companyId: "company-a" } },
      [
        { stream: "stdout", chunk: "" },
        { stream: "stdout", chunk: "kept" },
      ],
    );
    expect(records).toEqual([
      { params: { stream: "stdout", chunk: "kept" }, invocationId: "invocation-a" },
    ]);
  });
});

describe("worker setup-token pseudo-terminal dispatch", () => {
  it("dispatches open, input, stop, and close, and streams output and exit as notifications", async () => {
    const hostToWorker = new PassThrough();
    const workerToHost = new PassThrough();
    const hostReadline = createInterface({ input: workerToHost });
    const pending = new Map<string, (response: JsonRpcResponse) => void>();
    const notifications: JsonRpcNotification[] = [];
    let nextRequestId = 1;

    // The fake session the opener returns. The test drives its output and exit.
    let emitOutput = null as ((chunk: string) => void) | null;
    let resolveWait = null as ((value: { exitCode: number | null }) => void) | null;
    const inputs: string[] = [];
    let killed = 0;
    let closed = 0;

    // The worker emits output and exit through `ctx.loginPty`, bound to the
    // worker session id. The test drives them through the captured emitters.
    const controllablePlugin = definePlugin({
      async setup(ctx) {
        emitOutput = (chunk: string) => ctx.loginPty.output("route-1", "ws-1", chunk);
        resolveWait = (value) => ctx.loginPty.exit("route-1", "ws-1", value.exitCode);
      },
      async onLoginPtyOpen(params) {
        // The open carries the host route id, the closed command key, and the
        // validated session home. The worker returns a worker session id for the
        // output binding only. The open carries no command string.
        expect(params.hostRouteId).toBe("route-1");
        expect(params.loginCommandKey).toBe("claude");
        expect(params.sessionHome).toBe(
          "/tmp/paperclip-adapter-login/11111111-2222-4333-8444-555555555555",
        );
        expect(params.providerLeaseId).toBe("lease-1");
        return { workerSessionId: "ws-1" };
      },
      async onLoginPtyInput(params) {
        expect(params.inputId).toBe("input-1");
        inputs.push(params.data);
      },
      async onLoginPtyStop() {
        killed += 1;
      },
      async onLoginPtyClose(params) {
        // The close keys on the host route id and returns a bound acknowledgement.
        closed += 1;
        return { hostRouteId: params.hostRouteId };
      },
    });

    const worker = startWorkerRpcHost({
      plugin: controllablePlugin,
      stdin: hostToWorker,
      stdout: workerToHost,
    });

    function callWorker(method: string, params: unknown) {
      const id = `host-${nextRequestId++}`;
      const result = new Promise<unknown>((resolve, reject) => {
        pending.set(id, (response) => {
          if ("error" in response && response.error) {
            reject(new Error(response.error.message));
            return;
          }
          resolve((response as { result?: unknown }).result);
        });
      });
      hostToWorker.write(serializeMessage(createRequest(method, params, id)));
      return result;
    }

    hostReadline.on("line", (line) => {
      const message = parseMessage(line);
      if (isJsonRpcResponse(message)) {
        pending.get(String(message.id))?.(message);
        pending.delete(String(message.id));
        return;
      }
      if (isJsonRpcNotification(message)) {
        notifications.push(message as JsonRpcNotification);
      }
    });

    try {
      await expect(
        callWorker("initialize", {
          manifest: {
            id: "paperclip.login-pty",
            apiVersion: 1,
            version: "1.0.0",
            displayName: "Login PTY Test",
            description: "Test plugin",
            author: "Paperclip",
            categories: ["automation"],
            capabilities: [],
            entrypoints: {},
          },
          config: {},
          databaseNamespace: null,
        }),
      ).resolves.toMatchObject({
        ok: true,
        supportedMethods: expect.arrayContaining([
          "loginPtyOpen",
          "loginPtyInput",
          "loginPtyStop",
          "loginPtyClose",
        ]),
      });

      await expect(
        callWorker("loginPtyOpen", {
          hostRouteId: "route-1",
          driverKey: "daytona",
          companyId: "company-1",
          environmentId: "env-1",
          providerLeaseId: "lease-1",
          loginCommandKey: "claude",
          sessionHome: "/tmp/paperclip-adapter-login/11111111-2222-4333-8444-555555555555",
        }),
      ).resolves.toEqual({ workerSessionId: "ws-1" });

      // The worker streams output as a notification bound to the worker session id.
      emitOutput?.("prompt output");
      await callWorker("loginPtyInput", { workerSessionId: "ws-1", data: "browser-code", inputId: "input-1" });
      await callWorker("loginPtyStop", { workerSessionId: "ws-1" });
      resolveWait?.({ exitCode: 0 });
      await expect(
        callWorker("loginPtyClose", { hostRouteId: "route-1" }),
      ).resolves.toEqual({ hostRouteId: "route-1" });

      await new Promise((resolve) => setImmediate(resolve));

      expect(inputs).toEqual(["browser-code"]);
      expect(killed).toBe(1);
      expect(closed).toBe(1);
      const outputNotes = notifications.filter(
        (note) => note.method === "loginPty.output",
      );
      expect(outputNotes.map((note) => note.params)).toEqual([
        { hostRouteId: "route-1", workerSessionId: "ws-1", chunk: "prompt output" },
      ]);
      const exitNotes = notifications.filter(
        (note) => note.method === "loginPty.exit",
      );
      expect(exitNotes.map((note) => note.params)).toEqual([
        { hostRouteId: "route-1", workerSessionId: "ws-1", exitCode: 0 },
      ]);
    } finally {
      worker.stop();
      hostReadline.close();
    }
  });
});

describe("worker duplex channel dispatch", () => {
  it("dispatches open, write, stop, and close, and reports the duplex methods", async () => {
    const hostToWorker = new PassThrough();
    const workerToHost = new PassThrough();
    const hostReadline = createInterface({ input: workerToHost });
    const pending = new Map<string, (response: JsonRpcResponse) => void>();
    let nextRequestId = 1;

    const writes: string[] = [];
    let stopped = 0;
    let closed = 0;

    // The plugin declares the four duplex channel handlers. The open echoes the
    // host route id and returns a worker session id. The close keys on the host
    // route id and returns a bound acknowledgement.
    const controllablePlugin = definePlugin({
      async setup() {},
      async onDuplexChannelOpen(params) {
        expect(params.hostRouteId).toBe("route-1");
        expect(params.command).toEqual(["paperclip-bridge"]);
        expect(params.providerLeaseId).toBe("lease-1");
        return { hostRouteId: params.hostRouteId, workerSessionId: "ws-1" };
      },
      async onDuplexChannelWrite(params) {
        writes.push(params.data);
      },
      async onDuplexChannelStop() {
        stopped += 1;
      },
      async onDuplexChannelClose(params) {
        closed += 1;
        return { hostRouteId: params.hostRouteId };
      },
    });

    const worker = startWorkerRpcHost({
      plugin: controllablePlugin,
      stdin: hostToWorker,
      stdout: workerToHost,
    });

    function callWorker(method: string, params: unknown) {
      const id = `host-${nextRequestId++}`;
      const result = new Promise<unknown>((resolve, reject) => {
        pending.set(id, (response) => {
          if ("error" in response && response.error) {
            reject(new Error(response.error.message));
            return;
          }
          resolve((response as { result?: unknown }).result);
        });
      });
      hostToWorker.write(serializeMessage(createRequest(method, params, id)));
      return result;
    }

    hostReadline.on("line", (line) => {
      const message = parseMessage(line);
      if (isJsonRpcResponse(message)) {
        pending.get(String(message.id))?.(message);
        pending.delete(String(message.id));
      }
    });

    try {
      await expect(
        callWorker("initialize", {
          manifest: {
            id: "paperclip.duplex-channel",
            apiVersion: 1,
            version: "1.0.0",
            displayName: "Duplex Channel Test",
            description: "Test plugin",
            author: "Paperclip",
            categories: ["automation"],
            capabilities: [],
            entrypoints: {},
          },
          config: {},
          databaseNamespace: null,
        }),
      ).resolves.toMatchObject({
        ok: true,
        supportedMethods: expect.arrayContaining([
          "duplexChannelOpen",
          "duplexChannelWrite",
          "duplexChannelStop",
          "duplexChannelClose",
        ]),
      });

      await expect(
        callWorker("duplexChannelOpen", {
          hostRouteId: "route-1",
          driverKey: "daytona",
          companyId: "company-1",
          environmentId: "env-1",
          providerLeaseId: "lease-1",
          command: ["paperclip-bridge"],
        }),
      ).resolves.toEqual({ hostRouteId: "route-1", workerSessionId: "ws-1" });

      await callWorker("duplexChannelWrite", { workerSessionId: "ws-1", data: "payload" });
      await callWorker("duplexChannelStop", { workerSessionId: "ws-1" });
      await expect(
        callWorker("duplexChannelClose", { hostRouteId: "route-1" }),
      ).resolves.toEqual({ hostRouteId: "route-1" });

      expect(writes).toEqual(["payload"]);
      expect(stopped).toBe(1);
      expect(closed).toBe(1);
    } finally {
      worker.stop();
      hostReadline.close();
    }
  });

  it("reports no duplex methods when the plugin declares no duplex handlers", async () => {
    const hostToWorker = new PassThrough();
    const workerToHost = new PassThrough();
    const hostReadline = createInterface({ input: workerToHost });
    const pending = new Map<string, (response: JsonRpcResponse) => void>();
    let nextRequestId = 1;

    // A plugin with no duplex handlers advertises no duplex method. The Phase 1
    // capability `duplexCommandStream` still resolves false for this provider,
    // because the prerequisite verb `duplexChannelOpen` is absent.
    const barePlugin = definePlugin({
      async setup() {},
    });

    const worker = startWorkerRpcHost({
      plugin: barePlugin,
      stdin: hostToWorker,
      stdout: workerToHost,
    });

    function callWorker(method: string, params: unknown) {
      const id = `host-${nextRequestId++}`;
      const result = new Promise<unknown>((resolve, reject) => {
        pending.set(id, (response) => {
          if ("error" in response && response.error) {
            reject(new Error(response.error.message));
            return;
          }
          resolve((response as { result?: unknown }).result);
        });
      });
      hostToWorker.write(serializeMessage(createRequest(method, params, id)));
      return result;
    }

    hostReadline.on("line", (line) => {
      const message = parseMessage(line);
      if (isJsonRpcResponse(message)) {
        pending.get(String(message.id))?.(message);
        pending.delete(String(message.id));
      }
    });

    try {
      const result = (await callWorker("initialize", {
        manifest: {
          id: "paperclip.bare",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Bare Test",
          description: "Test plugin",
          author: "Paperclip",
          categories: ["automation"],
          capabilities: [],
          entrypoints: {},
        },
        config: {},
        databaseNamespace: null,
      })) as { supportedMethods: string[] };

      expect(result.supportedMethods).not.toContain("duplexChannelOpen");
      expect(result.supportedMethods).not.toContain("duplexChannelWrite");
      expect(result.supportedMethods).not.toContain("duplexChannelStop");
      expect(result.supportedMethods).not.toContain("duplexChannelClose");
    } finally {
      worker.stop();
      hostReadline.close();
    }
  });
});


describe("AI connection router RPC", () => {
  it("advertises and calls only an implemented routing hook", async () => {
    const input = new PassThrough(), output = new PassThrough();
    const reader = createInterface({ input: output });
    const request = { companyId: "company", taskKey: "task", candidates: [], memberOrder: [] };
    let received: unknown;
    const plugin = definePlugin({ async setup() {}, async onRouteAiConnection(params) { received = params; return { kind: "selected", memberId: "authorized-member" }; } });
    const worker = startWorkerRpcHost({ plugin, stdin: input, stdout: output });
    let sequence = 0;
    const pending = new Map<string, (value: unknown) => void>();
    reader.on("line", line => { const response = parseMessage(line); if (isJsonRpcResponse(response)) { pending.get(String(response.id))?.(response); pending.delete(String(response.id)); } });
    const call = (method: string, params: unknown) => new Promise<JsonRpcResponse>(resolve => { const id = String(++sequence); pending.set(id, value => resolve(value as JsonRpcResponse)); input.write(serializeMessage(createRequest(method, params, id))); });
    try {
      const initialized = await call("initialize", { manifest: { id: "fixture.router", apiVersion: 1, version: "1.0.0", displayName: "Router", description: "Fixture", author: "Tests", categories: ["connector"], capabilities: ["ai.connections.route"], entrypoints: {} }, config: {}, databaseNamespace: null });
      expect((initialized as { result: { supportedMethods: string[] } }).result.supportedMethods).toContain("routeAiConnection");
      expect((await call("routeAiConnection", request) as { result: unknown }).result).toEqual({ kind: "selected", memberId: "authorized-member" });
      expect(received).toEqual(request);
    } finally { worker.stop(); reader.close(); input.destroy(); output.destroy(); }
  });
});

describe("plugin availability notification RPC", () => {
  it("advertises and invokes onPluginAvailabilityNotice when implemented", async () => {
    const input = new PassThrough(), output = new PassThrough();
    const reader = createInterface({ input: output });
    const notice = {
      companyId: "company-123",
      issueId: "issue-123",
      pluginName: "Linear",
      email: "user@example.test",
    };
    let received: unknown;
    const plugin = definePlugin({
      async setup() {},
      async onPluginAvailabilityNotice(params) {
        received = params;
        return { accepted: true };
      },
    });
    const worker = startWorkerRpcHost({ plugin, stdin: input, stdout: output });
    let sequence = 0;
    const pending = new Map<string, (value: unknown) => void>();
    reader.on("line", (line) => {
      const response = parseMessage(line);
      if (isJsonRpcResponse(response)) {
        pending.get(String(response.id))?.(response);
        pending.delete(String(response.id));
      }
    });
    const call = (method: string, params: unknown) =>
      new Promise<JsonRpcResponse>((resolve) => {
        const id = String(++sequence);
        pending.set(id, (value) => resolve(value as JsonRpcResponse));
        input.write(serializeMessage(createRequest(method, params, id)));
      });
    try {
      const initialized = await call("initialize", {
        manifest: {
          id: "fixture.notifier",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Notifier",
          description: "Fixture",
          author: "Tests",
          categories: ["automation"],
          capabilities: ["plugin.availability.notify"],
          entrypoints: {},
        },
        config: {},
        databaseNamespace: null,
      });
      expect((initialized as { result: { supportedMethods: string[] } }).result.supportedMethods).toContain(
        "notifyPluginAvailability",
      );
      expect((await call("notifyPluginAvailability", notice) as { result: unknown }).result).toEqual({
        accepted: true,
      });
      expect(received).toEqual(notice);
    } finally {
      worker.stop();
      reader.close();
      input.destroy();
      output.destroy();
    }
  });

  it("omits notifyPluginAvailability and returns METHOD_NOT_IMPLEMENTED when not implemented", async () => {
    const input = new PassThrough(), output = new PassThrough();
    const reader = createInterface({ input: output });
    const plugin = definePlugin({ async setup() {} });
    const worker = startWorkerRpcHost({ plugin, stdin: input, stdout: output });
    let sequence = 0;
    const pending = new Map<string, (value: unknown) => void>();
    reader.on("line", (line) => {
      const response = parseMessage(line);
      if (isJsonRpcResponse(response)) {
        pending.get(String(response.id))?.(response);
        pending.delete(String(response.id));
      }
    });
    const call = (method: string, params: unknown) =>
      new Promise<JsonRpcResponse>((resolve) => {
        const id = String(++sequence);
        pending.set(id, (value) => resolve(value as JsonRpcResponse));
        input.write(serializeMessage(createRequest(method, params, id)));
      });
    try {
      const initialized = await call("initialize", {
        manifest: {
          id: "fixture.bare",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Bare",
          description: "Fixture",
          author: "Tests",
          categories: ["automation"],
          capabilities: ["ui.sidebar.register"],
          entrypoints: {},
        },
        config: {},
        databaseNamespace: null,
      });
      expect((initialized as { result: { supportedMethods: string[] } }).result.supportedMethods).not.toContain(
        "notifyPluginAvailability",
      );
      const response = (await call("notifyPluginAvailability", {
        companyId: "company-123",
        issueId: "issue-123",
        pluginName: "Linear",
        email: "user@example.test",
      })) as { error?: { code: number } };
      expect(response.error?.code).toBe(PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED);
    } finally {
      worker.stop();
      reader.close();
      input.destroy();
      output.destroy();
    }
  });
});

describe("plugin connector RPC", () => {
  const connectorManifest = (tools: unknown) => ({ id: "fixture.connector", apiVersion: 1, version: "1.0.0", displayName: "Connector", description: "Fixture",
    author: "Tests", categories: ["connector"], capabilities: ["connectors.provide"], entrypoints: {},
    apps: [{ schemaVersion: 1, slug: "records", name: "Records", description: "Records", categories: ["data"], branding: { logoUrl: "/brands/apps/api-key-generic.svg" },
      urlPatterns: [], methods: [{ key: "default", transport: "plugin", auth: "none", ownershipModes: ["customer"], whenToUse: "Use", guidanceMd: "Use", riskTier: "S1", tools }] }] });
  async function host(setup: Parameters<typeof definePlugin>[0]["setup"]) {
    const input = new PassThrough(), output = new PassThrough();
    const reader = createInterface({ input: output });
    const worker = startWorkerRpcHost({ plugin: definePlugin({ setup }), stdin: input, stdout: output });
    let sequence = 0;
    const pending = new Map<string, (value: unknown) => void>();
    reader.on("line", line => { const response = parseMessage(line); if (isJsonRpcResponse(response)) { pending.get(String(response.id))?.(response); pending.delete(String(response.id)); } });
    const call = (method: string, params: unknown) => new Promise<JsonRpcResponse>(resolve => { const id = String(++sequence); pending.set(id, value => resolve(value as JsonRpcResponse)); input.write(serializeMessage(createRequest(method, params, id))); });
    return { call, stop: () => { worker.stop(); reader.close(); input.destroy(); output.destroy(); } };
  }
  const staticTools = { kind: "static", list: [{ name: "lookup", risk: "read", parametersSchema: { type: "object" } }] };

  it("refuses to start when a declared static tool has no handler", async () => {
    const worker = await host(async () => {});
    try {
      const initialized = await worker.call("initialize", { manifest: connectorManifest(staticTools), config: {}, databaseNamespace: null }) as { error?: { message: string } };
      expect(initialized.error?.message).toContain('declares tool "lookup"');
    } finally { worker.stop(); }
  });

  it("routes connector calls and tool lists to their handlers with the connection", async () => {
    let received: unknown;
    const worker = await host(async (ctx) => {
      ctx.connectors.register("records", "lookup", async (params, runCtx) => { received = { params, runCtx }; return { content: "found" }; });
      ctx.connectors.listTools("records", async (connection) => [{ name: `for_${connection.id}`, risk: "read", parametersSchema: { type: "object" } }]);
    });
    try {
      expect((await worker.call("initialize", { manifest: connectorManifest(staticTools), config: {}, databaseNamespace: null }) as { error?: unknown }).error).toBeUndefined();
      const connection = { id: "conn", appSlug: "records", methodKey: "default", grantId: "grant", settings: { region: "eu" } };
      const runContext = { agentId: "agent", runId: "run", companyId: "company", projectId: "", connection };
      expect((await worker.call("executeTool", { toolName: "lookup", appSlug: "records", parameters: { id: "1" }, runContext }) as { result: unknown }).result).toEqual({ content: "found" });
      expect(received).toEqual({ params: { id: "1" }, runCtx: runContext });
      expect((await worker.call("executeTool", { toolName: "lookup", appSlug: "records", parameters: {}, runContext: { ...runContext, connection: undefined } }) as { error?: unknown }).error).toBeTruthy();
      expect((await worker.call("listConnectorTools", { companyId: "company", appSlug: "records", connection }) as { result: unknown }).result)
        .toEqual({ tools: [{ name: "for_conn", risk: "read", parametersSchema: { type: "object" } }] });
    } finally { worker.stop(); }
  });
});

describe("Durable lifecycle inbox RPC", () => {
  it("sends company-scoped reads and acknowledgments through the worker SDK", async () => {
    const input = new PassThrough(), output = new PassThrough();
    const reader = createInterface({ input: output });
    const calls: Array<{ method: string; params: unknown }> = [];
    const event = { id: "7", companyId: "company-a", resourceType: "agent", resourceId: "agent-a", action: "pause", createdAt: new Date(0).toISOString() };
    const plugin = definePlugin({ async setup(ctx) {
      ctx.data.register("drain", async ({ companyId }) => {
        if (typeof companyId !== "string") throw new Error("companyId is required");
        const events = await ctx.events.listLifecycle(companyId, 10, "6");
        await ctx.events.acknowledgeLifecycle(companyId, events[0].id);
        await ctx.agents.getRuntime("agent-a", companyId, "environment-a", true);
        return events;
      });
    } });
    const worker = startWorkerRpcHost({ plugin, stdin: input, stdout: output });
    let sequence = 0;
    const pending = new Map<string, (value: JsonRpcResponse) => void>();
    reader.on("line", line => {
      const message = parseMessage(line);
      if (isJsonRpcResponse(message)) {
        pending.get(String(message.id))?.(message);
        pending.delete(String(message.id));
      } else if (isJsonRpcRequest(message)) {
        calls.push({ method: message.method, params: message.params });
        input.write(serializeMessage(createSuccessResponse(message.id, message.method === "events.listLifecycle" ? [event] : null)));
      }
    });
    const call = (method: string, params: unknown) => new Promise<JsonRpcResponse>(resolve => {
      const id = String(++sequence);
      pending.set(id, resolve);
      input.write(serializeMessage(createRequest(method, params, id)));
    });
    try {
      await call("initialize", { manifest: { id: "fixture.lifecycle", apiVersion: 1, version: "1.0.0", displayName: "Lifecycle", description: "Fixture", author: "Tests", categories: ["automation"], capabilities: ["events.subscribe", "agents.lifecycle.manage"], entrypoints: {} }, config: {}, databaseNamespace: null });
      expect((await call("getData", { key: "drain", companyId: "company-a", params: {} }) as { result: unknown }).result).toEqual([event]);
      expect(calls).toEqual([
        { method: "events.listLifecycle", params: { companyId: "company-a", limit: 10, afterId: "6" } },
        { method: "events.acknowledgeLifecycle", params: { companyId: "company-a", eventId: "7" } },
        { method: "agents.getRuntime", params: { companyId: "company-a", agentId: "agent-a", environmentId: "environment-a", installEnvironmentSkills: true } },
      ]);
    } finally { worker.stop(); reader.close(); input.destroy(); output.destroy(); }
  });
});

describe("worker invocation stamp lifetime", () => {
  type StampedCall = { label: string; invocationId?: string };

  const MANIFEST = {
    id: "paperclip.invocation-stamp-test",
    apiVersion: 1,
    version: "1.0.0",
    displayName: "Invocation stamp test",
    description: "Invocation stamp test",
    author: "Paperclip",
    categories: ["automation"],
    capabilities: ["events.subscribe"],
    entrypoints: { worker: "dist/worker.js" },
  };

  function startProbe(plugin: Parameters<typeof startWorkerRpcHost>[0]["plugin"]) {
    const hostToWorker = new PassThrough();
    const workerToHost = new PassThrough();
    const hostReadline = createInterface({ input: workerToHost });
    const pending = new Map<string, (response: JsonRpcResponse) => void>();
    const stateCalls: StampedCall[] = [];
    const logNotifications: StampedCall[] = [];
    let nextRequestId = 1;

    const worker = startWorkerRpcHost({ plugin, stdin: hostToWorker, stdout: workerToHost });

    hostReadline.on("line", (line) => {
      const message = parseMessage(line);
      if (isJsonRpcResponse(message)) {
        pending.get(String(message.id))?.(message);
        pending.delete(String(message.id));
        return;
      }
      const invocationId = (message as { paperclipInvocationId?: string }).paperclipInvocationId;
      if (isJsonRpcRequest(message)) {
        if (message.method === "state.get") {
          stateCalls.push({
            label: String((message.params as { stateKey?: string }).stateKey),
            invocationId,
          });
        }
        hostToWorker.write(serializeMessage(createSuccessResponse(message.id, null)));
        return;
      }
      if ((message as { method?: string }).method === "execute.log") {
        logNotifications.push({
          label: String((message as { params?: { chunk?: string } }).params?.chunk),
          invocationId,
        });
      }
    });

    const callWorker = (method: string, params: unknown, inv?: PluginInvocationContext) => {
      const id = `host-${nextRequestId++}`;
      const result = new Promise<unknown>((resolve, reject) => {
        pending.set(id, (response) => {
          if ("error" in response && response.error) {
            reject(new Error(response.error.message));
            return;
          }
          resolve((response as { result?: unknown }).result);
        });
      });
      hostToWorker.write(serializeMessage({
        ...createRequest(method, params, id),
        ...(inv ? { paperclipInvocation: inv } : {}),
      }));
      return result;
    };

    const notifyWorker = (method: string, params: unknown, inv?: PluginInvocationContext) => {
      hostToWorker.write(serializeMessage({
        ...createNotification(method, params),
        ...(inv ? { paperclipInvocation: inv } : {}),
      }));
    };

    const initialize = () => callWorker("initialize", {
      manifest: MANIFEST,
      config: {},
      instanceInfo: { instanceId: "test", hostVersion: "0.0.0" },
      apiVersion: 1,
    });

    const stop = () => {
      worker.stop();
      hostReadline.close();
      hostToWorker.destroy();
      workerToHost.destroy();
    };

    return { callWorker, notifyWorker, initialize, stateCalls, logNotifications, stop };
  }

  function timerArmingPlugin() {
    let settleTimer: () => void = () => {};
    const timerFired = new Promise<void>((resolve) => { settleTimer = resolve; });

    const plugin = definePlugin({
      async setup(ctx) {
        const readState = (stateKey: string) => ctx.state.get({
          scopeKind: "company",
          scopeId: "company-a",
          namespace: "probe",
          stateKey,
        });
        const handler = async () => {
          await readState("in-handler");
          setTimeout(() => {
            void readState("after-handler")
              .catch(() => undefined)
              .then(() => {
                ctx.execution.log("stdout", "after-handler");
                settleTimer();
              });
          }, 0);
        };
        ctx.data.register("probe", async () => {
          await handler();
          return { ok: true };
        });
        ctx.events.on("plugin.probe", handler);
      },
    });

    return { plugin, timerFired };
  }

  const PROBE_EVENT = {
    eventId: "11111111-2222-4333-8444-555555555555",
    eventType: "plugin.probe" as const,
    occurredAt: "2026-10-25T00:00:00.000Z",
    companyId: "company-a",
    payload: {},
  };

  it("stamps a host call made inside the handler and leaves the timer's call unstamped", async () => {
    const { plugin, timerFired } = timerArmingPlugin();
    const probe = startProbe(plugin);
    try {
      await probe.initialize();
      await probe.callWorker(
        "getData",
        { key: "probe", companyId: "company-a", params: {} },
        { id: "invocation-a", scope: { companyId: "company-a" } },
      );
      await timerFired;
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(probe.stateCalls).toEqual([
        { label: "in-handler", invocationId: "invocation-a" },
        { label: "after-handler", invocationId: undefined },
      ]);
      expect(probe.logNotifications).toEqual([
        { label: "after-handler", invocationId: undefined },
      ]);
    } finally {
      probe.stop();
    }
  });

  it("leaves the timer's call unstamped when the handler was reached by an event notification", async () => {
    const { plugin, timerFired } = timerArmingPlugin();
    const probe = startProbe(plugin);
    try {
      await probe.initialize();
      probe.notifyWorker(
        "onEvent",
        { event: PROBE_EVENT },
        { id: "invocation-b", scope: { companyId: "company-a" } },
      );
      await timerFired;
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(probe.stateCalls).toEqual([
        { label: "in-handler", invocationId: "invocation-b" },
        { label: "after-handler", invocationId: undefined },
      ]);
    } finally {
      probe.stop();
    }
  });

  it("keeps the stamp on a still-running invocation after another with the same id finishes", async () => {
    let releaseSlow: () => void = () => {};
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });

    const plugin = definePlugin({
      async setup(ctx) {
        const readState = (stateKey: string) => ctx.state.get({
          scopeKind: "company",
          scopeId: "company-a",
          namespace: "probe",
          stateKey,
        });
        ctx.data.register("fast", async () => {
          await readState("fast");
          return { ok: true };
        });
        ctx.data.register("slow", async () => {
          await slowGate;
          await readState("slow-after-fast");
          return { ok: true };
        });
      },
    });

    const probe = startProbe(plugin);
    try {
      await probe.initialize();
      const sameId = () => ({ id: "invocation-shared", scope: { companyId: "company-a" } });
      const slow = probe.callWorker(
        "getData",
        { key: "slow", companyId: "company-a", params: {} },
        sameId(),
      );
      await probe.callWorker(
        "getData",
        { key: "fast", companyId: "company-a", params: {} },
        sameId(),
      );
      releaseSlow();
      await slow;

      expect(probe.stateCalls).toEqual([
        { label: "fast", invocationId: "invocation-shared" },
        { label: "slow-after-fast", invocationId: "invocation-shared" },
      ]);
    } finally {
      probe.stop();
    }
  });
});

describe("worker webhook broker RPC handlers", () => {
  it("advertises and dispatches setWebhookBinding, leaseBrokerEvents, acknowledgeBrokerEvents, and runChannelBrokerOperation", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines = createInterface({ input: stdout });
    const receivedBindings: unknown[] = [];
    const plugin = definePlugin({
      async setup() {},
      async onSetWebhookBinding(params) {
        receivedBindings.push(params);
      },
      async onLeaseBrokerEvents(params) {
        return {
          leaseId: `lease:${params.companyId}`,
          eventWakeVersion: params.eventWakeVersion === 0 ? null : 1,
          events: [
            {
              id: "evt_1",
              provider: "github",
              event: "pull_request",
              action: "closed",
              installationId: "42",
              repositoryId: "99",
              payload: { number: 7 },
              createdAt: "2026-01-01T00:00:00.000Z",
              bindingIds: ["bind_1"],
            },
          ],
        };
      },
      async onAcknowledgeBrokerEvents(params) {
        return {
          acknowledged: params.deliveryIds.length,
          ...(params.includeFormReceipts
            ? { formReceipts: params.deliveryIds.map((deliveryId) => ({ deliveryId, receiptJws: "a.b.c" })) }
            : {}),
        };
      },
      async onRunChannelBrokerOperation(params) {
        return { channel: params.channel, echoedKind: params.operation.kind };
      },
    });
    const worker = startWorkerRpcHost({ plugin, stdin, stdout });
    let nextId = 1;
    function call(method: string, params: unknown) {
      const id = `wb-${nextId++}`;
      const response = new Promise<JsonRpcResponse>((resolve) => {
        const handler = (line: string) => {
          const message = parseMessage(line);
          if (isJsonRpcResponse(message) && message.id === id) {
            lines.off("line", handler);
            resolve(message);
          }
        };
        lines.on("line", handler);
      });
      stdin.write(serializeMessage(createRequest(method, params, id)));
      return response;
    }

    try {
      const init = await call("initialize", {
        manifest: {
          id: "test.webhook-broker",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Webhook Broker",
          description: "Test broker",
          author: "Tests",
          categories: ["connector"],
          capabilities: ["webhooks.broker.provide"],
          entrypoints: { worker: "worker.js" },
        },
        config: {},
        instanceInfo: { instanceId: "inst-1", hostVersion: "1.0.0" },
        apiVersion: 1,
        databaseNamespace: null,
      });
      expect(init).toMatchObject({
        result: {
          ok: true,
          supportedMethods: expect.arrayContaining([
            "setWebhookBinding",
            "leaseBrokerEvents",
            "acknowledgeBrokerEvents",
            "runChannelBrokerOperation",
          ]),
        },
      });

      const bindResp = await call("setWebhookBinding", {
        subject: "user-1",
        companyId: "company-1",
        id: "bind_1",
        installationId: "42",
        connectionId: "conn-1",
        grantId: "grant-1",
        active: true,
        accessToken: "tok_test",
      });
      expect(bindResp).toMatchObject({ result: null });
      expect(receivedBindings).toEqual([
        expect.objectContaining({ id: "bind_1", installationId: "42", active: true }),
      ]);

      const leaseResp = await call("leaseBrokerEvents", {
        subject: "user-1",
        companyId: "company-1",
        eventWakeVersion: 1,
      });
      expect(leaseResp).toMatchObject({
        result: {
          leaseId: "lease:company-1",
          eventWakeVersion: 1,
          events: [expect.objectContaining({ id: "evt_1", provider: "github" })],
        },
      });

      const ackResp = await call("acknowledgeBrokerEvents", {
        subject: "user-1",
        companyId: "company-1",
        leaseId: "lease:company-1",
        deliveryIds: ["evt_1"],
        includeFormReceipts: true,
      });
      expect(ackResp).toMatchObject({
        result: {
          acknowledged: 1,
          formReceipts: [{ deliveryId: "evt_1", receiptJws: "a.b.c" }],
        },
      });

      const channelResp = await call("runChannelBrokerOperation", {
        channel: "slack-events",
        subject: "user-1",
        companyId: "company-1",
        operation: { kind: "availability" },
      });
      expect(channelResp).toMatchObject({
        result: { channel: "slack-events", echoedKind: "availability" },
      });
    } finally {
      worker.stop();
      lines.close();
      stdin.destroy();
      stdout.destroy();
    }
  });

  it("returns METHOD_NOT_IMPLEMENTED when webhook broker handlers are omitted", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines = createInterface({ input: stdout });
    const plugin = definePlugin({ async setup() {} });
    const worker = startWorkerRpcHost({ plugin, stdin, stdout });
    let nextId = 1;
    function call(method: string, params: unknown) {
      const id = `wb-missing-${nextId++}`;
      const response = new Promise<JsonRpcResponse>((resolve) => {
        const handler = (line: string) => {
          const message = parseMessage(line);
          if (isJsonRpcResponse(message) && message.id === id) {
            lines.off("line", handler);
            resolve(message);
          }
        };
        lines.on("line", handler);
      });
      stdin.write(serializeMessage(createRequest(method, params, id)));
      return response;
    }

    try {
      await call("initialize", {
        manifest: {
          id: "test.empty-broker",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Empty",
          description: "Empty",
          author: "Tests",
          categories: ["connector"],
          capabilities: ["webhooks.broker.provide"],
          entrypoints: { worker: "worker.js" },
        },
        config: {},
        instanceInfo: { instanceId: "inst-1", hostVersion: "1.0.0" },
        apiVersion: 1,
        databaseNamespace: null,
      });
      for (const method of [
        "setWebhookBinding",
        "leaseBrokerEvents",
        "acknowledgeBrokerEvents",
        "runChannelBrokerOperation",
      ] as const) {
        const resp = await call(method, {});
        expect(resp).toMatchObject({
          error: { code: PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED },
        });
      }
    } finally {
      worker.stop();
      lines.close();
      stdin.destroy();
      stdout.destroy();
    }
  });
});

describe("worker resolveFastResponseRuntime RPC", () => {
  it("advertises and dispatches resolveFastResponseRuntime when implemented", async () => {
    expect(HOST_TO_WORKER_OPTIONAL_METHODS).toContain("resolveFastResponseRuntime");

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines = createInterface({ input: stdout });
    const plugin = definePlugin({
      async setup() {},
      async onResolveFastResponseRuntime(params) {
        if (params.companyId === "company-empty") return null;
        return {
          baseUrl: "https://gateway.example.test/v1/tenant/paperclip-ai/v1",
          apiKey: "pcai_gw_v1.payload.sig",
          model: "fast",
          sponsored: true,
          headers: { "x-paperclip-source": "fast-response" },
          expiresAt: "2099-01-01T00:00:00.000Z",
        };
      },
    });
    const worker = startWorkerRpcHost({ plugin, stdin, stdout });
    let nextId = 1;
    async function call(method: string, params: unknown) {
      const id = `fr-${nextId++}`;
      const response = new Promise<JsonRpcResponse>((resolve) => {
        const handler = (line: string) => {
          const message = parseMessage(line);
          if (isJsonRpcResponse(message) && message.id === id) {
            lines.off("line", handler);
            resolve(message);
          }
        };
        lines.on("line", handler);
      });
      stdin.write(serializeMessage(createRequest(method, params, id)));
      return response;
    }

    try {
      const initialized = await call("initialize", {
        manifest: {
          id: "test.ai-fast-response",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "AI Fast Response",
          description: "Test",
          author: "Tests",
          categories: ["connector"],
          capabilities: ["ai.providers.provide"],
          entrypoints: { worker: "worker.js" },
        },
        config: {},
        databaseNamespace: null,
      });
      expect(initialized).toMatchObject({
        result: {
          ok: true,
          supportedMethods: expect.arrayContaining(["resolveFastResponseRuntime"]),
        },
      });

      const resolved = await call("resolveFastResponseRuntime", {
        companyId: "company-1",
        purpose: "fast_response",
      });
      expect(resolved).toMatchObject({
        result: {
          baseUrl: "https://gateway.example.test/v1/tenant/paperclip-ai/v1",
          apiKey: "pcai_gw_v1.payload.sig",
          model: "fast",
          sponsored: true,
          headers: { "x-paperclip-source": "fast-response" },
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      });

      const empty = await call("resolveFastResponseRuntime", {
        companyId: "company-empty",
        purpose: "fast_response",
      });
      expect(empty).toMatchObject({ result: null });
    } finally {
      worker.stop();
      lines.close();
      stdin.destroy();
      stdout.destroy();
    }
  });

  it("omits resolveFastResponseRuntime from supportedMethods and returns METHOD_NOT_IMPLEMENTED when omitted", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines = createInterface({ input: stdout });
    const plugin = definePlugin({
      async setup() {},
    });
    const worker = startWorkerRpcHost({ plugin, stdin, stdout });
    let nextId = 1;
    async function call(method: string, params: unknown) {
      const id = `fr-unimpl-${nextId++}`;
      const response = new Promise<JsonRpcResponse>((resolve) => {
        const handler = (line: string) => {
          const message = parseMessage(line);
          if (isJsonRpcResponse(message) && message.id === id) {
            lines.off("line", handler);
            resolve(message);
          }
        };
        lines.on("line", handler);
      });
      stdin.write(serializeMessage(createRequest(method, params, id)));
      return response;
    }

    try {
      const initialized = await call("initialize", {
        manifest: {
          id: "test.ai-no-fast-response",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "AI No Fast Response",
          description: "Test",
          author: "Tests",
          categories: ["connector"],
          capabilities: ["ai.providers.provide"],
          entrypoints: { worker: "worker.js" },
        },
        config: {},
        databaseNamespace: null,
      });
      expect(initialized).toMatchObject({
        result: {
          ok: true,
          supportedMethods: expect.not.arrayContaining(["resolveFastResponseRuntime"]),
        },
      });

      const unimplemented = await call("resolveFastResponseRuntime", {
        companyId: "company-1",
        purpose: "fast_response",
      });
      expect(unimplemented).toMatchObject({
        error: {
          code: PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED,
        },
      });
    } finally {
      worker.stop();
      lines.close();
      stdin.destroy();
      stdout.destroy();
    }
  });
});

describe("worker telemetry event delivery", () => {
  it("advertises emitTelemetryEvent and delivers TelemetryPluginEvent when onTelemetryEvent is defined", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines = createInterface({ input: stdout });
    const received: unknown[] = [];
    const plugin = definePlugin({
      async setup() {},
      async onTelemetryEvent(event) {
        received.push(event);
      },
    });
    const worker = startWorkerRpcHost({ plugin, stdin, stdout });
    async function call(method: string, params: unknown) {
      const response = new Promise<JsonRpcResponse>((resolve) => {
        const handler = (line: string) => {
          const message = parseMessage(line);
          if (isJsonRpcResponse(message)) {
            lines.off("line", handler);
            resolve(message);
          }
        };
        lines.on("line", handler);
      });
      stdin.write(serializeMessage(createRequest(method, params, method)));
      return response;
    }
    try {
      const initialized = await call("initialize", {
        manifest: {
          id: "test.telemetry-sink",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Telemetry Sink",
          description: "Test",
          author: "Tests",
          categories: ["automation"],
          capabilities: ["telemetry.events.subscribe"],
          entrypoints: { worker: "worker.js" },
        },
        config: {},
        databaseNamespace: null,
      });
      expect(initialized).toMatchObject({
        result: { supportedMethods: expect.arrayContaining(["emitTelemetryEvent"]) },
      });
      const payload = {
        event: "cloud_trial.started",
        distinctId: "user-1",
        companyId: "company-1",
        properties: { company_id: "company-1", source: "onboarding_wizard", count: 1, active: true, note: null },
        groups: { workspace: "stack-1" },
        occurredAt: "2026-12-08T12:00:00.000Z",
      };
      const response = await call("emitTelemetryEvent", payload);
      expect(response).toMatchObject({ result: null });
      expect(received).toEqual([payload]);
    } finally {
      worker.stop();
      lines.close();
      stdin.destroy();
      stdout.destroy();
    }
  });

  it("echoes paperclipInvocationId on nested host calls made inside onTelemetryEvent", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines = createInterface({ input: stdout });
    const hostCalls: Array<{ method: string; params: unknown; paperclipInvocationId?: string }> = [];
    const plugin = definePlugin({
      async setup(ctx) {
        pluginContext = ctx;
      },
      async onTelemetryEvent(event) {
        if (event.companyId) {
          await pluginContext.config.get(event.companyId);
        }
      },
    });
    let pluginContext!: Parameters<typeof plugin.definition.setup>[0];
    const worker = startWorkerRpcHost({ plugin, stdin, stdout });
    const pendingResponses = new Map<string | number, (response: JsonRpcResponse) => void>();
    const onLine = (line: string) => {
      const message = parseMessage(line);
      if (isJsonRpcResponse(message) && message.id !== null) {
        const resolve = pendingResponses.get(message.id);
        if (resolve) {
          pendingResponses.delete(message.id);
          resolve(message);
        }
        return;
      }
      if (
        message
        && typeof message === "object"
        && "method" in message
        && "id" in message
      ) {
        const req = message as {
          id: string | number;
          method: string;
          params: unknown;
          paperclipInvocationId?: string;
        };
        hostCalls.push({
          method: req.method,
          params: req.params,
          paperclipInvocationId: req.paperclipInvocationId,
        });
        stdin.write(
          serializeMessage({
            jsonrpc: "2.0",
            id: req.id,
            result: { ok: true },
          }),
        );
      }
    };
    lines.on("line", onLine);
    async function call(
      method: string,
      params: unknown,
      paperclipInvocation?: { id: string; scope: { companyId: string } },
    ) {
      const id = `${method}-${Math.random()}`;
      const response = new Promise<JsonRpcResponse>((resolve) => {
        pendingResponses.set(id, resolve);
      });
      stdin.write(
        serializeMessage({
          ...createRequest(method, params, id),
          ...(paperclipInvocation ? { paperclipInvocation } : {}),
        }),
      );
      return response;
    }
    try {
      await call("initialize", {
        manifest: {
          id: "test.telemetry-scope",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Telemetry Scope",
          description: "Test",
          author: "Tests",
          categories: ["automation"],
          capabilities: ["telemetry.events.subscribe"],
          entrypoints: { worker: "worker.js" },
        },
        config: {},
        databaseNamespace: null,
      });
      const response = await call(
        "emitTelemetryEvent",
        {
          event: "cloud_trial.started",
          distinctId: "user-1",
          companyId: "company-a",
          properties: { company_id: "company-a" },
        },
        { id: "inv-telemetry-1", scope: { companyId: "company-a" } },
      );
      expect(response).toMatchObject({ result: null });
      expect(hostCalls).toEqual([
        {
          method: "config.get",
          params: { companyId: "company-a" },
          paperclipInvocationId: "inv-telemetry-1",
        },
      ]);
    } finally {
      lines.off("line", onLine);
      worker.stop();
      lines.close();
      stdin.destroy();
      stdout.destroy();
    }
  });
});

describe("worker http.fetch binary response", () => {
  it("rebuilds the Response bytes from bodyBase64 and keeps text as text", async () => {
    const input = new PassThrough(), output = new PassThrough();
    const reader = createInterface({ input: output });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const plugin = definePlugin({
      async setup(ctx) {
        ctx.data.register("fetch", async (params) => {
          const response = await ctx.http.fetch(String(params.url));
          const bytes = Buffer.from(await response.arrayBuffer());
          return { base64: bytes.toString("base64"), contentType: response.headers.get("content-type"), status: response.status };
        });
      },
    });
    const worker = startWorkerRpcHost({ plugin, stdin: input, stdout: output });
    let sequence = 0;
    const pending = new Map<string, (value: JsonRpcResponse) => void>();
    const fetchRequests: Array<{ url: string; acceptsBodyBase64?: boolean }> = [];
    reader.on("line", line => {
      const message = parseMessage(line);
      if (isJsonRpcResponse(message)) {
        pending.get(String(message.id))?.(message);
        pending.delete(String(message.id));
        return;
      }
      if (!isJsonRpcRequest(message) || message.method !== "http.fetch") return;
      const params = message.params as { url: string; acceptsBodyBase64?: boolean };
      fetchRequests.push(params);
      const result = params.url.endsWith("/binary")
        ? { status: 200, statusText: "OK", headers: { "content-type": "image/png" }, body: png.toString("utf8"), bodyBase64: png.toString("base64") }
        : params.url.endsWith("/empty")
          ? { status: 204, statusText: "No Content", headers: {}, body: "" }
          : { status: 200, statusText: "OK", headers: { "content-type": "text/plain" }, body: "hello text" };
      input.write(serializeMessage(createSuccessResponse(message.id, result)));
    });
    const call = (method: string, params: unknown) => new Promise<JsonRpcResponse>(resolve => {
      const id = String(++sequence);
      pending.set(id, resolve);
      input.write(serializeMessage(createRequest(method, params, id)));
    });
    try {
      await call("initialize", {
        manifest: {
          id: "fixture.http",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "HTTP",
          description: "Fixture",
          author: "Tests",
          categories: ["automation"],
          capabilities: ["http.outbound"],
          entrypoints: {},
        },
        config: {},
        databaseNamespace: null,
      });
      const binary = await call("getData", { key: "fetch", companyId: "company", params: { url: "https://example.test/binary" } }) as { result?: unknown };
      expect(binary.result).toEqual({ base64: png.toString("base64"), contentType: "image/png", status: 200 });
      const text = await call("getData", { key: "fetch", companyId: "company", params: { url: "https://example.test/text" } }) as { result?: unknown };
      expect(text.result).toEqual({ base64: Buffer.from("hello text").toString("base64"), contentType: "text/plain", status: 200 });
      const empty = await call("getData", { key: "fetch", companyId: "company", params: { url: "https://example.test/empty" } }) as { result?: unknown };
      expect(empty.result).toEqual({ base64: "", contentType: null, status: 204 });
      expect(fetchRequests.map((request) => request.acceptsBodyBase64)).toEqual([true, true, true]);
    } finally {
      worker.stop();
      reader.close();
      input.destroy();
      output.destroy();
    }
  });
});
