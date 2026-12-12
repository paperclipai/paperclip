/**
 * Native file sync for the Upstash Box sandbox provider.
 *
 * Replaces the runtime's base64-over-exec fallback with Box's own file API:
 *
 *   - syncIn:  the host packs each directory mapping into a gzip tarball (same
 *              tar flags as the fallback) and uploads it, together with the raw
 *              bytes of every file mapping, to a private scratch dir in the box
 *              with `files.upload` (one HTTP call per <= 32 MiB batch; larger
 *              pieces are split and re-joined in the box). ONE exec then checks
 *              sizes, confines every target through `realpath`, extracts each
 *              directory as destroy-then-replace, and promotes each file through
 *              a same-directory `.paperclip-upload-<uuid>` temp + `mv -f`, so a
 *              target never holds a truncated file. Post-upload commands run
 *              afterwards, verbatim, in order, stopping at the first failure.
 *   - syncOut: ONE exec confines every source through `realpath`, snapshots each
 *              file mapping and tars (+ gzip) each directory mapping into a
 *              private scratch dir, and prints a size + sha256 manifest. The host
 *              pulls each piece with ranged reads, checks size and digest, and
 *              validates every tar member (no traversal, no escaping links, no
 *              special files) before any byte lands at a target. Host files are
 *              written to a `wx` temp opened 0600 in the target's directory, set
 *              to their final mode, then renamed.
 *
 * The transport is injected (`SyncTransport`) so this module has no dependency
 * on `plugin.ts` and is unit-testable with a local fake. Every value
 * interpolated into a box shell script is single-quoted. Each call uses its own
 * UUID scratch names and keeps no module state, so concurrent syncs on one box
 * do not interfere.
 */
import path from "node:path";
import os from "node:os";
import { createReadStream, createWriteStream, promises as fs } from "node:fs";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import type {
  PluginEnvironmentSyncInParams,
  PluginEnvironmentSyncOutParams,
  PluginEnvironmentSyncResult,
  PluginPostUploadCommand,
  PluginSyncFileMapping,
  PluginSyncOperation,
} from "@paperclipai/plugin-sdk";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface SyncExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface SyncTransport {
  /** Run a shell script in the box and capture its exit code and output. */
  exec(script: string, opts?: { timeoutMs?: number }): Promise<SyncExecResult>;
  /**
   * Upload local files to absolute box paths in ONE request (`box.files.upload`).
   * The SDK buffers every file in memory and the backend caps a request at
   * 100 MiB, so this module never sends more than {@link UPLOAD_BATCH_BYTES}
   * per call. Missing parent directories are created by the box.
   */
  upload(files: Array<{ localPath: string; remotePath: string }>): Promise<void>;
  /**
   * `box.files.read(path, { encoding: "base64", offset, length })`, decoded.
   * `length` is at most {@link READ_CHUNK_BYTES}.
   */
  readRange(remotePath: string, offset: number, length: number): Promise<Uint8Array>;
}

export interface SyncOptions {
  /**
   * Absolute box paths every sandbox-side path must stay inside, checked
   * lexically on the host and through `realpath` in the box. Defaults to
   * `[remoteCwd]`.
   */
  roots?: string[];
  /**
   * The canonical path each root resolved to when the lease was set up, in the
   * same order as `roots` (null: not pinned). A root that now resolves anywhere
   * else (its path was swapped for a link, say) fails the sync, because the
   * boundary would move along with the source.
   */
  rootRealpaths?: Array<string | null>;
  /** Timeout for each transfer exec (post-upload commands use their own when set). */
  timeoutMs?: number;
  /** Upper bound on the bytes one syncOut call may pull to the host (compressed and expanded). */
  maxOutputBytes?: number;
}

/** Largest single `files.upload` request this module sends. */
export const UPLOAD_BATCH_BYTES = 32 * 1024 * 1024;
/** Largest single ranged read (the backend rejects more than 8 MiB). */
export const READ_CHUNK_BYTES = 8 * 1024 * 1024;
const READ_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 ** 3;
const SCRATCH_PREFIX = ".paperclip-upload";
const BOX_SCRATCH_PARENT = "/tmp";
const MANIFEST_TAG = "PCSYNC";

export async function syncIn(
  t: SyncTransport,
  params: PluginEnvironmentSyncInParams,
  remoteCwd: string,
  options: SyncOptions = {},
): Promise<PluginEnvironmentSyncResult> {
  const ctx = context(remoteCwd, options);
  validateOperations(params.operations, "in", ctx);
  const operations: PluginEnvironmentSyncResult["operations"] = [];
  for (const operation of params.operations) {
    const counts = await syncInOperation(t, operation, ctx);
    await runPostUploadCommands(t, operation.postUploadCommands ?? [], ctx);
    operations.push({ operationId: operation.operationId, ...counts });
  }
  return { operations };
}

