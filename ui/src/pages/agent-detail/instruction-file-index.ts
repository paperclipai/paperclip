import type { AgentInstructionsFileSummary } from "@paperclipai/shared";

export function indexInstructionFiles(files: AgentInstructionsFileSummary[] = []) {
  const paths: string[] = [];
  const filesByPath = new Map<string, AgentInstructionsFileSummary>();

  for (const file of files) {
    const path = file.path;
    paths.push(path);
    filesByPath.set(path, file);
  }

  return { paths, filesByPath };
}
