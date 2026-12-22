import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DirectoryListing } from "@paperclipai/shared";
import { forbidden, notFound, tooManyRequests, unprocessable } from "../errors.js";
import { mapWithConcurrency } from "../lib/map-with-concurrency.js";

export const DIRECTORY_LISTING_LIMIT = 1000;
const SYMLINK_CHECK_CONCURRENCY = 16;
const MAX_PATH_LENGTH = 4096;

async function resolveDirectory(requested: string): Promise<string> {
  let real: string;
  try {
    real = await fs.realpath(requested);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw notFound("Folder not found", { code: "folder_not_found" });
    if (code === "ENOTDIR") throw unprocessable("Path is not a folder", { code: "not_a_directory" });
    if (code === "EACCES" || code === "EPERM") throw forbidden("Permission denied for this folder", { code: "folder_permission_denied" });
    throw unprocessable("Folder cannot be read", { code: "folder_unreadable" });
  }
  let stat: import("node:fs").Stats;
  try {
    stat = await fs.stat(real);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw notFound("Folder not found", { code: "folder_not_found" });
    if (code === "EACCES" || code === "EPERM") throw forbidden("Permission denied for this folder", { code: "folder_permission_denied" });
    throw unprocessable("Folder cannot be read", { code: "folder_unreadable" });
  }
  if (!stat.isDirectory()) throw unprocessable("Path is not a folder", { code: "not_a_directory" });
  return real;
}

async function isDirectoryEntry(entry: import("node:fs").Dirent, fullPath: string): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  return fs.stat(fullPath).then((stat) => stat.isDirectory(), () => false);
}

const LISTING_DEADLINE_MS = 15000;
const MAX_ACTIVE_LISTINGS = 2;
let activeListings = 0;

export async function listDirectories(input: { path?: string | null; showHidden?: boolean; deadlineMs?: number }): Promise<DirectoryListing> {
  if (activeListings >= MAX_ACTIVE_LISTINGS) {
    throw tooManyRequests("Too many folder reads are still running", { code: "folder_reads_busy" });
  }
  activeListings += 1;
  const work = readListing(input).finally(() => { activeListings -= 1; });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(unprocessable("Folder took too long to read", { code: "folder_unreadable" })),
      input.deadlineMs ?? LISTING_DEADLINE_MS,
    );
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function readListing(input: { path?: string | null; showHidden?: boolean }): Promise<DirectoryListing> {
  const home = os.homedir();
  const requested = input.path && input.path.trim() ? input.path : home;
  if (requested.length > MAX_PATH_LENGTH || requested.includes("\0")) {
    throw unprocessable("Path is not valid", { code: "invalid_path" });
  }
  if (!path.isAbsolute(requested)) {
    throw unprocessable("Path must be absolute", { code: "path_not_absolute" });
  }
  const resolved = await resolveDirectory(requested);

  let dirents: import("node:fs").Dirent[];
  try {
    dirents = await fs.readdir(resolved, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") throw forbidden("Permission denied for this folder", { code: "folder_permission_denied" });
    throw unprocessable("Folder cannot be read", { code: "folder_unreadable" });
  }

  const candidates = dirents.filter((entry) => input.showHidden || !entry.name.startsWith("."));
  const flags = await mapWithConcurrency(candidates, SYMLINK_CHECK_CONCURRENCY, (entry) =>
    isDirectoryEntry(entry, path.join(resolved, entry.name)));
  const names = candidates
    .filter((_, index) => flags[index])
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0));

  const parent = path.dirname(resolved);
  return {
    path: resolved,
    parent: parent === resolved ? null : parent,
    home,
    entries: names.slice(0, DIRECTORY_LISTING_LIMIT).map((name) => ({ name, path: path.join(resolved, name) })),
    truncated: names.length > DIRECTORY_LISTING_LIMIT,
  };
}