export async function syncOut(
  t: SyncTransport,
  params: PluginEnvironmentSyncOutParams,
  remoteCwd: string,
  options: SyncOptions = {},
): Promise<PluginEnvironmentSyncResult> {
  const ctx = context(remoteCwd, options);
  validateOperations(params.operations, "out", ctx);
  const operations: PluginEnvironmentSyncResult["operations"] = [];
  for (const operation of params.operations) {
    operations.push({ operationId: operation.operationId, ...await syncOutOperation(t, operation, ctx) });
  }
  return { operations };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

interface Context {
  remoteCwd: string;
  roots: string[];
  rootRealpaths: Array<string | null>;
  timeoutMs: number;
  maxOutputBytes: number;
}

interface Counts { filesTransferred: number; bytesTransferred: number }

function context(remoteCwd: string, options: SyncOptions): Context {
  const roots = (options.roots ?? [remoteCwd]).map((root) => path.posix.normalize(root));
  for (const root of [remoteCwd, ...roots]) assertRemotePathShape(root, "root");
  return {
    remoteCwd: path.posix.normalize(remoteCwd),
    roots,
    rootRealpaths: roots.map((_, index) => options.rootRealpaths?.[index] ?? null),
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
  };
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function octal(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(3, "0");
}

function scratchName(suffix = ""): string {
  return `${SCRATCH_PREFIX}-${randomUUID()}${suffix}`;
}

function assertRemotePathShape(candidate: string, label: string): void {
  if (
    typeof candidate !== "string" ||
    !path.posix.isAbsolute(candidate) ||
    candidate.includes("\0") ||
    candidate.split("/").includes("..")
  ) {
    throw new Error(`Upstash Box sync ${label} path is not a confined absolute path: ${String(candidate)}`);
  }
}

function isWithin(root: string, candidate: string): boolean {
  if (root === "/") return true;
  return candidate === root || candidate.startsWith(`${root}/`);
}

/** Lexical confinement on the host, before any byte moves. */
export function assertRemotePathConfined(roots: string[], candidate: string, label: string): void {
  assertRemotePathShape(candidate, label);
  const normalized = path.posix.normalize(candidate);
  if (!roots.some((root) => isWithin(root, normalized))) {
    throw new Error(`Upstash Box sync ${label} path escapes the allowed sandbox roots: ${candidate}`);
  }
}

function validateOperations(operations: PluginSyncOperation[], direction: "in" | "out", ctx: Context): void {
  if (!Array.isArray(operations)) throw new Error("Upstash Box sync requires an operations array.");
  for (const operation of operations) {
    if (!operation || typeof operation.operationId !== "string") throw new Error("Upstash Box sync operation is missing its id.");
    for (const mapping of operation.files ?? []) {
      if (mapping.kind !== "file" && mapping.kind !== "directory") {
        throw new Error(`Unsupported Upstash Box sync mapping kind: ${String(mapping.kind)}`);
      }
      const host = direction === "in" ? mapping.sourcePath : mapping.targetPath;
      const remote = direction === "in" ? mapping.targetPath : mapping.sourcePath;
      if (typeof host !== "string" || !path.isAbsolute(host) || host.includes("\0")) {
        throw new Error(`Upstash Box sync requires an absolute host path: ${String(host)}`);
      }
      if (direction === "out" && mapping.followSymlinks) {
        // A dereferenced link leaves only plain bytes in the archive, so the
        // host cannot tell where they came from, and a check done before the
        // archive cannot hold while processes in the box keep running. No
        // Paperclip export asks for it, so it is refused rather than raced.
        throw new Error("Upstash Box syncOut does not follow symlinks: links are exported as links.");
      }
      assertRemotePathConfined(ctx.roots, remote, direction === "in" ? "target" : "source");
      if (mapping.mode != null && (!Number.isInteger(mapping.mode) || mapping.mode < 0 || mapping.mode > 0o7777)) {
        throw new Error(`Invalid Upstash Box sync file mode: ${String(mapping.mode)}`);
      }
    }
    const commands = operation.postUploadCommands ?? [];
    if (direction === "out" && commands.length > 0) {
      throw new Error("Upstash Box syncOut does not run post-upload commands.");
    }
    for (const command of commands) {
      if (typeof command.command !== "string") throw new Error("Upstash Box post-upload command must be a string.");
      assertRemotePathConfined(ctx.roots, command.cwd ?? ctx.remoteCwd, "post-upload command cwd");
      if (command.timeoutMs != null && (!Number.isInteger(command.timeoutMs) || command.timeoutMs < 1)) {
        throw new Error(`Invalid Upstash Box post-upload command timeout: ${String(command.timeoutMs)}`);
      }
    }
  }
}

/**
 * Shell preamble: `_pc_resolve` (realpath, else readlink -f; fail closed with
 * exit 40 when neither exists), `_pc_inside <resolved>` (inside one of the
 * resolved roots), and `_pc_confine_ancestor <path>` (resolve the deepest
 * existing ancestor and confine it BEFORE `mkdir -p` can follow a planted
 * symlink out of the roots).
 */
function preamble(roots: string[], rootRealpaths: Array<string | null> = []): string[] {
  const lines = [
    'if command -v realpath >/dev/null 2>&1; then _pc_resolve() { realpath -- "$1"; };',
    'elif command -v readlink >/dev/null 2>&1; then _pc_resolve() { readlink -f -- "$1"; };',
    'else echo "no path canonicalizer available" >&2; exit 40; fi',
  ];
  // A root that does not exist yet resolves through its deepest existing
  // ancestor, so a planted symlink above it is still followed and checked.
  lines.push(
    "_pc_resolve_root() {",
    '  _pc_x=$1; _pc_rest=""',
    '  while [ ! -e "$_pc_x" ] && [ ! -L "$_pc_x" ]; do _pc_rest="/$(basename "$_pc_x")$_pc_rest"; _pc_x=$(dirname "$_pc_x"); done',
    '  _pc_y=$(_pc_resolve "$_pc_x") || return 1',
    '  [ "$_pc_y" = / ] && [ -n "$_pc_rest" ] && _pc_y=""',
    '  printf \'%s%s\\n\' "$_pc_y" "$_pc_rest"',
    "}",
  );
  roots.forEach((root, index) => {
    lines.push(`_pc_root${index}=$(_pc_resolve_root ${shellQuote(root)}) || { echo "cannot resolve root ${index}" >&2; exit 41; }`);
    const pinned = rootRealpaths[index];
    if (pinned) {
      lines.push(`[ "$_pc_root${index}" = ${shellQuote(pinned)} ] || { echo ${shellQuote(`workspace root changed: ${root} no longer resolves to ${pinned}`)} >&2; exit 42; }`);
    }
  });
  lines.push("_pc_inside() {");
  roots.forEach((_, index) => {
    lines.push(`  [ "$_pc_root${index}" = / ] && return 0`);
    lines.push(`  case "$1/" in "$_pc_root${index}"/*) return 0 ;; esac`);
  });
  lines.push("  return 1", "}");
  lines.push(
    "_pc_confine_ancestor() {",
    '  _pc_a=$1',
    '  while [ ! -e "$_pc_a" ] && [ ! -L "$_pc_a" ]; do',
    // A missing root is created by `mkdir -p` below; it resolved above.
    `    case "$_pc_a" in ${roots.map(shellQuote).join("|")}) return 0 ;; esac`,
    '    _pc_p=$(dirname "$_pc_a")',
    '    [ "$_pc_p" = "$_pc_a" ] && break',
    '    _pc_a=$_pc_p',
    "  done",
    '  _pc_ar=$(_pc_resolve "$_pc_a") || return 42',
    '  _pc_inside "$_pc_ar" || return 42',
    "}",
  );
  return lines;
}

const ESCAPE = (what: string) => `{ echo ${shellQuote(`path escapes the allowed sandbox roots: ${what}`)} >&2; exit 42; }`;

async function execOk(t: SyncTransport, script: string, timeoutMs: number, label: string): Promise<SyncExecResult> {
  const result = await t.exec(script, { timeoutMs });
  if (result.exitCode !== 0) {
    const detail = (result.stderr || "").trim().slice(-2000);
    throw new Error(`Upstash Box ${label} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`);
  }
  return result;
}

async function bestEffortRemove(t: SyncTransport, remotePath: string): Promise<void> {
  await t.exec(`rm -rf -- ${shellQuote(remotePath)}`, { timeoutMs: 60_000 }).catch(() => undefined);
}

async function withHostTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-upstash-sync-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Count non-directory entries, skipping names the transfer leaves out. */
async function countHostFiles(root: string, exclude?: string[], skipAppleDouble = true): Promise<number> {
  const excluded = new Set(exclude ?? []);
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (excluded.has(entry.name) || (skipAppleDouble && entry.name.startsWith("._"))) continue;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name));
      else total += 1;
    }
  };
  await walk(root);
  return total;
}

