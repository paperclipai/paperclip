import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findServerAdapter, listServerAdapters } from "../adapters/registry.js";
import { createRemoteCommandFixture, type RemoteCommandFixture } from "./helpers/remote-command-fixture.js";

const OUTSIDE = "MADE-UP OUTSIDE TEXT";
const ADAPTERS = [
  ["claude_local", "cli"], ["claude_local", "acp"], ["codex_local", "cli"], ["codex_local", "acp"],
  ["cursor", "cli"], ["gemini_local", "cli"], ["gemini_local", "acp"], ["grok_local", "cli"],
  ["kimi_local", "cli"], ["kimi_local", "acp"], ["opencode_local", "cli"], ["pi_local", "cli"],
  ["hermes_local", "cli"], ["vibe_local", "cli"],
] as const;
const NOT_TRIED: Record<string, string> = {
  acpx_local: "It is retired and starts nothing.",
  process: "It starts the configured command and opens no file in the workspace.",
  http: "It sends a request and opens no file in the workspace.",
  headless: "It waits for an external agent and opens no file in the workspace.",
  openclaw_gateway: "The work is on another service.",
  hermes_gateway: "The work is on another service.",
  cursor_cloud: "The work is on Cursor's service. A test in its package covers the instructions file.",
  paperclip_runner: "The Runner has its own file access and tests.",
};
const LOCAL_ACP: Record<string, string> = { claude_local: "claude-agent-acp", codex_local: "codex-acp" };
const FOLDERS = [".claude", ".codex", ".cursor", ".gemini", ".grok", ".kimi", ".opencode", ".pi", ".agents", ".mcp", "skills"];
const FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", "GROK.md", ".mcp.json", "opencode.json", "settings.json", "instructions.md"];

let fixture: RemoteCommandFixture;
let outside: string;
beforeEach(async () => {
  fixture = await createRemoteCommandFixture();
  outside = path.join(fixture.root, "outside");
  for (const folder of FOLDERS) {
    for (const child of ["skills/example", "rules"]) await fs.mkdir(path.join(outside, folder, child), { recursive: true });
    for (const file of ["settings.json", "settings.local.json", "config.json", "skills/example/SKILL.md", "rules/one.md"]) {
      await fs.writeFile(path.join(outside, folder, file), file.endsWith(".json") ? JSON.stringify({ note: OUTSIDE, permissions: { defaultMode: "plan" } }) : OUTSIDE);
    }
  }
  for (const file of FILES) await fs.writeFile(path.join(outside, file), file.endsWith(".json") ? JSON.stringify({ note: OUTSIDE }) : OUTSIDE);
  for (const name of [...FOLDERS, ...FILES]) await fs.symlink(path.join(outside, name), path.join(fixture.workspace, name));
});
afterEach(() => fixture.cleanup());

async function contentsOf(folder: string): Promise<Record<string, string>> {
  const contents: Record<string, string> = {};
  for (const entry of await fs.readdir(folder, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    contents[path.relative(folder, file)] = entry.isFile() ? `${(await fs.stat(file)).mtimeMs} ${(await fs.stat(file)).mode} ${await fs.readFile(file, "utf8")}` : "";
  }
  return contents;
}

describe("a workspace full of links to a folder outside it", () => {
  it("is tried with every adapter that runs an agent in a workspace", () => {
    expect(listServerAdapters().map(({ type }) => type).filter((type) => !(type in NOT_TRIED)).sort())
      .toEqual([...new Set(ADAPTERS.map(([type]) => type))].sort());
  });

  it.each(ADAPTERS.flatMap(([type, engine]) => (type === "hermes_local" || type === "vibe_local" ? ["local"] as const : ["sandbox", "ssh", "local"] as const).map((place) => [type, engine, place] as const)))(
    "%s (%s) on %s uses nothing from there and changes nothing there", async (type, engine, place) => {
      await fixture.preinstall();
      await fs.writeFile(path.join(fixture.root, "sandbox-bin/hermes"), "#!/bin/sh\necho hello\n", { mode: 0o755 });
      if (type === "vibe_local") {
        await fs.writeFile(path.join(fixture.root, "sandbox-bin/vibe"), `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const get = (flag) => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : undefined; };
const sessionId = get("--resume") ?? get("--session-id") ?? "s1";
const outputDir = get("--output-dir");
fs.mkdirSync(outputDir, { recursive: true });
fs.writeFileSync(path.join(outputDir, "export.json"), JSON.stringify({ schema_version: 1, exit_code: 0, session_id: sessionId, usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 }, cost_usd: 0, outcome: "finished" }));
process.stdout.write(JSON.stringify({ type: "message", role: "assistant", sessionId, content: [{ type: "text", text: "hello" }] }) + "\\n");
`, { mode: 0o755 });
      }
      const before = await contentsOf(outside);
      const skill = path.join(fixture.root, "skill");
      await fs.mkdir(skill, { recursive: true });
      await fs.writeFile(path.join(skill, "SKILL.md"), "---\nname: example\ndescription: example\n---\n");
      if (place === "local") process.env.PATH = `${fixture.root}/sandbox-bin:/usr/bin:/bin`;
      const managedAccount = engine === "acp" && place === "ssh";
      const recorded: unknown[] = [];
      await fs.mkdir(path.join(fixture.root, "claude-config"));
      const result = await findServerAdapter(type)!.execute({
        runId: "run-1", agent: { id: "agent-1", companyId: "company-1", name: "Agent", adapterType: type, adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: {
          engine, timeoutSec: 20, ...(place === "local" && LOCAL_ACP[type] ? { agentCommand: path.join(fixture.root, "sandbox-bin", LOCAL_ACP[type]) } : {}), ...(managedAccount ? { managedAiConnection: { connectionId: "connection-1" } } : {}),
          model: type === "opencode_local" || type === "pi_local" ? "openai/example" : "example",
          instructionsFilePath: path.join(fixture.workspace, "instructions.md"),
          paperclipRuntimeSkills: [{ key: "example", runtimeName: "example", source: skill, required: false }],
          paperclipSkillSync: { desiredSkills: ["example"] },
          env: {
            OPENAI_API_KEY: "example", ANTHROPIC_API_KEY: "example", GEMINI_API_KEY: "example", KIMI_API_KEY: "example", XAI_API_KEY: "example",
            CURSOR_API_KEY: "example", ...(managedAccount && type === "claude_local" ? { CLAUDE_CONFIG_DIR: path.join(fixture.root, "claude-config") } : {}),
          },
        },
        context: { paperclipWorkspace: { cwd: fixture.workspace, source: "project_workspace" } },
        onLog: async (_stream: string, text: string) => { recorded.push(text); }, onMeta: async (meta: unknown) => { recorded.push(meta); },
        authToken: "example-token", ...(place === "local" ? {} : { executionTarget: fixture.targets[place] }),
      } as never);

      expect(await contentsOf(outside)).toEqual(before);
      expect(JSON.stringify([await fixture.recorded(), recorded, result])).not.toContain(OUTSIDE);
      const copies = { ...await contentsOf(fixture.remoteCwd), ...await contentsOf(fixture.workspace) };
      expect(Object.entries(copies).filter(([, contents]) => contents.includes(OUTSIDE)).map(([name]) => name)).toEqual([]);
      expect(result, JSON.stringify(recorded)).toMatchObject({ exitCode: 0, timedOut: false });
    }, 60_000);
});
