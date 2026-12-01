import { execFileSync, execSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareIsolatedCodexHome, prepareIsolatedCodexRecoveryHome } from "../runtime-context-materializer.js";
import { ProcessCodexAppServerTransport } from "./app-server-transport.js";
import { createIsolatedCodexAppServerArgs } from "./codex-security-config.js";
import { CODEX_RTK_ENV, codexRtkSessionArgs, findRtkOnPath } from "./rtk-config.js";

let root: string;
let home: string;
let bin: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-rtk-test-")));
  home = join(root, "codex-home");
  bin = join(root, "bin");
  await mkdir(bin);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function config() {
  return parse(await readFile(join(home, "config.toml"), "utf8"));
}

it("only enables RTK for an opted-in runner and removes the hook when disabled", async () => {
  const prepare = (enabled?: string) => prepareIsolatedCodexRecoveryHome({
    codexHome: home, rtkEnvironment: { PATH: bin, PAPERCLIP_CODEX_RTK: enabled },
  });
  await writeFile(join(bin, process.platform === "win32" ? "rtk.exe" : "rtk"), "", { mode: 0o700 });
  await prepare();
  expect((await config()).hooks).toBeUndefined();

  await prepare("1");
  expect(await config()).toMatchObject({
    features: { hooks: true, shell_snapshot: false },
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: expect.stringContaining("hook codex") }] }],
      state: {
        [join(home, "config.toml") + ":pre_tool_use:0:0"]: { trusted_hash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) },
      },
    },
    shell_environment_policy: { set: CODEX_RTK_ENV },
  });
  await prepare("0");
  expect((await config()).hooks).toBeUndefined();
});

it("writes an ordinary isolated home and warns once when RTK is missing", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  await prepareIsolatedCodexHome({
    context: null, codexHome: home, rtkEnvironment: { PATH: bin, PAPERCLIP_CODEX_RTK: "1" },
  });
  expect((await config()).hooks).toBeUndefined();
  expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("missing from the Codex runner PATH"));
});

it.runIf(process.env.PAPERCLIP_TEST_RTK_LIVE === "1").each(["managed home", "launch override"])(
  "loads a narrowly trusted hook from the %s in real Codex and rewrites git status with RTK", async (mode) => {
  const cwd = join(root, "work");
  await mkdir(cwd);
  execFileSync("git", ["init", "-q", cwd]);
  const environment = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, PAPERCLIP_CODEX_RTK: "1" };
  const rtk = await findRtkOnPath(environment.PATH);
  expect(rtk).toBeDefined();
  await prepareIsolatedCodexHome({
    context: null, codexHome: home, rtkEnvironment: mode === "managed home" ? environment : undefined,
  });
  const args = createIsolatedCodexAppServerArgs(environment);
  if (mode === "launch override") args.splice(args.length - 1, 0, ...codexRtkSessionArgs(rtk!));
  const server = new ProcessCodexAppServerTransport({ workingDirectory: cwd, environment, args });
  try {
    await server.request("initialize", { clientInfo: { name: "paperclip-rtk-test", version: "1" }, capabilities: { experimentalApi: true } });
    server.notify("initialized");
    const list = await server.request("hooks/list", { cwds: [cwd] }) as { data?: { hooks: { command: string; trustStatus: string }[] }[] };
    const hooks = list.data?.[0]?.hooks;
    expect(hooks).toMatchObject([{ trustStatus: "trusted", command: expect.stringContaining("hook codex") }]);

    const output = execSync(hooks![0]!.command, {
      cwd, env: environment, encoding: "utf8",
      input: JSON.stringify({
        cwd, tool_name: "Bash", hook_event_name: "PreToolUse", permission_mode: "dontAsk",
        tool_input: { command: "git status" },
      }),
      timeout: 5_000,
    });
    const rewritten = JSON.parse(output).hookSpecificOutput.updatedInput.command;
    expect(rewritten).toBe("rtk git status");

    const { config: active } = await server.request("config/read", { cwd }) as { config: { shell_environment_policy: { set: Record<string, string>; include_only: string[] } } };
    expect(active.shell_environment_policy.set).toMatchObject(CODEX_RTK_ENV);
    expect(active.shell_environment_policy.include_only).toEqual(expect.arrayContaining(Object.keys(CODEX_RTK_ENV)));
    expect(execSync(rewritten, { cwd, env: { ...environment, ...active.shell_environment_policy.set }, encoding: "utf8", timeout: 5_000 })).toContain("nothing to commit");
  } finally {
    await server.close();
  }
}, 15_000);
