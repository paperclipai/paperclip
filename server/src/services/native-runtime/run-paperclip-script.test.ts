import { readFile } from "node:fs/promises";
import { executeRunnerApi, runnerApiCallSchema, RUNNER_API_INLINE_BYTES } from "./runner-api-client.js";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../../errors.js";
import { RUNNER_TOOL_RESULT_MAX_BYTES } from "./runner-tool-results.js";
import {
  RUN_PAPERCLIP_SCRIPT_DEFINITION,
  SCRIPT_CHILD_HEAP_MIB,
  SCRIPT_MAX_LOG_BYTES,
  SCRIPT_MAX_TOOL_CALLS,
  SCRIPT_WORKER_POOL_MAX_IDLE,
  buildScriptChildLaunchSpec,
  executePaperclipScript,
  getPaperclipScriptWorkerPoolStats,
  parseAuthenticatedScriptFrame,
  releasePaperclipScriptWorker,
  runPaperclipScriptSchema,
  scriptDefinitionWithTools,
  shutdownPaperclipScriptWorkers,
} from "./run-paperclip-script.js";

const SANDBOX_TEST_TIMEOUT_MS = 15_000;

afterEach(() => {
  vi.unstubAllEnvs();
  shutdownPaperclipScriptWorkers();
});

function baseTools() {
  return [
    { name: "get_task_context", description: "Read active task context", readOnly: true },
    { name: "search_tasks", description: "Search tasks in company", readOnly: true },
    { name: "list_record_databases", description: "List record databases", readOnly: true },
    { name: "upsert_record", description: "Create or update record", readOnly: false },
    { name: "query_records", description: "Query records", readOnly: true },
    { name: "app_github_list_issues", description: "List GitHub issues", readOnly: true },
    { name: "create_task", description: "Create child task", readOnly: false },
  ];
}

