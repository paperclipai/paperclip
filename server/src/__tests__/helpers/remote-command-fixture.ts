import { markServerEnvironment } from "@paperclipai/adapter-utils/remote-command-environment";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const SERVER_VALUE = "made-up-server-value";
export const RUN_VALUE = "made-up-run-value";
const CLI_NAMES = [
  "claude", "claude-agent-acp", "codex", "codex-acp", "agent", "cursor-agent",
  "gemini", "grok", "kimi", "opencode", "pi",
];

const STUB_AGENT = `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const line = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const acp = name.endsWith("-acp") || args.includes("acp") || args.includes("--acp") || args.includes("--experimental-acp");
const version = args.includes("--version") || args.includes("-v");
const files = [["XDG_CONFIG_HOME", "opencode/opencode.json"], ["PI_CODING_AGENT_DIR", "models.json"], ["CODEX_HOME", "config.toml"], ["CODEX_HOME", "auth.json"]]
  .map(([key, file]) => path.join(process.env[key] ?? "/nonexistent", file)).filter((file) => fs.existsSync(file)).map((file) => fs.readFileSync(file, "utf8"));
fs.appendFileSync(STUB_RECORD, JSON.stringify({ source: version ? "version" : acp ? "acp" : "cli", name, args, env: process.env, files }) + "\\n");
if (version) {
  console.log(name === "codex" ? "codex-cli 0.177.4" : "99.0.0");
} else if (args[0] === "models") {
  console.log("openai/example");
} else if (acp) {
  readline.createInterface({ input: process.stdin }).on("line", (text) => {
    const message = JSON.parse(text);
    if (message.id === undefined || !message.method) return;
    const reply = (result) => line({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: "api-key", name: "Key" }] });
    if (message.method === "session/new") return reply({ sessionId: "session-1" });
    if (message.method === "session/prompt") {
      line({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } } });
      return reply({ stopReason: "end_turn" });
    }
    return reply({});
  });
} else {
  process.stdin.resume();
  process.stdin.on("end", () => {
    const outputs = {
      claude: [{ type: "system", subtype: "init", session_id: "s1", model: "example" },
        { type: "assistant", session_id: "s1", message: { content: [{ type: "text", text: "hello" }] } },
        { type: "result", subtype: "success", is_error: false, session_id: "s1", result: "hello", usage: { input_tokens: 1, output_tokens: 1 } }],
      codex: [{ type: "thread.started", thread_id: "s1" },
        { type: "item.completed", item: { id: "i1", type: "agent_message", text: "hello" } },
        { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }],
      agent: [{ type: "system", subtype: "init", session_id: "s1", model: "auto" },
        { type: "assistant", message: { content: [{ type: "output_text", text: "hello" }] } },
        { type: "result", subtype: "success", session_id: "s1", result: "hello" }],
      gemini: [{ type: "init", session_id: "s1" }, { type: "message", role: "assistant", content: "hello" }, { type: "result", status: "success" }],
      grok: [{ type: "text", data: "hello" }, { type: "end", stopReason: "EndTurn", sessionId: "s1" }],
      kimi: [{ role: "assistant", content: "hello" }, { role: "meta", type: "session.resume_hint", session_id: "s1" }],
      opencode: [{ type: "text", sessionID: "s1", part: { type: "text", text: "hello" } },
        { type: "step_finish", sessionID: "s1", part: { reason: "stop", tokens: { input: 1, output: 1 }, cost: 0 } }],
      pi: [{ type: "agent_start" },
        { type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "hello" }] }, toolResults: [] },
        { type: "agent_end", messages: [] }],
    };
    for (const value of outputs[name === "cursor-agent" ? "agent" : name] ?? []) line(value);
  });
}
`;

export type RecordedCall = { source: string; text: string; raw?: string };
export type RemoteCommandFixture = Awaited<ReturnType<typeof createRemoteCommandFixture>>;

