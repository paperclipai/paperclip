import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { posix, resolve } from "node:path";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import {
  materializeNativeRuntimeSkills,
  remoteSkillNameFormatter,
  type NativeRuntimeContextSnapshot,
} from "../../vendor/paperclip-runner/index.js";
import { redactSensitiveText } from "../../redaction.js";
import type { NativeRunTrace } from "./native-run-trace.js";
import { isSandboxDiskFullText, remoteStagingFailure } from "./remote-runner-disk-reserve.js";
import { deliverSkillPackages, type RemoteSkillDelivery } from "./remote-skill-delivery.js";

type StageAsset = {
  sourcePath: string;
  targetPath: string;
  mode: number;
  signal?: AbortSignal;
};

type LaunchAssetsInput = {
  scope?: "launch" | "recovery";
  retainedSession?: boolean;
  root: string;
  transport: "ssh" | "sandbox";
  runner: CommandManagedRuntimeRunner;
  persistenceDirectories: readonly {
    name: string;
    location: "runner" | "filesystem";
    targetPath: string | null;
  }[];
  runtimeContext: {
    source: NativeRuntimeContextSnapshot;
    target: NativeRuntimeContextSnapshot;
    filesystemRoot: string;
    skillDelivery?: RemoteSkillDelivery;
    deferredSkills?: boolean;
  } | null;
  caBundleMapping: { sourcePath: string; targetPath: string } | null;
  stageFile: (input: StageAsset) => Promise<void>;
  stageDirectory: (input: StageAsset) => Promise<void>;
  isolatedCodexSkills?: { workspaceRoot: string };
  trace?: NativeRunTrace;
};

const SKILLS_TREE_VERIFY_CONCURRENCY = 16;
const RUNTIME_CONTEXT_STAGE_CONCURRENCY = 8;
const FILE_COMPARE_CHUNK_BYTES = 64 * 1024;
const MAX_INLINE_SKILL_MD_BYTES = 16 * 1024;
const MAX_MIRROR_PAYLOAD_BYTES = 64 * 1024;
const MAX_REMOTE_COMMAND_DIAGNOSTIC_CHARS = 1_024;

function remoteCodexCommandFailure(
  code: string,
  result: { exitCode: number | null; timedOut: boolean; signal?: string | null; stdout?: string; stderr?: string },
): Error {
  const rawOutput = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
  const redactedOutput = rawOutput
    ? redactSensitiveText(rawOutput).trim().slice(-MAX_REMOTE_COMMAND_DIAGNOSTIC_CHARS)
    : "";
  const detail = [
    `exitCode=${result.exitCode ?? "null"}`,
    `timedOut=${result.timedOut}`,
    ...(result.signal ? [`signal=${result.signal}`] : []),
    ...(redactedOutput ? [redactedOutput] : []),
  ].join("; ");
  const error = new Error(`${code}: ${detail}`);
  return isSandboxDiskFullText(rawOutput) ? Object.assign(error, { code: "ENOSPC" }) : error;
}

function createConcurrencyLimiter(limit: number) {
  const maxActive = Math.max(1, limit);
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= maxActive) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }
    active += 1;
    try {
      return await work();
    } finally {
      active -= 1;
      const next = waiters.shift();
      if (next) next();
    }
  };
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let nextIndex = 0;
  let firstError: unknown;
  let failed = false;
  const runWorker = async () => {
    while (!failed) {
      const current = nextIndex;
      if (current >= items.length) return;
      nextIndex = current + 1;
      try {
        await worker(items[current]!, current);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  };
  await Promise.allSettled(Array.from({ length: workerCount }, () => runWorker()));
  if (failed) throw firstError;
}

async function assertSelectedSkillsTree(root: string, names: string[]): Promise<void> {
  const nameSet = new Set(names);
  const ancestorDirs = new Set<string>();
  for (const name of names) {
    const segments = name.split("/");
    for (let length = 1; length < segments.length; length += 1) {
      ancestorDirs.add(segments.slice(0, length).join("/"));
    }
  }
  const found = new Set<string>();
  const reject = (): never => { throw new Error("runner_remote_codex_skills_invalid"); };
  const limit = createConcurrencyLimiter(SKILLS_TREE_VERIFY_CONCURRENCY);
  async function visit(relativePath: string, insideSkillName: string | null): Promise<void> {
    const path = relativePath ? resolve(root, relativePath) : root;
    const stat = await limit(() => lstat(path));
    if (stat.isSymbolicLink()) return reject();
    if (stat.isDirectory()) {
      let nextSkillName = insideSkillName;
      if (relativePath && insideSkillName === null) {
        if (nameSet.has(relativePath)) {
          nextSkillName = relativePath;
        } else if (!ancestorDirs.has(relativePath)) {
          return reject();
        }
      }
      const entries = await limit(() => readdir(path));
      const outcomes = await Promise.allSettled(
        entries.map((entry) => visit(relativePath ? `${relativePath}/${entry}` : entry, nextSkillName)),
      );
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") throw outcome.reason;
      }
    } else {
      if (!stat.isFile() || (stat.mode & 0o222) !== 0 || insideSkillName === null) return reject();
      if (relativePath === `${insideSkillName}/SKILL.md`) found.add(insideSkillName);
    }
  }
  await visit("", null);
  if (found.size !== names.length) reject();
}