describe("run_paperclip_script sandbox runtime", () => {
  it("reads text and base64 resources without host globals", async () => {
    const source = "first\ncafé 🦊";
    const blob = Buffer.from(source).toString("base64").replace(/.{4}/g, "$&\n");
    const dispatchToolCall = vi.fn().mockResolvedValue({
      data: { content: [{ resource: { text: source } }, { resource: { blob } }] },
    });
    const envelope = await executePaperclipScript({
      tools: [{ name: "get_file_contents", description: "Read file", readOnly: true }],
      input: {
        readOnly: true, args: {}, timeoutMs: 10000,
        code: `
          const file = await paperclip.get_file_contents({});
          const lines = file.data.content.map(({ resource }) =>
            (resource.text ?? paperclip.decodeBase64Utf8(resource.blob)).split("\\n")[1]);
          const invalid = [null, "!!!!", "/w==", "YQ=", "YR==", "A".repeat(2097153)].map(value => {
            try { paperclip.decodeBase64Utf8(value); }
            catch (error) { return error instanceof TypeError; }
            return false;
          });
          const atLimit = paperclip.decodeBase64Utf8("A".repeat(2097152)).length;
          return { lines, invalid, atLimit, available: "decodeBase64Utf8" in paperclip, empty: paperclip.decodeBase64Utf8(""),
            globals: [typeof Buffer, typeof atob, typeof TextDecoder] };
        `,
      },
      dispatchToolCall,
    });
    expect(envelope.result).toEqual({
      lines: ["café 🦊", "café 🦊"], invalid: Array(6).fill(true), atLimit: 1572864, available: true, empty: "",
      globals: ["undefined", "undefined", "undefined"],
    });
    expect(dispatchToolCall).toHaveBeenCalledTimes(1);
  }, SANDBOX_TEST_TIMEOUT_MS);

  it("keeps list pagination from the source across asset windows", async () => {
    const pagination = { hasMore: true, nextOffset: 1 };
    const dispatchToolCall = vi.fn()
      .mockResolvedValueOnce({
        ok: true, data: "[1", pagination, artifact: { artifactId: "saved" },
        responseText: { offsetBytes: 0, nextOffsetBytes: 2, totalBytes: 3 },
      })
      .mockResolvedValueOnce({
        ok: true, data: "]", responseText: { offsetBytes: 2, nextOffsetBytes: null, totalBytes: 3 },
      });
    const envelope = await executePaperclipScript({
      tools: [{ name: "call_api", description: "API", readOnly: true }],
      input: {
        readOnly: true,
        args: {},
        timeoutMs: 10000,
        code: 'return paperclip.getApiJson({ operationId: "GET /api/companies/{companyId}/issues" });',
      },
      dispatchToolCall,
    });
    expect(envelope.result).toEqual({ data: [1], pagination });
  }, SANDBOX_TEST_TIMEOUT_MS);

  it("rejects mutations and incomplete snapshots even when the prefix parses", async () => {
    const dispatchToolCall = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: "1", responseText: { offsetBytes: 0, nextOffsetBytes: 1, totalBytes: 2 } })
      .mockResolvedValueOnce({ ok: true, data: "1", responseText: { offsetBytes: 0, nextOffsetBytes: 0, totalBytes: 2 } });
    const envelope = await executePaperclipScript({
      tools: [{ name: "call_api", description: "API", readOnly: true }],
      input: {
        readOnly: true,
        args: {},
        timeoutMs: 10000,
        code: `
          const errors = [];
          for (const operationId of ["POST /api/issues", "GET /api/issues", "GET /api/issues"]) {
            try { await paperclip.getApiJson({ operationId }); }
            catch (error) { errors.push(error.message); }
          }
          return errors;
        `,
      },
      dispatchToolCall,
    });
    expect(envelope.result).toEqual([
      "getApiJson requires a GET operation", "Missing API response snapshot", "Invalid API response cursor",
    ]);
    expect(dispatchToolCall).toHaveBeenCalledTimes(2);
  }, SANDBOX_TEST_TIMEOUT_MS);

  it.each([
    ["malformed JSON", "{", null, undefined, ""],
    ["non-string error", '{"error":42}', null, undefined, ""],
    ["incomplete window", '{"error":"prefix"}', 18, undefined, ""],
    ["existing error", '{"error":"body"}', null, "original", ": original"],
    ["long message", JSON.stringify({ error: "x".repeat(513) }), null, undefined, ": " + "x".repeat(512)],
  ] as const)("handles a 400 response with %s", async (_, data, nextOffsetBytes, error, suffix) => {
    const envelope = await executePaperclipScript({
      tools: [{ name: "call_api", description: "API", readOnly: true }],
      input: {
        readOnly: true,
        args: {},
        timeoutMs: 10000,
        code: `
          try { await paperclip.getApiJson({ operationId: "GET /api/issues" }); }
          catch (error) { return error.message; }
        `,
      },
      dispatchToolCall: async () => ({
        ok: false, status: 400, contentType: "application/json", data, error,
        responseText: { offsetBytes: 0, nextOffsetBytes, totalBytes: data.length + (nextOffsetBytes ? 1 : 0) },
      }),
    });
    expect(envelope.result).toBe("API GET failed (400)" + suffix);
  }, SANDBOX_TEST_TIMEOUT_MS);

  it("explains how to resolve display keys for task list filters", () => {
    const { description } = scriptDefinitionWithTools([{ name: "call_api", description: "API", readOnly: true }]);
    expect(description).toMatch(/ids.*parentIds.*100 comma-separated.*UUIDs/);
    expect(description).toMatch(/view=index.*view=rows.*without attention/);
    expect(description).toContain("GET /api/issues/{id}");
    expect(description).toContain("data.id");
  });

  it("reports task sort validation and accepts the documented creation sort", async () => {
    const message = "sortField must be 'updated', 'created', or 'id' when provided";
    const server = createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/companies/company/issues?sortField=createdAt") {
        res.writeHead(400).end(JSON.stringify({ error: message }));
      } else if (req.url === "/api/companies/company/issues?sortField=created") {
        res.end('[{"id":"first"}]');
      } else {
        res.writeHead(403).end('{"error":"private"}');
      }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw Error("Missing test port");
      const tools = [{ name: "call_api", description: "API", readOnly: true }];
      const envelope = await executePaperclipScript({
        tools,
        input: { readOnly: true, args: {}, timeoutMs: 10000, code: `
          const results = [];
          for (const sortField of ["createdAt", "created", "denied"]) {
            try {
              const { data } = await paperclip.getApiJson({
                operationId: "GET /api/companies/{companyId}/issues",
                pathParams: { companyId: "company" }, query: { sortField }
              });
              results.push(data[0].id);
            } catch (error) { results.push(error.message); }
          }
          return results;
        ` },
        dispatchToolCall: async ({ arguments: input }) => executeRunnerApi(runnerApiCallSchema.parse(input), {
          companyId: "company", issueId: "issue", runId: "run", workMode: "standard",
        }, {
          apiUrl: `http://127.0.0.1:${address.port}`, token: "test",
          readFile: async () => { throw Error("Unexpected upload"); },
          saveResponse: async () => { throw Error("Unexpected snapshot"); },
        }),
      });
      expect(envelope.result).toEqual([`API GET failed (400): ${message}`, "first", "API GET failed (403)"]);
      expect(scriptDefinitionWithTools(tools).description).toContain('sortField: "created"');
    } finally {
      server.close();
    }
  }, SANDBOX_TEST_TIMEOUT_MS);

  it("reads JSON from one stable snapshot while retaining other issue results", async () => {
    const requests: string[] = [];
    let saved = Buffer.alloc(0);
    const server = createServer((req, res) => {
      requests.push(req.url!);
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/assets/saved/content") {
        const [start, limit] = req.headers.range!.slice(6).split("-").map(Number);
        const end = Math.min(limit, saved.length - 1);
        res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${saved.length}` });
        res.end(saved.subarray(start, end + 1));
      } else if (req.url === "/api/issues/large") {
        res.end(JSON.stringify({ body: "x".repeat(RUNNER_API_INLINE_BYTES - 10) + "🌍".repeat(7000), id: "last" }));
      } else if (req.url === "/api/issues/small") {
        res.end('{"id":"first"}');
      } else {
        res.writeHead(403).end('{"id":"denied"}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw Error("Missing test port");
      const envelope = await executePaperclipScript({
        tools: [{ name: "call_api", description: "API", readOnly: true }],
        input: { readOnly: true, args: {}, timeoutMs: 10000, code: `
          const rows = await Promise.allSettled(["small", "large", "denied"].map(async id => {
            const { data: row } = await paperclip.getApiJson({operationId:"GET /api/issues/{id}", pathParams:{id}});
            return [row.id, row.body?.endsWith("🌍") ?? false];
          }));
          return rows.map(r => r.status === "fulfilled" ? r.value : r.reason.message);
        ` },
        dispatchToolCall: async ({ tool, arguments: input }) => {
          if (tool !== "call_api") throw Error("Unexpected tool " + tool);
          return executeRunnerApi(runnerApiCallSchema.parse(input), {
            companyId: "company", issueId: "issue", runId: "run", workMode: "standard",
          }, {
            apiUrl: `http://127.0.0.1:${address.port}`, token: "test",
            readFile: async () => { throw Error("Unexpected upload"); },
            saveResponse: async body => {
              saved = Buffer.from(Buffer.isBuffer(body) ? body : await readFile(body.path));
              return { artifactId: "saved", byteSize: saved.length };
            },
          });
        },
      });
      expect(envelope.result).toEqual([["first", false], ["last", true], "API GET failed (403)"]);
      expect(requests.filter(path => path === "/api/issues/large")).toHaveLength(1);
      expect(requests.filter(path => path === "/api/assets/saved/content")).toHaveLength(2);
    } finally {
      server.close();
    }
  }, SANDBOX_TEST_TIMEOUT_MS);

  it("runs the advertised list example with object args", async () => {
    const { description, inputSchema } = scriptDefinitionWithTools(baseTools());
    expect(inputSchema.properties.args.type).toBe("object");
    expect(runPaperclipScriptSchema.safeParse({ code: "return args", args: ["a"] }).success).toBe(false);
    expect(runPaperclipScriptSchema.safeParse({ code: "return 1" }).success).toBe(true);

    const example = description.match(/`({[^`]*"args"[^`]*})`/)?.[1];
    expect(example).toBeDefined();
    const input = runPaperclipScriptSchema.parse(JSON.parse(example!));
    const envelope = await executePaperclipScript({ tools: [], input, dispatchToolCall: vi.fn() });
    expect(envelope.result).toEqual(["a", "b"]);
  }, SANDBOX_TEST_TIMEOUT_MS);

  it("runs the advertised JSON example with structured, text and missing fields", async () => {
    const example = RUN_PAPERCLIP_SCRIPT_DEFINITION.description.match(/`(function decodeJson[^`]+)`/)?.[1];
    const decoder = example ?? "function decodeJson(value) { return JSON.parse(value); }";
    const envelope = await executePaperclipScript({
      tools: ["paperclip_search_assigned_tools", "app_github_get_files"].map((name) => ({ name, description: name, readOnly: true })),
      input: {
        readOnly: true,
        timeoutMs: 10_000,
        args: {},
        code: `
          ${decoder}
          const search = await paperclip.paperclip_search_assigned_tools({});
          const files = await paperclip.app_github_get_files({});
          const errors = [];
          for (const value of [files.text, null, " ", "{"]) {
            try { decodeJson(value, "files.text"); }
            catch (error) { errors.push(error.message); }
          }
          return [decodeJson(search.tools, "search.tools"), decodeJson(files.content, "files.content"), errors];
        `,
      },
      dispatchToolCall: async ({ tool }) => tool === "paperclip_search_assigned_tools"
        ? { tools: ["review"] }
        : { content: '["README.md"]' },
    });
    expect(envelope.result).toEqual([
      ["review"], ["README.md"],
      ["Missing files.text", "Missing files.text", "Missing files.text", "Invalid JSON in files.text"],
    ]);
  }, SANDBOX_TEST_TIMEOUT_MS);

  it(
    "fans out Promise.all across Paperclip, records, and assigned tools and summarizes in JS",
    async () => {
      const dispatched: Array<{ tool: string; arguments: Record<string, unknown>; stepSeq: number }> = [];
      const envelope = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            const [ctx, todos, dbs, ghIssues] = await Promise.all([
              paperclip.get_task_context({}),
              paperclip.search_tasks({ status: args.status }),
              paperclip.list_record_databases({}),
              paperclip.call("app_github_list_issues", { repo: args.repo }),
            ]);
            const upserted = await paperclip.upsert_record({
              database: dbs.databases[0].path,
              recordKey: "triage-summary",
              title: "Triage",
            });
            const queried = await paperclip.query_records({ database: dbs.databases[0].path });
            const openTitles = todos.tasks
              .filter((task) => task.priority === "high")
              .map((task) => task.title);
            console.log("processed", openTitles.length, ghIssues.items.length);
            return {
              taskId: ctx.activeTask.id,
              highTitles: openTitles,
              ghCount: ghIssues.items.length,
              upsertedKey: upserted.record.recordKey,
              queriedCount: queried.records.length,
            };
          `,
          args: { status: "todo", repo: "paperclipai/paperclip" },
          timeoutMs: 10_000,
        },
        dispatchToolCall: async (call) => {
          dispatched.push(call);
          switch (call.tool) {
            case "get_task_context":
              return { activeTask: { id: "task-1" } };
            case "search_tasks":
              return {
                tasks: [
                  { id: "t-1", title: "Urgent bug", priority: "high" },
                  { id: "t-2", title: "Minor polish", priority: "low" },
                ],
              };
            case "list_record_databases":
              return { databases: [{ path: "ops/triage" }] };
            case "app_github_list_issues":
              return { items: [{ number: 11 }, { number: 12 }] };
            case "upsert_record":
              return { record: { recordKey: call.arguments.recordKey } };
            case "query_records":
              return { records: [{ recordKey: "triage-summary" }] };
            default:
              throw new Error(`Unexpected tool ${call.tool}`);
          }
        },
      });

      expect(dispatched).toHaveLength(6);
      expect(dispatched.map((entry) => entry.stepSeq)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(envelope.result).toEqual({
        taskId: "task-1",
        highTitles: ["Urgent bug"],
        ghCount: 2,
        upsertedKey: "triage-summary",
        queriedCount: 1,
      });
      expect(envelope.logs).toEqual(["processed 1 2"]);
      expect(envelope.logsTruncated).toBe(false);
      expect(envelope.stats.toolCalls).toBe(6);
      expect(envelope.stats.durationMs).toBeGreaterThanOrEqual(0);
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "exposes deep-cloned tools catalog, non-thenable Proxy, error metadata, and UTF-8 capped logs",
    async () => {
      const envelope = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            const firstList = paperclip.tools();
            firstList[0].name = "mutated";
            const secondList = paperclip.tools();
            const isThenable = typeof paperclip.then !== "undefined" || ("then" in paperclip);
            const awaitedPaperclip = await paperclip;
            let caught = null;
            try {
              await paperclip.search_tasks({ bad: true });
            } catch (err) {
              caught = { code: err.code, message: err.message };
            }
            console.info("info-line");
            console.warn("warn-line");
            console.error("err-line");
            for (let i = 0; i < 600; i += 1) {
              console.log("🚀" + "x".repeat(40));
            }
            return {
              preservedName: secondList[0].name,
              readOnlyFlag: secondList.find((t) => t.name === "upsert_record")?.readOnly,
              isThenable,
              awaitedSame: awaitedPaperclip === paperclip,
              caught,
            };
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => {
          const error = new Error("paperclip_runner_tool_input_invalid: bad query");
          (error as Error & { code?: string }).code = "paperclip_runner_tool_input_invalid";
          throw error;
        },
      });

      expect(envelope.result).toMatchObject({
        preservedName: "get_task_context",
        readOnlyFlag: false,
        isThenable: false,
        awaitedSame: true,
        caught: {
          code: "paperclip_runner_tool_input_invalid",
          message: "paperclip_runner_tool_input_invalid: bad query",
        },
      });
      expect(envelope.logsTruncated).toBe(true);
      expect(envelope.logs[0]).toBe("[info] info-line");
      expect(envelope.logs[1]).toBe("[warn] warn-line");
      expect(envelope.logs[2]).toBe("[error] err-line");
      const totalBytes = envelope.logs.reduce((sum, line) => sum + Buffer.byteLength(line, "utf8"), 0);
      expect(totalBytes).toBeLessThanOrEqual(SCRIPT_MAX_LOG_BYTES);
      expect(Buffer.byteLength(JSON.stringify(envelope.logs), "utf8")).toBeLessThanOrEqual(
        SCRIPT_MAX_LOG_BYTES,
      );
      for (const line of envelope.logs) {
        expect(line).not.toContain("\uFFFD");
      }

      // Empty log floods and JSON-escaped control/quote floods stay strictly within the 16 KiB serialized cap.
      const emptyLogFlood = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            for (let i = 0; i < 200_000; i += 1) {
              console.log("");
            }
            return { ok: true };
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      });
      expect(emptyLogFlood.result).toEqual({ ok: true });
      expect(emptyLogFlood.logsTruncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(emptyLogFlood.logs), "utf8")).toBeLessThanOrEqual(
        SCRIPT_MAX_LOG_BYTES,
      );

      const escapedLogFlood = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            for (let i = 0; i < 5_000; i += 1) {
              console.log('\\x00"');
            }
            return { ok: true };
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      });
      expect(escapedLogFlood.result).toEqual({ ok: true });
      expect(escapedLogFlood.logsTruncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(escapedLogFlood.logs), "utf8")).toBeLessThanOrEqual(
        SCRIPT_MAX_LOG_BYTES,
      );
      for (const line of escapedLogFlood.logs) {
        expect(line).not.toContain("\uFFFD");
      }
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "denies host globals, dynamic imports, and host env secrets inside VM and direct child process",
    async () => {
      vi.stubEnv("PAPERCLIP_TEST_SENTINEL_SECRET", "top-secret-123");

      const vmEscape = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            const probes = {};
            probes.typeofProcess = typeof process;
            probes.typeofRequire = typeof require;
            probes.typeofGlobal = typeof global;
            probes.typeofBuffer = typeof Buffer;
            probes.typeofFetch = typeof fetch;
            probes.typeofSetTimeout = typeof setTimeout;
            for (const spec of ["node:fs", "node:net", "node:process"]) {
              try {
                await import(spec);
                probes[spec] = "allowed";
              } catch (err) {
                probes[spec] = (err.code || err.name || "Error") + ":" + err.message;
              }
            }
            return probes;
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => {
          throw new Error("Should not dispatch");
        },
      });

      expect(vmEscape.result).toMatchObject({
        typeofProcess: "undefined",
        typeofRequire: "undefined",
        typeofGlobal: "undefined",
        typeofBuffer: "undefined",
        typeofFetch: "undefined",
        typeofSetTimeout: "undefined",
      });
      for (const spec of ["node:fs", "node:net", "node:process"] as const) {
        expect((vmEscape.result as Record<string, string>)[spec]).not.toBe("allowed");
      }

      // Directly exercise Wall 1 + Wall 2 launch flags outside node:vm to prove
      // `--permission`, `--disallow-code-generation-from-strings`, `env: {}`,
      // and optional Linux `bwrap` confine even a raw child script.
      let liveServerHits = 0;
      const liveServer = createServer((_req, res) => {
        liveServerHits += 1;
        res.writeHead(200, { Connection: "close" }).end("ok");
      });
      await new Promise<void>((resolve) => liveServer.listen(0, "127.0.0.1", resolve));
      const address = liveServer.address();
      if (!address || typeof address === "string") {
        liveServer.close();
        throw new Error("Expected TCP address for probe server");
      }

      try {
        const spec = await buildScriptChildLaunchSpec();
        const eIndex = spec.args.indexOf("-e");
        expect(eIndex).toBeGreaterThanOrEqual(0);
        const probeSource = `
          (async () => {
            const proc = (await import("node:process")).default;
            const fs = await import("node:fs");
            const net = await import("node:net");
            const cp = await import("node:child_process");
            const result = {
              envKeys: Object.keys(proc.env),
              pwd: proc.env.PWD ?? null,
              sentinel: proc.env.PAPERCLIP_TEST_SENTINEL_SECRET ?? null,
            };
            try {
              fs.readFileSync(${JSON.stringify(process.execPath)});
              result.fsAllowed = true;
            } catch (err) {
              result.fsCode = err?.code ?? err?.name ?? null;
            }
            try {
              cp.execFileSync(proc.execPath, ["-e", "1"]);
              result.childProcessAllowed = true;
            } catch (err) {
              result.childProcessCode = err?.code ?? err?.name ?? null;
            }
            try {
              const response = await fetch(${JSON.stringify(`http://127.0.0.1:${address.port}/probe`)}, {
                signal: AbortSignal.timeout(1_500),
              });
              await response.body?.cancel();
              result.fetchAllowed = true;
            } catch (err) {
              result.fetchCode = err?.cause?.code ?? err?.code ?? err?.name ?? null;
            }
            try {
              await new Promise((resolve, reject) => {
                const socket = net.connect(${address.port}, "127.0.0.1");
                socket.setTimeout(1_500, () => {
                  socket.destroy(Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }));
                });
                socket.once("error", reject);
                socket.once("connect", () => {
                  socket.destroy();
                  resolve(undefined);
                });
              });
              result.netAllowed = true;
            } catch (err) {
              result.netCode = err?.code ?? err?.name ?? null;
            }
            proc.stdout.write(JSON.stringify(result) + "\\n", () => proc.exit(0));
          })();
        `;
        const probeArgs = [...spec.args];
        probeArgs[eIndex + 1] = probeSource;

        const rawOutput = await new Promise<string>((resolve, reject) => {
          const child = spawn(spec.command, probeArgs, {
            cwd: spec.cwd,
            env: spec.env,
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          let settled = false;
          const guardTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              child.kill("SIGKILL");
            } catch {}
            reject(new Error(`Probe timed out after 5000ms (stdout=${stdout}, stderr=${stderr})`));
          }, 5_000);
          guardTimer.unref?.();
          child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
          });
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          child.once("error", (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(guardTimer);
            reject(err);
          });
          child.once("close", (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(guardTimer);
            if (code !== 0) reject(new Error(`Probe exited ${code}: ${stderr}`));
            else resolve(stdout);
          });
        });

        const parsed = JSON.parse(rawOutput.trim()) as {
          envKeys: string[];
          pwd: string | null;
          sentinel: string | null;
          fsAllowed?: boolean;
          fsCode?: string;
          childProcessAllowed?: boolean;
          childProcessCode?: string;
          fetchAllowed?: boolean;
          fetchCode?: string;
          netAllowed?: boolean;
          netCode?: string;
        };
        // macOS libSystem preserves __CF_USER_TEXT_ENCODING across empty-env execve, and bwrap always exports
        // PWD for its `--chdir /tmp` sandbox tmpfs (even with --clearenv/--unsetenv); zero user/host secrets survive.
        const usesBwrap = spec.command === "/usr/bin/bwrap";
        const sandboxEnvKeys = new Set(["__CF_USER_TEXT_ENCODING", ...(usesBwrap ? ["PWD"] : [])]);
        expect(parsed.envKeys.filter((key) => !sandboxEnvKeys.has(key))).toEqual([]);
        expect(parsed.pwd).toBe(usesBwrap ? "/tmp" : null);
        expect(parsed.sentinel).toBeNull();
        expect(parsed.fsAllowed).toBeUndefined();
        expect(parsed.fsCode).toBe("ERR_ACCESS_DENIED");
        expect(parsed.childProcessAllowed).toBeUndefined();
        expect(parsed.childProcessCode).toBe("ERR_ACCESS_DENIED");

        // Node >= 25 enforces net restrictions in `--permission` (ERR_ACCESS_DENIED); on Node 24,
        // Linux bwrap `--unshare-all` provides network namespace isolation (ECONNREFUSED/ENETUNREACH
        // with 0 hits to the parent localhost listener) while node:vm omits network globals altogether.
        const nodeMajor = Number(process.versions.node.split(".")[0]);
        if (nodeMajor >= 25 || usesBwrap) {
          expect(parsed.fetchAllowed).toBeUndefined();
          expect(parsed.netAllowed).toBeUndefined();
          expect(liveServerHits).toBe(0);
          if (nodeMajor >= 25) {
            expect(parsed.fetchCode).toBe("ERR_ACCESS_DENIED");
            expect(parsed.netCode).toBe("ERR_ACCESS_DENIED");
          } else {
            expect([
              "ERR_ACCESS_DENIED",
              "ECONNREFUSED",
              "ENETUNREACH",
              "ENETDOWN",
              "EHOSTUNREACH",
              "ETIMEDOUT",
              "TimeoutError",
              "AbortError",
            ]).toContain(parsed.fetchCode);
            expect([
              "ERR_ACCESS_DENIED",
              "ECONNREFUSED",
              "ENETUNREACH",
              "ENETDOWN",
              "EHOSTUNREACH",
              "ETIMEDOUT",
            ]).toContain(parsed.netCode);
          }
        }
      } finally {
        await new Promise<void>((resolve) => {
          liveServer.closeAllConnections();
          liveServer.close(() => resolve());
        });
      }
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "blocks eval, Function constructor, prototype escapes, and syntax breakouts",
    async () => {
      const dispatched = vi.fn();
      const vectors = [
        'return eval("1+1");',
        'return new Function("return 1")();',
        'return ({}).constructor.constructor("return this")();',
        'return (async () => {}).constructor("return 1")();',
        'return paperclip.call.constructor("return typeof process")();',
        'return paperclip.search_tasks.constructor("return typeof process")();',
      ];
      for (const vector of vectors) {
        const error = await executePaperclipScript({
          tools: baseTools(),
          input: { code: vector, timeoutMs: 5_000 },
          dispatchToolCall: dispatched,
        }).then(() => null, (err: Error) => err);
        expect(error?.message).toMatch(/^EvalError:/);
      }

      const syntaxError = await executePaperclipScript({
        tools: baseTools(),
        input: { code: "}); return 1; (async () => {", timeoutMs: 5_000 },
        dispatchToolCall: dispatched,
      }).then(() => null, (err: Error) => err);
      expect(syntaxError?.message).toMatch(/^SyntaxError:/);
      expect(dispatched).not.toHaveBeenCalled();
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "terminates infinite CPU loops via SIGKILL without stalling the parent event loop",
    async () => {
      const tickTimestamps: number[] = [];
      const timer = setInterval(() => {
        tickTimestamps.push(Date.now());
      }, 15);
      const startedAt = Date.now();
      let error: Error | null = null;
      try {
        await executePaperclipScript({
          tools: baseTools(),
          input: { code: "while (true) {}", timeoutMs: 300 },
          dispatchToolCall: async () => ({}),
        });
      } catch (err) {
        error = err as Error;
      } finally {
        clearInterval(timer);
      }
      const elapsedMs = Date.now() - startedAt;

      expect(error?.message).toContain("paperclip_runner_script_timeout");
      expect(elapsedMs).toBeLessThan(1_500);
      expect(tickTimestamps.length).toBeGreaterThanOrEqual(8);
      for (let i = 1; i < tickTimestamps.length; i += 1) {
        expect(tickTimestamps[i]! - tickTimestamps[i - 1]!).toBeLessThan(200);
      }
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "rejects typed-array, SharedArrayBuffer, and JS heap memory bombs within 64 MiB child bounds",
    async () => {
      const uint8Bomb = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: "const a = []; while (true) a.push(new Uint8Array(1024 * 1024));",
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (err: Error) => err);
      expect(uint8Bomb?.message).toMatch(/^paperclip_runner_script_memory_limit_exceeded:/);

      const sabBomb = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            if (typeof SharedArrayBuffer !== "function") return { skipped: true };
            const a = [];
            while (true) a.push(new SharedArrayBuffer(${SCRIPT_CHILD_HEAP_MIB} * 1024 * 1024 + 1));
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      }).then((env) => env, (err: Error) => err);
      if (sabBomb instanceof Error) {
        expect(sabBomb.message).toMatch(/^paperclip_runner_script_memory_limit_exceeded:/);
      } else {
        expect(sabBomb.result).toEqual({ skipped: true });
      }

      const heapBomb = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: 'const a = []; while (true) a.push(new Array(50_000).fill("x"));',
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (err: Error) => err);
      expect(heapBomb?.message).toMatch(/^paperclip_runner_script_memory_limit_exceeded:/);

      // Intrinsic tampering cannot bypass memory limits (Number.isFinite, WeakMap, Reflect, Function.call, Math.max).
      const tampered = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            Number.isFinite = () => false;
            Number.isNaN = () => false;
            Math.max = () => 0;
            WeakMap.prototype.get = () => 0;
            WeakMap.prototype.has = () => false;
            Function.prototype.call = () => 0;
            Reflect.apply = () => 0;
            const kept = [];
            while (true) kept.push(new Uint8Array(1024 * 1024));
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (err: Error) => err);
      expect(tampered?.message).toMatch(/^paperclip_runner_script_memory_limit_exceeded:/);

      // ArrayBuffer.prototype.slice with deleted constructor, transfer, transferToFixedLength, and TypedArray.slice/map.
      const sliceBypass = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            const base = new ArrayBuffer(20 * 1024 * 1024);
            Object.defineProperty(base, "constructor", { value: undefined });
            const copies = [];
            while (true) copies.push(base.slice(0));
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (err: Error) => err);
      expect(sliceBypass?.message).toMatch(/^paperclip_runner_script_memory_limit_exceeded:/);

      const transferBypass = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            const tiny = new ArrayBuffer(1);
            if (typeof tiny.transfer !== "function") return { skipped: true };
            return tiny.transfer((${SCRIPT_CHILD_HEAP_MIB} + 1) * 1024 * 1024).byteLength;
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      }).then((env) => env, (err: Error) => err);
      if (transferBypass instanceof Error) {
        expect(transferBypass.message).toMatch(/^paperclip_runner_script_memory_limit_exceeded:/);
      } else {
        expect(transferBypass.result).toEqual({ skipped: true });
      }

      const fixedTransferBypass = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            const tiny = new ArrayBuffer(1);
            if (typeof tiny.transferToFixedLength !== "function") return { skipped: true };
            return tiny.transferToFixedLength((${SCRIPT_CHILD_HEAP_MIB} + 1) * 1024 * 1024).byteLength;
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      }).then((env) => env, (err: Error) => err);
      if (fixedTransferBypass instanceof Error) {
        expect(fixedTransferBypass.message).toMatch(/^paperclip_runner_script_memory_limit_exceeded:/);
      } else {
        expect(fixedTransferBypass.result).toEqual({ skipped: true });
      }

      // Detached buffers from transfer release their charged bytes so legitimate reuse fits under 64 MiB.
      const reuseOk = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            let buf = new ArrayBuffer(40 * 1024 * 1024);
            if (typeof buf.transfer !== "function") return 40 * 1024 * 1024;
            for (let i = 0; i < 4; i += 1) {
              buf = buf.transfer(40 * 1024 * 1024);
            }
            return buf.byteLength;
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      });
      expect(reuseOk.result).toBe(40 * 1024 * 1024);

      const typedSliceBypass = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            const big = new Uint8Array(40 * 1024 * 1024);
            const copy = big.slice(0);
            return copy.byteLength;
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (err: Error) => err);
      expect(typedSliceBypass?.message).toMatch(/^paperclip_runner_script_memory_limit_exceeded:/);

      const typedToReversedBypass = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            const big = new Uint8Array(40 * 1024 * 1024);
            if (typeof big.toReversed !== "function") return { skipped: true };
            return big.toReversed().byteLength;
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      }).then((env) => env, (err: Error) => err);
      if (typedToReversedBypass instanceof Error) {
        expect(typedToReversedBypass.message).toMatch(/^paperclip_runner_script_memory_limit_exceeded:/);
      } else {
        expect(typedToReversedBypass.result).toEqual({ skipped: true });
      }

      // WebAssembly.Memory is removed/disabled inside the sandbox so it cannot allocate untracked off-heap pages.
      const wasmProbe = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            const hasWasm = typeof WebAssembly !== "undefined";
            let memError = null;
            if (hasWasm && typeof WebAssembly.Memory === "function") {
              try {
                new WebAssembly.Memory({ initial: 1100 });
              } catch (err) {
                memError = err.message;
              }
            }
            return { hasWasm, memError };
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      });
      expect(wasmProbe.result).toEqual({ hasWasm: false, memError: null });

      // ValueOf TOCTOU on ArrayBuffer / transfer and Set.prototype tampering cannot bypass memory or Proxy guards.
      const toctouBomb = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            Set.prototype.has = () => false;
            if (typeof paperclip.then !== "undefined") {
              throw new Error("paperclip became thenable");
            }
            let calls = 0;
            const evilLen = { valueOf() { calls += 1; return calls === 1 ? 1 : (${SCRIPT_CHILD_HEAP_MIB} + 2) * 1024 * 1024; } };
            return new ArrayBuffer(evilLen).byteLength;
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      });
      expect(toctouBomb.result).toBe(1);

      const fromHexBomb = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            if (typeof Uint8Array.fromHex !== "function") return { skipped: true };
            const chunkHex = "ab".repeat(25 * 1024 * 1024);
            const bufs = [];
            while (true) bufs.push(Uint8Array.fromHex(chunkHex));
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      }).then((env) => env, (err: Error) => err);
      if (fromHexBomb instanceof Error) {
        expect(fromHexBomb.message).toMatch(/^paperclip_runner_script_memory_limit_exceeded:/);
      } else {
        expect(fromHexBomb.result).toEqual({ skipped: true });
      }

      // Spoofing Symbol.hasInstance / Object.setPrototypeOf(buf, null) / Promise.reject / Array.isArray
      // cannot hide ArrayBuffer backing memory or break VM guards.
      const hasInstanceBypass = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            Object.defineProperty(ArrayBuffer, Symbol.hasInstance, { value: () => false, configurable: true });
            Object.defineProperty(SharedArrayBuffer, Symbol.hasInstance, { value: () => false, configurable: true });
            Array.isArray = () => false;
            Promise.reject = () => Promise.resolve("tampered");
            const first = new ArrayBuffer(40 * 1024 * 1024);
            Object.setPrototypeOf(first, null);
            const second = new ArrayBuffer(30 * 1024 * 1024);
            return [first.byteLength, second.byteLength];
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (err: Error) => err);
      expect(hasInstanceBypass?.message).toMatch(/^paperclip_runner_script_memory_limit_exceeded:/);

      const nullProtoSliceBypass = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            Object.defineProperty(ArrayBuffer, Symbol.hasInstance, { value: () => false, configurable: true });
            const buf = new ArrayBuffer(40 * 1024 * 1024);
            Object.setPrototypeOf(buf, null);
            const sliced = ArrayBuffer.prototype.slice.call(buf, 0);
            return [buf.byteLength, sliced.byteLength];
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (err: Error) => err);
      expect(nullProtoSliceBypass?.message).toMatch(/^paperclip_runner_script_memory_limit_exceeded:/);

      // Array-like string lengths, sparse Arrays, TypedArray.from/%TypedArray%.from, string primitive lengths,
      // and getter TOCTOU on TypedArray inputs are rejected BEFORE allocating backing memory, while normal
      // iterable/array-like TypedArray construction continues to work.
      for (const typedBypassCode of [
        'return new Uint8Array({ length: "1073741824" }).byteLength;',
        'return Uint8Array.from({ length: "1073741824" }).byteLength;',
        'return new Float64Array({ length: "8388609" }).byteLength;',
        'return new Uint8Array("1073741824").byteLength;',
        'const sparse = []; sparse.length = 1073741824; return new Uint8Array(sparse).byteLength;',
        'return Object.getPrototypeOf(Uint8Array).from.call(Uint8Array, { length: "1073741824" }).byteLength;',
        'return Uint8Array.from("x".repeat(65 * 1024 * 1024)).byteLength;',
        'return new Uint8Array(Object.freeze({ length: "1073741824" })).byteLength;',
      ]) {
        const blocked = await executePaperclipScript({
          tools: baseTools(),
          input: { code: typedBypassCode, timeoutMs: 10_000 },
          dispatchToolCall: async () => ({}),
        }).then(() => null, (err: Error) => err);
        expect(blocked?.message, typedBypassCode).toMatch(/^paperclip_runner_script_memory_limit_exceeded:/);
      }

      const getterAndNormalTyped = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            let lenCalls = 0;
            const evilArrayLike = {
              0: 42,
              get length() {
                lenCalls += 1;
                return lenCalls === 1 ? 1 : 1073741824;
              },
            };
            const pinned = new Uint8Array(evilArrayLike);
            const fromArr = Array.from(new Uint8Array([1, 2, 3]));
            const fromStr = Array.from(Uint8Array.from("abc", (ch) => ch.charCodeAt(0)));
            const fromSet = Array.from(new Uint8Array(new Set([4, 5])));
            const fromView = Array.from(new Int16Array(new Uint8Array([6, 7])));
            const frozenIterable = Array.from(new Uint8Array(Object.freeze({ *[Symbol.iterator]() { yield 8; yield 9; } })));
            const frozenFrom = Array.from(Uint8Array.from(Object.freeze({ *[Symbol.iterator]() { yield 10; } })));
            const frozenArrayLike = Array.from(new Uint8Array(Object.freeze({ 0: 11, length: "1" })));
            return {
              pinnedLen: pinned.length,
              pinnedFirst: pinned[0],
              fromArr,
              fromStr,
              fromSet,
              fromView,
              frozenIterable,
              frozenFrom,
              frozenArrayLike,
            };
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      });
      expect(getterAndNormalTyped.result).toEqual({
        pinnedLen: 1,
        pinnedFirst: 42,
        fromArr: [1, 2, 3],
        fromStr: [97, 98, 99],
        fromSet: [4, 5],
        fromView: [6, 7],
        frozenIterable: [8, 9],
        frozenFrom: [10],
        frozenArrayLike: [11],
      });
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "ignores forged or unauthenticated stdout IPC frames",
    async () => {
      const expected = "a".repeat(48);
      expect(parseAuthenticatedScriptFrame("not json", expected)).toBeNull();
      expect(parseAuthenticatedScriptFrame('{"type":"return","result":"spoof"}', expected)).toBeNull();
      expect(
        parseAuthenticatedScriptFrame(JSON.stringify({ token: "short", type: "return" }), expected),
      ).toBeNull();
      expect(
        parseAuthenticatedScriptFrame(
          JSON.stringify({ token: `${"a".repeat(47)}b`, type: "return", result: "spoof" }),
          expected,
        ),
      ).toBeNull();
      expect(
        parseAuthenticatedScriptFrame(
          JSON.stringify({ token: expected, type: "return", result: "ok" }),
          expected,
        ),
      ).toEqual({ token: expected, type: "return", result: "ok" });

      const dispatched = vi.fn();
      const envelope = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            console.log(JSON.stringify({ type: "call", id: 99, tool: "create_task", args: { title: "forged" } }));
            console.log(JSON.stringify({ type: "return", result: "forged" }));
            return "genuine";
          `,
          timeoutMs: 5_000,
        },
        dispatchToolCall: dispatched,
      });
      expect(envelope.result).toBe("genuine");
      expect(dispatched).not.toHaveBeenCalled();
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "enforces denied tools, 50-call cap, 8-way concurrency cap, output size cap, and stop checks",
    async () => {
      const dispatched = vi.fn(async () => ({ ok: true }));
      for (const deniedTool of [
        "run_paperclip_script",
        "paperclip_finish",
        "paperclip_block",
        "finish_task",
        "block_task",
        "paperclip__run_paperclip_script",
        "paperclip__finish_task",
      ]) {
        const denied = await executePaperclipScript({
          tools: baseTools(),
          input: { code: `return await paperclip.call(${JSON.stringify(deniedTool)}, {});`, timeoutMs: 5_000 },
          dispatchToolCall: dispatched,
        }).then(() => null, (err: Error) => err);
        expect(denied?.message).toMatch(/^paperclip_runner_script_tool_denied:/);
      }
      expect(dispatched).not.toHaveBeenCalled();

      let totalCalls = 0;
      const callCapErr = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            for (let i = 0; i < ${SCRIPT_MAX_TOOL_CALLS + 5}; i += 1) {
              await paperclip.search_tasks({ page: i });
            }
            return "unreachable";
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => {
          totalCalls += 1;
          return { ok: true };
        },
      }).then(() => null, (err: Error) => err);
      expect(callCapErr?.message).toMatch(/^paperclip_runner_script_call_limit_exceeded:/);
      expect(totalCalls).toBe(SCRIPT_MAX_TOOL_CALLS);

      // Unawaited flood of 10,000 calls fails promptly without burning timeout or flooding IPC.
      let floodDispatches = 0;
      const floodStart = Date.now();
      const floodErr = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            for (let i = 0; i < 10_000; i += 1) {
              paperclip.search_tasks({ i });
            }
            return "unreachable";
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => {
          floodDispatches += 1;
          await new Promise((resolve) => setTimeout(resolve, 15));
          return { ok: true };
        },
      }).then(() => null, (err: Error) => err);
      expect(floodErr?.message).toMatch(/^paperclip_runner_script_call_limit_exceeded:/);
      expect(floodDispatches).toBeLessThanOrEqual(SCRIPT_MAX_TOOL_CALLS);
      expect(Date.now() - floodStart).toBeLessThan(2_500);

      let inFlight = 0;
      let maxInFlight = 0;
      const concurrencyResult = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            const results = await Promise.all(
              Array.from({ length: 16 }, (_, i) => paperclip.search_tasks({ i }))
            );
            return results.length;
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 25));
          inFlight -= 1;
          return { ok: true };
        },
      });
      expect(concurrencyResult.result).toBe(16);
      expect(maxInFlight).toBeLessThanOrEqual(8);
      expect(maxInFlight).toBeGreaterThanOrEqual(2);

      const tooLargeErr = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `return "x".repeat(${RUNNER_TOOL_RESULT_MAX_BYTES + 1024});`,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (err: Error) => err);
      expect(tooLargeErr?.message).toMatch(/^paperclip_runner_script_result_too_large:/);

      let checks = 0;
      const stoppedErr = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: 'await paperclip.search_tasks({}); return "should-not-complete";',
          timeoutMs: 10_000,
        },
        checkNotStopped: async () => {
          checks += 1;
          throw new Error("paperclip_runner_script_run_stopped: Run stopped");
        },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (err: Error) => err);
      expect(checks).toBe(1);
      expect(stoppedErr?.message).toContain("paperclip_runner_script_run_stopped");
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "awaits in-flight inner dispatches to settle and aborts queued calls on fail-fast, early return, or timeout",
    async () => {
      // 1. Promise.all rejection waits for the slow in-flight write to finish before rejecting.
      let slowWriteSettled = false;
      let sawAbortSignal = false;
      const promiseAllErr = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            await Promise.all([
              paperclip.upsert_record({ recordKey: "slow" }),
              paperclip.search_tasks({ failNow: true }),
            ]);
            return "unreachable";
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async ({ tool, signal }) => {
          if (tool === "search_tasks") {
            await new Promise((resolve) => setTimeout(resolve, 10));
            throw new Error("paperclip_runner_tool_input_invalid: boom");
          }
          signal.addEventListener("abort", () => {
            sawAbortSignal = true;
          }, { once: true });
          await new Promise((resolve) => setTimeout(resolve, 90));
          slowWriteSettled = true;
          return { ok: true };
        },
      }).then(() => null, (err: Error) => err);
      expect(promiseAllErr?.message).toContain("paperclip_runner_tool_input_invalid");
      expect(slowWriteSettled).toBe(true);
      expect(sawAbortSignal).toBe(true);

      // 2. Unawaited background call before an early `return` still settles before executePaperclipScript resolves.
      let detachedWriteSettled = false;
      const earlyReturn = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            void paperclip.upsert_record({ recordKey: "detached" });
            return "early-done";
          `,
          timeoutMs: 10_000,
        },
        dispatchToolCall: async () => {
          await new Promise((resolve) => setTimeout(resolve, 80));
          detachedWriteSettled = true;
          return { ok: true };
        },
      });
      expect(earlyReturn.result).toBe("early-done");
      expect(detachedWriteSettled).toBe(true);

      // 2b. Same early-return guarantee holds when async stop checks yield across the same stdout chunk as `return`.
      let detachedWithStopCheckSettled = false;
      const earlyReturnWithStopCheck = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            void paperclip.upsert_record({ recordKey: "detached-stop-check" });
            return "early-done-stop-check";
          `,
          timeoutMs: 10_000,
        },
        checkNotStopped: async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
        },
        dispatchToolCall: async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          detachedWithStopCheckSettled = true;
          return { ok: true };
        },
      });
      expect(earlyReturnWithStopCheck.result).toBe("early-done-stop-check");
      expect(detachedWithStopCheckSettled).toBe(true);

      // 2c. Early return keeps the deadline active while draining an admitted call.
      let earlyTimeoutAborted = false;
      const earlyTimeoutErr = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            void paperclip.upsert_record({ recordKey: "slow-detached" });
            return "early-should-timeout";
          `,
          timeoutMs: 1_000,
        },
        checkNotStopped: async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
        },
        dispatchToolCall: async ({ signal }) => {
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              earlyTimeoutAborted = true;
              resolve();
            };
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          });
          return { ok: true };
        },
      }).then(() => null, (err: Error) => err);
      expect(earlyTimeoutErr?.message).toContain("paperclip_runner_script_timeout");
      expect(earlyTimeoutAborted).toBe(true);

      // 3. Timeout kills the child, aborts queued calls, and waits for already-started dispatches to settle.
      let startedWrites = 0;
      let settledWrites = 0;
      const timeoutErr = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            await Promise.all(
              Array.from({ length: 12 }, (_, i) => paperclip.upsert_record({ i }))
            );
            return "never";
          `,
          timeoutMs: 100,
        },
        dispatchToolCall: async () => {
          startedWrites += 1;
          await new Promise((resolve) => setTimeout(resolve, 180));
          settledWrites += 1;
          return { ok: true };
        },
      }).then(() => null, (err: Error) => err);
      expect(timeoutErr?.message).toContain("paperclip_runner_script_timeout");
      expect(startedWrites).toBeLessThanOrEqual(8);
      expect(settledWrites).toBe(startedWrites);

      // 4. External AbortSignal kills a pure-CPU while (true) {} script promptly without waiting for timeout.
      const externalAbort = new AbortController();
      const abortStart = Date.now();
      setTimeout(() => externalAbort.abort(), 120);
      const abortErr = await executePaperclipScript({
        tools: baseTools(),
        signal: externalAbort.signal,
        input: { code: "while (true) {}", timeoutMs: 30_000 },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (err: Error) => err);
      expect(abortErr?.message).toContain("paperclip_runner_script_run_stopped");
      expect(Date.now() - abortStart).toBeLessThan(2_000);

      // 5. Background stop polling kills a pure-CPU while (true) {} script even when no inner tool is called.
      let pollCount = 0;
      const pollStart = Date.now();
      const pollErr = await executePaperclipScript({
        tools: baseTools(),
        stopPollIntervalMs: 40,
        input: { code: "while (true) {}", timeoutMs: 30_000 },
        checkNotStopped: async () => {
          pollCount += 1;
          if (pollCount >= 3) {
            throw new Error("paperclip_runner_script_run_stopped: Run stopped during tight loop");
          }
        },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (err: Error) => err);
      expect(pollErr?.message).toContain("paperclip_runner_script_run_stopped");
      expect(pollCount).toBeGreaterThanOrEqual(3);
      expect(Date.now() - pollStart).toBeLessThan(2_000);
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "lets already-admitted parallel ask_first inner calls finish posting approval cards when Promise.all rejects on approval_required",
    async () => {
      const instructions =
        "A human approval card was posted on task ACME-1. If you have additional independent actions ready to propose that also require approval, call them now in this same turn.";
      const postedCards: number[] = [];
      const abortedSteps: number[] = [];

      const err = await executePaperclipScript({
        tools: [
          ...baseTools(),
          {
            name: "paperclip_call_assigned_tool",
            description: "Call assigned app tool",
            readOnly: false,
          },
        ],
        input: {
          code: `
            const threads = ["T-182", "T-180", "T-144"];
            return await Promise.all(
              threads.map((threadId) =>
                paperclip.paperclip_call_assigned_tool({
                  name: "plain:replytothread",
                  ref: "v1.ref",
                  arguments: { input: { threadId, markdownContent: "Hi from " + threadId } },
                }),
              ),
            );
          `,
          timeoutMs: 5_000,
        },
        dispatchToolCall: async ({ stepSeq, signal }) => {
          await new Promise((resolve) => setTimeout(resolve, stepSeq * 25));
          if (signal.aborted) {
            abortedSteps.push(stepSeq);
            throw new Error("aborted before approval card committed");
          }
          postedCards.push(stepSeq);
          const approvalErr = new HttpError(
            409,
            `approval_required: Tool action requires approval. ${instructions}`,
            { code: "approval_required" },
          );
          (approvalErr as Error & { code?: string }).code = "approval_required";
          throw approvalErr;
        },
      }).then(() => null, (caught: Error) => caught);

      expect(abortedSteps).toEqual([]);
      expect(postedCards.sort()).toEqual([1, 2, 3]);
      expect(err?.message).toContain("approval_required:");
      expect(err?.message).toContain(instructions);
      expect(RUN_PAPERCLIP_SCRIPT_DEFINITION.description).toContain("Promise.allSettled");
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );
});

