import { randomUUID } from "node:crypto";
import { constants, copyFileSync, lstatSync, readdirSync, readlinkSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { copyFile, cp, lstat, mkdtemp, readdir, readlink, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, gzip } from "node:zlib";
import { promisify } from "node:util";
import tar from "tar-stream";

const gzipAsync = promisify(gzip);
const CONTROL_OR_SEPARATOR = /[\u0000-\u001f\u007f\\]/u;
const MAX_CHECKPOINT_PATH_BYTES = 4096;
const MAX_CHECKPOINT_SYMLINK_HOPS = 40;
const DEFAULT_CHECKPOINT_ARCHIVE_BYTES = 64 * 1024 * 1024;
const DEFAULT_CHECKPOINT_EXPANDED_BYTES = 64 * 1024 * 1024;
const DEFAULT_CHECKPOINT_ENTRIES = 20_000;

export type RemoteCheckpointRewriteLimits = {
  maxArchiveBytes: number;
  maxExpandedBytes: number;
  maxEntries: number;
};

type CheckpointSymlinkLookup = (relativePath: string) => string | null;

function pathComponents(path: string): string[] {
  return path.split("/").filter((part) => part.length > 0 && part !== ".");
}

function checkpointPathIsSafe(relativePath: string, target: string): boolean {
  return (
    typeof relativePath === "string" &&
    typeof target === "string" &&
    relativePath.length > 0 &&
    target.length > 0 &&
    Buffer.byteLength(relativePath) <= MAX_CHECKPOINT_PATH_BYTES &&
    Buffer.byteLength(target) <= MAX_CHECKPOINT_PATH_BYTES &&
    !CONTROL_OR_SEPARATOR.test(relativePath) &&
    !CONTROL_OR_SEPARATOR.test(target) &&
    !posix.isAbsolute(target)
  );
}

/** Same confinement rule as durable harness-backup archives. */
export function isConfinedCheckpointSymlink(relativePath: string, target: string): boolean {
  if (!checkpointPathIsSafe(relativePath, target)) return false;
  const resolved = posix.normalize(posix.join(posix.dirname(relativePath), target));
  return resolved !== ".." && resolved !== "." && !resolved.startsWith("../") && !posix.isAbsolute(resolved);
}

export function isConfinedCheckpointSymlinkChain(
  relativePath: string,
  target: string,
  lookup: CheckpointSymlinkLookup,
): boolean {
  if (!isConfinedCheckpointSymlink(relativePath, target)) return false;
  const pending = pathComponents(target);
  const stack = pathComponents(posix.dirname(relativePath));
  let hops = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === "..") {
      if (stack.length === 0) return false;
      stack.pop();
      continue;
    }
    stack.push(part);
    const current = stack.join("/");
    if (CONTROL_OR_SEPARATOR.test(current) || Buffer.byteLength(current) > MAX_CHECKPOINT_PATH_BYTES) return false;
    const linkTarget = lookup(current);
    if (linkTarget == null) continue;
    hops += 1;
    if (hops > MAX_CHECKPOINT_SYMLINK_HOPS || !checkpointPathIsSafe(current, linkTarget)) return false;
    stack.pop();
    pending.unshift(...pathComponents(linkTarget));
  }
  return true;
}

function localCheckpointSymlinkLookup(root: string): CheckpointSymlinkLookup {
  return (relativePath) => {
    const absolute = join(root, relativePath);
    try {
      return lstatSync(absolute).isSymbolicLink() ? readlinkSync(absolute) : null;
    } catch {
      return null;
    }
  };
}

function replaceHardlinkedFile(absolute: string): void {
  const temporary = `${absolute}.${randomUUID()}.paperclip-checkpoint-copy`;
  copyFileSync(absolute, temporary, constants.COPYFILE_EXCL);
  renameSync(temporary, absolute);
}

async function replaceHardlinkedFileAsync(absolute: string): Promise<void> {
  const temporary = `${absolute}.${randomUUID()}.paperclip-checkpoint-copy`;
  await copyFile(absolute, temporary, constants.COPYFILE_EXCL);
  await rename(temporary, absolute);
}

async function splitLocalCheckpointHardlinks(root: string): Promise<void> {
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      const metadata = await lstat(absolute);
      if (metadata.isSymbolicLink()) continue;
      if (metadata.isDirectory()) {
        pending.push(absolute);
        continue;
      }
      if (metadata.isFile() && metadata.nlink > 1) await replaceHardlinkedFileAsync(absolute);
    }
  }
}