type ApprovedMirrorFile = [relativePath: string, sha256Hex: string, executable: 0 | 1];

type SkillTreeComparison =
  | { kind: "identical"; files: ApprovedMirrorFile[] }
  | { kind: "skill_md_only"; files: ApprovedMirrorFile[]; skillMdBase64: string }
  | { kind: "divergent" };

async function hashFileStreaming(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  const handle = await open(filePath, "r");
  const chunk = Buffer.allocUnsafe(FILE_COMPARE_CHUNK_BYTES);
  try {
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

async function compareAndHashFilesStreaming(pathA: string, pathB: string): Promise<string | null> {
  const hash = createHash("sha256");
  const [handleA, handleB] = await Promise.all([open(pathA, "r"), open(pathB, "r")]);
  const bufA = Buffer.allocUnsafe(FILE_COMPARE_CHUNK_BYTES);
  const bufB = Buffer.allocUnsafe(FILE_COMPARE_CHUNK_BYTES);
  try {
    let posA = 0;
    let posB = 0;
    for (;;) {
      const [resA, resB] = await Promise.all([
        handleA.read(bufA, 0, bufA.length, posA),
        handleB.read(bufB, 0, bufB.length, posB),
      ]);
      if (resA.bytesRead !== resB.bytesRead) return null;
      if (resA.bytesRead === 0) return hash.digest("hex");
      const sliceA = bufA.subarray(0, resA.bytesRead);
      const sliceB = bufB.subarray(0, resB.bytesRead);
      if (!sliceA.equals(sliceB)) return null;
      hash.update(sliceA);
      posA += resA.bytesRead;
      posB += resB.bytesRead;
    }
  } finally {
    await Promise.allSettled([handleA.close(), handleB.close()]);
  }
}

async function compareSkillTrees(
  codexSkillDir: string,
  contextSkillDir: string,
  limit: ReturnType<typeof createConcurrencyLimiter>,
): Promise<SkillTreeComparison> {
  let alignedSkillMd: Buffer | null = null;
  const approvedFiles: ApprovedMirrorFile[] = [];
  async function compare(dirA: string, dirB: string, relPrefix: string): Promise<boolean> {
    let statA;
    let statB;
    try {
      [statA, statB] = await Promise.all([limit(() => lstat(dirA)), limit(() => lstat(dirB))]);
    } catch {
      return false;
    }
    if (statA.isSymbolicLink() || statB.isSymbolicLink()) return false;
    if (statA.isDirectory() !== statB.isDirectory()) return false;
    if (statA.isDirectory()) {
      const [entriesA, entriesB] = await Promise.all([limit(() => readdir(dirA)), limit(() => readdir(dirB))]);
      if (entriesA.length !== entriesB.length) return false;
      const setB = new Set(entriesB);
      for (const entry of entriesA) {
        if (!setB.has(entry)) return false;
      }
      const results = await Promise.all(
        entriesA.map(async entry => {
          const childA = resolve(dirA, entry);
          const childB = resolve(dirB, entry);
          const childRel = relPrefix ? `${relPrefix}/${entry}` : entry;
          if (!relPrefix && entry === "SKILL.md") {
            let stA;
            let stB;
            try {
              [stA, stB] = await Promise.all([limit(() => lstat(childA)), limit(() => lstat(childB))]);
            } catch {
              return false;
            }
            if (stA.isSymbolicLink() || stB.isSymbolicLink() || !stA.isFile() || !stB.isFile()) return false;
            const execBit: 0 | 1 = (stA.mode & 0o111) !== 0 ? 1 : 0;
            if ((stA.mode & 0o111) !== (stB.mode & 0o111)) return false;
            if (stA.size === stB.size && stA.dev === stB.dev && stA.ino === stB.ino) {
              const digest = await limit(() => hashFileStreaming(childA));
              approvedFiles.push([childRel, digest, execBit]);
              return true;
            }
            if (stA.size === stB.size) {
              const digest = await limit(() => compareAndHashFilesStreaming(childA, childB));
              if (digest !== null) {
                approvedFiles.push([childRel, digest, execBit]);
                return true;
              }
            }
            if (stA.size > MAX_INLINE_SKILL_MD_BYTES) return false;
            alignedSkillMd = await limit(() => readFile(childA));
            return true;
          }
          return compare(childA, childB, childRel);
        }),
      );
      return results.every(Boolean);
    }
    if (!statA.isFile() || !statB.isFile()) return false;
    if (statA.size !== statB.size) return false;
    const execBit: 0 | 1 = (statA.mode & 0o111) !== 0 ? 1 : 0;
    if ((statA.mode & 0o111) !== (statB.mode & 0o111)) return false;
    const digest = statA.dev === statB.dev && statA.ino === statB.ino
      ? await limit(() => hashFileStreaming(dirA))
      : await limit(() => compareAndHashFilesStreaming(dirA, dirB));
    if (digest === null) return false;
    approvedFiles.push([relPrefix, digest, execBit]);
    return true;
  }
  const ok = await compare(codexSkillDir, contextSkillDir, "");
  if (!ok) return { kind: "divergent" };
  if (alignedSkillMd !== null) {
    return { kind: "skill_md_only", files: approvedFiles, skillMdBase64: (alignedSkillMd as Buffer).toString("base64") };
  }
  return { kind: "identical", files: approvedFiles };
}

// Launch preparation owns this isolated directory and runs only after the old
// provider has stopped. Never follow a retained symlink while removing stale
// assignments; auth, config and provider conversation history are not touched.
const validateRemoteCodexHome = `
const fs = require("node:fs"), path = require("node:path");
const home = path.resolve(process.argv[1]), workspace = path.resolve(process.argv[2]);
const relative = path.relative(workspace, home);
if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw Error("unsafe_codex_home");
// The execution target authorizes the workspace anchor. Resolve only that
// anchor (which can have an OS alias), then refuse links below it.
let current = fs.realpathSync(workspace);
if (!fs.lstatSync(current).isDirectory()) throw Error("unsafe_workspace_root");
for (const segment of relative.split(path.sep)) {
  current = path.join(current, segment);
  if (!fs.lstatSync(current, { throwIfNoEntry: false })) {
    try {
      fs.mkdirSync(current, { mode: 0o700 });
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
    }
  }
  const stat = fs.lstatSync(current);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("unsafe_codex_home");
}
fs.chmodSync(current, 0o700);
for (const name of ["auth.json", "config.toml"]) {
  const file = fs.lstatSync(path.join(current, name), { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.isSymbolicLink() || file.nlink > 1)) throw Error("unsafe_codex_launch_file");
}
`;

const resetSkills = `
const skills = path.join(current, "skills");
function unseal(directory) {
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error("unsafe_skills_root");
  fs.chmodSync(directory, 0o700);
  for (const name of fs.readdirSync(directory)) {
    const child = path.join(directory, name), stat = fs.lstatSync(child);
    if (stat.isDirectory() && !stat.isSymbolicLink()) unseal(child);
  }
}
if (fs.lstatSync(skills, { throwIfNoEntry: false })) {
  unseal(skills);
  fs.rmSync(skills, { recursive: true });
}
// Native directory transfers omit the source root and may ignore its mapping
// mode. Create the private discovery root before their mkdir/extract step.
fs.mkdirSync(skills, { mode: 0o700 });
fs.chmodSync(skills, 0o700);
`;
const clearRemoteCodexSkills = validateRemoteCodexHome + resetSkills;

// The discovery directory is writable by Codex. Keep it separate from the
// Runner's sealed packages. An unchanged assignment needs no enumeration,
// transfer or copy. A changed assignment replaces the entire discovery set.
const projectInstalledSkills = `${validateRemoteCodexHome}
const root = path.join(current, "skills");
const context = path.resolve(process.argv[3]);
if (fs.realpathSync(context) !== path.join(fs.realpathSync(workspace), path.relative(workspace, context))) throw Error("unsafe_context");
const receipt = path.join(context, ".codex-skills");
const assignments = JSON.parse(fs.readFileSync(0, "utf8"));
function signature() {
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory()) return null;
  const selected = [];
  for (const [name, digest] of assignments) {
    const folder = path.join(root, name);
    if (fs.realpathSync(folder) !== folder) return null;
    const entry = fs.lstatSync(path.join(folder, "SKILL.md"));
    if (!entry.isFile() || (entry.mode & 0o222)) return null;
    selected.push([name, digest, entry.ino]);
  }
  return JSON.stringify([stat.ino, stat.ctimeMs, selected]);
}
const previous = fs.lstatSync(receipt, { throwIfNoEntry: false });
if (previous) {
  if (!previous.isFile() || previous.nlink !== 1) throw Error("unsafe_assignment_receipt");
  try {
    const expected = signature();
    if (expected && previous.size === Buffer.byteLength(expected) && fs.readFileSync(receipt, "utf8") === expected) process.exit(0);
  } catch { /* Disposable discovery root or entrypoint was removed. */ }
  fs.unlinkSync(receipt);
}
${resetSkills}
for (const [index, [name, digest]] of assignments.entries()) {
  const src = path.join(context, "skills", index + "-" + digest.slice(0,12));
  if (fs.realpathSync(src) !== path.join(fs.realpathSync(context), "skills", path.basename(src))) throw Error("unsafe_skill_source");
  const dest = path.join(root, name);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  fs.cpSync(src, dest, { recursive: true, mode: fs.constants.COPYFILE_FICLONE, filter(file) {
    const st = fs.lstatSync(file);
    if (!st.isDirectory() && (!st.isFile() || st.nlink !== 1)) throw Error("unsafe_skill_source");
    return true;
  }});
  const entry = path.join(dest, "SKILL.md");
  const text = fs.readFileSync(entry, "utf8"), aligned = formatName(text, name);
  if (aligned !== text) {
    fs.chmodSync(entry, 0o600);
    fs.writeFileSync(entry, aligned);
    fs.chmodSync(entry, 0o444);
  }
  fs.chmodSync(dest, 0o555);
}
const completed = signature();
if (!completed) throw Error("invalid_skill_assignment");
fs.writeFileSync(receipt, completed, { flag: "wx", mode: 0o400 });
`;

const prepareRemoteCodexRecoveryHome = `${validateRemoteCodexHome}
if (process.argv[3] === "remove-auth") fs.rmSync(path.join(current, "auth.json"), { force: true });
const skills = path.join(current, "skills");
const skillsStat = fs.lstatSync(skills, { throwIfNoEntry: false });
if (skillsStat && (skillsStat.isSymbolicLink() || !skillsStat.isDirectory())) throw Error("unsafe_skills_root");
process.stdout.write(skillsStat ? "skills_present\\n" : "skills_absent\\n");
`;

const mirrorRemoteCodexSkills = `${validateRemoteCodexHome}
const crypto = require("node:crypto");
const skills = path.join(current, "skills");
const skillsStat = fs.lstatSync(skills, { throwIfNoEntry: false });
if (!skillsStat || skillsStat.isSymbolicLink() || !skillsStat.isDirectory()) throw Error("unsafe_skills_root");
const ctxRoot = path.resolve(process.argv[4]);
if (!fs.lstatSync(ctxRoot, { throwIfNoEntry: false })) { process.stdout.write("mirror_unavailable\\n"); process.exit(0); }
const realCtxRoot = fs.realpathSync(ctxRoot);
if (!fs.lstatSync(realCtxRoot).isDirectory()) throw Error("unsafe_skill_source");
const mappings = JSON.parse(process.argv[3]);
const resolvedSources = [];
for (const item of mappings) {
  if (typeof item.runtimeName !== "string" || !item.runtimeName || item.runtimeName.includes("\\0") || path.isAbsolute(item.runtimeName)) throw Error("unsafe_skill_name");
  const segments = item.runtimeName.split("/");
  if (segments.some(seg => !seg || seg === "." || seg === "..")) throw Error("unsafe_skill_name");
  const srcRel = path.relative(ctxRoot, path.resolve(item.sourceRemotePath));
  if (!srcRel || srcRel === ".." || srcRel.startsWith(".." + path.sep) || path.isAbsolute(srcRel)) throw Error("unsafe_skill_source");
  let srcCur = realCtxRoot;
  for (const seg of srcRel.split(path.sep)) {
    srcCur = path.join(srcCur, seg);
    const st = fs.lstatSync(srcCur, { throwIfNoEntry: false });
    if (!st) { process.stdout.write("mirror_unavailable\\n"); process.exit(0); }
    if (st.isSymbolicLink() || !st.isDirectory()) throw Error("unsafe_skill_source");
  }
  resolvedSources.push({ runtimeName: item.runtimeName, sourceDir: srcCur, files: item.files, skillMdBase64: item.skillMdBase64 ?? null });
}
function ensureParent(base, segments, createdDirs) {
  let dir = base;
  for (const seg of segments) {
    dir = path.join(dir, seg);
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st) {
      fs.mkdirSync(dir, { mode: 0o700 });
      if (createdDirs) createdDirs.add(dir);
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw Error("unsafe_skills_root");
    }
  }
  return dir;
}
function verifyAndCopyFile(srcRoot, dstRoot, relPath, expectedSha256, executable, createdDirs) {
  if (typeof relPath !== "string" || !relPath || relPath.includes("\\0") || path.isAbsolute(relPath)) throw Error("unsafe_skill_source");
  const segments = relPath.split("/");
  if (segments.some(seg => !seg || seg === "." || seg === "..")) throw Error("unsafe_skill_source");
  let src = srcRoot;
  for (let i = 0; i < segments.length; i += 1) {
    src = path.join(src, segments[i]);
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) throw Error("unsafe_skill_source");
    if (i < segments.length - 1 ? !st.isDirectory() : !st.isFile()) throw Error("unsafe_skill_source");
  }
  const dstParent = ensureParent(dstRoot, segments.slice(0, -1), createdDirs);
  const dst = path.join(dstParent, segments[segments.length - 1]);
  const hash = crypto.createHash("sha256");
  const srcFd = fs.openSync(src, "r");
  const dstFd = fs.openSync(dst, "wx", executable ? 0o555 : 0o444);
  const buf = Buffer.allocUnsafe(65536);
  try {
    for (;;) {
      const read = fs.readSync(srcFd, buf, 0, buf.length, null);
      if (read === 0) break;
      const slice = buf.subarray(0, read);
      hash.update(slice);
      let written = 0;
      while (written < slice.length) written += fs.writeSync(dstFd, slice, written, slice.length - written);
    }
  } finally {
    fs.closeSync(srcFd);
    fs.closeSync(dstFd);
  }
  if (hash.digest("hex") !== expectedSha256) throw Error("unsafe_skill_source");
  fs.chmodSync(dst, executable ? 0o555 : 0o444);
}
for (const item of resolvedSources) {
  const segments = item.runtimeName.split("/");
  const parent = ensureParent(skills, segments.slice(0, -1), null);
  const dstRoot = path.join(parent, segments[segments.length - 1]);
  fs.mkdirSync(dstRoot, { mode: 0o700 });
  const createdDirs = new Set([dstRoot]);
  for (const [relPath, sha256Hex, executable] of item.files) {
    verifyAndCopyFile(item.sourceDir, dstRoot, relPath, sha256Hex, executable, createdDirs);
  }
  if (item.skillMdBase64 !== null) {
    const skillMdDst = path.join(dstRoot, "SKILL.md");
    fs.writeFileSync(skillMdDst, Buffer.from(item.skillMdBase64, "base64"), { flag: "wx", mode: 0o444 });
    fs.chmodSync(skillMdDst, 0o444);
  }
  const sortedDirs = [...createdDirs].sort((a, b) => b.length - a.length);
  for (const dir of sortedDirs) fs.chmodSync(dir, 0o555);
}
fs.chmodSync(skills, 0o700);
process.stdout.write("mirrored\\n");
`;

const sealRemoteCodexSkillDirs = `${validateRemoteCodexHome}
const skills = path.join(current, "skills");
const skillsStat = fs.lstatSync(skills, { throwIfNoEntry: false });
if (!skillsStat || skillsStat.isSymbolicLink() || !skillsStat.isDirectory()) throw Error("unsafe_skills_root");
const names = JSON.parse(process.argv[3]);
for (const runtimeName of names) {
  if (typeof runtimeName !== "string" || !runtimeName || runtimeName.includes("\\0") || path.isAbsolute(runtimeName)) throw Error("unsafe_skill_name");
  const segments = runtimeName.split("/");
  if (segments.some(seg => !seg || seg === "." || seg === "..")) throw Error("unsafe_skill_name");
  let dir = skills;
  for (let i = 0; i < segments.length; i += 1) {
    dir = path.join(dir, segments[i]);
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw Error("unsafe_skills_root");
    fs.chmodSync(dir, i === segments.length - 1 ? 0o555 : 0o700);
  }
}
fs.chmodSync(skills, 0o700);
`;

// Ask once for the actual v1 digests in a retained session. Neither the
// directory name (a short prefix) nor the last launch JSON proves its contents.
const readRetainedSkills = `const fs = require("node:fs"), path = require("node:path");
const hash = bytes => require("node:crypto").createHash("sha256").update(bytes).digest("hex");
const root = process.argv[1];
function digest([relative, count, bytes]) {
  try {
    const dir = path.join(root, relative);
    if (fs.realpathSync(dir) !== path.join(fs.realpathSync(root), relative)) return null;
    const files = [];
    function walk(folder, prefix, depth) {
      if (depth > 68 || !fs.lstatSync(folder).isDirectory()) throw Error();
      const names = fs.readdirSync(folder);
      if (!names.length || names.length > count) throw Error();
      for (const name of names) {
        const file = path.join(folder, name), stat = fs.lstatSync(file);
        if (stat.isDirectory()) { walk(file, prefix + name + "/", depth + 1); continue; }
        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7222) || --count < 0 || (bytes -= stat.size) < 0) throw Error();
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          const opened = fs.fstatSync(fd);
          if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size) throw Error();
          const data = Buffer.alloc(stat.size);
          if (fs.readSync(fd, data) !== stat.size) throw Error();
          files.push({ path: prefix + name, sha256: hash(data), mode: stat.mode & 0o555, size: stat.size });
        } finally { fs.closeSync(fd); }
      }
    }
    walk(dir, "", 0);
    if (count || bytes) return null;
    return hash(JSON.stringify(files.sort((a, b) => a.path.localeCompare(b.path))));
  } catch { return null; }
}
process.stdout.write(JSON.stringify(JSON.parse(process.argv[2]).map(digest)));`;

async function retainedSkillDigests(input: LaunchAssetsInput, context: NonNullable<LaunchAssetsInput["runtimeContext"]>) {
  if (!input.retainedSession || !context.source.skills.length) return [];
  const remaining = context.target.skills.flatMap(({ bundle }, index) =>
    context.skillDelivery?.packages.has(index) ? [] : [{ index, bundle }]);
  if (!remaining.length) return [];
  const targets = remaining.map(({ bundle }) =>
    [posix.relative(context.filesystemRoot, bundle.rootPath), bundle.fileCount, bundle.totalBytes] as const);
  if (targets.some(([relative]) => !/^context\/skills\/\d+-[a-f0-9]{12}$/.test(relative))) return [];
  const request = JSON.stringify(targets);
  if (Buffer.byteLength(request) > 96 * 1024) return [];
  try {
    const result = await input.runner.execute({ command: "node",
      args: ["-e", readRetainedSkills, context.filesystemRoot, request], bypassSession: true, timeoutMs: 5000 });
    if (result.exitCode === 0 && !result.timedOut) {
      const digests: unknown = JSON.parse(result.stdout);
      if (Array.isArray(digests) && digests.length === targets.length) {
        const retained: unknown[] = [];
        remaining.forEach(({ index }, i) => { retained[index] = digests[i]; });
        return retained;
      }
    }
  } catch { /* A provider without a usable probe uses the normal transfer. */ }
  return [];
}

export async function stageRemoteLaunchAssets(input: LaunchAssetsInput): Promise<void> {
  const measure = async (name: string, operation: () => Promise<void>) =>
    input.trace ? input.trace.measure(name, operation) : operation();
  const allowConcurrent =
    input.transport === "sandbox" && input.runner.allowConcurrentSyncOperations === true;
  const materializeLaunchState = (alreadyValidatedDirs?: ReadonlySet<string>) =>
    measure("harness_state.launch_material", async () => {
      const filesystemDirs: Array<{ name: string; targetPath: string }> = [];
      for (const directory of input.persistenceDirectories) {
        if (directory.location !== "filesystem") continue;
        if (!directory.targetPath) throw new Error("runner_harness_state_mismatch: bootstrap_target_unavailable");
        filesystemDirs.push({ name: directory.name, targetPath: directory.targetPath });
      }
      const dirsToCreate = filesystemDirs
        .map(dir => dir.targetPath)
        .filter(targetPath => !alreadyValidatedDirs?.has(targetPath));
      if (dirsToCreate.length > 0) {
        const escapedTargets = dirsToCreate.map(path => `'${path.replaceAll("'", "'\\''")}'`).join(" ");
        const created = await input.runner.execute({
          command: "sh",
          args: ["-c", `umask 077; install -d -m 0700 ${escapedTargets}`],
          bypassSession: true,
          timeoutMs: 10_000,
        });
        if (created.exitCode !== 0 || created.timedOut) {
          throw remoteStagingFailure("runner_remote_directory_staging_failed", created);
        }
      }
      const filesToStage: StageAsset[] = [];
      for (const directory of filesystemDirs) {
        if (directory.name !== "codex-home") continue;
        const localDirectory = resolve(input.root, directory.name);
        for (const name of input.scope === "recovery" ? ["config.toml", "auth.json"] : ["auth.json", "config.toml"]) {
          const sourcePath = resolve(localDirectory, name);
          if (input.scope === "recovery" && name === "config.toml" && !existsSync(sourcePath)) {
            throw new Error("runner_remote_codex_recovery_config_missing");
          }
          if (!existsSync(sourcePath)) continue;
          filesToStage.push({ sourcePath, targetPath: posix.join(directory.targetPath, name), mode: 0o600 });
        }
      }
      if (allowConcurrent && input.scope !== "recovery" && filesToStage.length > 1) {
        const outcomes = await Promise.allSettled(filesToStage.map(asset => input.stageFile(asset)));
        for (const outcome of outcomes) {
          if (outcome.status === "rejected") throw outcome.reason;
        }
      } else {
        for (const asset of filesToStage) {
          await input.stageFile(asset);
        }
      }
    });
  if (input.scope === "recovery") {
    const home = input.persistenceDirectories.find(directory => directory.name === "codex-home" && directory.location === "filesystem");
    if (!home?.targetPath || !input.isolatedCodexSkills) throw new Error("runner_remote_codex_credentials_path_invalid");
    const validated = await input.runner.execute({
      command: "node",
      args: ["-e", prepareRemoteCodexRecoveryHome, home.targetPath, input.isolatedCodexSkills.workspaceRoot,
        existsSync(resolve(input.root, "codex-home", "auth.json")) ? "keep-auth" : "remove-auth"],
      bypassSession: true,
      timeoutMs: 10_000,
    });
    if (validated.exitCode !== 0 || validated.timedOut) {
      throw remoteCodexCommandFailure("runner_remote_codex_credentials_path_invalid", validated);
    }
    await materializeLaunchState(new Set([home.targetPath]));
    const localSkillsPath = resolve(input.root, "codex-home", "skills");
    if (validated.stdout.trim() === "skills_absent") {
      if (!existsSync(localSkillsPath) && input.runtimeContext && input.runtimeContext.source.skills.length > 0) {
        await materializeNativeRuntimeSkills(input.runtimeContext.source, localSkillsPath);
      }
      if (existsSync(localSkillsPath)) {
        if (input.runtimeContext) {
          await measure("stage.asset.codex_skills.verify", () =>
            assertSelectedSkillsTree(
              localSkillsPath,
              input.runtimeContext!.source.skills.map(skill => skill.runtimeName),
            ),
          );
        }
        await measure("stage.asset.codex_skills", async () => {
          const cleared = await input.runner.execute({
            command: "node",
            args: ["-e", clearRemoteCodexSkills, home.targetPath!, input.isolatedCodexSkills!.workspaceRoot],
            bypassSession: true,
            timeoutMs: 10_000,
          });
          if (cleared.exitCode !== 0 || cleared.timedOut) {
            throw remoteCodexCommandFailure("runner_remote_codex_skills_reset_failed", cleared);
          }
          await input.stageDirectory({
            sourcePath: localSkillsPath,
            targetPath: posix.join(home.targetPath!, "skills"),
            mode: 0o555,
          });
        });
      }
    }
    return;
  }
  const delivery = input.runtimeContext?.skillDelivery;
  const usePackages = Boolean(delivery?.packages.size);
  const stageRuntimeContext = async () => {
    const context = input.runtimeContext;
    if (!context) return;
    await measure("stage.asset.runtime_context", async () => {
      await input.stageDirectory({
        sourcePath: context.source.instructions.bundle.rootPath,
        targetPath: context.target.instructions.bundle.rootPath,
        mode: 0o555,
      });
      if (delivery) {
        // The fallback buffers an entire base64 file. Only overlap native
        // uploads on transports that explicitly allow concurrent sync.
        const limit = allowConcurrent && input.runner.syncIn ? RUNTIME_CONTEXT_STAGE_CONCURRENCY : 1;
        await deliverSkillPackages(delivery, context.filesystemRoot, input.runner, input.stageFile,
          jobs => runWithConcurrency(jobs, limit, job => job()));
      }
      const retained = await retainedSkillDigests(input, context);
      await runWithConcurrency(
        context.source.skills,
        allowConcurrent ? RUNTIME_CONTEXT_STAGE_CONCURRENCY : 1,
        async (skill, index) => {
          if (delivery?.packages.has(index) || retained[index] === skill.bundle.digest) return;
          await input.stageDirectory({
            sourcePath: skill.bundle.rootPath,
            targetPath: context.target.skills[index]!.bundle.rootPath,
            mode: 0o555,
          });
        },
      );
      await input.stageFile({
        sourcePath: resolve(input.root, "runtime-context.json"),
        targetPath: posix.join(context.filesystemRoot, "runtime-context.json"),
        mode: 0o600,
      });
    });
  };
  const codexSkillsContext = (() => {
    if (!input.isolatedCodexSkills) return null;
    const directory = input.persistenceDirectories.find(entry => entry.name === "codex-home" && entry.location === "filesystem");
    if (!directory?.targetPath) throw new Error("runner_harness_state_mismatch: bootstrap_target_unavailable");
    return {
      targetPath: directory.targetPath,
      sourcePath: resolve(input.root, "codex-home", "skills"),
      workspaceRoot: input.isolatedCodexSkills.workspaceRoot,
    };
  })();
  const verifyCodexSkills = async () => {
    if (!codexSkillsContext || usePackages) return;
    if (input.runtimeContext?.deferredSkills) {
      await materializeNativeRuntimeSkills(input.runtimeContext.source, codexSkillsContext.sourcePath);
    }
    await measure("stage.asset.codex_skills.verify", () =>
      assertSelectedSkillsTree(
        codexSkillsContext.sourcePath,
        input.runtimeContext?.source.skills.map(skill => skill.runtimeName) ?? [],
      ));
  };
  const clearCodexSkills = async () => {
    if (!codexSkillsContext) return;
    const cleared = await input.runner.execute({
      command: "node",
      args: ["-e", usePackages ? validateRemoteCodexHome : clearRemoteCodexSkills,
        codexSkillsContext.targetPath, codexSkillsContext.workspaceRoot],
      bypassSession: true,
      timeoutMs: 10_000,
    });
    if (cleared.exitCode !== 0 || cleared.timedOut) {
      throw remoteCodexCommandFailure("runner_remote_codex_skills_reset_failed", cleared);
    }
  };
  const uploadCodexSkills = async () => {
    if (!codexSkillsContext) return;
    // Match prepareIsolatedCodexHome: the discovery root is private/writable
    // for Codex's own built-ins; each selected package remains sealed.
    await input.stageDirectory({
      sourcePath: codexSkillsContext.sourcePath,
      targetPath: posix.join(codexSkillsContext.targetPath, "skills"),
      mode: 0o700,
    });
  };
  const stageCodexSkillsAfterRuntimeContext = async () => {
    if (!codexSkillsContext) return;
    const context = input.runtimeContext;
    if (!context || context.source.skills.length === 0) {
      await uploadCodexSkills();
      return;
    }
    if (usePackages) {
      const format = remoteSkillNameFormatter(context.target, codexSkillsContext.targetPath);
      const projected = await input.runner.execute({
        command: "node", args: ["-e", `const formatName = ${format};\n${projectInstalledSkills}`,
          codexSkillsContext.targetPath, codexSkillsContext.workspaceRoot, posix.join(context.filesystemRoot, "context")],
        stdin: JSON.stringify(context.target.skills.map(skill => [skill.runtimeName, skill.bundle.digest])),
        bypassSession: true, timeoutMs: 30_000,
      });
      if (projected.exitCode !== 0 || projected.timedOut) throw remoteCodexCommandFailure("runner_skill_assignment_failed", projected);
      return;
    }
    const mirrorable: Array<{ runtimeName: string; sourceRemotePath: string; files: ApprovedMirrorFile[]; skillMdBase64?: string }> = [];
    const divergent: string[] = [];
    const sharedCompareLimit = createConcurrencyLimiter(SKILLS_TREE_VERIFY_CONCURRENCY);
    const matchResults = await Promise.all(
      context.source.skills.map(async (skill, index) => ({
        runtimeName: skill.runtimeName,
        sourceRemotePath: context.target.skills[index]!.bundle.rootPath,
        comparison: await compareSkillTrees(
          resolve(codexSkillsContext.sourcePath, skill.runtimeName),
          skill.bundle.rootPath,
          sharedCompareLimit,
        ),
      })),
    );
    let payloadBytes = 2;
    for (const entry of matchResults) {
      if (entry.comparison.kind === "divergent") {
        divergent.push(entry.runtimeName);
        continue;
      }
      const mapping = entry.comparison.kind === "skill_md_only"
        ? { runtimeName: entry.runtimeName, sourceRemotePath: entry.sourceRemotePath, files: entry.comparison.files, skillMdBase64: entry.comparison.skillMdBase64 }
        : { runtimeName: entry.runtimeName, sourceRemotePath: entry.sourceRemotePath, files: entry.comparison.files };
      const encodedSize = Buffer.byteLength(JSON.stringify(mapping)) + 1;
      if (payloadBytes + encodedSize > MAX_MIRROR_PAYLOAD_BYTES) {
        divergent.push(entry.runtimeName);
        continue;
      }
      payloadBytes += encodedSize;
      mirrorable.push(mapping);
    }
    if (mirrorable.length === 0) {
      await uploadCodexSkills();
      return;
    }
    const mirrored = await input.runner.execute({
      command: "node",
      args: [
        "-e",
        mirrorRemoteCodexSkills,
        codexSkillsContext.targetPath,
        codexSkillsContext.workspaceRoot,
        JSON.stringify(mirrorable),
        context.filesystemRoot,
      ],
      bypassSession: true,
      timeoutMs: 10_000,
    });
    if (mirrored.exitCode !== 0 || mirrored.timedOut) {
      throw remoteCodexCommandFailure("runner_remote_codex_skills_mirror_failed", mirrored);
    }
    if (mirrored.stdout.trim() !== "mirrored") {
      await uploadCodexSkills();
      return;
    }
    if (divergent.length > 0) {
      await runWithConcurrency(
        divergent,
        allowConcurrent ? RUNTIME_CONTEXT_STAGE_CONCURRENCY : 1,
        async runtimeName => {
          await input.stageDirectory({
            sourcePath: resolve(codexSkillsContext.sourcePath, runtimeName),
            targetPath: posix.join(codexSkillsContext.targetPath, "skills", runtimeName),
            mode: 0o555,
          });
        },
      );
      const sealed = await input.runner.execute({
        command: "node",
        args: [
          "-e",
          sealRemoteCodexSkillDirs,
          codexSkillsContext.targetPath,
          codexSkillsContext.workspaceRoot,
          JSON.stringify(divergent),
        ],
        bypassSession: true,
        timeoutMs: 10_000,
      });
      if (sealed.exitCode !== 0 || sealed.timedOut) {
        throw remoteCodexCommandFailure("runner_remote_codex_skills_mirror_failed", sealed);
      }
    }
  };
  const stageCaBundle = async () => {
    if (!input.caBundleMapping) return;
    const mapping = input.caBundleMapping;
    await measure("stage.asset.ca_bundle", () => input.stageFile({ ...mapping, mode: 0o600 }));
  };
  await verifyCodexSkills();
  if (allowConcurrent) {
    const prepareCodexHome = async () => {
      if (codexSkillsContext) {
        await clearCodexSkills();
        await materializeLaunchState(new Set([codexSkillsContext.targetPath]));
      } else {
        await materializeLaunchState();
      }
    };
    const outcomes = await Promise.allSettled([prepareCodexHome(), stageRuntimeContext()]);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") throw outcome.reason;
    }
    if (codexSkillsContext) {
      await measure("stage.asset.codex_skills", () => stageCodexSkillsAfterRuntimeContext());
    }
  } else {
    if (codexSkillsContext) {
      await clearCodexSkills();
      await materializeLaunchState(new Set([codexSkillsContext.targetPath]));
    } else {
      await materializeLaunchState();
    }
    await stageRuntimeContext();
    if (codexSkillsContext) {
      await measure("stage.asset.codex_skills", () => stageCodexSkillsAfterRuntimeContext());
    }
  }
  await stageCaBundle();
}
