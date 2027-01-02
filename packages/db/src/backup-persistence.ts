import fs from "node:fs";

/** Publish only complete, synced bytes, without replacing an existing archive. */
export function publishBackupArchive(
  stagedFile: string,
  backupFile: string,
  directory: string,
  checkDeadline: () => void,
  platform: NodeJS.Platform = process.platform,
): void {
  // Windows FlushFileBuffers requires a write-capable handle.
  const archive = fs.openSync(stagedFile, "r+");
  try { fs.fsyncSync(archive); } finally { fs.closeSync(archive); }
  checkDeadline();
  fs.linkSync(stagedFile, backupFile);
  try {
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(directory, "r");
      fs.fsyncSync(descriptor);
    } catch (error) {
      // Node cannot open/flush directory handles on some Windows filesystems.
      // Only these platform-specific limitations are tolerated, after the archive
      // itself was flushed. POSIX errors and genuine I/O failures remain fatal.
      const code = (error as NodeJS.ErrnoException).code;
      if (platform !== "win32" || !["EACCES", "EINVAL", "EISDIR", "ENOTSUP", "EPERM"].includes(code ?? "")) throw error;
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
    checkDeadline();
  } catch (error) {
    fs.unlinkSync(backupFile);
    throw error;
  }
}