async function localCheckpointTreeHasHardlinkedFile(root: string): Promise<boolean> {
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      const metadata = await lstat(absolute);
      if (metadata.isSymbolicLink()) continue;
      if (metadata.isDirectory()) {
        pending.push(absolute);
        continue;
      }
      if (metadata.isFile() && metadata.nlink > 1) return true;
    }
  }
  return false;
}

async function localCheckpointSymlinkLookupAsync(root: string): Promise<CheckpointSymlinkLookup> {
  const links = new Map<string, string>();
  const pending = [{ absolute: root, relative: "" }];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of await readdir(current.absolute, { withFileTypes: true })) {
      const absolute = join(current.absolute, entry.name);
      const relative = current.relative ? `${current.relative}/${entry.name}` : entry.name;
      const metadata = await lstat(absolute);
      if (metadata.isSymbolicLink()) {
        links.set(relative, await readlink(absolute));
        continue;
      }
      if (metadata.isDirectory()) pending.push({ absolute, relative });
    }
  }
  return (relativePath) => links.get(relativePath) ?? null;
}

async function assertSafeLocalCheckpointTreeAsync(
  root: string,
  options?: { allowHardlinkedFiles?: boolean },
): Promise<void> {
  const lookup = await localCheckpointSymlinkLookupAsync(root);
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const metadata = await lstat(path);
      if (metadata.isSymbolicLink()) {
        const relative = path.slice(root.length).replace(/^[/\\]/, "").split("\\").join("/");
        if (!isConfinedCheckpointSymlinkChain(relative, await readlink(path), lookup)) {
          throw new Error("runner_remote_checkpoint_unsafe_entry");
        }
        continue;
      }
      if (metadata.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (!metadata.isFile() || (!options?.allowHardlinkedFiles && metadata.nlink > 1)) {
        throw new Error("runner_remote_checkpoint_unsafe_entry");
      }
    }
  }
}

/** Copy an older saved checkpoint into a private staging tree and split hard links. */
export async function prepareLocalCheckpointRestore(
  sourcePath: string,
): Promise<{ path: string; stagingParent: string | null }> {
  await assertSafeLocalCheckpointTreeAsync(sourcePath, { allowHardlinkedFiles: true });
  if (!(await localCheckpointTreeHasHardlinkedFile(sourcePath))) {
    return { path: sourcePath, stagingParent: null };
  }
  const stagingParent = await mkdtemp(join(tmpdir(), "paperclip-checkpoint-restore-"));
  const copied = join(stagingParent, "content");
  try {
    await cp(sourcePath, copied, { recursive: true, verbatimSymlinks: true });
    await splitLocalCheckpointHardlinks(copied);
    await assertSafeLocalCheckpointTreeAsync(copied);
    return { path: copied, stagingParent };
  } catch (error) {
    await rm(stagingParent, { recursive: true, force: true });
    throw error;
  }
}

export function normalizeCheckpointArchiveName(name: string): string {
  return name.replace(/^\.\//, "").replace(/\/+$/, "");
}

export function checkpointArchiveNameIsUnsafe(name: string): boolean {
  const normalized = normalizeCheckpointArchiveName(name);
  return (
    name.includes("\0") ||
    name.startsWith("/") ||
    normalized.split("/").some((part) => part === "..")
  );
}

function checkpointHardlinkIsConfined(target: string): boolean {
  if (
    typeof target !== "string" ||
    target.length === 0 ||
    Buffer.byteLength(target) > MAX_CHECKPOINT_PATH_BYTES ||
    CONTROL_OR_SEPARATOR.test(target) ||
    posix.isAbsolute(target)
  ) {
    return false;
  }
  const resolved = posix.normalize(normalizeCheckpointArchiveName(target));
  return resolved !== ".." && !resolved.startsWith("../") && !posix.isAbsolute(resolved);
}

function expandedByteLimiter(maxExpandedBytes: number): Transform {
  let expanded = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      expanded += chunk.length;
      if (expanded > maxExpandedBytes) {
        callback(new Error("runner_remote_checkpoint_archive_expanded_too_large"));
        return;
      }
      callback(null, chunk);
    },
  });
}