interface RunResult { code: number | null; signal: NodeJS.Signals | null; stderr: string }

function hostTarEnv(): NodeJS.ProcessEnv {
  return { ...process.env, COPYFILE_DISABLE: "1" };
}

async function runHostTar(args: string[], opts: { stdout?: NodeJS.WritableStream } = {}): Promise<void> {
  const child = spawn("tar", args, { env: hostTarEnv(), stdio: ["ignore", opts.stdout ? "pipe" : "ignore", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => { if (stderr.length < 16_384) stderr += chunk.toString("utf8"); });
  const closed = new Promise<RunResult>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stderr }));
  });
  if (opts.stdout) await pipeline(child.stdout!, opts.stdout as NodeJS.WritableStream);
  const result = await closed;
  if (result.code !== 0) throw new Error(`host tar ${args[0]} failed (${result.signal ?? result.code}): ${result.stderr.trim()}`);
}

let hostTarIsBsdCache: Promise<boolean> | null = null;
function hostTarIsBsd(): Promise<boolean> {
  hostTarIsBsdCache ??= new Promise((resolve) => {
    const child = spawn("tar", ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    child.once("error", () => resolve(false));
    child.once("close", () => resolve(out.includes("bsdtar")));
  });
  return hostTarIsBsdCache;
}

// ---------------------------------------------------------------------------
// Inbound (host -> box)
// ---------------------------------------------------------------------------

/**
 * Pack a host directory exactly like the runtime fallback's
 * `createTarballFromDirectory` (top-level entries by name, `._*` excluded,
 * `--no-xattrs`, `-h` for followSymlinks) and gzip it at level 1.
 */
export async function createHostDirectoryArchive(input: {
  localDir: string;
  archivePath: string;
  exclude?: string[];
  followSymlinks?: boolean;
}): Promise<void> {
  const entries = (await fs.readdir(input.localDir)).sort((left, right) => left.localeCompare(right));
  const output = createWriteStream(input.archivePath, { flags: "wx", mode: 0o600 });
  const gzip = zlib.createGzip({ level: 1 });
  const done = pipeline(gzip, output);
  if (entries.length === 0) {
    gzip.end(Buffer.alloc(1024));
    await done;
    return;
  }
  const excludeArgs = ["._*", ...(input.exclude ?? [])].flatMap((entry) => ["--exclude", entry]);
  try {
    await runHostTar([
      "-c", "--no-xattrs", ...(input.followSymlinks ? ["-h"] : []), "-f", "-", "-C", input.localDir, ...excludeArgs, "--", ...entries,
    ], { stdout: gzip });
  } finally {
    await done.catch(() => undefined);
  }
  await done;
}

interface UploadPiece {
  /** Box path the joined piece occupies inside the scratch dir. */
  remotePath: string;
  size: number;
  /** Ordered remote part paths that `cat` re-joins into `remotePath` (absent: uploaded whole). */
  parts?: string[];
}

/**
 * Upload pieces in batches of at most {@link UPLOAD_BATCH_BYTES}. A piece
 * larger than one batch is cut into part files on the host and re-joined in
 * the box, so the SDK never buffers more than one batch.
 */
async function uploadPieces(
  t: SyncTransport,
  pieces: Array<{ localPath: string; remotePath: string; size: number }>,
  hostTmp: string,
): Promise<UploadPiece[]> {
  const planned: UploadPiece[] = [];
  let batch: Array<{ localPath: string; remotePath: string }> = [];
  let batchBytes = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    await t.upload(batch);
    for (const entry of batch) if (entry.localPath.startsWith(`${hostTmp}${path.sep}part-`)) await fs.rm(entry.localPath, { force: true });
    batch = [];
    batchBytes = 0;
  };
  const add = async (localPath: string, remotePath: string, size: number) => {
    if (batchBytes + size > UPLOAD_BATCH_BYTES) await flush();
    batch.push({ localPath, remotePath });
    batchBytes += size;
  };
  for (const piece of pieces) {
    if (piece.size <= UPLOAD_BATCH_BYTES) {
      await add(piece.localPath, piece.remotePath, piece.size);
      planned.push({ remotePath: piece.remotePath, size: piece.size });
      continue;
    }
    const parts: string[] = [];
    for (let offset = 0, index = 0; offset < piece.size; offset += UPLOAD_BATCH_BYTES, index += 1) {
      const length = Math.min(UPLOAD_BATCH_BYTES, piece.size - offset);
      const partLocal = path.join(hostTmp, `part-${randomUUID()}`);
      await pipeline(
        createReadStream(piece.localPath, { start: offset, end: offset + length - 1 }),
        createWriteStream(partLocal, { flags: "wx", mode: 0o600 }),
      );
      const partRemote = `${piece.remotePath}.part${index}`;
      await add(partLocal, partRemote, length);
      parts.push(partRemote);
    }
    planned.push({ remotePath: piece.remotePath, size: piece.size, parts });
  }
  await flush();
  return planned;
}