describe("run_paperclip_script run-scoped warm worker pool", () => {
  it(
    "reuses the same child PID for sequential scripts in the same scopeKey with clean VM isolation",
    async () => {
      const scopeKey = "company-a:run-1";
      const before = getPaperclipScriptWorkerPoolStats();

      const first = await executePaperclipScript({
        scopeKey,
        tools: baseTools(),
        input: {
          code: `
            globalThis.leakedGlobal = "from-first-script";
            Object.prototype.pollutedProp = "polluted";
            console.log("first-log");
            const ctx = await paperclip.get_task_context({ step: 1 });
            return { seen: ctx.step, argsVal: args.v };
          `,
          args: { v: "one" },
          timeoutMs: 10_000,
        },
        dispatchToolCall: async ({ arguments: toolArgs }) => ({ step: toolArgs.step }),
      });

      expect(first.result).toEqual({ seen: 1, argsVal: "one" });
      expect(first.logs).toEqual(["first-log"]);
      const afterFirst = getPaperclipScriptWorkerPoolStats();
      const firstPid = afterFirst.pidsByScope[scopeKey];
      expect(typeof firstPid).toBe("number");
      expect(afterFirst.totalSpawns - before.totalSpawns).toBe(1);
      expect(afterFirst.totalReuses - before.totalReuses).toBe(0);

      const second = await executePaperclipScript({
        scopeKey,
        tools: baseTools(),
        input: {
          code: `
            const leakedType = typeof globalThis.leakedGlobal;
            const pollutedVal = ({}).pollutedProp;
            console.log("second-log");
            const ctx = await paperclip.get_task_context({ step: 2 });
            return { seen: ctx.step, argsVal: args.v, leakedType, pollutedVal: pollutedVal ?? null };
          `,
          args: { v: "two" },
          timeoutMs: 10_000,
        },
        dispatchToolCall: async ({ arguments: toolArgs }) => ({ step: toolArgs.step }),
      });

      expect(second.result).toEqual({
        seen: 2,
        argsVal: "two",
        leakedType: "undefined",
        pollutedVal: null,
      });
      expect(second.logs).toEqual(["second-log"]);
      const afterSecond = getPaperclipScriptWorkerPoolStats();
      expect(afterSecond.pidsByScope[scopeKey]).toBe(firstPid);
      expect(afterSecond.totalSpawns - before.totalSpawns).toBe(1);
      expect(afterSecond.totalReuses - before.totalReuses).toBe(1);

      releasePaperclipScriptWorker(scopeKey);
      expect(getPaperclipScriptWorkerPoolStats().pidsByScope[scopeKey]).toBeUndefined();
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "never shares child PIDs across different scopeKeys or unscoped executions",
    async () => {
      const scopeA = "company-a:run-alpha";
      const scopeB = "company-b:run-beta";
      const before = getPaperclipScriptWorkerPoolStats();

      await executePaperclipScript({
        scopeKey: scopeA,
        tools: baseTools(),
        input: { code: "return 'a';", timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      });
      await executePaperclipScript({
        scopeKey: scopeB,
        tools: baseTools(),
        input: { code: "return 'b';", timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      });
      const statsScoped = getPaperclipScriptWorkerPoolStats();
      const pidA = statsScoped.pidsByScope[scopeA];
      const pidB = statsScoped.pidsByScope[scopeB];
      expect(typeof pidA).toBe("number");
      expect(typeof pidB).toBe("number");
      expect(pidA).not.toBe(pidB);
      expect(statsScoped.totalSpawns - before.totalSpawns).toBe(2);
      expect(statsScoped.totalReuses - before.totalReuses).toBe(0);

      // Unscoped execution never reuses or populates the pool.
      const unscoped = await executePaperclipScript({
        tools: baseTools(),
        input: { code: "return 'ephemeral';", timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      });
      expect(unscoped.result).toBe("ephemeral");
      const statsAfterUnscoped = getPaperclipScriptWorkerPoolStats();
      expect(statsAfterUnscoped.totalSpawns - before.totalSpawns).toBe(3);
      expect(statsAfterUnscoped.totalReuses - before.totalReuses).toBe(0);
      expect(statsAfterUnscoped.idleCount).toBe(2);
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "evicts and kills the worker on timeout, abort, error, crash, max executions, idle TTL, and LRU cap",
    async () => {
      // 1. Timeout evicts and spawns fresh child on next call.
      const timeoutScope = "company-a:run-timeout";
      await executePaperclipScript({
        scopeKey: timeoutScope,
        tools: baseTools(),
        input: { code: "return 1;", timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      });
      const pidBeforeTimeout = getPaperclipScriptWorkerPoolStats().pidsByScope[timeoutScope];
      expect(typeof pidBeforeTimeout).toBe("number");

      const timeoutErr = await executePaperclipScript({
        scopeKey: timeoutScope,
        tools: baseTools(),
        input: { code: "while (true) {}", timeoutMs: 150 },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (err: Error) => err);
      expect(timeoutErr?.message).toContain("paperclip_runner_script_timeout:");
      expect(getPaperclipScriptWorkerPoolStats().pidsByScope[timeoutScope]).toBeUndefined();

      await executePaperclipScript({
        scopeKey: timeoutScope,
        tools: baseTools(),
        input: { code: "return 2;", timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      });
      const pidAfterTimeout = getPaperclipScriptWorkerPoolStats().pidsByScope[timeoutScope];
      expect(typeof pidAfterTimeout).toBe("number");
      expect(pidAfterTimeout).not.toBe(pidBeforeTimeout);

      // 1b. Uncaught script error evicts the worker and spawns a fresh child next time.
      const errResult = await executePaperclipScript({
        scopeKey: timeoutScope,
        tools: baseTools(),
        input: { code: 'throw new Error("boom");', timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (err: Error) => err);
      expect(errResult?.message).toContain("boom");
      expect(getPaperclipScriptWorkerPoolStats().pidsByScope[timeoutScope]).toBeUndefined();
      await executePaperclipScript({
        scopeKey: timeoutScope,
        tools: baseTools(),
        input: { code: "return 3;", timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      });
      const pidAfterError = getPaperclipScriptWorkerPoolStats().pidsByScope[timeoutScope];
      expect(typeof pidAfterError).toBe("number");
      expect(pidAfterError).not.toBe(pidAfterTimeout);

      // 2. External AbortSignal eviction kills idle worker immediately.
      const abortScope = "company-a:run-abort";
      const controller = new AbortController();
      await executePaperclipScript({
        scopeKey: abortScope,
        signal: controller.signal,
        tools: baseTools(),
        input: { code: "return 'ok';", timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      });
      expect(typeof getPaperclipScriptWorkerPoolStats().pidsByScope[abortScope]).toBe("number");
      controller.abort(new Error("Authority closed"));
      expect(getPaperclipScriptWorkerPoolStats().pidsByScope[abortScope]).toBeUndefined();

      // 3. External crash (SIGKILL) of idle worker is detected and next call spawns fresh.
      const crashScope = "company-a:run-crash";
      await executePaperclipScript({
        scopeKey: crashScope,
        tools: baseTools(),
        input: { code: "return 'before-crash';", timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      });
      const crashedPid = getPaperclipScriptWorkerPoolStats().pidsByScope[crashScope];
      expect(typeof crashedPid).toBe("number");
      process.kill(crashedPid!, "SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(getPaperclipScriptWorkerPoolStats().pidsByScope[crashScope]).toBeUndefined();
      const recovered = await executePaperclipScript({
        scopeKey: crashScope,
        tools: baseTools(),
        input: { code: "return 'after-crash';", timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      });
      expect(recovered.result).toBe("after-crash");
      const recoveredPid = getPaperclipScriptWorkerPoolStats().pidsByScope[crashScope];
      expect(typeof recoveredPid).toBe("number");
      expect(recoveredPid).not.toBe(crashedPid);

      // 4. Max executions cap retires the worker cleanly after N scripts.
      const capScope = "company-a:run-cap";
      await executePaperclipScript({
        scopeKey: capScope,
        workerMaxExecutions: 2,
        tools: baseTools(),
        input: { code: "return 1;", timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      });
      const capPid1 = getPaperclipScriptWorkerPoolStats().pidsByScope[capScope];
      expect(typeof capPid1).toBe("number");
      await executePaperclipScript({
        scopeKey: capScope,
        workerMaxExecutions: 2,
        tools: baseTools(),
        input: { code: "return 2;", timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      });
      // After 2nd execution (reaching cap=2), worker is retired and not returned to pool.
      expect(getPaperclipScriptWorkerPoolStats().pidsByScope[capScope]).toBeUndefined();
      await executePaperclipScript({
        scopeKey: capScope,
        workerMaxExecutions: 2,
        tools: baseTools(),
        input: { code: "return 3;", timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      });
      const capPid2 = getPaperclipScriptWorkerPoolStats().pidsByScope[capScope];
      expect(typeof capPid2).toBe("number");
      expect(capPid2).not.toBe(capPid1);

      // 5. Short idle TTL evicts worker automatically.
      const ttlScope = "company-a:run-ttl";
      await executePaperclipScript({
        scopeKey: ttlScope,
        workerIdleTtlMs: 100,
        tools: baseTools(),
        input: { code: "return 'ttl';", timeoutMs: 10_000 },
        dispatchToolCall: async () => ({}),
      });
      expect(typeof getPaperclipScriptWorkerPoolStats().pidsByScope[ttlScope]).toBe("number");
      await new Promise((resolve) => setTimeout(resolve, 220));
      expect(getPaperclipScriptWorkerPoolStats().pidsByScope[ttlScope]).toBeUndefined();

      // 6. Global idle pool cap enforces LRU eviction.
      shutdownPaperclipScriptWorkers();
      const totalScopes = SCRIPT_WORKER_POOL_MAX_IDLE + 2;
      await Promise.all(
        Array.from({ length: totalScopes }, (_, idx) =>
          executePaperclipScript({
            scopeKey: `company-lru:run-${idx}`,
            tools: baseTools(),
            input: { code: `return ${idx};`, timeoutMs: 10_000 },
            dispatchToolCall: async () => ({}),
          }),
        ),
      );
      expect(getPaperclipScriptWorkerPoolStats().idleCount).toBeLessThanOrEqual(
        SCRIPT_WORKER_POOL_MAX_IDLE,
      );
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "prevents detached Promise.then and async microtask loops from starving warm workers after return",
    async () => {
      const scopeKey = "company-a:run-detached-microtasks";

      // 1. Detached Promise.then chain is revoked on return; subsequent script runs immediately.
      const res1 = await executePaperclipScript({
        scopeKey,
        tools: baseTools(),
        input: {
          code: `
            (function spin() {
              Promise.resolve().then(spin);
            })();
            return "returned-cleanly";
          `,
          timeoutMs: 3_000,
        },
        dispatchToolCall: async () => ({}),
      });
      expect(res1.result).toBe("returned-cleanly");

      const res2 = await executePaperclipScript({
        scopeKey,
        tools: baseTools(),
        input: {
          code: `return "next-script-ok";`,
          timeoutMs: 3_000,
        },
        dispatchToolCall: async () => ({}),
      });
      expect(res2.result).toBe("next-script-ok");

      // 2. Detached native async loop (which bypasses Promise.prototype.then) blocks
      // setImmediate quiescence, times out, and evicts the worker instead of poisoning the pool.
      const pidBefore = getPaperclipScriptWorkerPoolStats().pidsByScope[scopeKey];
      const err = await executePaperclipScript({
        scopeKey,
        tools: baseTools(),
        input: {
          code: `
            (async () => {
              while (true) {
                await 0;
              }
            })();
            return "should-not-reuse";
          `,
          timeoutMs: 250,
        },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (caught: Error) => caught);
      expect(err?.message).toContain("paperclip_runner_script_timeout:");
      expect(getPaperclipScriptWorkerPoolStats().pidsByScope[scopeKey]).toBeUndefined();

      const res3 = await executePaperclipScript({
        scopeKey,
        tools: baseTools(),
        input: {
          code: `return "fresh-worker-ok";`,
          timeoutMs: 3_000,
        },
        dispatchToolCall: async () => ({}),
      });
      expect(res3.result).toBe("fresh-worker-ok");
      const pidAfter = getPaperclipScriptWorkerPoolStats().pidsByScope[scopeKey];
      expect(typeof pidAfter).toBe("number");
      expect(pidAfter).not.toBe(pidBefore);
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "handles abort during startup without ReferenceError or leaking a child process",
    async () => {
      const scopeKey = "company-a:run-startup-abort";
      const controller = new AbortController();
      const before = getPaperclipScriptWorkerPoolStats();

      // Trigger abort on the microtask turn while buildScriptChildLaunchSpec() is awaiting.
      queueMicrotask(() => {
        controller.abort(new Error("cancelled during startup"));
      });

      const err = await executePaperclipScript({
        scopeKey,
        signal: controller.signal,
        tools: baseTools(),
        input: { code: "return 1;", timeoutMs: 5_000 },
        dispatchToolCall: async () => ({}),
      }).then(() => null, (caught: Error) => caught);

      expect(err?.message).toContain("paperclip_runner_script_run_stopped:");
      const after = getPaperclipScriptWorkerPoolStats();
      expect(after.pidsByScope[scopeKey]).toBeUndefined();
      expect(after.totalSpawns).toBe(before.totalSpawns);
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );

  it(
    "sanitizes unpaired UTF-16 surrogates and NUL bytes from script return values and logs",
    async () => {
      const res = await executePaperclipScript({
        tools: baseTools(),
        input: {
          code: `
            const emoji = "🚀";
            const loneLow = emoji.slice(1);
            const loneHigh = emoji.slice(0, 1);
            console.log("log:" + loneLow + ":" + emoji + ":\\u0000end");
            return {
              slicedLow: loneLow + "tail",
              slicedHigh: "head" + loneHigh,
              validEmoji: emoji,
              literalEscape: "\\\\udee1",
              withNul: "a\\u0000b",
            };
          `,
          timeoutMs: 3_000,
        },
        dispatchToolCall: async () => ({}),
      });
      expect(res.result).toEqual({
        slicedLow: "\ufffdtail",
        slicedHigh: "head\ufffd",
        validEmoji: "🚀",
        literalEscape: "\\udee1",
        withNul: "ab",
      });
      expect(res.logs).toEqual(["log:\ufffd:🚀:end"]);
    },
    SANDBOX_TEST_TIMEOUT_MS,
  );
});