/**
 * Rewrite a gzip checkpoint archive, omitting absolute or escaping symlinks and
 * special files. Hard links become regular files. Rewritten file bodies,
 * including each hard-link copy, count against maxExpandedBytes. Member-name
 * traversal still fails closed. Never follows a link.
 */
export async function omitUnsafeRemoteCheckpointEntries(
  archive: Buffer,
  limits: RemoteCheckpointRewriteLimits = {
    maxArchiveBytes: DEFAULT_CHECKPOINT_ARCHIVE_BYTES,
    maxExpandedBytes: DEFAULT_CHECKPOINT_EXPANDED_BYTES,
    maxEntries: DEFAULT_CHECKPOINT_ENTRIES,
  },
): Promise<Buffer> {
  if (archive.length > limits.maxArchiveBytes) {
    throw new Error("runner_remote_checkpoint_archive_too_large");
  }
  const kept: Array<{ header: tar.Headers; body: Buffer }> = [];
  const pendingHardlinks: Array<{ header: tar.Headers; relative: string }> = [];
  const pendingSymlinks: Array<{ header: tar.Headers; body: Buffer; relative: string; target: string }> = [];
  const symlinkTargets = new Map<string, string>();
  let entries = 0;
  let expandedBytes = 0;
  let rewrittenBytes = 0;
  const keep = (entry: { header: tar.Headers; body: Buffer }) => {
    rewrittenBytes += entry.body.length;
    if (rewrittenBytes > limits.maxExpandedBytes) {
      throw new Error("runner_remote_checkpoint_archive_expanded_too_large");
    }
    kept.push(entry);
  };
  const extract = tar.extract();
  extract.on("entry", (header, stream, next) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      expandedBytes += buffer.length;
      if (expandedBytes > limits.maxExpandedBytes) {
        stream.destroy(new Error("runner_remote_checkpoint_archive_expanded_too_large"));
        return;
      }
      chunks.push(buffer);
    });
    stream.on("error", next);
    entries += 1;
    if (entries > limits.maxEntries) {
      stream.resume();
      next(new Error("runner_remote_checkpoint_too_many_entries"));
      return;
    }
    if ((header.size ?? 0) > limits.maxExpandedBytes) {
      stream.resume();
      next(new Error("runner_remote_checkpoint_archive_expanded_too_large"));
      return;
    }
    stream.on("end", () => {
      try {
        const name = header.name ?? "";
        if (checkpointArchiveNameIsUnsafe(name)) {
          next(new Error("runner_remote_checkpoint_archive_unsafe_path"));
          return;
        }
        const relative = normalizeCheckpointArchiveName(name);
        const type = header.type ?? "file";
        const body = Buffer.concat(chunks);
        if (type === "symlink") {
          const target = header.linkname ?? "";
          if (relative) {
            pendingSymlinks.push({ header, body, relative, target });
            symlinkTargets.set(relative, target);
          }
        } else if (type === "link") {
          if (relative) pendingHardlinks.push({ header, relative });
        } else if (type === "file" || type === "directory") {
          keep({ header, body });
        }
        next();
      } catch (error) {
        next(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
  try {
    await pipeline(
      Readable.from(archive),
      createGunzip(),
      expandedByteLimiter(limits.maxExpandedBytes + limits.maxEntries * 2048),
      extract,
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("runner_")) throw error;
    throw new Error("runner_remote_checkpoint_archive_invalid");
  }
  const lookup: CheckpointSymlinkLookup = (relativePath) => symlinkTargets.get(relativePath) ?? null;
  for (const pending of pendingSymlinks) {
    if (isConfinedCheckpointSymlinkChain(pending.relative, pending.target, lookup)) {
      keep({ header: pending.header, body: pending.body });
    }
  }
  const fileBodies = new Map<string, Buffer>();
  for (const entry of kept) {
    if ((entry.header.type ?? "file") !== "file") continue;
    const relative = normalizeCheckpointArchiveName(entry.header.name ?? "");
    if (relative) fileBodies.set(relative, entry.body);
  }
  for (const pending of pendingHardlinks) {
    const targetName = normalizeCheckpointArchiveName(pending.header.linkname ?? "");
    const body = checkpointHardlinkIsConfined(pending.header.linkname ?? "")
      ? fileBodies.get(targetName)
      : undefined;
    if (!body) continue;
    keep({
      header: { ...pending.header, type: "file", size: body.length, linkname: undefined },
      body,
    });
  }
  const pack = tar.pack();
  const chunks: Buffer[] = [];
  let packedBytes = 0;
  const maxPackedBytes = limits.maxExpandedBytes + limits.maxEntries * 2048;
  const collected = pipeline(pack, async function* (source) {
    for await (const chunk of source) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      packedBytes += buffer.length;
      if (packedBytes > maxPackedBytes) {
        throw new Error("runner_remote_checkpoint_archive_expanded_too_large");
      }
      chunks.push(buffer);
    }
  });
  for (const entry of kept) {
    await new Promise<void>((resolve, reject) => {
      pack.entry(entry.header, entry.body, (error) => (error ? reject(error) : resolve()));
    });
  }
  pack.finalize();
  await collected;
  const rewritten = await gzipAsync(Buffer.concat(chunks));
  if (rewritten.length > limits.maxArchiveBytes) {
    throw new Error("runner_remote_checkpoint_archive_too_large");
  }
  return rewritten;
}

/** Walk a local checkpoint tree without following links. */
export function sanitizeLocalCheckpointTree(root: string): void {
  const lookup = localCheckpointSymlinkLookup(root);
  const pending = [{ absolute: root, relative: "" }];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of readdirSync(current.absolute, { withFileTypes: true })) {
      const absolute = join(current.absolute, entry.name);
      const relative = current.relative ? `${current.relative}/${entry.name}` : entry.name;
      const metadata = lstatSync(absolute);
      if (metadata.isSymbolicLink()) {
        if (!isConfinedCheckpointSymlinkChain(relative, readlinkSync(absolute), lookup)) unlinkSync(absolute);
        continue;
      }
      if (metadata.isDirectory()) {
        pending.push({ absolute, relative });
        continue;
      }
      if (metadata.isFile()) {
        if (metadata.nlink > 1) replaceHardlinkedFile(absolute);
        continue;
      }
      rmSync(absolute, { force: true });
    }
  }
}