/** The path whose deepest existing ancestor must be confined, and the final target expression. */
function targetParts(ctx: Context, mapping: PluginSyncFileMapping): { confine: string; isRoot: boolean } {
  const normalized = path.posix.normalize(mapping.targetPath);
  // A directory mapping onto a root itself confines the root, not its parent.
  const isRoot = mapping.kind === "directory" && ctx.roots.includes(normalized);
  return { confine: isRoot ? normalized : path.posix.dirname(normalized), isRoot };
}

async function syncInOperation(t: SyncTransport, operation: PluginSyncOperation, ctx: Context): Promise<Counts> {
  const mappings = operation.files ?? [];
  if (mappings.length === 0) return { filesTransferred: 0, bytesTransferred: 0 };
  return withHostTempDir(async (hostTmp) => {
    const scratch = path.posix.join(BOX_SCRATCH_PARENT, scratchName());
    let filesTransferred = 0;
    let bytesTransferred = 0;
    const pieces: Array<{ localPath: string; remotePath: string; size: number }> = [];
    for (const [index, mapping] of mappings.entries()) {
      if (mapping.kind === "file") {
        const stat = await fs.stat(mapping.sourcePath);
        if (!stat.isFile()) throw new Error(`Upstash Box syncIn source is not a regular file: ${mapping.sourcePath}`);
        pieces.push({ localPath: mapping.sourcePath, remotePath: `${scratch}/f${index}`, size: stat.size });
        filesTransferred += 1;
      } else {
        const archivePath = path.join(hostTmp, `d${index}.tar.gz`);
        await createHostDirectoryArchive({
          localDir: mapping.sourcePath, archivePath, exclude: mapping.exclude, followSymlinks: mapping.followSymlinks,
        });
        pieces.push({ localPath: archivePath, remotePath: `${scratch}/d${index}.tar.gz`, size: (await fs.stat(archivePath)).size });
        filesTransferred += await countHostFiles(mapping.sourcePath, mapping.exclude);
      }
    }
    for (const piece of pieces) bytesTransferred += piece.size;

    let placed = false;
    try {
      const uploaded = await uploadPieces(t, pieces, hostTmp);
      const script: string[] = [
        ...preamble(ctx.roots, ctx.rootRealpaths),
        `_pc_scratch=${shellQuote(scratch)}`,
        `trap 'rm -rf -- "$_pc_scratch"' EXIT`,
      ];
      // Re-join split pieces and check every piece arrived whole.
      for (const piece of uploaded) {
        const quoted = shellQuote(piece.remotePath);
        if (piece.parts) {
          script.push(`cat -- ${piece.parts.map(shellQuote).join(" ")} > ${quoted} || { echo "join failed" >&2; exit 43; }`);
          script.push(`rm -f -- ${piece.parts.map(shellQuote).join(" ")}`);
        }
        script.push(`[ "$(wc -c < ${quoted} | tr -d ' ')" = ${piece.size} ] || { echo "uploaded size mismatch" >&2; exit 43; }`);
      }
      mappings.forEach((mapping, index) => {
        const { confine, isRoot } = targetParts(ctx, mapping);
        script.push(
          `_pc_confine_ancestor ${shellQuote(confine)} || ${ESCAPE(mapping.targetPath)}`,
          `mkdir -p -- ${shellQuote(confine)} || { echo "mkdir failed" >&2; exit 46; }`,
          `_pc_dir=$(_pc_resolve ${shellQuote(confine)}) || ${ESCAPE(mapping.targetPath)}`,
          `_pc_inside "$_pc_dir" || ${ESCAPE(mapping.targetPath)}`,
        );
        const base = shellQuote(path.posix.basename(mapping.targetPath));
        if (mapping.kind === "file") {
          const temp = shellQuote(scratchName());
          script.push(
            `_pc_t="$_pc_dir"/${base}`,
            `if [ -d "$_pc_t" ] && [ ! -L "$_pc_t" ]; then echo "file target is a directory" >&2; exit 44; fi`,
            `_pc_tmp="$_pc_dir"/${temp}`,
            // Same-directory temp: the closing mv is an atomic rename.
            `mv -f -- ${shellQuote(`${scratch}/f${index}`)} "$_pc_tmp" || { echo "stage failed" >&2; exit 44; }`,
            ...(mapping.mode != null ? [`chmod ${octal(mapping.mode)} "$_pc_tmp" || { rm -f -- "$_pc_tmp"; echo "chmod failed" >&2; exit 48; }`] : []),
            // mv onto a symlink to a directory would move INTO it; drop the link first.
            `if [ -L "$_pc_t" ]; then rm -f -- "$_pc_t"; fi`,
            `mv -f -- "$_pc_tmp" "$_pc_t" || { rm -f -- "$_pc_tmp"; echo "rename failed" >&2; exit 44; }`,
          );
        } else {
          script.push(
            isRoot ? `_pc_t="$_pc_dir"` : `_pc_t="$_pc_dir"/${base}`,
            // Destroy-then-replace, as the fallback does.
            `rm -rf -- "$_pc_t" && mkdir -p -- "$_pc_t" || { echo "replace failed" >&2; exit 46; }`,
            `gzip -dc < ${shellQuote(`${scratch}/d${index}.tar.gz`)} | tar -xpf - --no-same-owner -C "$_pc_t" || { echo "extract failed" >&2; exit 43; }`,
            ...(mapping.mode != null ? [`chmod ${octal(mapping.mode)} "$_pc_t" || { echo "chmod failed" >&2; exit 48; }`] : []),
          );
        }
      });
      await execOk(t, script.join("\n"), ctx.timeoutMs, "syncIn placement");
      placed = true;
    } finally {
      // The placement script's trap removes the scratch dir on every exit once
      // it starts; this covers a failed upload or a script that never ran.
      if (!placed) await bestEffortRemove(t, scratch);
    }
    return { filesTransferred, bytesTransferred };
  });
}

