import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

export interface InstructionSiblingFile {
  relativePath: string;
  contents: string;
}

export const INSTRUCTION_SIBLING_LIMITS = {
  maxFiles: 64,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 1024 * 1024,
  maxEntriesVisited: 2048,
} as const;

export const BUNDLE_ENTRY_FILE_NAME = "agent-instructions.md";

const byCodeUnit = (left: string, right: string) => (left < right ? -1 : 1);

export async function readInstructionSiblingFiles(input: {
  entryFilePath: string;
  maxDepth: number;
  onLog: AdapterExecutionContext["onLog"];
}): Promise<InstructionSiblingFile[]> {
  const { entryFilePath, maxDepth, onLog } = input;
  const rootDir = path.dirname(entryFilePath);
  const entryRelativePath = path.basename(entryFilePath);
  const { maxFiles, maxFileBytes, maxTotalBytes, maxEntriesVisited } = INSTRUCTION_SIBLING_LIMITS;
  const files: InstructionSiblingFile[] = [];
  let totalBytes = 0;
  let entriesVisited = 0;
  let truncated = false;

  const warn = (message: string) => onLog("stderr", `[paperclip] Warning: ${message}\n`);

  const walk = async (relativeDir: string, depth: number): Promise<void> => {
    const absoluteDir = relativeDir ? path.join(rootDir, relativeDir) : rootDir;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(absoluteDir, { withFileTypes: true });
    } catch (err) {
      await warn(
        `could not list instruction files in "${absoluteDir}": ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    entries.sort((left, right) => byCodeUnit(left.name, right.name));
    for (const entry of entries) {
      if (truncated) return;
      entriesVisited += 1;
      if (entriesVisited > maxEntriesVisited) {
        truncated = true;
        await warn(
          `instruction files from "${rootDir}" were truncated after ${maxEntriesVisited} directory entries for the remote target.`,
        );
        return;
      }
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth < maxDepth) await walk(relativePath, depth + 1);
        continue;
      }
      if (!entry.name.toLowerCase().endsWith(".md")) continue;
      if (relativePath === entryRelativePath) continue;
      if (entry.isSymbolicLink()) {
        await warn(`instruction file "${relativePath}" was not sent to the remote target: symlinks are not followed.`);
        continue;
      }
      if (!entry.isFile()) continue;
      if (relativePath === BUNDLE_ENTRY_FILE_NAME) {
        await warn(`instruction file "${relativePath}" was not sent to the remote target: its name is reserved.`);
        continue;
      }
      const absolutePath = path.join(rootDir, relativePath);
      let contents: string;
      try {
        const stat = await fs.stat(absolutePath);
        if (stat.size > maxFileBytes) {
          await warn(`instruction file "${relativePath}" was not sent to the remote target: it is larger than ${maxFileBytes} bytes.`);
          continue;
        }
        contents = await fs.readFile(absolutePath, "utf-8");
      } catch (err) {
        await warn(
          `instruction file "${relativePath}" was not sent to the remote target: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
      const size = Buffer.byteLength(contents, "utf-8");
      if (files.length >= maxFiles || totalBytes + size > maxTotalBytes) {
        truncated = true;
        await warn(
          `instruction files from "${rootDir}" were truncated at ${files.length} files / ${totalBytes} bytes for the remote target.`,
        );
        return;
      }
      totalBytes += size;
      files.push({ relativePath, contents });
    }
  };

  await walk("", 0);
  files.sort((left, right) => byCodeUnit(left.relativePath, right.relativePath));
  return files;
}
