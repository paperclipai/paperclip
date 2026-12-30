import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { createRunnerdCodexTransport, defaultCapabilityRunnerdBinary } from "./runnerd-codex-transport.js";

const runner = defaultCapabilityRunnerdBinary();
const compilerAvailable = process.platform !== "win32" && spawnSync("cc", ["--version"]).status === 0;
const digest = (path: string) => `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;

it.skipIf(!compilerAvailable || !existsSync(runner))(
  "survives OpenCode auto-compaction and emits context.compacted through real runnerd",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-opencode-compaction-"));
    try {
      const workspace = join(root, "workspace");
      const executable = join(root, "fake-opencode");
      await mkdir(workspace);
      const providerNode = process.platform === "linux" ? join(root, "node") : process.execPath;
      if (process.platform === "linux") {
        await cp(process.execPath, providerNode, { dereference: true });
        await chmod(providerNode, 0o500);
      }
      const fixture = resolve("test/fixtures/fake-opencode-server.mjs");
      execFileSync("cc", ["-x", "c", "-o", executable, "-"], {
        input: `#include <unistd.h>\n#include <stdlib.h>\nint main(int argc, char **argv) { char **args = calloc(argc + 2, sizeof(char *)); args[0] = ${JSON.stringify(providerNode)}; args[1] = ${JSON.stringify(fixture)}; for (int i = 1; i < argc; i++) args[i + 1] = argv[i]; execv(args[0], args); return 127; }`,
      });
      await chmod(executable, 0o755);
      const proxy = join(root, "opencode-app-server-proxy.cjs");
      const proxyBytes = execFileSync(process.execPath, ["--input-type=module", "-e", `
        import { bundleVerifiedProviderEntrypoints } from "./scripts/build-verified-provider-entrypoints.mjs";
        const entries = await bundleVerifiedProviderEntrypoints({ write: false });
        process.stdout.write(entries.find(({ entrypoint }) => entrypoint.name === "opencode-app-server-proxy").verifiedResult.outputFiles[0].contents);
      `], { maxBuffer: 16 * 1024 * 1024 });
      await writeFile(proxy, proxyBytes, { mode: 0o755 });
      const { transport } = createRunnerdCodexTransport({
        provider: "opencode",
        runnerBinary: runner,
        stateDirectory: join(root, "state"),
        sourceCodexHome: "",
        providerNodeCommand: providerNode,
        providerNodeCommandSha256: digest(providerNode),
        opencodeCommand: executable,
        opencodeCommandSha256: digest(executable),
        opencodeProxyPath: proxy,
        opencodeProxySha256: digest(proxy),
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "synthetic-fixture-key" },
      });
      const compactionEvents: Array<Record<string, unknown>> = [];
      const deltas: string[] = [];
      try {
        await transport.request("thread/start", {
          cwd: workspace,
          model: "openrouter/deepseek/deepseek-v4.1-flash-1017",
        });
        const completed = (async () => {
          for await (const event of transport.notifications()) {
            if (event.method === "paperclip/canonicalProviderEvent" && event.params.eventType === "context.compacted") {
              compactionEvents.push(event.params);
            }
            if (event.method === "item/agentMessage/delta") {
              deltas.push(String(event.params.delta ?? ""));
            }
            if (event.method === "turn/completed") return;
          }
        })();
        await transport.request("turn/start", {
          input: [{ type: "text", text: "compaction-mid-turn" }],
        });
        await completed;
        expect(compactionEvents).toHaveLength(1);
        expect(compactionEvents[0]?.payload).toMatchObject({
          schema: "paperclip.context.compacted.v1",
          compactionId: "msg_compact_user_1",
          reason: "provider",
          preTokens: null,
          postTokens: null,
          sameSession: true,
        });
        expect(deltas.join("")).not.toContain("Internal summary");
        expect(deltas.join("")).toContain("Finished after compaction.");

        // Confirm the same warm runnerd process stays alive for a follow-up turn.
        const runnerPid = transport.processInfo!().pid;
        await transport.attachRun!({ runId: "next-compaction-run", turnId: "next-turn", itemId: "next-item" });
        const secondTurnDone = (async () => {
          for await (const event of transport.notifications()) {
            if (event.method === "turn/completed") return;
          }
        })();
        await transport.request("turn/start", {
          input: [{ type: "text", text: "compaction-mid-turn" }],
        });
        await secondTurnDone;
        expect(transport.processInfo!().pid).toBe(runnerPid);
      } finally {
        await transport.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
