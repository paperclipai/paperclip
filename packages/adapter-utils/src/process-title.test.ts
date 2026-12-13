import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { namedLocalProviderExecutable, nameLocalProviderCommand, nameLocalProviderShellCommand, providerProcessTitle } from "./process-title.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function commOf(named: { command: string; args: string[] }, env: Record<string, string>): Promise<string> {
  const child = spawn(named.command, named.args, { env, stdio: "ignore" });
  try {
    let comm = "";
    await vi.waitFor(
      () => {
        comm = fs.readFileSync(`/proc/${child.pid}/comm`, "utf8").trim();
        expect(comm).toMatch(/^ppc-/);
      },
      { timeout: 5_000 },
    );
    return comm;
  } finally {
    child.kill();
  }
}

describe.skipIf(process.platform !== "linux")("nameLocalProviderCommand", () => {
  it("runs a native CLI under ppc-<cli>", async () => {
    const env = { PATH: process.env.PATH ?? "" };
    const named = nameLocalProviderCommand("sleep", ["10"], env);

    expect(await commOf(named, env)).toBe("ppc-sleep");
  });

  it("titles a Node CLI through its interpreter, not NODE_OPTIONS", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-process-title-"));
    roots.push(root);
    const script = path.join(root, "gemini");
    fs.writeFileSync(script, "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n", { mode: 0o755 });
    const env = { PATH: `${root}${path.delimiter}${path.dirname(process.execPath)}` };

    const named = nameLocalProviderCommand("gemini", ["--flag"], env);

    expect(named.args.at(-1)).toBe("--flag");
    expect(env).not.toHaveProperty("NODE_OPTIONS");
    expect(await commOf(named, env)).toBe("ppc-gemini");
  });

  it("keeps a command it cannot resolve", () => {
    expect(nameLocalProviderCommand("no-such-cli", ["a"], { PATH: "/nonexistent" })).toEqual({
      command: "no-such-cli",
      args: ["a"],
    });
  });

  it("keeps shell wrappers and relative paths unchanged", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-process-title-"));
    roots.push(root);
    const wrapper = path.join(root, "codex");
    fs.writeFileSync(wrapper, "#!/bin/sh\nexec \"$(dirname \"$0\")/real-codex\" \"$@\"\n", { mode: 0o755 });
    const env = { PATH: `${root}${path.delimiter}${process.env.PATH ?? ""}` };

    expect(nameLocalProviderCommand("codex", ["exec"], env)).toEqual({ command: "codex", args: ["exec"] });
    expect(namedLocalProviderExecutable(wrapper, env)).toBe(wrapper);
    expect(nameLocalProviderCommand("./bin/sleep", ["1"], env)).toEqual({ command: "./bin/sleep", args: ["1"] });
  });

  it("keeps the command when the link directory is not private to this user", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-process-title-tmp-"));
    roots.push(root);
    const shared = path.join(root, `paperclip-process-names-${process.getuid?.() ?? "user"}`);
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o777);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = root;
    try {
      const env = { PATH: process.env.PATH ?? "" };
      expect(nameLocalProviderCommand("sleep", ["1"], env)).toEqual({ command: "sleep", args: ["1"] });
      expect(namedLocalProviderExecutable("sleep", env)).toBe("sleep");
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  });
});

describe("providerProcessTitle", () => {
  it("fits ACP bridge names in the 15-character process name", () => {
    expect(providerProcessTitle("/x/node_modules/.bin/claude-agent-acp")).toBe("ppc-claude-acp");
    expect(providerProcessTitle("codex-acp")).toBe("ppc-codex-acp");
    expect(providerProcessTitle("/usr/local/bin/claude")).toBe("ppc-claude");
    expect(providerProcessTitle("gemini.cmd")).toBe("ppc-gemini");
  });
});

describe.skipIf(process.platform !== "linux")("ACP agent commands", () => {
  it("renames a plain local ACP command and keeps its arguments", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-process-title-"));
    roots.push(root);
    fs.writeFileSync(path.join(root, "gemini"), "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n", { mode: 0o755 });
    const env = { PATH: `${root}${path.delimiter}${path.dirname(process.execPath)}` };

    const line = nameLocalProviderShellCommand("gemini --acp", env);
    const parts = JSON.parse(`[${line.split(" ").join(",")}]`) as string[];

    expect(parts.at(-1)).toBe("--acp");
    expect(await commOf({ command: parts[0]!, args: parts.slice(1) }, env)).toBe("ppc-gemini");
  });

  it("leaves shell syntax and unresolvable commands alone", () => {
    const env = { PATH: process.env.PATH ?? "" };
    expect(nameLocalProviderShellCommand("'/opt/my agent' --acp", env)).toBe("'/opt/my agent' --acp");
    expect(nameLocalProviderShellCommand("sleep 10 && rm -rf x", env)).toBe("sleep 10 && rm -rf x");
    expect(nameLocalProviderShellCommand("no-such-cli --acp", { PATH: "/nonexistent" })).toBe("no-such-cli --acp");
  });

  it("links a native executable path under ppc-<cli> and keeps Node scripts", async () => {
    const env = { PATH: process.env.PATH ?? "" };
    const linked = namedLocalProviderExecutable("sleep", env);

    expect(path.basename(linked)).toBe("ppc-sleep");
    expect(await commOf({ command: linked, args: ["10"] }, env)).toBe("ppc-sleep");

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-process-title-"));
    roots.push(root);
    const script = path.join(root, "claude");
    fs.writeFileSync(script, "#!/usr/bin/env node\n", { mode: 0o755 });
    expect(namedLocalProviderExecutable(script, env)).toBe(script);
  });
});
