import { copyFileSync, lstatSync, readdirSync, readlinkSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { join, posix } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, gzipSync } from "node:zlib";
import tar from "tar-stream";

const CONTROL_OR_SEPARATOR = /[\u0000-\u001f\u007f\\]/u;
const MAX_CHECKPOINT_PATH_BYTES = 4096;

/** Same confinement rule as durable harness-backup archives. */
export function isConfinedCheckpointSymlink(relativePath: string, target: string): boolean {
  if (
    typeof relativePath !== "string" ||
    typeof target !== "string" ||
    relativePath.length === 0 ||
    target.length === 0 ||
    Buffer.byteLength(relativePath) > MAX_CHECKPOINT_PATH_BYTES ||
    Buffer.byteLength(target) > MAX_CHECKPOINT_PATH_BYTES ||
    CONTROL_OR_SEPARATOR.test(relativePath) ||
    CONTROL_OR_SEPARATOR.test(target) ||
    posix.isAbsolute(target)
  ) {
    return false;
  }
  const resolved = posix.normalize(posix.join(posix.dirname(relativePath), target));
  return resolved !== ".." && resolved !== "." && !resolved.startsWith("../") && !posix.isAbsolute(resolved);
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

/**
 * Rewrite a gzip checkpoint archive, omitting absolute or escaping symlinks and
 * special files. Hard links become regular files. Member-name traversal still
 * fails closed. Never follows a link.
 */
export async function omitUnsafeRemoteCheckpointEntries(archive: Buffer): Promise<Buffer> {
  const kept: Array<{ header: tar.Headers; body: Buffer }> = [];
  const fileBodies = new Map<string, Buffer>();
  const pendingHardlinks: Array<{ header: tar.Headers; relative: string }> = [];
  const extract = tar.extract();
  extract.on("entry", (header, stream, next) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    stream.on("error", next);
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
          if (relative && isConfinedCheckpointSymlink(relative, header.linkname ?? "")) {
            kept.push({ header, body });
          }
        } else if (type === "link") {
          if (relative) pendingHardlinks.push({ header, relative });
        } else if (type === "file" || type === "directory") {
          kept.push({ header, body });
          if (type === "file" && relative) fileBodies.set(relative, body);
        }
        next();
      } catch (error) {
        next(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
  try {
    await pipeline(Readable.from(archive), createGunzip(), extract);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("runner_")) throw error;
    throw new Error("runner_remote_checkpoint_archive_invalid");
  }
  for (const pending of pendingHardlinks) {
    const targetName = normalizeCheckpointArchiveName(pending.header.linkname ?? "");
    const body = checkpointHardlinkIsConfined(pending.header.linkname ?? "")
      ? fileBodies.get(targetName)
      : undefined;
    if (!body) continue;
    kept.push({
      header: { ...pending.header, type: "file", size: body.length, linkname: undefined },
      body,
    });
  }
  const pack = tar.pack();
  const chunks: Buffer[] = [];
  const collected = pipeline(pack, async function* (source) {
    for await (const chunk of source) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  for (const entry of kept) {
    await new Promise<void>((resolve, reject) => {
      pack.entry(entry.header, entry.body, (error) => (error ? reject(error) : resolve()));
    });
  }
  pack.finalize();
  await collected;
  return gzipSync(Buffer.concat(chunks));
}

/** Walk a local checkpoint tree without following links. */
export function sanitizeLocalCheckpointTree(root: string): void {
  const pending = [{ absolute: root, relative: "" }];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of readdirSync(current.absolute, { withFileTypes: true })) {
      const absolute = join(current.absolute, entry.name);
      const relative = current.relative ? `${current.relative}/${entry.name}` : entry.name;
      const metadata = lstatSync(absolute);
      if (metadata.isSymbolicLink()) {
        if (!isConfinedCheckpointSymlink(relative, readlinkSync(absolute))) unlinkSync(absolute);
        continue;
      }
      if (metadata.isDirectory()) {
        pending.push({ absolute, relative });
        continue;
      }
      if (metadata.isFile()) {
        if (metadata.nlink > 1) {
          const temporary = `${absolute}.paperclip-checkpoint-copy`;
          copyFileSync(absolute, temporary);
          renameSync(temporary, absolute);
        }
        continue;
      }
      rmSync(absolute, { force: true });
    }
  }
}

export function assertSafeLocalCheckpointTree(
  root: string,
  limits?: { maxEntries: number; maxBytes: number },
): void {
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
        if (!isConfinedCheckpointSymlink(relative, readlinkSync(path))) {
          throw new Error("runner_remote_checkpoint_unsafe_entry");
        }
        continue;
      }
      if (metadata.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (!metadata.isFile() || metadata.nlink > 1) {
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
    "const fs=require('fs'),path=require('path');",
    "const root=process.argv[1];",
    "const bad=/[\\u0000-\\u001f\\u007f\\\\]/u;",
    "const confined=(rel,target)=>typeof rel==='string'&&typeof target==='string'&&rel.length>0&&target.length>0&&Buffer.byteLength(rel)<=4096&&Buffer.byteLength(target)<=4096&&!bad.test(rel)&&!bad.test(target)&&!path.posix.isAbsolute(target)&&(()=>{const resolved=path.posix.normalize(path.posix.join(path.posix.dirname(rel),target));return resolved!=='..'&&resolved!=='.'&&!resolved.startsWith('../')&&!path.posix.isAbsolute(resolved);})();",
    "const walk=(dir,rel)=>{",
    "for(const name of fs.readdirSync(dir)){",
    "const absolute=path.join(dir,name);",
    "const child=rel?rel+'/'+name:name;",
    "const st=fs.lstatSync(absolute);",
    "if(st.isSymbolicLink()){if(!confined(child,fs.readlinkSync(absolute)))fs.unlinkSync(absolute);continue;}",
    "if(st.isDirectory()){walk(absolute,child);continue;}",
    "if(st.isFile()){if(st.nlink>1){const tmp=absolute+'.paperclip-checkpoint-copy';fs.copyFileSync(absolute,tmp);fs.renameSync(tmp,absolute);}continue;}",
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
  for (const entry of verboseEntries) {
    const parsed = parseTarVerboseListingLine(entry);
    if (!parsed) throw new Error("runner_remote_checkpoint_archive_invalid");
    const type = parsed.typeFlag;
    if (type === "-" || type === "d") continue;
    if (type === "l") {
      const split = splitLinkEntryOnce(parsed.rest, " -> ");
      if (!split) throw new Error("runner_remote_checkpoint_archive_unsafe_entry");
      const relative = normalizeCheckpointArchiveName(split.name);
      if (!relative || !isConfinedCheckpointSymlink(relative, split.target)) {
        throw new Error("runner_remote_checkpoint_archive_unsafe_entry");
      }
      continue;
    }
    throw new Error("runner_remote_checkpoint_archive_unsafe_entry");
  }
}