/**
 * Run the operation's post-upload commands after its files land: in order,
 * fail-fast, each executed verbatim by `/bin/sh -c` inside its confined cwd.
 */
async function runPostUploadCommands(t: SyncTransport, commands: PluginPostUploadCommand[], ctx: Context): Promise<void> {
  for (const command of commands) {
    const cwd = command.cwd ?? ctx.remoteCwd;
    const script = [
      ...preamble(ctx.roots, ctx.rootRealpaths),
      `_pc_cwd=$(_pc_resolve ${shellQuote(cwd)}) || ${ESCAPE(cwd)}`,
      `_pc_inside "$_pc_cwd" || ${ESCAPE(cwd)}`,
      `cd -- "$_pc_cwd" || { echo "cd failed" >&2; exit 46; }`,
      `exec /bin/sh -c ${shellQuote(command.command)}`,
    ].join("\n");
    await execOk(t, script, command.timeoutMs ?? ctx.timeoutMs, "post-upload command");
  }
}

// ---------------------------------------------------------------------------
// Outbound (box -> host)
// ---------------------------------------------------------------------------

class UnsafeArchiveError extends Error {}

/** Shell lines that tar `sourcePath` into `archive` (gzip applied separately). */
function directoryTarLines(mapping: PluginSyncFileMapping, archive: string): string[] {
  const scratchRelative = [archive, `${archive}.gz`].flatMap((file) => {
    const relative = path.posix.relative(mapping.sourcePath, file);
    return relative && !relative.startsWith("../") && !path.posix.isAbsolute(relative) ? [relative] : [];
  });
  const excludes = [...(mapping.preserveSourceEntries ? scratchRelative : ["._*", `${SCRATCH_PREFIX}*`]), ...(mapping.exclude ?? [])];
  const literal = [...new Set(excludes.map((entry) => entry.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "")))];
  const excludeFlags = (mapping.preserveSourceEntries ? "--anchored --no-wildcards " : "") +
    (mapping.preserveSourceEntries
      ? literal.flatMap((entry) => [entry, `./${entry}`])
      : excludes.flatMap((entry) => [entry, `${entry.replace(/\/$/, "")}/*`]))
      .map((entry) => `--exclude ${shellQuote(entry)}`).join(" ");
  const qa = shellQuote(archive);
  return [
    "set -- *",
    'if [ "$#" -eq 1 ] && [ "$1" = "*" ] && [ ! -e "$1" ] && [ ! -L "$1" ]; then set --; fi',
    'for _pc_e in .[!.]* ..?*; do [ -e "$_pc_e" ] || [ -L "$_pc_e" ] || continue; set -- "$@" "$_pc_e"; done',
    `if [ "$#" -eq 0 ]; then dd if=/dev/zero of=${qa} bs=1024 count=1 2>/dev/null; ` +
      `else tar -c --no-xattrs ${excludeFlags} -f ${qa} -- "$@"; fi || { echo "tar failed" >&2; exit 43; }`,
  ];
}

interface ManifestEntry { name: string; size: number; sha256: string | null }

