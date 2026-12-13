import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { promisify } from "node:util";
import {
  NODE_CHILD_TITLE_PRELOAD_SOURCE,
  spawnSiteName,
} from "../node-child-title.js";

describe("node child title", () => {
  it("names a child after the source file that spawned it, skipping generic helpers", () => {
    const stack = [
      "Error",
      "    at withProcessName (/srv/cli/dist/node-child-title.js:10:5)",
      "    at node:child_process:100:1",
      "    at runChildProcess (/srv/node_modules/@paperclipai/adapter-utils/dist/server-utils.js:20:3)",
      "    at probe (file:///srv/node_modules/@paperclipai/server/dist/services/agent-directory-probe.js:30:7)",
    ].join("\n");
    expect(spawnSiteName(stack)).toBe("agent-directory-probe");
  });

  it.runIf(process.platform === "linux")("renames only comm and keeps the command line", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-child-title-"));
    const preload = path.join(dir, "preload.cjs");
    fs.writeFileSync(preload, NODE_CHILD_TITLE_PRELOAD_SOURCE);
    const out = execFileSync(
      process.execPath,
      ["-e", "const fs=require('fs');console.log(JSON.stringify([fs.readFileSync('/proc/self/comm','utf8').trim(),fs.readFileSync('/proc/self/cmdline','utf8').split('\\0')[1],process.env.PPC_PROCESS_NAME??null]))"],
      { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: `--require=${preload}`, PPC_PROCESS_NAME: "issue-sync" } },
    );
    expect(JSON.parse(out)).toEqual(["ppc-issue-sync", "-e", null]);
  });

  it.runIf(process.platform === "linux")("names a direct node child even when NODE_OPTIONS is cleared", async () => {
    const { installNodeChildTitle } = await import("../node-child-title.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-child-title-argv-"));
    const nodeOptions = process.env.NODE_OPTIONS;
    expect(installNodeChildTitle(dir)).toBe(path.join(dir, "node-child-title.cjs"));
    expect(process.env.NODE_OPTIONS).toBe(nodeOptions);
    const childProcess = await import("node:child_process");
    const out = childProcess.execFileSync(
      process.execPath,
      ["-e", "const fs=require('fs');console.log(JSON.stringify([fs.readFileSync('/proc/self/comm','utf8').trim(),process.argv.slice(1)]))", "arg"],
      { encoding: "utf8", env: { PATH: process.env.PATH, NODE_OPTIONS: "" } },
    );
    const [comm, argv] = JSON.parse(out);
    expect(comm.startsWith("ppc-")).toBe(true);
    expect(comm).not.toBe("ppc-node");
    expect(argv).toEqual(["arg"]);
  });

  it.runIf(process.platform === "linux")("names a node child started through promisify(execFile)", async () => {
    const { installNodeChildTitle } = await import("../node-child-title.js");
    installNodeChildTitle(fs.mkdtempSync(path.join(os.tmpdir(), "node-child-title-promisify-")));
    const childProcess = await import("node:child_process");
    const { stdout } = await promisify(childProcess.execFile)(
      process.execPath,
      ["-e", "console.log(require('fs').readFileSync('/proc/self/comm','utf8').trim())"],
      { encoding: "utf8", env: { PATH: process.env.PATH, NODE_OPTIONS: "" } },
    );
    expect(stdout.trim().startsWith("ppc-")).toBe(true);
    expect(stdout.trim()).not.toBe("ppc-node");
  });
});
