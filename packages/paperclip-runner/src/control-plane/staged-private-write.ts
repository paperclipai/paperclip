import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { verifyPrivateRegularFile } from "./private-state-file.js";

const privateFileFlags =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  (constants.O_NOFOLLOW ?? 0);

const parentDirectoryFlags =
  constants.O_RDONLY |
  (constants.O_DIRECTORY ?? 0) |
  (constants.O_NOFOLLOW ?? 0);

function temporaryPrivatePath(path: string): string {
  return resolve(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
}

function isEnoent(error: unknown): boolean {
  return (
    Boolean(error) &&
    typeof error === "object" &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

/** Stage durable bytes off the event loop; the owner publishes them without yielding. */
export async function withStagedPrivateWrite(
  path: string,
  contents: string,
  publish: (temporary: string) => void,
): Promise<void> {
  const temporary = temporaryPrivatePath(path);
  const file = await fs.open(temporary, privateFileFlags, 0o600);
  try {
    try {
      if (process.platform !== "win32") await file.chmod(0o600);
      const metadata = await file.stat();
      verifyPrivateRegularFile(metadata, temporary);
      await file.writeFile(contents, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    publish(temporary);
  } finally {
    // Publication can either rename this file or retain a newer durable write.
    await fs.unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (!isEnoent(error)) throw error;
    });
  }
}

export function syncParentDirectory(path: string): void {
  if (process.platform === "win32") return;
  const descriptor = openSync(dirname(path), parentDirectoryFlags);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

export async function syncParentDirectoryAsync(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await fs.open(dirname(path), parentDirectoryFlags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function atomicPrivateWrite(path: string, contents: string): void {
  const temporary = temporaryPrivatePath(path);
  let descriptor: number | null = null;
  let created = false;
  try {
    descriptor = openSync(temporary, privateFileFlags, 0o600);
    created = true;
    if (process.platform !== "win32") fchmodSync(descriptor, 0o600);
    verifyPrivateRegularFile(fstatSync(descriptor), temporary);
    writeFileSync(descriptor, contents, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    renameSync(temporary, path);
    created = false;
    syncParentDirectory(path);
  } finally {
    if (descriptor !== null) closeSync(descriptor);
    if (created) {
      try {
        unlinkSync(temporary);
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
    }
  }
}

export async function atomicPrivateWriteAsync(path: string, contents: string): Promise<void> {
  await withStagedPrivateWrite(path, contents, (temporary) => {
    renameSync(temporary, path);
  });
  await syncParentDirectoryAsync(path);
}