export function assertSafeLocalCheckpointTree(
  root: string,
  limits?: { maxEntries: number; maxBytes: number },
  options?: { allowHardlinkedFiles?: boolean },
): void {
  const lookup = localCheckpointSymlinkLookup(root);
  const pending = [root];
  let entries = 0;
  let totalBytes = 0;
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      entries += 1;
      if (limits && entries > limits.maxEntries) {
        throw new Error("runner_remote_checkpoint_too_many_entries");
      }
      const path = join(directory, entry.name);
      const metadata = lstatSync(path);
      if (metadata.isSymbolicLink()) {
        const relative = path.slice(root.length).replace(/^[/\\]/, "").split("\\").join("/");
        if (!isConfinedCheckpointSymlinkChain(relative, readlinkSync(path), lookup)) {
          throw new Error("runner_remote_checkpoint_unsafe_entry");
        }
        continue;
      }
      if (metadata.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (!metadata.isFile() || (!options?.allowHardlinkedFiles && metadata.nlink > 1)) {
        throw new Error("runner_remote_checkpoint_unsafe_entry");
      }
      totalBytes += metadata.size;
      if (limits && totalBytes > limits.maxBytes) {
        throw new Error("runner_remote_checkpoint_expanded_too_large");
      }
    }
  }
}