function buildExportScript(
  operation: PluginSyncOperation,
  scratch: string,
  ctx: Context,
): string {
  const script = [
    ...preamble(ctx.roots, ctx.rootRealpaths),
    `_pc_scratch=${shellQuote(scratch)}`,
    `trap '_pc_rc=$?; [ "$_pc_rc" -eq 0 ] || rm -rf -- "$_pc_scratch"' EXIT`,
    `mkdir -m 700 -- "$_pc_scratch" || { echo "scratch mkdir failed" >&2; exit 46; }`,
  ];
  const names: string[] = [];
  operation.files.forEach((mapping, index) => {
    const source = mapping.sourcePath;
    script.push(
      `_pc_s=$(_pc_resolve ${shellQuote(source)}) || { echo ${shellQuote(`cannot resolve source: ${source}`)} >&2; exit 45; }`,
      `_pc_inside "$_pc_s" || ${ESCAPE(source)}`,
    );
    // The check and the read must refer to the same filesystem object, not to
    // two lookups of one path that the box could swap in between. So the shell
    // first enters the directory (cd -P holds it as the working directory) and
    // checks where that directory really is (pwd -P); everything after is
    // relative to it, so a swap of the source path or an ancestor no longer
    // changes what is read.
    if (mapping.kind === "file") {
      const snapshot = `${scratch}/f${index}`;
      script.push(
        `cd -P -- "$(dirname -- "$_pc_s")" || { echo "cd failed" >&2; exit 46; }`,
        `_pc_here=$(pwd -P) || exit 46`,
        `_pc_inside "$_pc_here" || ${ESCAPE(source)}`,
        `_pc_name=$(basename -- "$_pc_s")`,
        `[ -L "./$_pc_name" ] && { echo "source replaced by a symlink" >&2; exit 45; }`,
        `[ -f "./$_pc_name" ] || { echo ${shellQuote(`source is not a regular file: ${source}`)} >&2; exit 45; }`,
        // Open once, check the opened object, and copy from that same open file.
        // On Linux (the box) /proc names the object behind the descriptor.
        `exec 3< "./$_pc_name" || { echo "open failed" >&2; exit 45; }`,
        `if [ -d "/proc/$$/fd" ]; then`,
        `  _pc_open=$(readlink "/proc/$$/fd/3") || { echo "cannot inspect the opened source" >&2; exit 45; }`,
        `  [ -f "/proc/$$/fd/3" ] || { echo ${shellQuote(`source is not a regular file: ${source}`)} >&2; exit 45; }`,
        `  _pc_inside "$_pc_open" || ${ESCAPE(source)}`,
        `fi`,
        `cat <&3 > ${shellQuote(snapshot)} || { echo "snapshot copy failed" >&2; exit 43; }`,
        `exec 3<&-`,
        "cd /",
      );
      names.push(`f${index}`);
    } else {
      const archive = `${scratch}/d${index}.tar`;
      script.push(
        `[ -d "$_pc_s" ] || { echo ${shellQuote(`source is not a directory: ${source}`)} >&2; exit 45; }`,
        `cd -P -- "$_pc_s" || { echo "cd failed" >&2; exit 46; }`,
        `_pc_here=$(pwd -P) || exit 46`,
        `_pc_inside "$_pc_here" || ${ESCAPE(source)}`,
        ...directoryTarLines(mapping, archive),
        `gzip -1 -- ${shellQuote(archive)} || { echo "gzip failed" >&2; exit 43; }`,
        "cd /",
      );
      names.push(`d${index}.tar.gz`);
    }
  });
  script.push('if command -v sha256sum >/dev/null 2>&1; then _pc_sum() { sha256sum < "$1" | cut -c1-64; }; else _pc_sum() { echo -; }; fi');
  for (const name of names) {
    const file = shellQuote(`${scratch}/${name}`);
    script.push(`printf '${MANIFEST_TAG} %s %s %s\\n' ${shellQuote(name)} "$(wc -c < ${file} | tr -d ' ')" "$(_pc_sum ${file})"`);
  }
  return script.join("\n");
}

function parseManifest(stdout: string): Map<string, ManifestEntry> {
  const entries = new Map<string, ManifestEntry>();
  for (const line of stdout.split("\n")) {
    const match = line.trim().match(new RegExp(`^${MANIFEST_TAG} (\\S+) (\\d+) ([0-9a-f]{64}|-)$`));
    if (!match) continue;
    entries.set(match[1], { name: match[1], size: Number(match[2]), sha256: match[3] === "-" ? null : match[3] });
  }
  return entries;
}

/**
 * Pull `remotePath` (exactly `entry.size` bytes) into a NEW local file opened
 * `wx` with mode 0600, with up to four ranged reads in flight. Checks every
 * chunk's length and the whole file's sha256 before returning.
 */
async function pullFile(t: SyncTransport, remotePath: string, localPath: string, entry: ManifestEntry): Promise<void> {
  const handle = await fs.open(localPath, "wx", 0o600);
  try {
    const offsets: number[] = [];
    for (let offset = 0; offset < entry.size; offset += READ_CHUNK_BYTES) offsets.push(offset);
    // Each chunk is written at its offset as soon as it arrives and is not kept,
    // so memory holds at most READ_CONCURRENCY chunks however slow one read is.
    // The digest is checked afterwards in one streaming pass over the file.
    let next = 0;
    let failed: unknown = null;
    const worker = async () => {
      while (failed === null && next < offsets.length) {
        const index = next++;
        const offset = offsets[index];
        const length = Math.min(READ_CHUNK_BYTES, entry.size - offset);
        const bytes = await t.readRange(remotePath, offset, length);
        if (bytes.byteLength !== length) {
          throw new Error(`Upstash Box syncOut read returned ${bytes.byteLength} bytes at offset ${offset}, expected ${length}`);
        }
        await handle.write(bytes, 0, bytes.byteLength, offset);
      }
    };
    await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, offsets.length) }, () => worker().catch((error) => {
      failed ??= error;
    })));
    if (failed !== null) throw failed;
    await handle.sync().catch(() => undefined);
  } finally {
    await handle.close();
  }
  if ((await fs.stat(localPath)).size !== entry.size) throw new Error("Upstash Box syncOut transfer size mismatch.");
  if (entry.sha256 && (await sha256OfFile(localPath)) !== entry.sha256) throw new Error("Upstash Box syncOut transfer digest mismatch.");
}