export async function createRemoteCommandFixture() {
  const savedEnv = { ...process.env };
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "remote-command-env-")));
  const dir = async (name: string) => {
    const created = path.join(root, name);
    await fs.mkdir(created, { recursive: true });
    return created;
  };
  const serverBin = await dir("server-bin");
  const serverHome = await dir("server-home");
  const sandboxBin = await dir("sandbox-bin");
  const sandboxHome = await dir("sandbox-home");
  const store = await dir("store");
  const workspace = await dir("workspace");
  const remoteCwd = await dir("remote");
  const recordPath = path.join(root, "record.jsonl");
  const sshPath = path.join(root, "ssh.log");
  await fs.writeFile(recordPath, "");
  await fs.writeFile(sshPath, "");
  await fs.writeFile(path.join(store, "package.json"), "{\"type\":\"module\"}");
  await fs.writeFile(path.join(sandboxBin, "package.json"), "{\"type\":\"module\"}");
  const stub = `#!${process.execPath}\n${STUB_AGENT.replace("STUB_RECORD", JSON.stringify(recordPath))}`;
  for (const name of CLI_NAMES) await fs.writeFile(path.join(store, name), stub, { mode: 0o755 });
  const script = (file: string, body: string) => fs.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const install = `cp ${store}/* ${sandboxBin}/`;
  const recordInstall = `${process.execPath} -e 'require("fs").appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify({source:"install",env:process.env})+"\\n")'`;
  await script(path.join(sandboxBin, "npm"), `${recordInstall}\n${install}`);
  await script(path.join(sandboxBin, "curl"), [
    recordInstall,
    `mkdir -p ${sandboxHome}/.opencode/bin ${sandboxHome}/.local/bin`,
    `cp ${store}/* ${sandboxHome}/.opencode/bin/`,
    `cp ${store}/* ${sandboxHome}/.local/bin/`,
    `echo '${install}'`,
  ].join("\n"));
  await fs.symlink(process.execPath, path.join(sandboxBin, "node"));
  await fs.symlink(process.execPath, path.join(serverBin, "node"));
  const cleanEnv = { PATH: `${sandboxBin}:/usr/bin:/bin`, HOME: sandboxHome };
  await script(path.join(serverBin, "ssh"), [
    `for last in "$@"; do :; done`,
    `tee -a ${sshPath} | env -i PATH='${cleanEnv.PATH}' HOME='${cleanEnv.HOME}' sh -c "$last"`,
  ].join("\n"));
  for (const name of ["npm", "npx", "curl", ...CLI_NAMES]) await script(path.join(serverBin, name), "exit 97");
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, {
    PATH: `${serverBin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: serverHome, PAPERCLIP_HOME: path.join(serverHome, "paperclip"),
    TMPDIR: await dir("server-tmp"), GIT_CONFIG_NOSYSTEM: "1", NODE_ENV: "test", EXAMPLE_SERVER_ONLY: SERVER_VALUE,
  });
  markServerEnvironment();
  const calls: RecordedCall[] = [];
  const runner = {
    execute: (input: {
      command: string; args?: string[]; cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number;
      onLog?: (stream: "stdout" | "stderr", text: string) => Promise<void>;
    }) => new Promise<unknown>((resolve) => {
      calls.push({ source: "sandbox call", text: JSON.stringify([input.env ?? {}, input.command, input.args ?? [], input.stdin ?? ""]) });
      const startedAt = new Date().toISOString();
      const child = spawn(input.command, input.args ?? [], {
        cwd: input.cwd ?? remoteCwd, env: { ...cleanEnv, ...input.env }, stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, Math.min(input.timeoutMs ?? 20_000, 20_000));
      child.stdout.on("data", (data) => { stdout += data; void input.onLog?.("stdout", String(data)); });
      child.stderr.on("data", (data) => { stderr += data; void input.onLog?.("stderr", String(data)); });
      child.stdin.on("error", () => {});
      child.on("error", (error) => { clearTimeout(timer); resolve({ exitCode: 127, signal: null, timedOut: false, stdout, stderr: String(error), pid: null, startedAt }); });
      child.on("close", (exitCode, signal) => { clearTimeout(timer); resolve({ exitCode, signal, timedOut, stdout, stderr, pid: null, startedAt }); });
      child.stdin.end(input.stdin ?? "");
    }),
  };
  return {
    root, workspace, remoteCwd, calls,
    targets: {
      sandbox: { kind: "remote", transport: "sandbox", providerKey: "example", remoteCwd, runner, timeoutMs: 20_000 },
      ssh: { kind: "remote", transport: "ssh", remoteCwd, spec: {
        host: "example.test", port: 22, username: "example", remoteCwd, remoteWorkspacePath: remoteCwd,
        privateKey: null, knownHosts: null, strictHostKeyChecking: false, useHostAuth: false,
      } },
    },
    cleanup: async () => {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, savedEnv);
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    },
    preinstall: async () => {
      for (const name of [...CLI_NAMES]) await fs.copyFile(path.join(store, name), path.join(sandboxBin, name));
    },
    recorded: async (): Promise<RecordedCall[]> => {
      const decode = (text: string) => text.replace(/[A-Za-z0-9+/=]{80,}/g, (part) => `${part} ${Buffer.from(part, "base64").toString("utf8")}`);
      const stubs = (await fs.readFile(recordPath, "utf8")).split("\n").filter(Boolean)
        .map((text) => ({ source: String((JSON.parse(text) as { source: string }).source), text }));
      const ssh = (await fs.readFile(sshPath, "utf8")).split("\n").filter(Boolean).map((text) => ({ source: "ssh call", text }));
      return [...calls, ...stubs, ...ssh].map((call) => ({ ...call, raw: call.text, text: decode(call.text) }));
    },
  };
}

export function carrying(calls: RecordedCall[], value: string) {
  return calls.filter((call) => call.text.includes(value)).map((call) => `${call.source}: ${call.text.slice(0, 160)}`);
}
