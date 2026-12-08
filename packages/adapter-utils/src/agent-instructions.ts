import fs from "node:fs/promises";
import path from "node:path";

export interface AgentInstructions {
  filePath: string;
  dir: string;
  prefix: string;
}

export async function loadAgentInstructions(
  configuredPath: unknown,
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>,
): Promise<AgentInstructions> {
  const filePath = typeof configuredPath === "string" ? configuredPath.trim() : "";
  if (!filePath) return { filePath: "", dir: "", prefix: "" };
  const dir = `${path.dirname(filePath)}/`;
  try {
    const contents = await fs.readFile(filePath, "utf8");
    return {
      filePath,
      dir,
      prefix:
        `${contents}\n\n` +
        `The above agent instructions were loaded from ${filePath}. ` +
        `Resolve any relative file references from ${dir}. ` +
        `This base directory is authoritative for sibling instruction files such as ` +
        `./HEARTBEAT.md, ./SOUL.md, and ./TOOLS.md; do not resolve those from the parent agent directory.\n\n`,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await onLog(
      "stdout",
      `[paperclip] Warning: could not read agent instructions file "${filePath}": ${reason}\n`,
    );
    return { filePath, dir, prefix: "" };
  }
}