async function sha256OfFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Gunzip with a hard cap on expanded bytes (decompression-bomb guard). */
async function gunzipBounded(source: string, destination: string, maxBytes: number): Promise<number> {
  let written = 0;
  const guard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += chunk.length;
      if (written > maxBytes) callback(new Error(`Upstash Box syncOut archive expands beyond the ${maxBytes}-byte limit.`));
      else callback(null, chunk);
    },
  });
  await pipeline(createReadStream(source), zlib.createGunzip(), guard, createWriteStream(destination, { flags: "wx", mode: 0o600 }));
  return written;
}

function posixPathEscapes(relative: string): boolean {
  const normalized = path.posix.normalize(relative);
  return normalized === ".." || normalized.startsWith("../") || path.posix.isAbsolute(normalized);
}

/**
 * Parse one `tar -tvf` line (GNU/busybox or bsdtar dialect) into its type flag
 * and trailing name field. Device entries (`major,minor` size column) match
 * neither shape. Null means unparseable: callers fail closed.
 */
export function parseTarVerboseListingLine(line: string): { typeFlag: string; rest: string } | null {
  const gnu = line.match(/^(\S+)\s+\S+\/\S+\s+\d+\s+\S+\s+\S+\s+(.*)$/);
  if (gnu) return { typeFlag: gnu[1][0], rest: gnu[2] };
  const bsd = line.match(/^(\S+)\s+\d+\s+\S+\s+\S+\s+\d+\s+\S+\s+\d{1,2}\s+(?:\d{4}|\d{1,2}:\d{2}(?::\d{2})?)\s+(.*)$/);
  if (bsd) return { typeFlag: bsd[1][0], rest: bsd[2] };
  return null;
}

/** Split `<name><delimiter><target>` exactly once; ambiguous fields return null. */
export function splitLinkEntryOnce(field: string, delimiter: string): { name: string; target: string } | null {
  const first = field.indexOf(delimiter);
  if (first === -1 || field.indexOf(delimiter, first + delimiter.length) !== -1) return null;
  return { name: field.slice(0, first), target: field.slice(first + delimiter.length) };
}

function assertListingLineSafe(line: string, rejectSpecialModes: boolean): void {
  if (line.trim().length === 0) return;
  const parsed = parseTarVerboseListingLine(line);
  if (!parsed) throw new UnsafeArchiveError(`Upstash Box syncOut refusing an archive with an unparseable entry: ${line}`);
  if (!["-", "d", "l", "h"].includes(parsed.typeFlag)) {
    throw new UnsafeArchiveError(`Upstash Box syncOut refusing an archive with a special file: ${line}`);
  }
  if (rejectSpecialModes && /[sStT]/.test(line.trimStart().slice(0, 10))) {
    throw new Error("Upstash Box syncOut source preservation does not support special mode bits");
  }
  let name = parsed.rest;
  let linkTarget: string | null = null;
  if (parsed.typeFlag === "l" || parsed.typeFlag === "h") {
    const split = splitLinkEntryOnce(name, parsed.typeFlag === "l" ? " -> " : " link to ");
    if (!split) throw new UnsafeArchiveError(`Upstash Box syncOut refusing an ambiguous link entry: ${line}`);
    name = split.name;
    linkTarget = split.target;
  }
  const cleanName = name.replace(/\/+$/, "");
  if (cleanName.length > 0 && (posixPathEscapes(cleanName) || cleanName.includes("\\"))) {
    throw new UnsafeArchiveError(`Upstash Box syncOut refusing an archive member that escapes the target: ${name}`);
  }
  if (linkTarget !== null) {
    const escapes = path.posix.isAbsolute(linkTarget) || linkTarget.includes("\\") ||
      posixPathEscapes(path.posix.join(path.posix.dirname(cleanName), linkTarget)) ||
      (parsed.typeFlag === "h" && posixPathEscapes(linkTarget));
    if (escapes) {
      throw new UnsafeArchiveError(`Upstash Box syncOut refusing a link that escapes the target: ${name} -> ${linkTarget}`);
    }
  }
}

const LISTING_MAX_LINE_BYTES = 64 * 1024;
const LISTING_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const LISTING_MAX_ENTRIES = 250_000;

/**
 * Validate a box-authored tarball before host-side tar writes a byte: every
 * member stays inside the target, every link target resolves inside it, and
 * only regular files, directories and links appear. Streams the listing with
 * bounded memory.
 */
