import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

export const NODE_CHILD_TITLE_PRELOAD_FILENAME = "node-child-title.cjs";
export const PROCESS_NAME_ENV = "PPC_PROCESS_NAME";

export const NODE_CHILD_TITLE_PRELOAD_SOURCE = `"use strict";
try {
  const fs = require("node:fs");
  const path = require("node:path");
  const fromEnv = process.env.${PROCESS_NAME_ENV};
  delete process.env.${PROCESS_NAME_ENV};
  const clean = (value) => String(value || "").replace(/\\.(c|m)?[jt]s$/i, "").replace(/-agent-acp$/, "-acp").replace(/[^\\w.@+-]/g, "");
  const scriptName = (entry) => {
    if (!entry || entry.startsWith("-") || !fs.existsSync(entry)) return "";
    const pkg = entry.split(path.sep).join("/").match(/\\/node_modules\\/(?:@[^/]+\\/)?([^/]+)\\/[^]*$/);
    const base = path.basename(entry);
    if (pkg && /^(index|main|cli|bin|server)\\.(c|m)?js$/i.test(base)) return pkg[1];
    return base;
  };
  const current = fs.readFileSync("/proc/self/comm", "utf8").trim();
  if (!current.startsWith("ppc-") && current !== "paperclip") {
    const name = clean(scriptName(process.argv[1])) || clean(fromEnv) || "node";
    fs.writeFileSync("/proc/self/comm", (name.startsWith("ppc-") ? name : "ppc-" + name).slice(0, 15));
  }
} catch {}
`;

export function nodeOptionsWithChildTitle(nodeOptions: string | undefined, preloadPath: string): string {
  const current = (nodeOptions ?? "").trim();
  if (current.includes(preloadPath)) return current;
  if (/\s/.test(preloadPath)) return current;
  const flag = `--require=${preloadPath}`;
  return current ? `${current} ${flag}` : flag;
}

const SKIP_FRAME = /(^node:|[\\/]node-child-title\.|[\\/]node_modules[\\/](execa|cross-spawn|tinyexec|npm-run-path)[\\/])/;
const GENERIC_FILE = /^(index|spawn|spawn-process|child-process|process|exec|run|run-child-process|server-utils|utils)$/;

export function spawnSiteName(stack: string | undefined): string | null {
  let fallback: string | null = null;
  for (const line of (stack ?? "").split("\n").slice(1)) {
    const match = line.match(/\(?((?:file:\/\/)?[^\s()]+?):\d+:\d+\)?\s*$/);
    if (!match) continue;
    const file = match[1].replace(/^file:\/\//, "");
    if (SKIP_FRAME.test(file)) continue;
    const name = path.basename(file).replace(/\.(c|m)?[jt]s$/i, "");
    if (!name) continue;
    if (!GENERIC_FILE.test(name)) return name;
    fallback ??= name;
  }
  return fallback;
}

type SpawnFn = (...args: unknown[]) => unknown;

let preloadFile: string | null = null;

function isNodeCommand(command: unknown): boolean {
  return typeof command === "string" && (command === process.execPath || /(^|[\\/])node(\.exe)?$/.test(command));
}

function withNodePreload(fnName: string, args: unknown[]): unknown[] {
  if (!preloadFile || !["spawn", "spawnSync", "execFile", "execFileSync"].includes(fnName) || !isNodeCommand(args[0])) return args;
  const next = [...args];
  if (Array.isArray(next[1])) {
    if (!next[1].includes(preloadFile)) next[1] = ["--require", preloadFile, ...next[1]];
  } else if (next[1] == null) {
    next[1] = ["--require", preloadFile];
  } else {
    next.splice(1, 0, ["--require", preloadFile]);
  }
  return next;
}

function withProcessName(fnName: string, args: unknown[], optionsIndex: number): unknown[] {
  const name = spawnSiteName(new Error().stack);
  const next = withNodePreload(fnName, args);
  let index = optionsIndex;
  if (index === 2 && !Array.isArray(next[1]) && !(next[1] == null && next.length > 2)) index = 1;
  const current = next[index];
  if (current == null) next[index] = {};
  else if (typeof current === "function") next.splice(index, 0, {});
  else if (typeof current !== "object" || Array.isArray(current)) return next;
  const opts = { ...(next[index] as { env?: NodeJS.ProcessEnv; execArgv?: string[] }) };
  if (fnName === "fork" && preloadFile) {
    const execArgv = opts.execArgv ?? process.execArgv;
    if (!execArgv.includes(preloadFile)) opts.execArgv = [...execArgv, "--require", preloadFile];
  }
  const env = opts.env ?? process.env;
  if (name && !env[PROCESS_NAME_ENV]) opts.env = { ...env, [PROCESS_NAME_ENV]: name };
  next[index] = opts;
  return next;
}

let hooked = false;

function hookChildProcess(): void {
  if (hooked) return;
  hooked = true;
  const cp = childProcess as unknown as Record<string, SpawnFn>;
  const targets: Array<[string, number]> = [
    ["spawn", 2], ["spawnSync", 2], ["execFile", 2], ["execFileSync", 2], ["fork", 2],
    ["exec", 1], ["execSync", 1],
  ];
  for (const [fnName, optionsIndex] of targets) {
    const original = cp[fnName];
    if (typeof original !== "function") continue;
    const wrapped = function (this: unknown, ...args: unknown[]) {
      let nextArgs = args;
      try { nextArgs = withProcessName(fnName, args, optionsIndex); } catch { nextArgs = args; }
      return original.apply(this, nextArgs);
    };
    Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
    cp[fnName] = wrapped as SpawnFn;
  }
  syncBuiltinESMExports();
}

export function installNodeChildTitle(instanceRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (process.platform !== "linux") return null;
  const preloadPath = path.join(instanceRoot, NODE_CHILD_TITLE_PRELOAD_FILENAME);
  try {
    fs.mkdirSync(instanceRoot, { recursive: true });
    const existing = fs.existsSync(preloadPath) ? fs.readFileSync(preloadPath, "utf8") : null;
    if (existing !== NODE_CHILD_TITLE_PRELOAD_SOURCE) fs.writeFileSync(preloadPath, NODE_CHILD_TITLE_PRELOAD_SOURCE);
  } catch {
    return null;
  }
  env.NODE_OPTIONS = nodeOptionsWithChildTitle(env.NODE_OPTIONS, preloadPath);
  preloadFile = preloadPath;
  hookChildProcess();
  return preloadPath;
}