export function remoteCheckpointSnapshotSanitizeCommand(snapshotPath: string): string {
  const script = [
    "const fs=require('fs'),path=require('path'),crypto=require('crypto');",
    "const root=process.argv[1];",
    "const bad=/[\\u0000-\\u001f\\u007f\\\\]/u;",
    "const parts=p=>p.split('/').filter(x=>x.length>0&&x!=='.');",
    "const safe=(rel,target)=>typeof rel==='string'&&typeof target==='string'&&rel.length>0&&target.length>0&&Buffer.byteLength(rel)<=4096&&Buffer.byteLength(target)<=4096&&!bad.test(rel)&&!bad.test(target)&&!path.posix.isAbsolute(target);",
    "const lexical=(rel,target)=>{if(!safe(rel,target))return false;const resolved=path.posix.normalize(path.posix.join(path.posix.dirname(rel),target));return resolved!=='..'&&resolved!=='.'&&!resolved.startsWith('../')&&!path.posix.isAbsolute(resolved);};",
    "const lookup=rel=>{try{const absolute=path.join(root,rel);return fs.lstatSync(absolute).isSymbolicLink()?fs.readlinkSync(absolute):null;}catch{return null;}};",
    "const confined=(rel,target)=>{if(!lexical(rel,target))return false;const pending=parts(target);const stack=parts(path.posix.dirname(rel));let hops=0;while(pending.length){const part=pending.shift();if(part==='..'){if(!stack.length)return false;stack.pop();continue;}stack.push(part);const current=stack.join('/');if(bad.test(current)||Buffer.byteLength(current)>4096)return false;const link=lookup(current);if(link==null)continue;hops+=1;if(hops>40||!safe(current,link))return false;stack.pop();pending.unshift(...parts(link));}return true;};",
    "const walk=(dir,rel)=>{",
    "for(const name of fs.readdirSync(dir)){",
    "const absolute=path.join(dir,name);",
    "const child=rel?rel+'/'+name:name;",
    "const st=fs.lstatSync(absolute);",
    "if(st.isSymbolicLink()){if(!confined(child,fs.readlinkSync(absolute)))fs.unlinkSync(absolute);continue;}",
    "if(st.isDirectory()){walk(absolute,child);continue;}",
    "if(st.isFile()){if(st.nlink>1){const tmp=absolute+'.'+crypto.randomUUID()+'.paperclip-checkpoint-copy';fs.copyFileSync(absolute,tmp,fs.constants.COPYFILE_EXCL);fs.renameSync(tmp,absolute);}continue;}",
    "fs.rmSync(absolute,{force:true});",
    "}};",
    "walk(root,'');",
  ].join("");
  return `node -e ${JSON.stringify(script)} ${JSON.stringify(snapshotPath)}`;
}

export function parseTarVerboseListingLine(line: string): { typeFlag: string; rest: string } | null {
  const gnu = line.match(/^(\S+)\s+\S+\/\S+\s+\d+\s+\S+\s+\S+\s+(.*)$/);
  if (gnu) return { typeFlag: gnu[1]![0]!, rest: gnu[2]! };
  const bsd = line.match(/^(\S+)\s+\d+\s+\S+\s+\S+\s+\d+\s+\S+\s+\d{1,2}\s+(?:\d{4}|\d{1,2}:\d{2}(?::\d{2})?)\s+(.*)$/);
  if (bsd) return { typeFlag: bsd[1]![0]!, rest: bsd[2]! };
  return null;
}

export function splitLinkEntryOnce(field: string, delimiter: string): { name: string; target: string } | null {
  const first = field.indexOf(delimiter);
  if (first === -1) return null;
  if (field.indexOf(delimiter, first + delimiter.length) !== -1) return null;
  return { name: field.slice(0, first), target: field.slice(first + delimiter.length) };
}

export function assertSafeRemoteCheckpointListing(verboseEntries: readonly string[]): void {
  const parsedEntries = verboseEntries.map((entry) => {
    const parsed = parseTarVerboseListingLine(entry);
    if (!parsed) throw new Error("runner_remote_checkpoint_archive_invalid");
    return parsed;
  });
  const symlinkTargets = new Map<string, string>();
  for (const parsed of parsedEntries) {
    if (parsed.typeFlag !== "l") continue;
    const split = splitLinkEntryOnce(parsed.rest, " -> ");
    if (!split) throw new Error("runner_remote_checkpoint_archive_unsafe_entry");
    const relative = normalizeCheckpointArchiveName(split.name);
    if (relative) symlinkTargets.set(relative, split.target);
  }
  const lookup: CheckpointSymlinkLookup = (relativePath) => symlinkTargets.get(relativePath) ?? null;
  for (const parsed of parsedEntries) {
    const type = parsed.typeFlag;
    if (type === "-" || type === "d") continue;
    if (type === "l") {
      const split = splitLinkEntryOnce(parsed.rest, " -> ");
      if (!split) throw new Error("runner_remote_checkpoint_archive_unsafe_entry");
      const relative = normalizeCheckpointArchiveName(split.name);
      if (!relative || !isConfinedCheckpointSymlinkChain(relative, split.target, lookup)) {
        throw new Error("runner_remote_checkpoint_archive_unsafe_entry");
      }
      continue;
    }
    throw new Error("runner_remote_checkpoint_archive_unsafe_entry");
  }
}