export async function assertArchiveSafe(archivePath: string, rejectSpecialModes = false): Promise<void> {
  const rawMacEntries = rejectSpecialModes && process.platform === "darwin" && await hostTarIsBsd();
  // -P lists names and link targets as stored: without it GNU tar strips a leading "../" from
  // hard link targets in the listing, hiding exactly the escape this check exists to catch.
  const child = spawn("tar", ["-tvPf", archivePath, ...(rawMacEntries ? ["--options=!mac-ext"] : [])], {
    env: hostTarEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 16_384) stderr += chunk.toString("utf8"); });
  const closed = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    child.once("close", (code) => resolve({ code }));
  });
  let pending = Buffer.alloc(0);
  let total = 0;
  let entries = 0;
  const check = (line: Buffer) => {
    if (++entries > LISTING_MAX_ENTRIES) throw new Error("Upstash Box syncOut archive has too many entries.");
    assertListingLineSafe(line.toString("utf8"), rejectSpecialModes);
  };
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > LISTING_MAX_TOTAL_BYTES) throw new Error("Upstash Box syncOut archive listing exceeds its byte limit.");
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        if (pending.length + end - start > LISTING_MAX_LINE_BYTES) throw new Error("Upstash Box syncOut archive entry name is too long.");
        pending = Buffer.concat([pending, chunk.subarray(start, end)]);
        if (newline < 0) break;
        check(pending);
        pending = Buffer.alloc(0);
        start = newline + 1;
      }
    }
    if (pending.length > 0) check(pending);
  } catch (error) {
    child.kill("SIGKILL");
    await closed;
    throw error;
  }
  const result = await closed;
  if (result.error) throw result.error;
  if (result.code !== 0) throw new Error(`Upstash Box syncOut archive listing failed (${result.code}): ${stderr.trim()}`);
}

async function extractHostArchive(archivePath: string, localDir: string, preserveSourceEntries: boolean | undefined, mode?: number): Promise<void> {
  await fs.mkdir(localDir, { recursive: true, mode: mode ?? 0o777 });
  if ((await fs.lstat(localDir)).isSymbolicLink()) throw new Error("Upstash Box syncOut target directory cannot be a symlink.");
  const bsd = await hostTarIsBsd();
  await runHostTar([
    "-xf", archivePath, "-C", localDir,
    ...(preserveSourceEntries ? ["-p", "--no-same-owner", "--no-acls", "--no-xattrs"] : []),
    ...(preserveSourceEntries && bsd ? ["--no-fflags"] : []),
    ...(preserveSourceEntries && bsd && process.platform === "darwin" ? ["--no-mac-metadata", "--options=!mac-ext"] : []),
  ]);
  if (mode != null) await fs.chmod(localDir, mode);
}

async function syncOutOperation(t: SyncTransport, operation: PluginSyncOperation, ctx: Context): Promise<Counts> {
  const mappings = operation.files ?? [];
  if (mappings.length === 0) return { filesTransferred: 0, bytesTransferred: 0 };
  // An archive the host rejects (for example one holding a link that escapes
  // the workspace) fails the export, as on Daytona. It is not rebuilt from the
  // live tree: a rebuild would reopen nested paths after they were checked.
  return await exportOnce(t, operation, ctx);
}

async function exportOnce(t: SyncTransport, operation: PluginSyncOperation, ctx: Context): Promise<Counts> {
  const mappings = operation.files;
  const scratch = path.posix.join(BOX_SCRATCH_PARENT, scratchName());
  const hostTemps: string[] = [];
  try {
    return await withHostTempDir(async (hostTmp) => {
      const result = await execOk(t, buildExportScript(operation, scratch, ctx), ctx.timeoutMs, "syncOut export");
      const manifest = parseManifest(result.stdout);
      const pieces = mappings.map((mapping, index) => {
        const name = mapping.kind === "file" ? `f${index}` : `d${index}.tar.gz`;
        const entry = manifest.get(name);
        if (!entry) throw new Error(`Upstash Box syncOut export did not report ${name}.`);
        return { mapping, index, entry, remote: `${scratch}/${name}` };
      });
      const total = pieces.reduce((sum, piece) => sum + piece.entry.size, 0);
      if (total > ctx.maxOutputBytes) {
        throw new Error(`Upstash Box syncOut payload (${total} bytes) exceeds the ${ctx.maxOutputBytes}-byte limit.`);
      }

      // Pull and validate everything before the first target changes.
      const staged: Array<{ mapping: PluginSyncFileMapping; local: string }> = [];
      let expanded = 0;
      for (const piece of pieces) {
        if (piece.mapping.kind === "file") {
          await fs.mkdir(path.dirname(piece.mapping.targetPath), { recursive: true });
          const temp = path.join(path.dirname(piece.mapping.targetPath), scratchName());
          hostTemps.push(temp);
          await pullFile(t, piece.remote, temp, piece.entry);
          staged.push({ mapping: piece.mapping, local: temp });
        } else {
          const gz = path.join(hostTmp, `d${piece.index}.tar.gz`);
          const tar = path.join(hostTmp, `d${piece.index}.tar`);
          await pullFile(t, piece.remote, gz, piece.entry);
          expanded += await gunzipBounded(gz, tar, ctx.maxOutputBytes - expanded);
          await fs.rm(gz, { force: true });
          await assertArchiveSafe(tar, piece.mapping.preserveSourceEntries === true);
          staged.push({ mapping: piece.mapping, local: tar });
        }
      }

      let filesTransferred = 0;
      const umask = process.umask();
      for (const { mapping, local } of staged) {
        if (mapping.kind === "file") {
          // Final mode is set on the private temp, then the temp is renamed.
          await fs.chmod(local, mapping.mode ?? (0o666 & ~umask));
          await fs.rename(local, mapping.targetPath);
          filesTransferred += 1;
        } else {
          await extractHostArchive(local, mapping.targetPath, mapping.preserveSourceEntries, mapping.mode);
          filesTransferred += mapping.preserveSourceEntries
            ? await countHostFiles(mapping.targetPath, undefined, false)
            : await countHostFiles(mapping.targetPath, mapping.exclude);
        }
      }
      return { filesTransferred, bytesTransferred: total };
    });
  } finally {
    await Promise.all(hostTemps.map((temp) => fs.rm(temp, { force: true }).catch(() => undefined)));
    await bestEffortRemove(t, scratch);
  }
}
