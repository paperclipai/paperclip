import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, readlinkSync, statfsSync } from "node:fs";
import path from "node:path";
import { sourceFiles } from "../ci/execution-plan.mjs";
import { productInputs } from "../../.github/scripts/ci-inputs.mjs";
import { installedInputs } from "./installed-inputs.mjs";

export const protocolVersion = 1;
export const FUSE_SUPER_MAGIC = 0x65735546;

export function isFuseFilesystem(root, { platform = process.platform, statfs = statfsSync } = {}) {
  if (platform !== "linux") return false;
  try {
    return statfs(root).type === FUSE_SUPER_MAGIC;
  } catch {
    return false;
  }
}

export function git(root, ...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"] });
}

export function localEnvironment(env = process.env) {
  const result = { ...env };
  delete result.GITHUB_WORKFLOW;
  delete result.PAPERCLIP_CI_TEST_SELECTION;
  delete result.PAPERCLIP_CI_SELECTION_HASH;
  return result;
}

export function comparison(root, requestedBase) {
  let base;
  for (const ref of requestedBase ? [requestedBase] : ["origin/master", "master"]) {
    try {
      const commit = git(root, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();
      base = git(root, "merge-base", "HEAD", commit).trim();
      break;
    } catch {}
  }
  if (!base) throw new Error("Cannot resolve a base. Pass --base <ref>.");
  const changed = [...new Set([
    ...git(root, "diff", "--name-only", "--no-renames", "-z", base, "--").split("\0"),
    ...git(root, "diff", "--cached", "--name-only", "--no-renames", "-z", base, "--").split("\0"),
    ...git(root, "ls-files", "--others", "--exclude-standard", "-z").split("\0"),
  ].filter(Boolean))].sort();
  return { base, head: git(root, "rev-parse", "HEAD").trim(), changed };
}

function version(root, env, command, args) {
  try { return execFileSync(command, args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); }
  catch { return "unavailable"; }
}

function hasAutoCrlf(root) {
  let autocrlf = "";
  for (const entry of git(root, "config", "--list", "-z").split("\0")) {
    if (!entry) continue;
    const newline = entry.indexOf("\n");
    const key = (newline === -1 ? entry : entry.slice(0, newline)).toLowerCase();
    if (key === "core.autocrlf") autocrlf = newline === -1 ? "true" : entry.slice(newline + 1).trim().toLowerCase();
  }
  return Boolean(autocrlf) && !["false", "no", "off", "0"].includes(autocrlf);
}

function cleanTrackedFileIndex(root, candidateFiles) {
  const clean = new Map();
  const trackedModes = new Map();
  const stageOutput = git(root, "ls-files", "-v", "--stage", "-z");
  for (const entry of stageOutput.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    const [tag, mode, oid, stage] = entry.slice(0, tab).split(" ");
    if (stage !== "0" || (mode !== "100644" && mode !== "100755")) continue;
    const file = entry.slice(tab + 1);
    trackedModes.set(file, mode);
    if (tag === "H") clean.set(file, { mode, oid });
  }
  if (hasAutoCrlf(root)) return { clean: new Map(), trackedModes };
  const diffArgs = ["-c", "core.trustctime=true", "-c", "core.ignoreStat=false", "-c", "core.checkStat=default"];
  if (process.platform !== "win32") diffArgs.push("-c", "core.fileMode=true");
  diffArgs.push("diff-files", "--name-only", "-z");
  for (const file of git(root, ...diffArgs).split("\0")) {
    if (file) clean.delete(file);
  }
  const checkPaths = candidateFiles.filter(file => clean.has(file));
  if (checkPaths.length > 0) {
    const attrOutput = execFileSync("git", ["check-attr", "--stdin", "-z", "text", "eol", "crlf", "filter", "ident", "working-tree-encoding"], {
      cwd: root,
      input: `${checkPaths.join("\0")}\0`,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const parts = attrOutput.split("\0");
    for (let i = 0; i + 2 < parts.length; i += 3) {
      const value = parts[i + 2];
      if (value !== "unspecified" && value !== "unset") clean.delete(parts[i]);
    }
  }
  return { clean, trackedModes };
}

export function snapshot(root, env = localEnvironment(), options = {}) {
  root = realpathSync(root);
  const files = sourceFiles(root);
  const inputs = productInputs(files);
  const { clean: cleanIndex, trackedModes } = cleanTrackedFileIndex(root, inputs);
  const hash = createHash("sha256");
  const append = record => hash.update(`${JSON.stringify(record)}\n`);
  const digest = file => {
    const content = readFileSync(file);
    return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
  };
  const fileMode = (stat, file) => (process.platform === "win32"
    ? trackedModes.get(file) ?? "100644"
    : ((stat.mode & 0o100) !== 0 ? "100755" : "100644"));
  let cacheable = true;
  const addFile = file => {
    const absolute = path.join(root, file);
    try {
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) {
        const target = realpathSync(absolute);
        if (!target.startsWith(`${root}${path.sep}`)) cacheable = false;
        const targetStat = lstatSync(target), regular = targetStat.isFile();
        if (!regular && !targetStat.isDirectory()) cacheable = false;
        append(["link", file, stat.mode, readlinkSync(absolute), target, regular ? digest(target) : "directory"]);
      } else if (stat.isFile()) append(["file", file, fileMode(stat, file), digest(absolute)]);
      else { cacheable = false; append(["special", file, stat.mode]); }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      append(["missing", file]);
    }
  };
  for (const file of inputs) {
    const tracked = cleanIndex.get(file);
    if (tracked) append(["file", file, tracked.mode, tracked.oid]);
    else addFile(file);
  }
  const directories = new Set(["", ...files.filter(file => path.basename(file) === "package.json").map(path.dirname)]);
  for (const directory of [...directories].sort()) {
    for (const name of [".env", ".env.local", ".env.test", ".env.test.local"]) addFile(path.join(directory, name));
  }
  const skipInstalled = options.skipInstalledInputs ?? (options.isFuseFilesystem ?? isFuseFilesystem)(root);
  if (skipInstalled) cacheable = false;
  else installedInputs(root, [...directories].sort(), append);
  for (const file of ["node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml"]) addFile(file);
  const environment = Object.fromEntries(Object.keys(env).sort().map(name => [name, env[name]]));
  if (Object.entries(env).some(([name, value]) => value?.trim() && (
    name === "DATABASE_URL" || name === "PAPERCLIP_TEST_POSTGRES_ADMIN_URL"
    || /^PAPERCLIP_.*_TEST_DATABASE_URL$/.test(name)
    || /^(?:PAPERCLIP|TEST)_.*(?:LIVE|E2E_LIVE)$/.test(name) && /^(?:1|true)$/i.test(value)
  ))) cacheable = false;
  const context = { version: protocolVersion, root, node: process.version, executable: realpathSync(process.execPath),
    platform: process.platform, arch: process.arch, environment,
    pnpm: version(root, env, "pnpm", ["--version"]),
    rust: version(root, env, "rustc", ["--version", "--verbose"]),
    cargo: version(root, env, "cargo", ["--version"]) };
  append(["context", context]);
  return { hash: hash.digest("hex"), cacheable };
}

export function requestKey(inputs, diff, full) {
  return createHash("sha256").update(JSON.stringify({ version: protocolVersion, inputs: inputs.hash,
    base: diff.base, changed: diff.changed, full })).digest("hex");
}
